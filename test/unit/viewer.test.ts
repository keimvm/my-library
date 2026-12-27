import assert from 'node:assert/strict';
import test from 'node:test';
import adminWorker from '../../src/workers/admin/index.js';
import viewerWorker from '../../src/workers/viewer/index.js';
import { LOCAL_OWNER_COOKIE } from '../../src/shared/auth.js';
import { createDocument, updateDocument } from '../../src/shared/db.js';
import { samplePdf } from '../pdf.js';
import { createLocalWorker } from './local-worker.js';

test('HEAD on a document answers from object metadata without reading or rendering the body', async (t) => {
  const { env, r2 } = createLocalWorker(t);
  const { VIEWER_ORIGIN, LOCAL_DEV_OWNER_TOKEN: token } = env;
  const doc = await createDocument(env.DB, env.DOCUMENTS_BUCKET, VIEWER_ORIGIN, {
    project: 'P', title: 'T', html: '<p>body</p>',
  });
  const request = (method: string, pathName: string) =>
    new Request(`${VIEWER_ORIGIN}${pathName}`, { method, headers: { cookie: `${LOCAL_OWNER_COOKIE}=${token}` } });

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

test('a single PDF byte range reads just the selected bytes from R2', async t => {
  const { env, r2 } = createLocalWorker(t);
  const pdf = samplePdf();
  const { viewerUrl } = await createDocument(env.DB, env.DOCUMENTS_BUCKET, env.VIEWER_ORIGIN, {
    project: 'P', title: 'T', pdf,
  });
  const cookie = `${LOCAL_OWNER_COOKIE}=${env.LOCAL_DEV_OWNER_TOKEN}`;
  const fetchPdf = (range: string, method = 'GET') =>
    viewerWorker.fetch(new Request(viewerUrl, { method, headers: { cookie, range } }), env);
  const get = t.mock.method(r2, 'get');
  const size = pdf.length;
  for (const [value, offset, length] of [
    ['bytes=0-0', 0, 1],
    ['bytes=8-17', 8, 10],
    [`bytes=${size - 12}-`, size - 12, 12],
    ['bytes=-17', size - 17, 17],
    [`bytes=${size - 1}-${size + 1}`, size - 1, 1],
    ['Bytes=-99999999999999999999', 0, size],
  ] as const) {
    const previousReads = get.mock.callCount();
    const response = await fetchPdf(value);
    assert.equal(response.status, 206, value);
    assert.equal(get.mock.callCount(), previousReads + 1);
    assert.deepEqual(get.mock.calls.at(-1)?.arguments[1], { range: { offset, length } });
    assert.equal(response.headers.get('Accept-Ranges'), 'bytes');
    assert.equal(response.headers.get('Content-Range'), `bytes ${offset}-${offset + length - 1}/${size}`);
    assert.equal(response.headers.get('Content-Length'), String(length));
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), pdf.subarray(offset, offset + length));
  }

  r2.getCount = 0;
  for (const range of [`bytes=${size}-`, 'bytes=99999999999999999999-', 'bytes=-0', 'bytes=4-3']) {
    const rejected = await fetchPdf(range);
    assert.equal(rejected.status, 416, range);
    assert.equal(rejected.headers.get('Content-Range'), `bytes */${size}`);
    assert.equal(await rejected.text(), '');
  }
  const head = await fetchPdf('bytes=8-17', 'HEAD');
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('Content-Length'), String(size));
  assert.equal(head.headers.get('Accept-Ranges'), 'bytes');
  assert.equal(head.headers.get('Content-Range'), null);
  assert.equal(await head.text(), '');
  assert.equal(r2.getCount, 0);

  for (const range of ['bytes=0-2,4-6', 'bytes=-', 'items=1-2']) {
    const response = await fetchPdf(range);
    assert.equal(response.status, 200, range);
    assert.equal(response.headers.get('Content-Range'), null);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), pdf);
  }
  r2.objects.clear();
  assert.equal((await fetchPdf('bytes=0-1')).status, 404);
  assert.equal((await fetchPdf(`bytes=${size}-`)).status, 404);
});

test('HTML shells and original HTML downloads ignore byte ranges', async t => {
  const { env } = createLocalWorker(t);
  const html = '<p>本文</p>';
  const { viewerUrl } = await createDocument(env.DB, env.DOCUMENTS_BUCKET, env.VIEWER_ORIGIN, {
    project: 'P', title: 'T', html,
  });
  const headers = { cookie: `${LOCAL_OWNER_COOKIE}=${env.LOCAL_DEV_OWNER_TOKEN}`, range: 'bytes=0-0' };
  for (const suffix of ['', '/download']) {
    const response = await viewerWorker.fetch(new Request(viewerUrl + suffix, { headers }), env);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Accept-Ranges'), null);
    assert.equal(response.headers.get('Content-Range'), null);
    if (suffix) assert.equal(await response.text(), html);
    else assert.match(await response.text(), /本文/);
  }
});

test('replacing a PDF during a range read recalculates the suffix and invalidates If-Range', async t => {
  const { env, r2 } = createLocalWorker(t);
  const { DB, DOCUMENTS_BUCKET, VIEWER_ORIGIN } = env;
  const { id, viewerUrl } = await createDocument(DB, DOCUMENTS_BUCKET, VIEWER_ORIGIN, {
    project: 'P', title: 'T', pdf: samplePdf(1),
  });
  const fetchSuffix = (extra: Record<string, string> = {}) => viewerWorker.fetch(new Request(viewerUrl, {
    headers: { cookie: `${LOCAL_OWNER_COOKIE}=${env.LOCAL_DEV_OWNER_TOKEN}`, range: 'bytes=-16', ...extra },
  }), env);
  const first = await fetchSuffix();
  const etag = first.headers.get('ETag');
  assert.ok(etag);
  assert.equal((await fetchSuffix({ 'If-Range': etag })).status, 206);
  const updated = samplePdf(100);
  const get = r2.get.bind(r2);
  r2.get = async (key, options) => {
    r2.get = get;
    await updateDocument(DB, DOCUMENTS_BUCKET, VIEWER_ORIGIN, id, { pdf: updated, expectedVersion: 1 });
    return get(key, options);
  };
  const latest = await fetchSuffix();
  assert.equal(latest.status, 206);
  assert.equal(latest.headers.get('Content-Range'), `bytes ${updated.length - 16}-${updated.length - 1}/${updated.length}`);
  assert.deepEqual(Buffer.from(await latest.arrayBuffer()), updated.subarray(-16));
  const stale = await fetchSuffix({ 'If-Range': etag });
  assert.equal(stale.status, 200);
  assert.notEqual(stale.headers.get('ETag'), etag);
  assert.deepEqual(Buffer.from(await stale.arrayBuffer()), updated);
});

test('the embedded shell names the version and paper on screen and leaves the controls to the console', async t => {
  const { env } = createLocalWorker(t);
  const doc = await createDocument(env.DB, env.DOCUMENTS_BUCKET, env.VIEWER_ORIGIN, {
    project: 'P', title: '<b>"T"</b>', html: '<style>body{background:#fff9ec}</style><p>本文</p>',
  });
  const headers = { cookie: `${LOCAL_OWNER_COOKIE}=${env.LOCAL_DEV_OWNER_TOKEN}` };
  const open = (pathName: string) => adminWorker.fetch(new Request(`${env.ADMIN_ORIGIN}${pathName}`, { headers }), env);
  const embedded = await (await open(`/d/${doc.id}?embed=1`)).text();
  assert.ok(embedded.includes(`<html lang="ja" data-updated-at="${doc.updatedAt}" data-paper="#fff9ec">`));
  assert.ok(embedded.includes('<title>&lt;b&gt;"T"&lt;/b&gt;｜My Library</title>'));
  assert.doesNotMatch(embedded, /viewer-controls|read-form|id="ask-ai"|id="theme-toggle"/);
  assert.match(await (await open(`/d/${doc.id}`)).text(), /class="viewer-controls"/);

  // A PDF has no shell. It opens in the browser's own viewer and is never framed.
  const pdf = await createDocument(env.DB, env.DOCUMENTS_BUCKET, env.VIEWER_ORIGIN, { project: 'P', title: 'T', pdf: samplePdf() });
  const framed = await open(`/d/${pdf.id}?embed=1`);
  assert.equal(framed.headers.get('X-Frame-Options'), 'DENY');
  assert.equal(framed.headers.get('Content-Type'), 'application/pdf');
});
