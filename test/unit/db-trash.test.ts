import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createDocument,
  deleteDocumentWithTitleCheck,
  editDocument,
  HttpError,
  listDocuments,
  getDocumentRowById,
  getDocumentWithContent,
  moveDocumentProject,
  patchDocumentState,
  purgeExpiredTrash,
  restoreDocument,
  TRASH_RETENTION_DAYS,
  trashDocument,
  updateDocument,
} from '../../src/shared/db.js';
import { projectListQuery } from '../../src/shared/document-queries.js';
import type { DocumentSummary } from '../../src/shared/types.js';
import { listOwnerDocuments } from '../../src/workers/admin/listing.js';
import { createStorage } from './helpers.js';
import { localOwner } from './local-worker.js';

const VIEWER = 'https://viewer.example';

async function trashPage(DB: D1Database, DOCUMENTS_BUCKET: R2Bucket) {
  const url = new URL('/api/owner/documents?view=console&filter=trash', localOwner.ADMIN_ORIGIN);
  const env = { ...localOwner, DB, DOCUMENTS_BUCKET, VIEWER_ORIGIN: VIEWER };
  const reply = await listOwnerDocuments(new Request(url), env, url);
  const { trash } = await reply.json() as { trash: DocumentSummary[] };
  return trash;
}

test('deleteDocumentWithTitleCheck only purges trashed documents, rejects mismatched title, and removes D1 + R2 on match', async (t) => {
  const { db, r2, d1, bucket } = createStorage(t);
  const created = await createDocument(d1, bucket, VIEWER, {
    project: 'Alpha', title: '重要レポート', html: '<html><title>重要レポート</title><body>Body</body></html>',
  });

  // A live document can't be permanently deleted; it must go through the trash first.
  await assert.rejects(
    () => deleteDocumentWithTitleCheck(d1, bucket, created.id, '重要レポート', created.version, created.trashGeneration),
    (err) => err instanceof HttpError && err.status === 409,
  );
  const { trashGeneration } = await trashDocument(d1, VIEWER, created.id);

  await assert.rejects(
    () => deleteDocumentWithTitleCheck(d1, bucket, created.id, '違うタイトル', created.version, trashGeneration),
    (err) => err instanceof HttpError && err.status === 400,
  );
  assert.equal(db.count('documents'), 1);
  assert.equal(r2.objects.size, 1);

  await deleteDocumentWithTitleCheck(d1, bucket, created.id, '重要レポート', created.version, trashGeneration);
  assert.equal(db.count('documents'), 0);
  assert.equal(r2.objects.size, 0);
});

test('deleteDocumentWithTitleCheck aborts when the document was updated after confirmation', async (t) => {
  const { db, r2, d1, bucket } = createStorage(t);
  const created = await createDocument(d1, bucket, VIEWER, {
    project: 'Alpha',
    title: 'Report',
    html: '<html><title>Report</title><body>v1</body></html>',
  });
  await updateDocument(d1, bucket, VIEWER, created.id, {
    html: '<html><title>Report</title><body>v2</body></html>',
  });
  const { trashGeneration } = await trashDocument(d1, VIEWER, created.id);

  await assert.rejects(
    () => deleteDocumentWithTitleCheck(d1, bucket, created.id, 'Report', 1, trashGeneration),
    (err) => err instanceof HttpError && err.status === 409,
  );
  assert.equal(db.count('documents'), 1);
  assert.equal(r2.objects.size, 1);
});

test('deleteDocumentWithTitleCheck keeps the document if it is restored between check and delete', async (t) => {
  const { db, d1, bucket } = createStorage(t);
  const created = await createDocument(d1, bucket, VIEWER, {
    project: 'Alpha',
    title: 'Report',
    html: '<html><title>Report</title><body>v1</body></html>',
  });
  const { trashGeneration } = await trashDocument(d1, VIEWER, created.id);
  // Simulate a restore landing right after the title check, before the delete batch runs.
  db.beforeNextBatch = async () => {
    db.sql.prepare('UPDATE documents SET deleted_at = NULL WHERE id = ?').run(created.id);
  };

  await assert.rejects(
    () => deleteDocumentWithTitleCheck(d1, bucket, created.id, 'Report', created.version, trashGeneration),
    (err) => err instanceof HttpError && err.status === 409,
  );
  assert.equal(db.count('documents'), 1);
  assert.equal(db.count('r2_cleanup_queue'), 0);
  assert.equal(db.count('ingest_idempotency'), 0);
});

test('permanent deletion rechecks the version in the delete batch even when the trash timestamp matches', async (t) => {
  const { db, r2, d1, bucket } = createStorage(t);
  const { id, title, version } = await createDocument(d1, bucket, VIEWER, {
    project: 'Alpha', title: 'Report', html: '<p>v1</p>',
  });
  const { deletedAt, trashGeneration } = await trashDocument(d1, VIEWER, id, version);
  assert.ok(deletedAt);

  db.beforeNextBatch = async () => {
    await restoreDocument(d1, VIEWER, id, version, trashGeneration);
    const updated = await updateDocument(d1, bucket, VIEWER, id, { html: '<p>v2</p>' });
    await trashDocument(d1, VIEWER, id, updated.version);
    db.sql.prepare('UPDATE documents SET deleted_at = ?, trash_generation = ? WHERE id = ?')
      .run(deletedAt, trashGeneration, id);
  };

  await assert.rejects(
    () => deleteDocumentWithTitleCheck(d1, bucket, id, title, version, trashGeneration),
    (err) => err instanceof HttpError && err.status === 409,
  );
  assert.equal(db.doc(id)?.version, 2);
  assert.deepEqual([...r2.objects.values()], ['<p>v2</p>']);
  assert.equal(db.count('r2_cleanup_queue'), 0);
});

test('trashDocument hides a document everywhere but keeps it restorable with its URL and states', async (t) => {
  const { db, r2, d1, bucket } = createStorage(t);
  const created = await createDocument(d1, bucket, VIEWER, {
    project: 'Alpha',
    title: 'ゴミ箱テスト',
    html: '<html><body>trash-body</body></html>',
    tags: ['keep'],
  });
  await patchDocumentState(d1, VIEWER, created.id, { isFavorite: true, isRead: true, readUpdatedAt: created.updatedAt });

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
  assert.deepEqual(await listDocuments(d1, bucket, VIEWER), []);
  assert.deepEqual((await projectListQuery(d1, false).all()).results, []);
  assert.deepEqual(await listDocuments(d1, bucket, VIEWER, { query: 'trash-body' }), []);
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

  const trash = await trashPage(d1, bucket);
  assert.deepEqual(trash.map((doc) => doc.id), [created.id]);

  // Restore brings back the same URL, project, tags, and states.
  const restore = () => restoreDocument(d1, VIEWER, created.id, trashed.version, trashed.trashGeneration);
  const restored = await restore();
  assert.equal(restored.viewerUrl, created.viewerUrl);
  assert.equal(restored.projectName, 'Alpha');
  assert.deepEqual(restored.tags, ['keep']);
  assert.equal(restored.isFavorite, true);
  assert.equal(restored.isRead, true);
  assert.equal(restored.deletedAt, null);
  assert.deepEqual((await listDocuments(d1, bucket, VIEWER, { query: 'trash-body' })).map((doc) => doc.id), [created.id]);
  assert.deepEqual(await trashPage(d1, bucket), []);
  await assert.rejects(restore, (err) => err instanceof HttpError && err.status === 404);
});

test('undo stays bound to the original trash write if another tab restores and re-trashes before the response', async (t) => {
  const { db, d1, bucket, r2 } = createStorage(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const { id, version } = await createDocument(d1, bucket, VIEWER, {
    project: 'P', title: 'Report', html: '<p>same revision</p>',
  });
  const batch = db.batch.bind(db);
  db.batch = async statements => {
    db.batch = batch;
    const result = await batch(statements);
    await restoreDocument(d1, VIEWER, id, version, 1);
    await trashDocument(d1, VIEWER, id, version);
    return result;
  };

  const first = await trashDocument(d1, VIEWER, id, version);
  const [second] = await trashPage(d1, bucket);
  assert.equal(first.trashGeneration, 1);
  assert.equal(second.trashGeneration, 2);
  assert.equal(first.deletedAt, second.deletedAt);
  assert.equal(first.version, second.version);
  await assert.rejects(restoreDocument(d1, VIEWER, id, first.version, first.trashGeneration), { status: 409 });
  assert.deepEqual(await trashPage(d1, bucket), [second]);
  assert.deepEqual([...r2.objects.values()], ['<p>same revision</p>']);
  const restored = await restoreDocument(d1, VIEWER, id, second.version, second.trashGeneration);
  assert.equal(restored.deletedAt, null);
});

test('a retried idempotent registration after trashing creates a new document', async (t) => {
  const { db, d1, bucket } = createStorage(t);
  const payload = { project: 'Alpha', title: 'Same', html: '<html><body>x</body></html>' };
  const first = await createDocument(d1, bucket, VIEWER, payload, 'retry-key');
  await trashDocument(d1, VIEWER, first.id);
  assert.equal(db.count('ingest_idempotency'), 0);

  const second = await createDocument(d1, bucket, VIEWER, payload, 'retry-key');
  assert.equal(second.created, true);
  assert.notEqual(second.id, first.id);
});

test('purgeExpiredTrash permanently removes only documents trashed more than 30 days ago', async (t) => {
  const { db, r2, d1, bucket } = createStorage(t);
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

test('a failed R2 delete during purge is queued and swept later', async (t) => {
  const { db, r2, d1, bucket } = createStorage(t);
  const created = await createDocument(d1, bucket, VIEWER, {
    project: 'Alpha', title: 'R', html: '<html><body>r</body></html>',
  });
  await trashDocument(d1, VIEWER, created.id);
  db.sql.prepare("UPDATE documents SET deleted_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(created.id);

  r2.failNextDelete = true;
  assert.deepEqual(await purgeExpiredTrash(d1, bucket), { purged: 1 });
  assert.equal(db.doc(created.id), undefined);
  assert.equal(db.count('r2_cleanup_queue'), 1);
  assert.equal(r2.objects.size, 1);

  assert.deepEqual(await purgeExpiredTrash(d1, bucket), { purged: 0 });
  assert.equal(db.count('r2_cleanup_queue'), 0);
  assert.equal(r2.objects.size, 0);
});

test('the R2 cleanup sweep never deletes an object a document still references', async (t) => {
  const { db, r2, d1, bucket } = createStorage(t);
  const created = await createDocument(d1, bucket, VIEWER, { project: 'Alpha', title: 'Live', html: '<p>live</p>' });
  const liveKey = String(db.doc(created.id)?.r2_key);
  db.sql.prepare("INSERT INTO r2_cleanup_queue (r2_key, created_at) VALUES (?, '2000-01-01T00:00:00.000Z')").run(liveKey);

  await purgeExpiredTrash(d1, bucket);
  assert.equal(r2.objects.has(liveKey), true);
  assert.equal((await getDocumentWithContent(d1, bucket, VIEWER, created.id)).html, '<p>live</p>');
});

test('purging a full batch of expired trash stays within a few D1 and R2 calls', async (t) => {
  const { db, r2, d1, bucket } = createStorage(t);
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

test('manual purge cannot remove a new trash entry made in the same millisecond', async (t) => {
  const { db, d1, bucket, r2 } = createStorage(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const { id, title, version } = await createDocument(d1, bucket, VIEWER, {
    project: 'P', title: 'Report', html: '<p>same revision</p>',
  });
  const first = await trashDocument(d1, VIEWER, id);
  assert.ok(first.deletedAt);
  db.beforeNextBatch = async () => {
    await restoreDocument(d1, VIEWER, id, version, first.trashGeneration);
    const second = await trashDocument(d1, VIEWER, id);
    assert.equal(first.deletedAt, second.deletedAt);
  };
  await assert.rejects(
    deleteDocumentWithTitleCheck(d1, bucket, id, title, version, first.trashGeneration),
    (err) => err instanceof HttpError && err.status === 409,
  );
  assert.equal(db.count('documents'), 1);
  assert.equal(r2.objects.size, 1);
});
