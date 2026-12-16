import assert from 'node:assert/strict';
import test from 'node:test';
import { createDocument, editDocument, getDocumentWithContent, HttpError, updateDocument } from '../../src/shared/db.js';
import { createStorage } from './helpers.js';

const VIEWER = 'https://viewer.example';
const input = {
  project: '  開発  記録 ', title: ' 月次\n  報告 ', html: '<p>初版</p>',
  summary: ' A\r\nB ', tags: ['  Ａ ', 'a', '', ' 進捗   報告 '],
};

test('a retry with equivalent metadata reuses the original document and spelling', async (t) => {
  const { db, d1, bucket } = createStorage(t);
  const created = await createDocument(d1, bucket, VIEWER, input, ' retry ');
  assert.equal(created.projectName, '開発 記録');
  assert.equal(created.title, '月次 報告');
  assert.equal(created.summary, 'A\nB');
  assert.deepEqual(created.tags, ['Ａ', '進捗 報告']);
  const retry = await createDocument(d1, bucket, VIEWER, {
    ...input, project: '開発 記録', title: '月次 報告', summary: 'A\nB', tags: ['Ａ', '進捗 報告'],
  }, 'retry');
  assert.deepEqual(retry, { ...created, created: false });
  assert.equal(db.count('projects'), 1);
});

test('a partial edit keeps omitted metadata and accepts explicit empty fields', async (t) => {
  const { d1, bucket } = createStorage(t);
  const created = await createDocument(d1, bucket, VIEWER, input);
  const updated = await updateDocument(d1, bucket, VIEWER, created.id, { summary: '' });
  assert.deepEqual(updated.tags, created.tags);
  const edited = await editDocument(d1, bucket, VIEWER, created.id, {
    expectedVersion: updated.version, tags: [], edits: [{ oldStr: '初版', newStr: '改訂版' }],
  });
  const { document, html } = await getDocumentWithContent(d1, bucket, VIEWER, created.id);
  assert.equal(html, '<p>改訂版</p>');
  assert.equal(document.version, edited.version);
  assert.equal(document.title, created.title);
  assert.equal(document.projectId, created.projectId);
  assert.equal(document.summary, '');
  assert.deepEqual(document.tags, []);
});

test('invalid edits are rejected before looking up the target document', async (t) => {
  const { d1, bucket } = createStorage(t);
  await assert.rejects(
    editDocument(d1, bucket, VIEWER, 'absent', { expectedVersion: 1, edits: [{ oldStr: '', newStr: 'x' }] }),
    (error) => error instanceof HttpError && error.status === 400,
  );
});
