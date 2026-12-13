import assert from 'node:assert/strict';
import test from 'node:test';
import viewerWorker from '../../src/workers/viewer/index.js';
import { LOCAL_OWNER_COOKIE } from '../../src/shared/auth.js';
import { createDocument } from '../../src/shared/db.js';
import type { BaseWorkerEnv } from '../../src/shared/worker-env.js';
import { MemoryR2, SqliteD1 } from './helpers.js';

const VIEWER_ORIGIN = 'http://viewer.localhost:8788';
const TOKEN = 'local-dev-owner-session-token';

test('HEAD on a document answers from object metadata without reading or rendering the body', async () => {
  const db = new SqliteD1();
  const r2 = new MemoryR2();
  const env: BaseWorkerEnv = {
    DB: db as unknown as D1Database,
    DOCUMENTS_BUCKET: r2 as unknown as R2Bucket,
    AUTH_MODE: 'local-dev',
    OWNER_EMAIL: 'owner@example.com',
    ADMIN_ORIGIN: 'http://admin.localhost:8787',
    VIEWER_ORIGIN,
    LOCAL_DEV_OWNER_TOKEN: TOKEN,
  };
  const doc = await createDocument(env.DB, env.DOCUMENTS_BUCKET, VIEWER_ORIGIN, {
    project: 'P', title: 'T', html: '<p>body</p>',
  });
  const request = (method: string, pathName: string) =>
    new Request(`${VIEWER_ORIGIN}${pathName}`, { method, headers: { cookie: `${LOCAL_OWNER_COOKIE}=${TOKEN}` } });

  const get = await viewerWorker.fetch(request('GET', `/d/${doc.id}?theme=dark`), env);
  assert.equal(get.status, 200);
  await get.text();

  r2.getCount = 0;
  const head = await viewerWorker.fetch(request('HEAD', `/d/${doc.id}?theme=dark`), env);
  assert.equal(head.status, 200);
  assert.equal(await head.text(), '');
  assert.equal(r2.getCount, 0, 'HEAD must not read the document body');
  for (const name of ['content-type', 'content-security-policy', 'set-cookie', 'x-dns-prefetch-control']) {
    assert.equal(head.headers.get(name), get.headers.get(name), name);
  }

  r2.objects.clear();
  assert.equal((await viewerWorker.fetch(request('HEAD', `/d/${doc.id}`), env)).status, 404);
});
