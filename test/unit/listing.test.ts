import assert from 'node:assert/strict';
import test from 'node:test';
import { LOCAL_OWNER_COOKIE } from '../../src/shared/auth.js';
import { createDocument, listDocuments, patchDocumentState, trashDocument } from '../../src/shared/db.js';
import { OWNER_API_HEADER, OWNER_API_HEADER_VALUE } from '../../src/shared/security.js';
import type { BaseWorkerEnv } from '../../src/shared/worker-env.js';
import adminWorker from '../../src/workers/admin/index.js';
import { MemoryR2, SqliteD1 } from './helpers.js';

function fixture() {
  const db = new SqliteD1();
  const env: BaseWorkerEnv = {
    DB: db as unknown as D1Database,
    DOCUMENTS_BUCKET: new MemoryR2() as unknown as R2Bucket,
    AUTH_MODE: 'local-dev',
    OWNER_EMAIL: 'owner@example.com',
    ADMIN_ORIGIN: 'http://admin.localhost:8787',
    VIEWER_ORIGIN: 'http://viewer.localhost:8788',
    LOCAL_DEV_OWNER_TOKEN: 'test-owner',
  };
  const create = (title: string) => createDocument(env.DB, env.DOCUMENTS_BUCKET, env.VIEWER_ORIGIN, {
    title, project: 'Ｐｒｏｊｅｃｔ', tags: ['資料'], html: '<p>本文 MixedCase あり</p>',
  });
  return { db, env, create };
}

test('recent documents use one ordered index scan and still support project and mixed keyword filters', async () => {
  const { db, env, create } = fixture();
  const older = await create('初版');
  const newer = await create('改訂');
  const trashed = await create('削除済み');
  await trashDocument(env.DB, env.VIEWER_ORIGIN, trashed.id);
  db.sql.prepare('UPDATE documents SET updated_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', older.id);

  const prepare = db.prepare.bind(db);
  let sql = '';
  db.prepare = (query) => {
    sql = query;
    return prepare(query);
  };
  db.calls = 0;
  const recent = await listDocuments(env.DB, env.VIEWER_ORIGIN, { includeProjects: false, limit: 1 });
  assert.equal(db.calls, 1);
  assert.deepEqual(recent.projects, []);
  assert.deepEqual(recent.documents.map((doc) => doc.id), [newer.id]);
  const plan = db.sql.prepare('EXPLAIN QUERY PLAN ' + sql).all(1).map((row) => row.detail).join('\n');
  assert.match(plan, /idx_documents_listing/);
  assert.doesNotMatch(plan, /TEMP B-TREE/);

  const filters = { query: 'project 本文 ＭＩＸＥＤ 資料 本文', projectName: 'Project', tags: ['資料'] };
  const full = await listDocuments(env.DB, env.VIEWER_ORIGIN, filters);
  const compact = await listDocuments(env.DB, env.VIEWER_ORIGIN, { ...filters, includeProjects: false });
  assert.deepEqual(compact.documents, full.documents);
  assert.deepEqual(compact.documents.map((doc) => doc.id), [newer.id, older.id]);
  assert.equal(compact.documents[0].snippet, '本文 MixedCase あり');
  assert.equal(full.projects[0].documentCount, 2);
  assert.deepEqual(compact.projects, []);
});

test('an unchanged console list revalidates only for the owner and search omits trash', async () => {
  const { db, env, create } = fixture();
  const live = await create('現行');
  const deleted = await create('廃止');
  await trashDocument(env.DB, env.VIEWER_ORIGIN, deleted.id);
  const list = (query: string, etag = '', authenticated = true) => adminWorker.fetch(
    new Request(`${env.ADMIN_ORIGIN}/api/owner/documents?view=console&q=${encodeURIComponent(query)}`, {
      headers: {
        [OWNER_API_HEADER]: OWNER_API_HEADER_VALUE,
        'sec-fetch-site': 'same-origin',
        cookie: authenticated ? `${LOCAL_OWNER_COOKIE}=${env.LOCAL_DEV_OWNER_TOKEN}` : '',
        'If-None-Match': etag,
      },
    }),
    env,
  );
  const initial = await list('');
  const etag = initial.headers.get('ETag');
  assert.ok(etag);
  assert.match(await initial.text(), /廃止/);
  const same = await list('', etag);
  assert.equal(same.status, 304);
  assert.equal(same.headers.get('ETag'), etag);
  assert.match(same.headers.get('Cache-Control') ?? '', /no-store/);
  assert.equal(await same.text(), '');
  assert.equal((await list('', etag, false)).status, 401);

  await patchDocumentState(env.DB, env.VIEWER_ORIGIN, live.id, { isFavorite: true });
  const changed = await list('', etag);
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.get('ETag'), etag);
  assert.match(await changed.text(), /"isFavorite":true/);

  db.calls = 0;
  const search = await list('本文', etag);
  assert.equal(search.status, 200);
  assert.doesNotMatch(await search.text(), /廃止/);
  assert.equal(db.calls, 3, 'only backfill check, projects and matching documents');
});
