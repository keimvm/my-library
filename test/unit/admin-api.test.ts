import assert from 'node:assert/strict';
import test from 'node:test';
import adminWorker from '../../src/workers/admin/index.js';
import { LOCAL_OWNER_COOKIE } from '../../src/shared/auth.js';
import { MAX_ADMIN_JSON_BODY_BYTES } from '../../src/shared/db.js';
import { ADMIN_CSP, OWNER_API_HEADER, OWNER_API_HEADER_VALUE } from '../../src/shared/security.js';
import type { BaseWorkerEnv } from '../../src/shared/worker-env.js';
import type { DocumentSummary } from '../../src/shared/types.js';
import { createLocalWorker, localOwner } from './local-worker.js';

const { ADMIN_ORIGIN, LOCAL_DEV_OWNER_TOKEN: TOKEN } = localOwner;

function ownerRequest(
  method: string,
  path: string,
  body: string | Record<string, unknown>,
  extraHeaders: Record<string, string> = {},
): Request {
  return new Request(`${ADMIN_ORIGIN}${path}`, {
    method,
    body: typeof body === 'string' ? body : JSON.stringify(body),
    headers: {
      cookie: `${LOCAL_OWNER_COOKIE}=${TOKEN}`,
      origin: ADMIN_ORIGIN,
      'sec-fetch-site': 'same-origin',
      'content-type': 'application/json',
      [OWNER_API_HEADER]: OWNER_API_HEADER_VALUE,
      ...extraHeaders,
    },
  });
}

test('only an opted-in console requests the site script asynchronously under the same CSP', async (t) => {
  const { env } = createLocalWorker(t);
  const get = (path: string, flag?: string) => adminWorker.fetch(new Request(ADMIN_ORIGIN + path, {
    headers: { cookie: `${LOCAL_OWNER_COOKIE}=${TOKEN}` },
  }), { ...env, SITE_NAVIGATION: flag });
  const script = '<script id="site-navigation" async blocking="render" src="/_rail/site.js"></script>';
  const standalone = await get('/');
  assert.equal(standalone.status, 200);
  const standaloneHtml = await standalone.text();
  assert.doesNotMatch(standaloneHtml, /_rail\/|{{LIBRARY_THEME|<!-- SITE_NAVIGATION -->/);
  assert.deepEqual(standaloneHtml.match(/<meta name="theme-color"[^>]+>/g), ['<meta name="theme-color" content="#ffffff">']);
  assert.doesNotMatch(await (await get('/', 'true')).text(), /_rail\//);
  const connected = await get('/?theme=dark', '1');
  assert.equal(connected.status, 200);
  assert.equal(standalone.headers.get('Content-Security-Policy'), ADMIN_CSP);
  assert.equal(connected.headers.get('Content-Security-Policy'), ADMIN_CSP);
  const html = await connected.text();
  assert.match(html, /<html [^>]*data-site-shell="1"[^>]*data-library-theme="dark"/);
  assert.deepEqual(html.match(/<meta name="theme-color"[^>]+>/g), ['<meta name="theme-color" content="#111111">']);
  assert.equal(html.split(script).length, 2);
  for (const asset of ['/theme-toggle.js', '/console.js', '/app.webmanifest']) {
    if (asset.endsWith('.js')) assert.ok(html.indexOf(script) < html.indexOf(`src="${asset}"`));
    const response = await get(asset, '1');
    assert.equal(response.status, 200);
    assert.doesNotMatch(await response.text(), /_rail\//);
  }

  const upload = await adminWorker.fetch(ownerRequest('POST', '/api/owner/documents', {
    title: '配色', project: '表示確認', html: '<p>本文</p>',
  }), env);
  const { document } = await upload.json() as { document: DocumentSummary };
  const path = `/d/${document.id}?theme=dark`;
  const embedded = await get(path + '&embed=1', '1');
  const viewer = await get(path, '1');
  assert.equal(embedded.headers.get('Set-Cookie'), null);
  assert.match(viewer.headers.get('Set-Cookie') ?? '', /ml_theme=dark/);
  for (const response of [embedded, viewer]) {
    assert.equal(response.status, 200);
    assert.doesNotMatch(await response.text(), /_rail\/|data-site-shell|data-site-switch/);
  }
});

test('owner API rejects bodies with wrong types or shapes as 400 instead of acting on them', async () => {
  // Malformed bodies must be rejected before either storage binding is touched.
  const env: BaseWorkerEnv = { ...localOwner, DB: {} as D1Database, DOCUMENTS_BUCKET: {} as R2Bucket };
  const cases: Array<[string, string, string]> = [
    ['PATCH', '/api/owner/documents/abcdef123456/state', '{"isFavorite":"false"}'],
    ['PATCH', '/api/owner/documents/abcdef123456/state', '{"isRead":"false"}'],
    ['PATCH', '/api/owner/documents/abcdef123456/state', 'null'],
    ['PATCH', '/api/owner/documents/abcdef123456/state', '[true]'],
    ['PATCH', '/api/owner/documents/abcdef123456/state', '{"isRead":true}'],
    ['PATCH', '/api/owner/documents/abcdef123456/state', '{"isRead":true,"readUpdatedAt":"yesterday"}'],
    ['POST', '/api/owner/documents/abcdef123456/move', '{"projectName":123}'],
    ['POST', '/api/owner/documents/abcdef123456/move', 'null'],
    ['DELETE', '/api/owner/documents/abcdef123456', 'null'],
    ['DELETE', '/api/owner/documents/abcdef123456', '{"confirmTitle":"x","expectedVersion":"1"}'],
    ['POST', '/api/owner/documents/abcdef123456/trash', '{"expectedVersion":"1"}'],
    ['POST', '/api/owner/documents/abcdef123456/trash', 'null'],
    ['POST', '/api/owner/documents/abcdef123456/restore', 'null'],
    ['PATCH', '/api/owner/documents/abcdef123456/state', '{not json'],
    ['POST', '/api/owner/documents', '{"title":123,"project":"P","html":"<p>x</p>"}'],
    ['POST', '/api/owner/documents', '{"title":"T","project":"P","html":"<p>x</p>","tags":["ok",1]}'],
    ['POST', '/api/owner/documents', '{"title":"T","project":"P","html":"<p>x</p>","idempotencyKey":1}'],
    ['PUT', '/api/owner/documents/abcdef123456/content', '{"html":123}'],
    ['PUT', '/api/owner/documents/abcdef123456/content', '{"html":"<p>x</p>","expectedVersion":"1"}'],
    ['PUT', '/api/owner/documents/abcdef123456/content', '{"html":"<p>x</p>","expectedVersion":0}'],
  ];
  for (const [method, path, body] of cases) {
    const response = await adminWorker.fetch(ownerRequest(method, path, body), env);
    assert.equal(response.status, 400, `${method} ${path} ${body}`);
  }

  // Oversized Content-Length is rejected before reading the body.
  const tooBig = await adminWorker.fetch(
    ownerRequest('POST', '/api/owner/documents', '{}', {
      'content-length': String(MAX_ADMIN_JSON_BODY_BYTES + 1),
    }),
    env,
  );
  assert.equal(tooBig.status, 413);
});

test('owner API supports uploading a new HTML document and replacing its content with optimistic locking', async (t) => {
  const { r2, env } = createLocalWorker(t);

  // 1. Create document via POST /api/owner/documents
  const createRes = await adminWorker.fetch(
    ownerRequest('POST', '/api/owner/documents', {
      title: 'アップロード資料',
      project: 'ローカル登録',
      html: '<!doctype html><html lang="ja"><body><h1>初版</h1><p>本文1</p></body></html>',
      summary: '管理画面から登録',
      tags: ['Upload', 'HTML'],
    }),
    env,
  );
  assert.equal(createRes.status, 201);
  const createdBody = (await createRes.json()) as { document: DocumentSummary };
  const docId = String(createdBody.document.id);
  assert.equal(createdBody.document.title, 'アップロード資料');
  assert.equal(createdBody.document.projectName, 'ローカル登録');
  assert.equal(createdBody.document.source, 'console');
  assert.equal(createdBody.document.version, 1);
  assert.equal(createdBody.document.isUnread, true);
  assert.deepEqual(createdBody.document.tags, ['Upload', 'HTML']);
  assert.equal(r2.objects.size, 1);

  // Mark favorite and read to verify content replacement preserves favorite and resets unread.
  const mark = await adminWorker.fetch(ownerRequest('PATCH', `/api/owner/documents/${docId}/state`, {
    isFavorite: true, isRead: true, readUpdatedAt: createdBody.document.updatedAt,
  }), env);
  assert.equal(mark.status, 200);
  assert.equal((await mark.json() as { document: DocumentSummary }).document.isRead, true);

  // 2. Replace with stale expectedVersion -> 409 conflict
  const staleRes = await adminWorker.fetch(
    ownerRequest('PUT', `/api/owner/documents/${docId}/content`, {
      html: '<!doctype html><html><body><h1>競合版</h1></body></html>',
      expectedVersion: 99,
    }),
    env,
  );
  assert.equal(staleRes.status, 409);

  // 3. Replace with matching expectedVersion -> 200, v2, preserves URL/favorite, resets unread
  const replaceRes = await adminWorker.fetch(
    ownerRequest('PUT', `/api/owner/documents/${docId}/content`, {
      html: '<!doctype html><html lang="ja"><body><h1>第2版</h1><p>差し替え本文</p></body></html>',
      expectedVersion: 1,
      title: 'アップロード資料（改訂）',
    }),
    env,
  );
  assert.equal(replaceRes.status, 200);
  const replacedBody = (await replaceRes.json()) as { document: DocumentSummary };
  assert.equal(replacedBody.document.id, docId);
  assert.equal(replacedBody.document.viewerUrl, createdBody.document.viewerUrl);
  assert.equal(replacedBody.document.version, 2);
  assert.equal(replacedBody.document.title, 'アップロード資料（改訂）');
  assert.equal(replacedBody.document.summary, '管理画面から登録');
  assert.deepEqual(replacedBody.document.tags, ['Upload', 'HTML']);
  assert.equal(replacedBody.document.isFavorite, true);
  assert.equal('isPinned' in replacedBody.document, false);
  assert.equal(replacedBody.document.isUnread, true);
  assert.equal(r2.objects.size, 1);
});

test('owner API upload retries with the same idempotency key return the first registration', async (t) => {
  const { db, r2, env } = createLocalWorker(t);
  const upload = (title: string) => adminWorker.fetch(
    ownerRequest('POST', '/api/owner/documents', {
      idempotencyKey: 'console:retry-1', title, project: 'P', html: '<p>本文</p>',
    }),
    env,
  );

  const first = await upload('資料');
  assert.equal(first.status, 201);
  const retried = await upload('資料');
  assert.equal(retried.status, 200);
  const [a, b] = await Promise.all([first.json(), retried.json()]) as { document: { id: string } }[];
  assert.equal(b.document.id, a.document.id);
  assert.equal(db.count('documents'), 1);
  assert.equal(r2.objects.size, 1);
  assert.equal((await upload('別の資料')).status, 409);
  assert.equal(db.count('documents'), 1);
});

test('owner API returns 201 if the document is trashed after the registration commits', async (t) => {
  const { db, r2, env } = createLocalWorker(t);
  const batch = db.batch.bind(db);
  db.batch = async (statements) => {
    db.batch = batch;
    const results = await batch(statements);
    const row = db.sql.prepare('SELECT id FROM documents').get();
    assert.ok(row && typeof row.id === 'string');
    const trashed = await adminWorker.fetch(
      ownerRequest('POST', `/api/owner/documents/${row.id}/trash`, { expectedVersion: 1 }),
      env,
    );
    assert.equal(trashed.status, 200);
    return results;
  };

  const html = '<p>登録直後の資料</p>';
  const response = await adminWorker.fetch(
    ownerRequest('POST', '/api/owner/documents', { title: '資料', project: 'P', html }),
    env,
  );
  assert.equal(response.status, 201);
  const { document } = await response.json() as { document: DocumentSummary };
  assert.equal(document.title, '資料');
  assert.equal(document.version, 1);
  assert.equal(document.sizeBytes, Buffer.byteLength(html));
  assert.equal(document.deletedAt, null);
  assert.equal(document.isUnread, true);
  assert.equal(Object.hasOwn(document, 'created'), false);
  assert.ok(db.doc(String(document.id))?.deleted_at);
  assert.equal(r2.objects.size, 1);
});

test('owner API moves documents to the trash, lists and restores them, and purges only trashed ones', async (t) => {
  const { db, r2, env } = createLocalWorker(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const call = async (method: string, path: string, body: Record<string, unknown>) => {
    const response = await adminWorker.fetch(ownerRequest(method, path, body), env);
    return { status: response.status, body: (await response.json()) as { document: DocumentSummary } };
  };
  const list = () =>
    adminWorker
      .fetch(
        new Request(`${ADMIN_ORIGIN}/api/owner/documents`, {
          headers: {
            cookie: `${LOCAL_OWNER_COOKIE}=${TOKEN}`,
            'sec-fetch-site': 'same-origin',
            [OWNER_API_HEADER]: OWNER_API_HEADER_VALUE,
          },
        }),
        env,
      )
      .then((response) => response.json() as Promise<{ documents: DocumentSummary[]; trash: DocumentSummary[] }>);

  const created = await call(
    'POST',
    '/api/owner/documents',
    { title: '捨てる資料', project: 'P', html: '<html><body>x</body></html>' },
  );
  const docId = String(created.body.document.id);
  const restore = (entry: DocumentSummary) => call('POST', `/api/owner/documents/${docId}/restore`, {
    expectedVersion: entry.version, expectedTrashGeneration: entry.trashGeneration,
  });
  const purge = (expectedVersion?: number, expectedTrashGeneration?: number) =>
    call('DELETE', `/api/owner/documents/${docId}`, { confirmTitle: '捨てる資料', expectedVersion, expectedTrashGeneration });

  // A live document can't be purged directly.
  assert.equal((await purge(1, 0)).status, 409);

  assert.equal((await call('POST', `/api/owner/documents/${docId}/trash`, { expectedVersion: 2 })).status, 409);
  const trashed = await call('POST', `/api/owner/documents/${docId}/trash`, { expectedVersion: 1 });
  assert.equal(trashed.status, 200);
  assert.ok(trashed.body.document.deletedAt);
  assert.ok(trashed.body.document.purgeAt);

  let listing = await list();
  assert.deepEqual(listing.documents, []);
  assert.deepEqual(listing.trash.map((doc) => doc.id), [docId]);

  const restored = await restore(trashed.body.document);
  assert.equal(restored.status, 200);
  assert.equal(restored.body.document.deletedAt, null);
  listing = await list();
  assert.deepEqual(listing.documents.map((doc) => doc.id), [docId]);
  assert.deepEqual(listing.trash, []);

  // An old confirmation is stale after a restore and a second trash, even with the same version.
  t.mock.timers.tick(1000);
  const again = await call('POST', `/api/owner/documents/${docId}/trash`, {});
  const { deletedAt, trashGeneration } = again.body.document;
  assert.ok(deletedAt);
  assert.notEqual(deletedAt, trashed.body.document.deletedAt);
  assert.equal((await purge(1, trashed.body.document.trashGeneration)).status, 409);
  assert.equal((await purge(1)).status, 400);
  assert.equal((await purge(1, -1)).status, 400);
  assert.equal((await purge(undefined, trashGeneration)).status, 400);
  assert.equal((await purge(0, trashGeneration)).status, 400);
  assert.equal((await purge(2, trashGeneration)).status, 409);
  assert.ok(db.doc(docId)?.deleted_at);
  assert.equal(r2.objects.size, 1);
  assert.equal((await purge(1, trashGeneration)).status, 200);
  listing = await list();
  assert.deepEqual(listing.documents, []);
  assert.deepEqual(listing.trash, []);
  assert.equal(r2.objects.size, 0);
  assert.equal((await restore(again.body.document)).status, 404);
});

test('owner restore requires the displayed version and trash generation, including legacy generation zero', async (t) => {
  const { db, env } = createLocalWorker(t);
  const created = await adminWorker.fetch(
    ownerRequest('POST', '/api/owner/documents', { title: '旧資料', project: 'P', html: '<p>本文</p>' }), env,
  );
  const { document: { id } } = await created.json() as { document: DocumentSummary };
  // An entry trashed before migration 0008 still has generation zero.
  const deletedAt = new Date().toISOString();
  db.sql.prepare('UPDATE documents SET deleted_at = ? WHERE id = ?').run(deletedAt, id);
  const restore = (body: Record<string, unknown>) =>
    adminWorker.fetch(ownerRequest('POST', `/api/owner/documents/${id}/restore`, body), env);
  for (const body of [
    {}, { expectedVersion: 1 }, { expectedTrashGeneration: 0 },
    { expectedVersion: '1', expectedTrashGeneration: 0 },
    ...[-1, 0.5, '0', null, Number.MAX_SAFE_INTEGER + 1].map(expectedTrashGeneration => ({ expectedVersion: 1, expectedTrashGeneration })),
  ]) {
    assert.equal((await restore(body)).status, 400);
  }
  assert.equal((await restore({ expectedVersion: 2, expectedTrashGeneration: 0 })).status, 409);
  assert.equal((await restore({ expectedVersion: 1, expectedTrashGeneration: 1 })).status, 409);
  assert.equal(db.doc(id)?.deleted_at, deletedAt);
  assert.equal((await restore({ expectedVersion: 1, expectedTrashGeneration: 0 })).status, 200);
  assert.equal(db.doc(id)?.deleted_at, null);
});

test('scheduled handler purges expired trash', async (t) => {
  const { db, r2, env } = createLocalWorker(t);
  const created = await adminWorker.fetch(
    ownerRequest('POST', '/api/owner/documents', { title: 'T', project: 'P', html: '<p>x</p>' }),
    env,
  );
  const docId = String(((await created.json()) as { document: { id: string } }).document.id);
  await adminWorker.fetch(ownerRequest('POST', `/api/owner/documents/${docId}/trash`, {}), env);
  db.sql.prepare("UPDATE documents SET deleted_at = '2000-01-01T00:00:00.000Z' WHERE id = ?").run(docId);

  const pending: Promise<unknown>[] = [];
  await adminWorker.scheduled(
    {} as ScheduledController,
    env,
    { waitUntil: (promise: Promise<unknown>) => pending.push(promise) } as unknown as ExecutionContext,
  );
  await Promise.all(pending);
  assert.equal(db.sql.prepare('SELECT id FROM documents WHERE id = ?').get(docId), undefined);
  assert.equal(r2.objects.size, 0);
});
