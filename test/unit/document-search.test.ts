import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createDocument, deleteDocumentWithTitleCheck, HttpError, listDocuments,
  restoreDocument, trashDocument, updateDocument,
} from '../../src/shared/db.js';
import { createStorage } from './helpers.js';

const VIEWER = 'https://viewer.example';

test('search joins inline text while preserving word and block boundaries', async (t) => {
  const { d1, bucket } = createStorage(t);
  const doc = await createDocument(d1, bucket, VIEWER, {
    project: '資料', title: '索引',
    html: '<p>日本<strong>経<span>済</span></strong>新聞</p><p>次の <em>段落</em></p>',
  });
  const search = async (query: string) => (await listDocuments(d1, VIEWER, { query })).documents;
  const hits = await search('日本経済新聞');
  assert.deepEqual(hits.map(item => item.id), [doc.id]);
  assert.match(hits[0].snippet ?? '', /日本経済新聞/);
  assert.deepEqual(await search('新聞次'), []);
  assert.deepEqual(await search('次の段落'), []);
});

test('full body search spans D1 rows and keeps the winning revision until permanent deletion', async (t) => {
  const { db, d1, bucket } = createStorage(t);
  const html = '<p>冒頭' + 'あ'.repeat(399_997) + '𠮷野家' + 'い'.repeat(400_000) + '巻末資料</p>';
  const { id } = await createDocument(d1, bucket, VIEWER, { project: '資料', title: '索引', html });
  const sizes = db.sql.prepare(`
    SELECT length(CAST(search_text AS BLOB)) AS bytes FROM documents
    UNION ALL SELECT length(CAST(search_text AS BLOB)) FROM document_search_chunks
  `).all();
  assert.ok(sizes.every(row => Number(row.bytes) < 2_000_000), 'each search part must fit in a D1 row');
  const search = async (query: string) => (await listDocuments(d1, VIEWER, { query, limit: 1 })).documents;
  assert.equal((await search('巻末資料'))[0]?.id, id);
  assert.match((await search('あ𠮷野家'))[0]?.snippet ?? '', /あ𠮷野家/);
  assert.match((await search('巻末資料 冒頭'))[0]?.snippet ?? '', /冒頭/);
  db.beforeNextBatch = () => updateDocument(d1, bucket, VIEWER, id, { title: '新版' });
  await assert.rejects(updateDocument(d1, bucket, VIEWER, id, { html: '<p>別の版</p>' }),
    (err) => err instanceof HttpError && err.status === 409);
  assert.equal((await search('巻末資料'))[0]?.title, '新版');
  await updateDocument(d1, bucket, VIEWER, id, { html: '<p>短文</p>' });
  assert.deepEqual(await search('巻末資料'), []);
  await updateDocument(d1, bucket, VIEWER, id, { html });
  await trashDocument(d1, VIEWER, id);
  assert.deepEqual(await search('巻末資料'), []);
  await restoreDocument(d1, VIEWER, id);
  assert.equal((await search('巻末資料'))[0]?.id, id);
  const { title, version, trashGeneration } = await trashDocument(d1, VIEWER, id);
  await deleteDocumentWithTitleCheck(d1, bucket, id, title, version, trashGeneration);
  assert.equal(db.count('document_search_chunks'), 0);
});

test('keyword search reindexes legacy HTML once and never overwrites a concurrent replacement', async (t) => {
  const { db, d1, r2, bucket } = createStorage(t);
  const { id } = await createDocument(d1, bucket, VIEWER, {
    project: '移行', title: '旧版', html: '<p>新<em>聞</em>' + '文'.repeat(410_000) + '付録</p>',
  });
  const legacy = () => {
    db.sql.prepare("UPDATE documents SET search_indexed_key = NULL, search_text = '新 聞' WHERE id = ?").run(id);
    db.sql.prepare('DELETE FROM document_search_chunks WHERE document_id = ?').run(id);
  };
  const search = async (query: string) => (await listDocuments(d1, VIEWER, { query, bucket })).documents;
  legacy();
  await search('');
  assert.equal(r2.getCount, 0);
  assert.equal((await search('新聞 付録'))[0]?.id, id);
  assert.equal((await search('付録'))[0]?.id, id);
  assert.equal(r2.getCount, 1);

  legacy();
  db.beforeNextBatch = () => updateDocument(d1, bucket, VIEWER, id, { html: '<p>差し替え後</p>' });
  assert.deepEqual(await search('付録'), []);
  assert.equal((await search('差し替え後'))[0]?.id, id);
});

test('a missing R2 object does not starve other legacy indexes or prevent a later retry', async (t) => {
  const { db, d1, r2, bucket } = createStorage(t);
  for (let n = 0; n < 5; n++) {
    await createDocument(d1, bucket, VIEWER, { project: '移行', title: String(n), html: '<p>前<em>半</em></p>' });
  }
  db.sql.exec("UPDATE documents SET search_indexed_key = NULL, search_text = '前 半'");
  const keys = new Set<string>();
  const get = r2.get.bind(r2);
  r2.get = async key => {
    if (keys.size < 4) keys.add(key);
    return keys.has(key) ? null : get(key);
  };
  const search = async () => (await listDocuments(d1, VIEWER, { query: '前半', bucket })).documents.length;
  await search();
  assert.equal(await search(), 1);
  r2.get = get;
  assert.equal(await search(), 5);
});
