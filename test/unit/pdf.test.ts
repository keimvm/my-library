import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { LOCAL_OWNER_COOKIE } from '../../src/shared/auth.js';
import { createDocument, editDocument, getDocumentWithContent, listDocuments, updateDocument } from '../../src/shared/db.js';
import type { DocumentSummary } from '../../src/shared/types.js';
import admin from '../../src/workers/admin/index.js';
import { samplePdf } from '../pdf.js';
import { createLocalWorker, localOwner } from './local-worker.js';

const endpoint = localOwner.ADMIN_ORIGIN + '/api/owner/documents';
const owner = { cookie: `${LOCAL_OWNER_COOKIE}=${localOwner.LOCAL_DEV_OWNER_TOKEN}` };
const meta = { title: '調査票', project: '定例', summary: '来月の集計', tags: ['アンケート'], idempotencyKey: 'pdf-test' };

function upload(bytes: Uint8Array<ArrayBuffer>, metadata: Record<string, unknown> = meta, id?: string) {
  return new Request(id ? `${endpoint}/${id}/content` : endpoint, {
    method: id ? 'PUT' : 'POST',
    headers: {
      ...owner, 'x-my-library-client': 'console', origin: localOwner.ADMIN_ORIGIN, 'content-type': 'application/pdf',
      'x-my-library-metadata': encodeURIComponent(JSON.stringify({ sizeBytes: bytes.length, ...metadata })),
    },
    body: bytes,
  });
}

test('PDF uploads reject missing credentials, cross-site requests, wrong types and incomplete transfers before storage', async t => {
  const { db, r2, env } = createLocalWorker(t);
  const pdf = samplePdf();
  for (const [key, value, expected] of [
    ['cookie', '', 401], ['origin', 'https://other.example', 403], ['x-my-library-client', '', 403],
    ['sec-fetch-site', 'cross-site', 403], ['content-type', 'text/plain', 403],
    ['x-my-library-metadata', '%xx', 400], ['content-length', String(pdf.length + 1), 400],
  ] as const) {
    const request = upload(pdf);
    request.headers.set(key, value);
    assert.equal((await admin.fetch(request, env)).status, expected, key);
  }
  for (const request of [
    upload(Buffer.from('<p>HTML</p>')), upload(pdf.subarray(0, -7)), upload(pdf, { ...meta, html: '<p>x</p>' }),
    upload(pdf, { ...meta, tags: [1] }), upload(pdf, { ...meta, sizeBytes: pdf.length - 1 }),
    upload(pdf.subarray(0, 42), { ...meta, sizeBytes: pdf.length }),
    upload(Buffer.from('%PDF-1.7\nnot a document\nstartxref\n10\n%%EOF')),
  ]) assert.equal((await admin.fetch(request, env)).status, 400);
  assert.equal((await admin.fetch(upload(pdf, { ...meta, sizeBytes: 50 * 1024 ** 2 + 1 }), env)).status, 413);
  const state = new Request(endpoint + '/abcd1234/state', { method: 'PATCH', headers: upload(pdf).headers, body: pdf });
  assert.equal((await admin.fetch(state, env)).status, 403);
  assert.equal(db.count('documents'), 0);
  assert.equal(r2.objects.size, 0);
});

test('PDF retries reuse the original, metadata is searchable, and HTML operations never read or overwrite it', async t => {
  const { db, r2, env } = createLocalWorker(t);
  const { DB, DOCUMENTS_BUCKET: bucket, VIEWER_ORIGIN: viewer } = env;
  const pdf = samplePdf();
  const created = await admin.fetch(upload(pdf), env);
  assert.equal(created.status, 201);
  const { document: doc } = await created.json() as { document: DocumentSummary };
  assert.equal(doc.format, 'pdf');
  assert.equal(db.doc(doc.id)?.content_sha256, createHash('sha256').update(pdf).digest('hex'));
  const replay = await admin.fetch(upload(pdf), env);
  assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), { document: doc });
  assert.equal((await admin.fetch(upload(samplePdf(2)), env)).status, 409);
  assert.equal(r2.objects.size, 1);
  for (const query of ['調査票', '来月', 'アンケート', '定例 集計']) {
    assert.deepEqual((await listDocuments(DB, viewer, { bucket, query })).documents.map(d => d.id), [doc.id]);
  }
  assert.equal((await listDocuments(DB, viewer, { bucket, query: 'revision' })).documents.length, 0);
  await assert.rejects(getDocumentWithContent(DB, bucket, viewer, doc.id), { status: 400 });
  await assert.rejects(editDocument(DB, bucket, viewer, doc.id, {
    expectedVersion: 1, edits: [{ oldStr: 'revision', newStr: 'v' }],
  }), { status: 400 });
  await assert.rejects(updateDocument(DB, bucket, viewer, doc.id, { html: '<p>new</p>' }), { status: 400 });
  assert.equal(r2.getCount, 0);
  const html = await createDocument(DB, bucket, viewer, { title: 'HTML', project: meta.project, html: '<p>old</p>' });
  assert.equal((await admin.fetch(upload(pdf, { expectedVersion: 1 }, html.id), env)).status, 400);
  assert.equal((await getDocumentWithContent(DB, bucket, viewer, html.id)).html, '<p>old</p>');
});

test('failed PDF replacement leaves the original readable, including after D1 rejects the switch', async t => {
  const { db, r2, env } = createLocalWorker(t);
  const { DB, DOCUMENTS_BUCKET: bucket, VIEWER_ORIGIN: viewer } = env;
  const pdf = samplePdf();
  const doc = await createDocument(DB, bucket, viewer, { ...meta, pdf });
  const next = samplePdf(2);
  assert.equal((await admin.fetch(upload(next.subarray(0, -8), { expectedVersion: 1 }, doc.id), env)).status, 400);
  assert.equal((await admin.fetch(upload(next, { expectedVersion: 2 }, doc.id), env)).status, 409);
  db.failNextBatch = true;
  await assert.rejects(updateDocument(DB, bucket, viewer, doc.id, { pdf: next, expectedVersion: 1 }), /D1 batch failure/);
  assert.equal(r2.objects.size, 1);
  const read = await admin.fetch(new Request(`${env.ADMIN_ORIGIN}/d/${doc.id}`, { headers: owner }), env);
  assert.equal(read.status, 200);
  assert.deepEqual(Buffer.from(await read.arrayBuffer()), pdf);
  db.loseNextBatchResponse = true;
  assert.equal((await admin.fetch(upload(next, { expectedVersion: 1 }, doc.id), env)).status, 200);
  assert.equal(r2.objects.size, 1);
  assert.equal(db.doc(doc.id)?.version, 2);
});
