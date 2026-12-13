import assert from 'node:assert/strict';
import test from 'node:test';
import {
  applyHtmlEdits,
  createDocument,
  deleteDocumentWithTitleCheck,
  editDocument,
  HttpError,
  listDocuments,
  getDocumentRowById,
  getDocumentWithContent,
  listTrashedDocuments,
  moveDocumentProject,
  patchDocumentState,
  purgeExpiredTrash,
  restoreDocument,
  TRASH_RETENTION_DAYS,
  trashDocument,
  updateDocument,
} from '../../src/shared/db.js';
import { buildSearchSnippet, tokenizeSearchQuery } from '../../src/shared/html.js';
import { MemoryR2, SqliteD1 } from './helpers.js';

test('createDocument rolls back R2 object if D1 write fails and leaves nothing dangling', async () => {
  const db = new SqliteD1();
  const r2 = new MemoryR2();
  db.failNextBatch = true;

  await assert.rejects(
    () => createDocument(
      db as unknown as D1Database,
      r2 as unknown as R2Bucket,
      'https://viewer.example',
      { project: 'Alpha', title: 'Doc A', html: '<html><title>Doc A</title><body>Hello</body></html>' },
    ),
    /Simulated D1 batch failure/,
  );

  assert.equal(r2.objects.size, 0, 'Orphaned R2 object must be deleted on D1 failure');
  assert.equal(db.count('documents'), 0);
});

test('updateDocument preserves old R2 version if D1 update fails, and cleans up old key on success', async () => {
  const db = new SqliteD1();
  const r2 = new MemoryR2();

  const created = await createDocument(
    db as unknown as D1Database,
    r2 as unknown as R2Bucket,
    'https://viewer.example',
    { project: 'Alpha', title: 'V1', html: '<html><title>V1</title><body>Body V1</body></html>' },
  );
  const v1Key = String(db.doc(created.id)?.r2_key);
  assert.equal(r2.objects.size, 1);

  // Failure during update leaves V1 completely untouched in both D1 and R2.
  db.failNextBatch = true;
  await assert.rejects(
    () => updateDocument(
      db as unknown as D1Database,
      r2 as unknown as R2Bucket,
      'https://viewer.example',
      created.id,
      { html: '<html><title>V2</title><body>Body V2</body></html>' },
    ),
    /Simulated D1 batch failure/,
  );
  assert.equal(r2.objects.size, 1);
  assert.equal(r2.objects.get(v1Key), '<html><title>V1</title><body>Body V1</body></html>');

  // Subsequent successful update switches pointer and deletes V1 key.
  const updated = await updateDocument(
    db as unknown as D1Database,
    r2 as unknown as R2Bucket,
    'https://viewer.example',
    created.id,
    { html: '<html><title>V2</title><body>Body V2</body></html>' },
  );
  assert.equal(updated.version, 2);
  assert.equal(updated.viewerUrl, created.viewerUrl);
  assert.equal(r2.objects.has(v1Key), false);
  assert.equal(r2.objects.size, 1);
});

test('createDocument with same Idempotency-Key retries safely without duplicating', async () => {
  const db = new SqliteD1();
  const r2 = new MemoryR2();
  const payload = { project: 'Alpha', title: 'Once', html: '<html><title>Once</title><body>Text</body></html>' };

  const first = await createDocument(db as unknown as D1Database, r2 as unknown as R2Bucket, 'https://viewer.example', payload, 'req-001');
  const second = await createDocument(db as unknown as D1Database, r2 as unknown as R2Bucket, 'https://viewer.example', payload, 'req-001');

  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(second.id, first.id);
  assert.equal(db.count('documents'), 1);
});

test('deleteDocumentWithTitleCheck only purges trashed documents, rejects mismatched title, and removes D1 + R2 on match', async () => {
  const db = new SqliteD1();
  const r2 = new MemoryR2();
  const created = await createDocument(
    db as unknown as D1Database,
    r2 as unknown as R2Bucket,
    'https://viewer.example',
    { project: 'Alpha', title: '重要レポート', html: '<html><title>重要レポート</title><body>Body</body></html>' },
  );

  // A live document can't be permanently deleted; it must go through the trash first.
  await assert.rejects(
    () => deleteDocumentWithTitleCheck(db as unknown as D1Database, r2 as unknown as R2Bucket, created.id, '重要レポート', created.version),
    (err) => err instanceof HttpError && err.status === 409,
  );
  await trashDocument(db as unknown as D1Database, 'https://viewer.example', created.id);

  await assert.rejects(
    () => deleteDocumentWithTitleCheck(db as unknown as D1Database, r2 as unknown as R2Bucket, created.id, '違うタイトル', created.version),
    (err) => err instanceof HttpError && err.status === 400,
  );
  assert.equal(db.count('documents'), 1);
  assert.equal(r2.objects.size, 1);

  await deleteDocumentWithTitleCheck(db as unknown as D1Database, r2 as unknown as R2Bucket, created.id, '重要レポート', created.version);
  assert.equal(db.count('documents'), 0);
  assert.equal(r2.objects.size, 0);
});

const VIEWER = 'https://viewer.example';

/** R2 double whose put() calls block until `release()` so requests can be interleaved. */
class GatedR2 extends MemoryR2 {
  private gate: Promise<void> | null = null;
  private open: (() => void) | null = null;
  pending = 0;
  hold(): void {
    this.gate = new Promise((resolve) => { this.open = resolve; });
  }
  release(): void {
    this.open?.();
    this.gate = null;
  }
  override async put(key: string, value: string): Promise<void> {
    this.pending += 1;
    if (this.gate) await this.gate;
    await super.put(key, value);
  }
}

async function until(cond: () => boolean): Promise<void> {
  while (!cond()) await new Promise((resolve) => setImmediate(resolve));
}

test('concurrent createDocument with the same Idempotency-Key yields one document', async () => {
  const db = new SqliteD1();
  const r2 = new GatedR2();
  const payload = { project: 'Alpha', title: 'Same', html: '<html><title>Same</title><body>x</body></html>' };
  r2.hold();
  const run = () => createDocument(db as unknown as D1Database, r2 as unknown as R2Bucket, VIEWER, payload, 'same-key');
  const pending = Promise.all([run(), run()]);
  await until(() => r2.pending === 2);
  r2.release();
  const [a, b] = await pending;

  assert.equal(a.id, b.id);
  assert.deepEqual([a.created, b.created].sort(), [false, true]);
  assert.equal(db.count('documents'), 1);
  assert.equal(r2.objects.size, 1, 'R2 object of the losing request must be removed');
});

test('deleteDocumentWithTitleCheck aborts when the document was updated after confirmation', async () => {
  const db = new SqliteD1();
  const r2 = new MemoryR2();
  const created = await createDocument(db as unknown as D1Database, r2 as unknown as R2Bucket, VIEWER, {
    project: 'Alpha',
    title: 'Report',
    html: '<html><title>Report</title><body>v1</body></html>',
  });
  await updateDocument(db as unknown as D1Database, r2 as unknown as R2Bucket, VIEWER, created.id, {
    html: '<html><title>Report</title><body>v2</body></html>',
  });
  await trashDocument(db as unknown as D1Database, VIEWER, created.id);

  await assert.rejects(
    () => deleteDocumentWithTitleCheck(db as unknown as D1Database, r2 as unknown as R2Bucket, created.id, 'Report', 1),
    (err) => err instanceof HttpError && err.status === 409,
  );
  assert.equal(db.count('documents'), 1);
  assert.equal(r2.objects.size, 1);
});

test('deleteDocumentWithTitleCheck keeps the document if it is restored between check and delete', async () => {
  const db = new SqliteD1();
  const r2 = new MemoryR2();
  const created = await createDocument(db as unknown as D1Database, r2 as unknown as R2Bucket, VIEWER, {
    project: 'Alpha',
    title: 'Report',
    html: '<html><title>Report</title><body>v1</body></html>',
  });
  await trashDocument(db as unknown as D1Database, VIEWER, created.id);
  // Simulate a restore landing right after the title check, before the delete batch runs.
  const originalBatch = db.batch.bind(db);
  db.batch = async (stmts) => {
    db.sql.prepare('UPDATE documents SET deleted_at = NULL WHERE id = ?').run(created.id);
    db.batch = originalBatch;
    return originalBatch(stmts);
  };

  await assert.rejects(
    () => deleteDocumentWithTitleCheck(db as unknown as D1Database, r2 as unknown as R2Bucket, created.id, 'Report', created.version),
    (err) => err instanceof HttpError && err.status === 409,
  );
  assert.equal(db.count('documents'), 1);
  assert.equal(db.count('r2_cleanup_queue'), 0);
  assert.equal(db.count('ingest_idempotency'), 0);
});

test('permanent deletion rechecks the version in the delete batch even when the trash timestamp matches', async () => {
  const db = new SqliteD1();
  const r2 = new MemoryR2();
  const d1 = db as unknown as D1Database;
  const bucket = r2 as unknown as R2Bucket;
  const { id, title, version } = await createDocument(d1, bucket, VIEWER, {
    project: 'Alpha', title: 'Report', html: '<p>v1</p>',
  });
  const { deletedAt } = await trashDocument(d1, VIEWER, id, version);

  interleaveBeforeNextBatch(db, async () => {
    await restoreDocument(d1, VIEWER, id);
    const updated = await updateDocument(d1, bucket, VIEWER, id, { html: '<p>v2</p>' });
    await trashDocument(d1, VIEWER, id, updated.version);
    db.sql.prepare('UPDATE documents SET deleted_at = ? WHERE id = ?').run(deletedAt, id);
  });

  await assert.rejects(
    () => deleteDocumentWithTitleCheck(d1, bucket, id, title, version),
    (err) => err instanceof HttpError && err.status === 409,
  );
  assert.equal(db.doc(id)?.version, 2);
  assert.deepEqual([...r2.objects.values()], ['<p>v2</p>']);
  assert.equal(db.count('r2_cleanup_queue'), 0);
});

test('patchDocumentState only touches the fields present in the patch', async () => {
  const db = new SqliteD1();
  const r2 = new MemoryR2();
  const created = await createDocument(db as unknown as D1Database, r2 as unknown as R2Bucket, VIEWER, {
    project: 'Alpha',
    title: 'Doc',
    html: '<html><title>Doc</title><body>x</body></html>',
  });
  await Promise.all([
    patchDocumentState(db as unknown as D1Database, VIEWER, created.id, { isFavorite: true }),
    patchDocumentState(db as unknown as D1Database, VIEWER, created.id, { isRead: true }),
  ]);
  const row = db.doc(created.id)!;
  assert.equal(row.is_favorite, 1);
  assert.equal(row.read_version_at, row.updated_at);

  await assert.rejects(
    () => patchDocumentState(db as unknown as D1Database, VIEWER, 'missing-doc', { isFavorite: true }),
    (err) => err instanceof HttpError && err.status === 404,
  );
});

test('updateDocument without project keeps a move made while uploading', async () => {
  const db = new SqliteD1();
  const r2 = new GatedR2();
  const created = await createDocument(db as unknown as D1Database, r2 as unknown as R2Bucket, VIEWER, {
    project: 'Alpha',
    title: 'Doc',
    html: '<html><title>Doc</title><body>v1</body></html>',
  });
  r2.hold();
  const update = updateDocument(db as unknown as D1Database, r2 as unknown as R2Bucket, VIEWER, created.id, {
    html: '<html><title>Doc</title><body>v2</body></html>',
  });
  await until(() => r2.pending === 2);
  const moved = await moveDocumentProject(db as unknown as D1Database, VIEWER, created.id, { projectName: 'Beta' });
  r2.release();
  const updated = await update;

  assert.equal(updated.version, 2);
  assert.equal(updated.projectId, moved.projectId);
  assert.equal(db.doc(created.id)?.project_id, moved.projectId);
});

function tagsOf(db: SqliteD1, id: string): string[] {
  return (db.sql.prepare('SELECT tag FROM document_tags WHERE document_id = ? ORDER BY tag').all(id) as Array<{ tag: string }>)
    .map((row) => row.tag);
}

/** Commit `interleave` right before the next batch, simulating a concurrent update that wins the race. */
function interleaveBeforeNextBatch(db: SqliteD1, interleave: () => Promise<unknown>) {
  const originalBatch = db.batch.bind(db);
  db.batch = async (stmts) => {
    db.batch = originalBatch;
    await interleave();
    return originalBatch(stmts);
  };
}

test('a conflicting HTML update neither queues the live R2 object for deletion nor rewrites tags', async () => {
  const db = new SqliteD1();
  const r2 = new MemoryR2();
  const created = await createDocument(db as unknown as D1Database, r2 as unknown as R2Bucket, VIEWER, {
    project: 'Alpha',
    title: 'Doc',
    html: '<html><title>Doc</title><body>v1</body></html>',
    tags: ['initial'],
  });
  const liveKey = String(db.doc(created.id)?.r2_key);

  interleaveBeforeNextBatch(db, () =>
    updateDocument(db as unknown as D1Database, r2 as unknown as R2Bucket, VIEWER, created.id, { tags: ['winner'] }),
  );
  await assert.rejects(
    () => updateDocument(db as unknown as D1Database, r2 as unknown as R2Bucket, VIEWER, created.id, {
      html: '<html><title>Doc</title><body>v2</body></html>',
      tags: ['loser'],
    }),
    (err) => err instanceof HttpError && err.status === 409,
  );

  assert.equal(db.count('r2_cleanup_queue'), 0);
  assert.deepEqual(tagsOf(db, created.id), ['winner']);
  assert.equal(db.doc(created.id)?.tags_json, JSON.stringify(['winner']));

  // Any later write flushes the cleanup queue; the live body must survive it.
  await createDocument(db as unknown as D1Database, r2 as unknown as R2Bucket, VIEWER, {
    project: 'Alpha',
    title: 'Other',
    html: '<html><title>Other</title><body>x</body></html>',
  });
  assert.equal(String(db.doc(created.id)?.r2_key), liveKey);
  assert.equal(r2.objects.get(liveKey), '<html><title>Doc</title><body>v1</body></html>');
});

test('a conflicting metadata update leaves the tag index of the winning update intact', async () => {
  const db = new SqliteD1();
  const r2 = new MemoryR2();
  const created = await createDocument(db as unknown as D1Database, r2 as unknown as R2Bucket, VIEWER, {
    project: 'Alpha',
    title: 'Doc',
    html: '<html><title>Doc</title><body>v1</body></html>',
  });

  interleaveBeforeNextBatch(db, () =>
    updateDocument(db as unknown as D1Database, r2 as unknown as R2Bucket, VIEWER, created.id, { tags: ['winner'] }),
  );
  await assert.rejects(
    () => updateDocument(db as unknown as D1Database, r2 as unknown as R2Bucket, VIEWER, created.id, { tags: ['loser'] }),
    (err) => err instanceof HttpError && err.status === 409,
  );
  assert.deepEqual(tagsOf(db, created.id), ['winner']);
  const found = await listDocuments(db as unknown as D1Database, VIEWER, { query: 'loser' });
  assert.equal(found.documents.length, 0);
});

test('search matches full-width / half-width forms in title, summary, project, and backfilled legacy rows', async () => {
  const db = new SqliteD1();
  const r2 = new MemoryR2();
  const created = await createDocument(db as unknown as D1Database, r2 as unknown as R2Bucket, VIEWER, {
    project: 'Ｐｒｏｊｅｃｔ',
    title: 'ＡＢＣ レポート',
    summary: 'ｶﾀｶﾅ の概要',
    html: '<html><body>本文</body></html>',
  });
  const search = async (query: string) =>
    (await listDocuments(db as unknown as D1Database, VIEWER, { query })).documents.map((doc) => doc.id);

  assert.deepEqual(await search('ＡＢＣ'), [created.id]);
  assert.deepEqual(await search('abc'), [created.id]);
  assert.deepEqual(await search('カタカナ'), [created.id]);
  assert.deepEqual(await search('project'), [created.id]);
  // search_text is selected only for keyword searches, and still feeds the body snippet.
  const [hit] = (await listDocuments(db as unknown as D1Database, VIEWER, { query: '本文' })).documents;
  assert.match(hit?.snippet ?? '', /本文/);

  // A row written before migration 0003 (search_meta = '', raw search_text) is normalized on search.
  db.sql.prepare(
    "UPDATE documents SET title = 'ＸＹＺ', summary = '', search_meta = '', search_text = 'ﾃｽﾄ本文' WHERE id = ?",
  ).run(created.id);
  assert.deepEqual(await search('xyz'), [created.id]);
  assert.deepEqual(await search('テスト'), [created.id]);
  assert.equal(db.doc(created.id)?.search_text, 'テスト本文');
});

test('project filter matches full-width / half-width names, and projects emptied by move or delete are hidden', async () => {
  const db = new SqliteD1();
  const r2 = new MemoryR2();
  const create = (project: string, title: string) =>
    createDocument(db as unknown as D1Database, r2 as unknown as R2Bucket, VIEWER, {
      project,
      title,
      html: `<html><body>${title}</body></html>`,
    });
  const alpha = await create('Ｐｒｏｊｅｃｔ Alpha', 'A');
  const beta = await create('Beta', 'B');

  const byProject = async (projectName: string) =>
    (await listDocuments(db as unknown as D1Database, VIEWER, { projectName })).documents.map((doc) => doc.id);
  assert.deepEqual(await byProject('project alpha'), [alpha.id]);
  assert.deepEqual(await byProject('ＰＲＯＪＥＣＴ　ＡＬＰＨＡ'), [alpha.id]);
  assert.deepEqual(await byProject('Missing'), []);

  const projectNames = async () =>
    (await listDocuments(db as unknown as D1Database, VIEWER)).projects.map((p) => `${p.name}:${p.documentCount}`).sort();
  assert.deepEqual(await projectNames(), ['Beta:1', 'Ｐｒｏｊｅｃｔ Alpha:1']);

  await moveDocumentProject(db as unknown as D1Database, VIEWER, alpha.id, { projectName: 'Beta' });
  assert.deepEqual(await projectNames(), ['Beta:2']);

  // Trashing hides the project at once; purging keeps it hidden.
  await trashDocument(db as unknown as D1Database, VIEWER, beta.id);
  await trashDocument(db as unknown as D1Database, VIEWER, alpha.id);
  assert.deepEqual(await projectNames(), []);
  await deleteDocumentWithTitleCheck(db as unknown as D1Database, r2 as unknown as R2Bucket, beta.id, 'B', beta.version);
  await deleteDocumentWithTitleCheck(db as unknown as D1Database, r2 as unknown as R2Bucket, alpha.id, 'A', alpha.version);
  assert.deepEqual(await projectNames(), []);

  // The hidden project row is reused when a document is registered into it again.
  const again = await create('Beta', 'C');
  assert.equal(again.projectId, beta.projectId);
  assert.deepEqual(await projectNames(), ['Beta:1']);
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

test('editDocument applies diffs atomically, enforces expectedVersion, and rolls back on failure', async () => {
  const db = new SqliteD1();
  const r2 = new MemoryR2();
  const created = await createDocument(db as unknown as D1Database, r2 as unknown as R2Bucket, VIEWER, {
    project: 'Alpha',
    title: '推敲資料',
    html: '<html><body><h1>第1版</h1><p>旧キーワードA</p><p>旧キーワードB</p></body></html>',
    summary: '元の概要',
    tags: ['draft'],
  });
  await patchDocumentState(db as unknown as D1Database, VIEWER, created.id, {
    isFavorite: true,
    isRead: true,
  });
  const v1Key = String(db.doc(created.id)?.r2_key);

  // Stale expectedVersion fails with 409 without touching D1 or R2.
  await assert.rejects(
    () => editDocument(db as unknown as D1Database, r2 as unknown as R2Bucket, VIEWER, created.id, {
      expectedVersion: 99,
      edits: [{ oldStr: '旧キーワードA', newStr: '新キーワードA' }],
    }),
    (err) => err instanceof HttpError && err.status === 409,
  );
  assert.equal(db.doc(created.id)?.version, 1);
  assert.equal(r2.objects.size, 1);

  // Partial batch failure (edit[0] matches, edit[1] missing) leaves D1 and R2 untouched.
  await assert.rejects(
    () => editDocument(db as unknown as D1Database, r2 as unknown as R2Bucket, VIEWER, created.id, {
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
    () => editDocument(
      db as unknown as D1Database,
      r2 as unknown as R2Bucket,
      VIEWER,
      created.id,
      {
        expectedVersion: 1,
        edits: [{ oldStr: '旧キーワードA', newStr: 'x'.repeat(2048) }],
      },
      { maxHtmlBytes: 1024 },
    ),
    (err) => err instanceof HttpError && err.status === 413,
  );
  assert.equal(db.doc(created.id)?.version, 1);
  assert.equal(r2.objects.size, 1);

  // Valid multi-edit batch updates R2 + D1, cleans up v1 key, refreshes search_text, and keeps user state.
  const edited = await editDocument(db as unknown as D1Database, r2 as unknown as R2Bucket, VIEWER, created.id, {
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
  const hitsNew = await listDocuments(db as unknown as D1Database, VIEWER, { query: '改訂キーワードAlpha' });
  assert.equal(hitsNew.documents.length, 1);
  const hitsOld = await listDocuments(db as unknown as D1Database, VIEWER, { query: '旧キーワードA' });
  assert.equal(hitsOld.documents.length, 0);

  // Concurrent write winning before batch commit rejects with 409 and rolls back the new R2 key.
  interleaveBeforeNextBatch(db, () =>
    updateDocument(db as unknown as D1Database, r2 as unknown as R2Bucket, VIEWER, created.id, { tags: ['winner'] }),
  );
  await assert.rejects(
    () => editDocument(db as unknown as D1Database, r2 as unknown as R2Bucket, VIEWER, created.id, {
      expectedVersion: 2,
      edits: [{ oldStr: '旧キーワードB', newStr: '競合キーワードB' }],
    }),
    (err) => err instanceof HttpError && err.status === 409,
  );
  assert.equal(db.doc(created.id)?.version, 3);
  assert.equal(r2.objects.size, 1);
  assert.equal(r2.objects.get(v2Key)?.includes('旧キーワードB'), true);
});

test('trashDocument hides a document everywhere but keeps it restorable with its URL and states', async () => {
  const db = new SqliteD1();
  const r2 = new MemoryR2();
  const d1 = db as unknown as D1Database;
  const bucket = r2 as unknown as R2Bucket;
  const created = await createDocument(d1, bucket, VIEWER, {
    project: 'Alpha',
    title: 'ゴミ箱テスト',
    html: '<html><body>trash-body</body></html>',
    tags: ['keep'],
  });
  await patchDocumentState(d1, VIEWER, created.id, { isFavorite: true, isRead: true });

  // A stale version can't be trashed.
  await assert.rejects(
    () => trashDocument(d1, VIEWER, created.id, 99),
    (err) => err instanceof HttpError && err.status === 409,
  );

  const trashed = await trashDocument(d1, VIEWER, created.id, 1);
  assert.ok(trashed.deletedAt);
  assert.equal(
    Date.parse(trashed.purgeAt ?? '') - Date.parse(trashed.deletedAt ?? ''),
    TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000,
  );
  assert.equal(r2.objects.size, 1, 'R2 object stays while the document is in the trash');

  // Hidden from list, search, projects, MCP reads, and every write path.
  const listed = await listDocuments(d1, VIEWER);
  assert.deepEqual(listed.documents, []);
  assert.deepEqual(listed.projects, []);
  assert.deepEqual((await listDocuments(d1, VIEWER, { query: 'trash-body' })).documents, []);
  assert.equal(await getDocumentRowById(d1, created.id), null);
  assert.ok(await getDocumentRowById(d1, created.id, { includeTrashed: true }));
  await assert.rejects(() => getDocumentWithContent(d1, bucket, VIEWER, created.id), (err) => err instanceof HttpError && err.status === 404);
  await assert.rejects(
    () => updateDocument(d1, bucket, VIEWER, created.id, { title: 'x' }),
    (err) => err instanceof HttpError && err.status === 404,
  );
  await assert.rejects(
    () => editDocument(d1, bucket, VIEWER, created.id, { expectedVersion: 1, edits: [{ oldStr: 'trash', newStr: 'x' }] }),
    (err) => err instanceof HttpError && err.status === 404,
  );
  await assert.rejects(() => patchDocumentState(d1, VIEWER, created.id, { isFavorite: false }), (err) => err instanceof HttpError && err.status === 404);
  await assert.rejects(() => moveDocumentProject(d1, VIEWER, created.id, { projectName: 'Beta' }), (err) => err instanceof HttpError && err.status === 404);
  await assert.rejects(() => trashDocument(d1, VIEWER, created.id), (err) => err instanceof HttpError && err.status === 404);
  assert.equal(db.doc(created.id)?.is_favorite, 1, 'state is untouched while trashed');

  const trash = await listTrashedDocuments(d1, VIEWER);
  assert.deepEqual(trash.map((doc) => doc.id), [created.id]);

  // Restore brings back the same URL, project, tags, and states.
  const restored = await restoreDocument(d1, VIEWER, created.id);
  assert.equal(restored.viewerUrl, created.viewerUrl);
  assert.equal(restored.projectName, 'Alpha');
  assert.deepEqual(restored.tags, ['keep']);
  assert.equal(restored.isFavorite, true);
  assert.equal(restored.isRead, true);
  assert.equal(restored.deletedAt, null);
  assert.deepEqual((await listDocuments(d1, VIEWER, { query: 'trash-body' })).documents.map((doc) => doc.id), [created.id]);
  assert.deepEqual(await listTrashedDocuments(d1, VIEWER), []);
  await assert.rejects(() => restoreDocument(d1, VIEWER, created.id), (err) => err instanceof HttpError && err.status === 404);
});

test('a retried idempotent registration after trashing creates a new document', async () => {
  const db = new SqliteD1();
  const r2 = new MemoryR2();
  const d1 = db as unknown as D1Database;
  const bucket = r2 as unknown as R2Bucket;
  const payload = { project: 'Alpha', title: 'Same', html: '<html><body>x</body></html>' };
  const first = await createDocument(d1, bucket, VIEWER, payload, 'retry-key');
  await trashDocument(d1, VIEWER, first.id);
  assert.equal(db.count('ingest_idempotency'), 0);

  const second = await createDocument(d1, bucket, VIEWER, payload, 'retry-key');
  assert.equal(second.created, true);
  assert.notEqual(second.id, first.id);
});

test('purgeExpiredTrash permanently removes only documents trashed more than 30 days ago', async () => {
  const db = new SqliteD1();
  const r2 = new MemoryR2();
  const d1 = db as unknown as D1Database;
  const bucket = r2 as unknown as R2Bucket;
  const create = (title: string) =>
    createDocument(d1, bucket, VIEWER, { project: 'Alpha', title, html: `<html><body>${title}</body></html>`, tags: ['t'] });
  const old = await create('old');
  const recent = await create('recent');
  const live = await create('live');
  await trashDocument(d1, VIEWER, old.id);
  await trashDocument(d1, VIEWER, recent.id);

  const now = new Date();
  const day = 24 * 60 * 60 * 1000;
  db.sql.prepare('UPDATE documents SET deleted_at = ? WHERE id = ?').run(new Date(now.getTime() - 31 * day).toISOString(), old.id);
  db.sql.prepare('UPDATE documents SET deleted_at = ? WHERE id = ?').run(new Date(now.getTime() - 29 * day).toISOString(), recent.id);

  assert.deepEqual(await purgeExpiredTrash(d1, bucket, now), { purged: 1 });
  assert.equal(db.doc(old.id), undefined);
  assert.ok(db.doc(recent.id));
  assert.ok(db.doc(live.id));
  assert.equal(r2.objects.size, 2);
  assert.equal(Number((db.sql.prepare('SELECT COUNT(*) AS n FROM document_tags WHERE document_id = ?').get(old.id) as { n: number }).n), 0);
  assert.equal(db.count('r2_cleanup_queue'), 0);

  // Nothing left to purge on the next run.
  assert.deepEqual(await purgeExpiredTrash(d1, bucket, now), { purged: 0 });
});

test('a failed R2 delete during purge is queued and swept later', async () => {
  const db = new SqliteD1();
  const r2 = new MemoryR2();
  const d1 = db as unknown as D1Database;
  const bucket = r2 as unknown as R2Bucket;
  const created = await createDocument(d1, bucket, VIEWER, { project: 'Alpha', title: 'R', html: '<html><body>r</body></html>' });
  await trashDocument(d1, VIEWER, created.id);
  db.sql.prepare("UPDATE documents SET deleted_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(created.id);

  const originalDelete = r2.delete.bind(r2);
  let deletes = 0;
  r2.delete = async (keys: string | string[]) => {
    deletes += 1;
    // A run deletes every purged object in one R2 call; fail that call.
    if (deletes <= 1) throw new Error('Simulated R2 delete failure');
    return originalDelete(keys);
  };
  assert.deepEqual(await purgeExpiredTrash(d1, bucket), { purged: 1 });
  assert.equal(db.doc(created.id), undefined);
  assert.equal(db.count('r2_cleanup_queue'), 1);
  assert.equal(r2.objects.size, 1);

  assert.deepEqual(await purgeExpiredTrash(d1, bucket), { purged: 0 });
  assert.equal(db.count('r2_cleanup_queue'), 0);
  assert.equal(r2.objects.size, 0);
});

test('search reads only a window of the body for snippets, yet builds the same snippet as from the full text', async () => {
  const db = new SqliteD1();
  const r2 = new MemoryR2();
  const filler = (n: number) => 'あいうえおかきくけこ𠮷'.repeat(Math.ceil(n / 11)).slice(0, n);
  const bodies = {
    deep: `${filler(150_000)}DeepMatch${filler(20_000)}`,
    head: `Lead ${filler(5_000)}`,
    tail: `${filler(5_000)} tail`,
    multi: `${filler(3_000)}second${filler(400)}first${filler(3_000)}`,
  };
  const ids: Record<string, string> = {};
  for (const [key, body] of Object.entries(bodies)) {
    const created = await createDocument(db as unknown as D1Database, r2 as unknown as R2Bucket, VIEWER, {
      project: 'P',
      title: key,
      summary: '概要に TitleOnly を含む',
      html: `<html><body><p>${body}</p></body></html>`,
    });
    ids[key] = created.id;
  }
  const fullText = (id: string) => (db.doc(id) as { search_text: string }).search_text;

  let rowsTextLength = 0;
  const prepare = db.prepare.bind(db);
  db.prepare = ((sql: string) => {
    const wrap = (stmt: any): any => ({
      ...stmt,
      bind: (...args: unknown[]) => wrap(stmt.bind(...args)),
      all: async () => {
        const result = await stmt.all();
        for (const row of result.results ?? []) rowsTextLength += String(row.search_text ?? '').length;
        return result;
      },
    });
    return wrap(prepare(sql));
  }) as typeof db.prepare;

  for (const [query, key] of [['deepmatch', 'deep'], ['lead', 'head'], ['TAIL', 'tail'], ['first second', 'multi']] as const) {
    rowsTextLength = 0;
    const { documents } = await listDocuments(db as unknown as D1Database, VIEWER, { query });
    assert.deepEqual(documents.map((doc) => doc.id), [ids[key]], query);
    assert.equal(documents[0].snippet, buildSearchSnippet(fullText(ids[key]), tokenizeSearchQuery(query)), query);
    assert.ok(rowsTextLength <= 300, `${query}: read ${rowsTextLength} chars of search_text`);
  }

  // A match only in the summary leaves the body window empty and falls back to the summary.
  const { documents } = await listDocuments(db as unknown as D1Database, VIEWER, { query: 'titleonly' });
  assert.equal(documents.length, 4);
  for (const doc of documents) assert.match(doc.snippet ?? '', /TitleOnly/);
});

test('the search backfill check reads only pending rows through the partial index', () => {
  const db = new SqliteD1();
  const plan = db.sql
    .prepare("EXPLAIN QUERY PLAN SELECT id, title, summary, search_text FROM documents WHERE search_meta = '' LIMIT ?")
    .all(25)
    .map((row) => String((row as { detail: string }).detail));
  assert.ok(plan.some((detail) => detail.includes('idx_documents_search_pending')), plan.join('\n'));
});

test('a D1 write that commits but loses its response keeps the new HTML body', async () => {
  const db = new SqliteD1();
  const r2 = new MemoryR2();
  const d1 = db as unknown as D1Database;
  const bucket = r2 as unknown as R2Bucket;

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

test('the R2 cleanup sweep never deletes an object a document still references', async () => {
  const db = new SqliteD1();
  const r2 = new MemoryR2();
  const d1 = db as unknown as D1Database;
  const bucket = r2 as unknown as R2Bucket;
  const created = await createDocument(d1, bucket, VIEWER, { project: 'Alpha', title: 'Live', html: '<p>live</p>' });
  const liveKey = String(db.doc(created.id)?.r2_key);
  db.sql.prepare("INSERT INTO r2_cleanup_queue (r2_key, created_at) VALUES (?, '2000-01-01T00:00:00.000Z')").run(liveKey);

  await purgeExpiredTrash(d1, bucket);
  assert.equal(r2.objects.has(liveKey), true);
  assert.equal((await getDocumentWithContent(d1, bucket, VIEWER, created.id)).html, '<p>live</p>');
});

test('reading a document while an update replaces its object returns the new version', async () => {
  const db = new SqliteD1();
  const r2 = new MemoryR2();
  const d1 = db as unknown as D1Database;
  const bucket = r2 as unknown as R2Bucket;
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

test('marking a document read from a stale list leaves a newer revision unread', async () => {
  const db = new SqliteD1();
  const r2 = new MemoryR2();
  const d1 = db as unknown as D1Database;
  const bucket = r2 as unknown as R2Bucket;
  const created = await createDocument(d1, bucket, VIEWER, { project: 'Alpha', title: 'v1', html: '<p>v1</p>' });
  const shownUpdatedAt = created.updatedAt;
  await new Promise((resolve) => setTimeout(resolve, 5));
  await updateDocument(d1, bucket, VIEWER, created.id, { html: '<p>v2</p>' });

  const stale = await patchDocumentState(d1, VIEWER, created.id, { isRead: true, readUpdatedAt: shownUpdatedAt });
  assert.equal(stale.isUnread, true);

  const current = await patchDocumentState(d1, VIEWER, created.id, { isRead: true, readUpdatedAt: stale.updatedAt });
  assert.equal(current.isRead, true);

  // An older timestamp never moves the read marker backwards.
  const again = await patchDocumentState(d1, VIEWER, created.id, { isRead: true, readUpdatedAt: shownUpdatedAt });
  assert.equal(again.isRead, true);
});

test('search binds a bounded number of parameters however many projects match', async () => {
  const db = new SqliteD1();
  const r2 = new MemoryR2();
  const d1 = db as unknown as D1Database;
  const bucket = r2 as unknown as R2Bucket;
  for (let i = 1; i <= 120; i += 1) {
    await createDocument(d1, bucket, VIEWER, { project: `生成AI ${i}`, title: 'doc', html: '<p>sample</p>' });
  }
  db.maxBoundParams = 0;
  assert.equal((await listDocuments(d1, VIEWER, { query: '生成 AI' })).documents.length, 120);
  assert.equal((await listDocuments(d1, VIEWER, { query: 'AI', limit: 10 })).documents.length, 10);
  assert.equal((await listDocuments(d1, VIEWER, { projectName: '生成ＡＩ 7' })).documents.length, 1);
  assert.ok(db.maxBoundParams <= 100, `bound ${db.maxBoundParams} parameters`);
});

test('purging a full batch of expired trash stays within a few D1 and R2 calls', async () => {
  const db = new SqliteD1();
  const r2 = new MemoryR2();
  const d1 = db as unknown as D1Database;
  const bucket = r2 as unknown as R2Bucket;
  for (let i = 0; i < 50; i += 1) {
    const created = await createDocument(d1, bucket, VIEWER, { project: 'Alpha', title: `t${i}`, html: '<p>x</p>' });
    await trashDocument(d1, VIEWER, created.id);
  }
  db.sql.prepare("UPDATE documents SET deleted_at = '2000-01-01T00:00:00.000Z'").run();
  db.calls = 0;
  r2.deleteCalls = 0;

  assert.deepEqual(await purgeExpiredTrash(d1, bucket), { purged: 50 });
  assert.ok(db.calls <= 5, `made ${db.calls} D1 calls`);
  assert.equal(r2.deleteCalls, 1);
  assert.equal(db.count('documents'), 0);
  assert.equal(db.count('r2_cleanup_queue'), 0);
  assert.equal(r2.objects.size, 0);
});
