import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyHtmlEdits,
  createDocument,
  editDocument,
  HttpError,
  listDocuments,
  getDocumentWithContent,
  moveDocumentProject,
  patchDocumentState,
  purgeExpiredTrash,
  updateDocument,
} from '../../src/shared/db.js';
import { samplePdf } from '../pdf.js';
import { createStorage, type MemoryR2, type SqliteD1 } from './helpers.js';

const VIEWER = 'https://viewer.example';

function holdPuts(r2: MemoryR2, count: number) {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const put = r2.put.bind(r2);
  r2.put = async (key, value) => {
    if (--count === 0) started.resolve();
    await release.promise;
    await put(key, value);
  };
  return { started: started.promise, release: release.resolve };
}

function loseNextPutResponse(r2: MemoryR2) {
  const put = r2.put.bind(r2);
  r2.put = async (key, value) => {
    r2.put = put;
    await put(key, value);
    throw new Error('Simulated lost R2 response after put');
  };
}

test('a lost R2 put response leaves no orphan and registration can retry with the same key', async (t) => {
  const { db, r2, d1, bucket } = createStorage(t);
  const payload = { project: 'P', title: 'Doc', html: '<p>original</p>' };
  const register = () => createDocument(d1, bucket, VIEWER, payload, 'same-key');
  loseNextPutResponse(r2);
  await assert.rejects(register, /Simulated lost R2 response after put/);
  assert.equal(db.count('documents'), 0);
  assert.equal(db.count('ingest_idempotency'), 0);
  assert.equal(db.count('r2_cleanup_queue'), 0);
  assert.equal(r2.objects.size, 0);

  const created = await register();
  assert.equal(created.created, true);
  assert.equal((await register()).id, created.id);
  assert.equal(r2.objects.size, 1);
  assert.equal((await getDocumentWithContent(d1, bucket, VIEWER, created.id)).html, payload.html);
});

test('a lost PDF put response preserves the old revision and retries a failed cleanup', async (t) => {
  const { db, r2, d1, bucket } = createStorage(t);
  const pdf = samplePdf();
  const { id } = await createDocument(d1, bucket, VIEWER, { project: 'P', title: 'Doc', pdf });
  const before = db.doc(id)!;
  const replacement = samplePdf(2);
  const replace = () => updateDocument(d1, bucket, VIEWER, id, { pdf: replacement, expectedVersion: 1 });
  loseNextPutResponse(r2);
  r2.failNextDelete = true;
  await assert.rejects(replace, /Simulated lost R2 response after put/);
  assert.deepEqual(db.doc(id), before);
  assert.equal(r2.objects.size, 2);
  assert.equal(db.count('r2_cleanup_queue'), 1);

  await purgeExpiredTrash(d1, bucket);
  assert.equal(db.count('r2_cleanup_queue'), 0);
  assert.deepEqual([...r2.objects.entries()], [[before.r2_key, pdf]]);
  assert.equal((await replace()).version, 2);
  assert.deepEqual([...r2.objects.entries()], [[db.doc(id)?.r2_key, replacement]]);
});

test('cleanup rechecks an R2 put that finishes after the first deletion', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const { db, r2, d1, bucket } = createStorage(t);
  const payload = { project: 'P', title: 'Original', html: '<p>original</p>' };
  const { id } = await createDocument(d1, bucket, VIEWER, payload);
  const before = db.doc(id)!;
  const put = r2.put.bind(r2);
  const pending: Parameters<MemoryR2['put']>[] = [];
  r2.put = async (...args) => {
    pending.push(args);
    throw new Error('Simulated timeout before R2 commit');
  };
  await assert.rejects(updateDocument(d1, bucket, VIEWER, id, { html: '<p>late</p>' }), /Simulated timeout/);
  assert.equal(r2.deleteCalls, 1);
  assert.equal(pending.length, 1);
  // An unrelated write and a sweep may both run before the PUT settles.
  r2.put = put;
  const other = await createDocument(d1, bucket, VIEWER, { ...payload, title: 'Other' });
  const otherKey = db.doc(other.id)?.r2_key;
  await purgeExpiredTrash(d1, bucket);
  assert.equal(db.count('r2_cleanup_queue'), 1);
  await put(...pending[0]);
  assert.equal(r2.objects.size, 3);
  t.mock.timers.tick(5 * 60_000);
  await purgeExpiredTrash(d1, bucket);
  assert.deepEqual(db.doc(id), before);
  assert.deepEqual([...r2.objects.entries()], [[before.r2_key, payload.html], [otherKey, payload.html]]);
  assert.equal(db.count('r2_cleanup_queue'), 0);
});

test('createDocument rolls back R2 object if D1 write fails and leaves nothing dangling', async (t) => {
  const { db, r2, d1, bucket } = createStorage(t);
  db.failNextBatch = true;

  await assert.rejects(
    () => createDocument(d1, bucket, VIEWER, {
      project: 'Alpha', title: 'Doc A', html: '<html><title>Doc A</title><body>Hello</body></html>',
    }),
    /Simulated D1 batch failure/,
  );

  assert.equal(r2.objects.size, 0, 'Orphaned R2 object must be deleted on D1 failure');
  assert.equal(db.count('documents'), 0);
});

for (const failure of ['registration failure', 'replacement failure', 'update conflict']) {
  test(`cleanup retries a failed R2 rollback after a document ${failure}`, async (t) => {
    const { db, r2, d1, bucket } = createStorage(t);
    const payload = { project: 'Alpha', title: 'Doc', html: '<p>original</p>' };
    const doc = failure === 'registration failure' ? null : await createDocument(d1, bucket, VIEWER, payload);
    if (failure === 'update conflict' && doc) {
      db.beforeNextBatch = () => updateDocument(d1, bucket, VIEWER, doc.id, { title: 'Winner' });
    } else {
      db.failNextBatch = true;
    }
    r2.failNextDelete = true;
    const write = doc
      ? updateDocument(d1, bucket, VIEWER, doc.id, { html: '<p>replacement</p>' })
      : createDocument(d1, bucket, VIEWER, payload);
    await assert.rejects(write, failure === 'update conflict'
      ? (err: unknown) => err instanceof HttpError && err.status === 409
      : /Simulated D1 batch failure/);

    assert.equal(r2.objects.size, doc ? 2 : 1);
    await purgeExpiredTrash(d1, bucket);
    assert.deepEqual([...r2.objects.values()], doc ? [payload.html] : []);
    assert.equal(db.count('r2_cleanup_queue'), 0);
    if (doc) assert.equal((await getDocumentWithContent(d1, bucket, VIEWER, doc.id)).html, payload.html);
  });
}

test('a failed cleanup queue write retries an unreferenced object without masking the original failure', async (t) => {
  const { db, r2, d1, bucket } = createStorage(t);
  db.sql.exec(`CREATE TRIGGER reject_cleanup BEFORE INSERT ON r2_cleanup_queue
    BEGIN SELECT RAISE(ABORT, 'Cleanup queue unavailable'); END`);
  db.failNextBatch = true;
  r2.failNextDelete = true;
  await assert.rejects(
    () => createDocument(d1, bucket, VIEWER, { project: 'P', title: 'Doc', html: '<p>text</p>' }),
    /Simulated D1 batch failure/,
  );
  assert.equal(db.count('documents'), 0);
  assert.equal(r2.objects.size, 0);
});

test('updateDocument preserves old R2 version if D1 update fails, and cleans up old key on success', async (t) => {
  const { db, r2, d1, bucket } = createStorage(t);

  const created = await createDocument(d1, bucket, VIEWER, {
    project: 'Alpha', title: 'V1', html: '<html><title>V1</title><body>Body V1</body></html>',
  });
  const v1Key = String(db.doc(created.id)?.r2_key);
  assert.equal(r2.objects.size, 1);

  // Failure during update leaves V1 completely untouched in both D1 and R2.
  db.failNextBatch = true;
  await assert.rejects(
    () => updateDocument(d1, bucket, VIEWER, created.id, { html: '<html><title>V2</title><body>Body V2</body></html>' }),
    /Simulated D1 batch failure/,
  );
  assert.equal(r2.objects.size, 1);
  assert.equal(r2.objects.get(v1Key), '<html><title>V1</title><body>Body V1</body></html>');

  // Subsequent successful update switches pointer and deletes V1 key.
  const updated = await updateDocument(d1, bucket, VIEWER, created.id, { html: '<html><title>V2</title><body>Body V2</body></html>' });
  assert.equal(updated.version, 2);
  assert.equal(updated.viewerUrl, created.viewerUrl);
  assert.equal(r2.objects.has(v1Key), false);
  assert.equal(r2.objects.size, 1);
});

test('createDocument with same Idempotency-Key retries safely without duplicating', async (t) => {
  const { db, d1, bucket } = createStorage(t);
  const payload = { project: 'Alpha', title: 'Once', html: '<html><title>Once</title><body>Text</body></html>' };

  const first = await createDocument(d1, bucket, VIEWER, payload, 'req-001');
  const second = await createDocument(d1, bucket, VIEWER, payload, 'req-001');

  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(second.id, first.id);
  assert.equal(db.count('documents'), 1);
});

test('concurrent createDocument with the same Idempotency-Key yields one document', async (t) => {
  const { db, r2, d1, bucket } = createStorage(t);
  const payload = { project: 'Alpha', title: 'Same', html: '<html><title>Same</title><body>x</body></html>' };
  const uploads = holdPuts(r2, 2);
  const run = () => createDocument(d1, bucket, VIEWER, payload, 'same-key');
  const pending = Promise.all([run(), run()]);
  await uploads.started;
  uploads.release();
  const [a, b] = await pending;

  assert.equal(a.id, b.id);
  assert.deepEqual([a.created, b.created].sort(), [false, true]);
  assert.equal(db.count('documents'), 1);
  assert.equal(r2.objects.size, 1, 'R2 object of the losing request must be removed');
});

test('patchDocumentState only touches the fields present in the patch', async (t) => {
  const { db, d1, bucket } = createStorage(t);
  const created = await createDocument(d1, bucket, VIEWER, {
    project: 'Alpha',
    title: 'Doc',
    html: '<html><title>Doc</title><body>x</body></html>',
  });
  await Promise.all([
    patchDocumentState(d1, VIEWER, created.id, { isFavorite: true }),
    patchDocumentState(d1, VIEWER, created.id, { isRead: true }),
  ]);
  const row = db.doc(created.id)!;
  assert.equal(row.is_favorite, 1);
  assert.equal(row.read_version_at, row.updated_at);

  await assert.rejects(
    () => patchDocumentState(d1, VIEWER, 'missing-doc', { isFavorite: true }),
    (err) => err instanceof HttpError && err.status === 404,
  );
});

test('updateDocument without project keeps a move made while uploading', async (t) => {
  const { db, r2, d1, bucket } = createStorage(t);
  const created = await createDocument(d1, bucket, VIEWER, {
    project: 'Alpha',
    title: 'Doc',
    html: '<html><title>Doc</title><body>v1</body></html>',
  });
  const uploads = holdPuts(r2, 1);
  const update = updateDocument(d1, bucket, VIEWER, created.id, {
    html: '<html><title>Doc</title><body>v2</body></html>',
  });
  await uploads.started;
  const moved = await moveDocumentProject(d1, VIEWER, created.id, { projectName: 'Beta' });
  uploads.release();
  const updated = await update;

  assert.equal(updated.version, 2);
  assert.equal(updated.projectId, moved.projectId);
  assert.equal(db.doc(created.id)?.project_id, moved.projectId);
});

function tagsOf(db: SqliteD1, id: string): string[] {
  return (db.sql.prepare('SELECT tag FROM document_tags WHERE document_id = ? ORDER BY tag').all(id) as Array<{ tag: string }>)
    .map((row) => row.tag);
}

test('a conflicting HTML update neither queues the live R2 object for deletion nor rewrites tags', async (t) => {
  const { db, r2, d1, bucket } = createStorage(t);
  const created = await createDocument(d1, bucket, VIEWER, {
    project: 'Alpha',
    title: 'Doc',
    html: '<html><title>Doc</title><body>v1</body></html>',
    tags: ['initial'],
  });
  const liveKey = String(db.doc(created.id)?.r2_key);

  db.beforeNextBatch = () => updateDocument(d1, bucket, VIEWER, created.id, { tags: ['winner'] });
  await assert.rejects(
    () => updateDocument(d1, bucket, VIEWER, created.id, {
      html: '<html><title>Doc</title><body>v2</body></html>',
      tags: ['loser'],
    }),
    (err) => err instanceof HttpError && err.status === 409,
  );

  assert.equal(db.count('r2_cleanup_queue'), 0);
  assert.deepEqual(tagsOf(db, created.id), ['winner']);
  assert.equal(db.doc(created.id)?.tags_json, JSON.stringify(['winner']));

  // Any later write flushes the cleanup queue; the live body must survive it.
  await createDocument(d1, bucket, VIEWER, {
    project: 'Alpha',
    title: 'Other',
    html: '<html><title>Other</title><body>x</body></html>',
  });
  assert.equal(String(db.doc(created.id)?.r2_key), liveKey);
  assert.equal(r2.objects.get(liveKey), '<html><title>Doc</title><body>v1</body></html>');
});

test('a conflicting metadata update leaves the tag index of the winning update intact', async (t) => {
  const { db, d1, bucket } = createStorage(t);
  const created = await createDocument(d1, bucket, VIEWER, {
    project: 'Alpha',
    title: 'Doc',
    html: '<html><title>Doc</title><body>v1</body></html>',
  });

  db.beforeNextBatch = () => updateDocument(d1, bucket, VIEWER, created.id, { tags: ['winner'] });
  await assert.rejects(
    () => updateDocument(d1, bucket, VIEWER, created.id, { tags: ['loser'] }),
    (err) => err instanceof HttpError && err.status === 409,
  );
  assert.deepEqual(tagsOf(db, created.id), ['winner']);
  const found = await listDocuments(d1, VIEWER, { query: 'loser' });
  assert.equal(found.documents.length, 0);
});

test('applyHtmlEdits applies ordered literal replacements and rejects missing, duplicate, or invalid edits', () => {
  const original = '<html><body><h1>旧見出し</h1><p>金額は100円です。</p><p>aa</p></body></html>';
  const edited = applyHtmlEdits(original, [
    { oldStr: '<h1>旧見出し</h1>', newStr: '<h1>新見出し</h1>' },
    // Verify `$&`, `$$`, `$1` are inserted literally (not interpreted as String.replace patterns).
    { oldStr: '100円', newStr: '$100 ($& / $$)' },
  ]);
  assert.equal(edited, '<html><body><h1>新見出し</h1><p>金額は$100 ($& / $$)です。</p><p>aa</p></body></html>');

  assert.throws(
    () => applyHtmlEdits(original, []),
    (err) => err instanceof HttpError && err.status === 400,
  );
  assert.throws(
    () => applyHtmlEdits(original, [{ oldStr: '', newStr: 'x' }]),
    (err) => err instanceof HttpError && err.status === 400,
  );
  assert.throws(
    () => applyHtmlEdits(original, [{ oldStr: '旧見出し', newStr: '旧見出し' }]),
    (err) => err instanceof HttpError && err.status === 400,
  );
  assert.throws(
    () => applyHtmlEdits(original, [{ oldStr: '存在しない語', newStr: '置換' }]),
    (err) => err instanceof HttpError && err.status === 400,
  );
  // Ambiguous (matches multiple times, including overlapping matches like "a" in "aa").
  assert.throws(
    () => applyHtmlEdits(original, [{ oldStr: '<p>', newStr: '<p class="x">' }]),
    (err) => err instanceof HttpError && err.status === 400,
  );
  assert.throws(
    () => applyHtmlEdits('<p>aaa</p>', [{ oldStr: 'aa', newStr: 'bb' }]),
    (err) => err instanceof HttpError && err.status === 400,
  );
});

test('editDocument applies diffs atomically, enforces expectedVersion, and rolls back on failure', async (t) => {
  const { db, r2, d1, bucket } = createStorage(t);
  const created = await createDocument(d1, bucket, VIEWER, {
    project: 'Alpha',
    title: '推敲資料',
    html: '<html><body><h1>第1版</h1><p>旧キーワードA</p><p>旧キーワードB</p></body></html>',
    summary: '元の概要',
    tags: ['draft'],
  });
  await patchDocumentState(d1, VIEWER, created.id, {
    isFavorite: true,
    isRead: true,
  });
  const v1Key = String(db.doc(created.id)?.r2_key);

  // Stale expectedVersion fails with 409 without touching D1 or R2.
  await assert.rejects(
    () => editDocument(d1, bucket, VIEWER, created.id, {
      expectedVersion: 99,
      edits: [{ oldStr: '旧キーワードA', newStr: '新キーワードA' }],
    }),
    (err) => err instanceof HttpError && err.status === 409,
  );
  assert.equal(db.doc(created.id)?.version, 1);
  assert.equal(r2.objects.size, 1);

  // Partial batch failure (edit[0] matches, edit[1] missing) leaves D1 and R2 untouched.
  await assert.rejects(
    () => editDocument(d1, bucket, VIEWER, created.id, {
      expectedVersion: 1,
      edits: [
        { oldStr: '旧キーワードA', newStr: '新キーワードA' },
        { oldStr: '存在しない語', newStr: '変更' },
      ],
    }),
    (err) => err instanceof HttpError && err.status === 400,
  );
  assert.equal(db.doc(created.id)?.version, 1);
  assert.equal(r2.objects.get(v1Key), '<html><body><h1>第1版</h1><p>旧キーワードA</p><p>旧キーワードB</p></body></html>');

  // Resulting HTML exceeding maxHtmlBytes is rejected cleanly with 413.
  await assert.rejects(
    () => editDocument(d1, bucket, VIEWER, created.id, {
      expectedVersion: 1,
      edits: [{ oldStr: '旧キーワードA', newStr: 'x'.repeat(2048) }],
    }, { maxHtmlBytes: 1024 }),
    (err) => err instanceof HttpError && err.status === 413,
  );
  assert.equal(db.doc(created.id)?.version, 1);
  assert.equal(r2.objects.size, 1);

  // Valid multi-edit batch updates R2 + D1, cleans up v1 key, refreshes search_text, and keeps user state.
  const edited = await editDocument(d1, bucket, VIEWER, created.id, {
    expectedVersion: 1,
    edits: [
      { oldStr: '<h1>第1版</h1>', newStr: '<h1>第2版</h1>' },
      { oldStr: '旧キーワードA', newStr: '改訂キーワードAlpha' },
    ],
  });
  assert.equal(edited.version, 2);
  assert.equal(edited.viewerUrl, created.viewerUrl);
  assert.equal(edited.title, '推敲資料');
  assert.equal(edited.summary, '元の概要');
  assert.deepEqual(edited.tags, ['draft']);
  assert.equal(r2.objects.has(v1Key), false);
  assert.equal(r2.objects.size, 1);
  const v2Key = String(db.doc(created.id)?.r2_key);
  assert.equal(
    r2.objects.get(v2Key),
    '<html><body><h1>第2版</h1><p>改訂キーワードAlpha</p><p>旧キーワードB</p></body></html>',
  );
  assert.equal(db.doc(created.id)?.is_favorite, 1);
  const hitsNew = await listDocuments(d1, VIEWER, { query: '改訂キーワードAlpha' });
  assert.equal(hitsNew.documents.length, 1);
  const hitsOld = await listDocuments(d1, VIEWER, { query: '旧キーワードA' });
  assert.equal(hitsOld.documents.length, 0);

  // Concurrent write winning before batch commit rejects with 409 and rolls back the new R2 key.
  db.beforeNextBatch = () => updateDocument(d1, bucket, VIEWER, created.id, { tags: ['winner'] });
  await assert.rejects(
    () => editDocument(d1, bucket, VIEWER, created.id, {
      expectedVersion: 2,
      edits: [{ oldStr: '旧キーワードB', newStr: '競合キーワードB' }],
    }),
    (err) => err instanceof HttpError && err.status === 409,
  );
  assert.equal(db.doc(created.id)?.version, 3);
  assert.equal(r2.objects.size, 1);
  assert.equal(r2.objects.get(v2Key)?.includes('旧キーワードB'), true);
});

test('a D1 write that commits but loses its response keeps the new HTML body', async (t) => {
  const { db, r2, d1, bucket } = createStorage(t);

  db.loseNextBatchResponse = true;
  const created = await createDocument(d1, bucket, VIEWER, {
    project: 'Alpha',
    title: 'Lost ack',
    html: '<html><body>v1</body></html>',
  });
  assert.equal(created.created, true);
  assert.equal((await getDocumentWithContent(d1, bucket, VIEWER, created.id)).html, '<html><body>v1</body></html>');

  db.loseNextBatchResponse = true;
  const updated = await updateDocument(d1, bucket, VIEWER, created.id, {
    expectedVersion: 1,
    html: '<html><body>v2</body></html>',
  });
  assert.equal(updated.version, 2);
  assert.equal((await getDocumentWithContent(d1, bucket, VIEWER, created.id)).html, '<html><body>v2</body></html>');

  // The next cleanup sweep removes only the superseded v1 object.
  await purgeExpiredTrash(d1, bucket);
  assert.equal(r2.objects.size, 1);
  assert.equal((await getDocumentWithContent(d1, bucket, VIEWER, created.id)).html, '<html><body>v2</body></html>');
});

test('reading a document while an update replaces its object returns the new version', async (t) => {
  const { r2, d1, bucket } = createStorage(t);
  const created = await createDocument(d1, bucket, VIEWER, { project: 'Alpha', title: 'Race', html: '<p>v1</p>' });

  const originalGet = r2.get.bind(r2);
  r2.get = async (key: string) => {
    r2.get = originalGet;
    // The update lands after the row was read and deletes the object the row pointed to.
    await updateDocument(d1, bucket, VIEWER, created.id, { expectedVersion: 1, html: '<p>v2</p>' });
    return originalGet(key);
  };
  const content = await getDocumentWithContent(d1, bucket, VIEWER, created.id);
  assert.equal(content.html, '<p>v2</p>');
  assert.equal(content.document.version, 2);
});

test('marking a document read from a stale list leaves a newer revision unread', async (t) => {
  const { d1, bucket } = createStorage(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const created = await createDocument(d1, bucket, VIEWER, { project: 'Alpha', title: 'v1', html: '<p>v1</p>' });
  const shownUpdatedAt = created.updatedAt;
  t.mock.timers.tick(5);
  await updateDocument(d1, bucket, VIEWER, created.id, { html: '<p>v2</p>' });

  const stale = await patchDocumentState(d1, VIEWER, created.id, { isRead: true, readUpdatedAt: shownUpdatedAt });
  assert.equal(stale.isUnread, true);

  const current = await patchDocumentState(d1, VIEWER, created.id, { isRead: true, readUpdatedAt: stale.updatedAt });
  assert.equal(current.isRead, true);

  // An older timestamp never moves the read marker backwards.
  const again = await patchDocumentState(d1, VIEWER, created.id, { isRead: true, readUpdatedAt: shownUpdatedAt });
  assert.equal(again.isRead, true);
});
