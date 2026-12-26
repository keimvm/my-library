import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createDocument, deleteDocumentWithTitleCheck, HttpError, listDocuments,
  restoreDocument, trashDocument, updateDocument,
} from '../../src/shared/db.js';
import { createStorage } from './helpers.js';

const VIEWER = 'https://viewer.example';

test('body searches respect implicit head and body boundaries, Unicode case and original snippet spelling', async (t) => {
  const { d1, bucket } = createStorage(t);
  const head = '<head><title>非表示の題名</title><style>非表示のCSS</style><script>非表示のJS</script>';
  for (const prefix of [head + '<body>', head, head + '</head><body>']) {
    await createDocument(d1, bucket, VIEWER, {
      project: '資料', title: '索引',
      html: prefix + '<title-card>マグカップ</title-card><p>CAF<em>É</em> ÉCOLE</p><template>非表示のひな型</template>',
    });
  }
  const search = async (query: string) => (await listDocuments(d1, VIEWER, { query })).documents;
  for (const query of ['マグカップ', 'CAFÉ', 'café', 'é', 'ÉCOLE', 'école Ｃａｆｅ\u0301']) {
    const results = await search(query);
    assert.equal(results.length, 3, query);
    for (const result of results) assert.equal(result.snippet, 'マグカップ CAFÉ ÉCOLE');
  }
  assert.deepEqual(await search('非表示'), []);
  assert.deepEqual(await search('cafe'), []);
});

test('an SVG title is searchable and an empty SVG title never hides the rest of the body', async (t) => {
  const { d1, bucket } = createStorage(t);
  const head = '<head><title>文書の題名 <svg> 図表入門 <body> 例</title>';
  const svg = '<svg><title>売上推移グラフ</title><path/></svg>';
  for (const prefix of [head + '</head><body>', head + '<body>', head]) {
    await createDocument(d1, bucket, VIEWER, {
      project: '資料', title: '図表',
      html: prefix + svg + '<svg><title/><path/></svg><p>後の本文すべて</p>',
    });
  }
  const search = async (query: string) => (await listDocuments(d1, VIEWER, { query })).documents;
  const hits = await search('売上推移グラフ 後の本文');
  assert.equal(hits.length, 3);
  for (const hit of hits) assert.equal(hit.snippet, '売上推移グラフ 後の本文すべて');
  assert.deepEqual(await search('文書の題名'), []);
  assert.deepEqual(await search('図表入門'), []);
});

test('Unicode body keys fit in D1 rows, keep snippet offsets aligned and are cleared by replacements', async (t) => {
  const { db, d1, bucket } = createStorage(t);
  const html = '<p>Ü' + 'あ'.repeat(239_996) + 'CAFÉ' + 'い'.repeat(400_000) + 'İ'.repeat(400) + ' ÉCOLE</p>';
  const { id } = await createDocument(d1, bucket, VIEWER, { project: '資料', title: '索引', html });
  const search = async (query: string) => (await listDocuments(d1, VIEWER, { query })).documents;
  const sizes = db.sql.prepare(`
    SELECT length(CAST(search_text AS BLOB)) + length(CAST(coalesce(search_lower, '') AS BLOB)) AS bytes FROM documents
    UNION ALL
    SELECT length(CAST(search_text AS BLOB)) + length(CAST(coalesce(search_lower, '') AS BLOB)) FROM document_search_chunks
  `).all();
  assert.ok(sizes.length > 1 && sizes.every(row => Number(row.bytes) < 2_000_000));
  assert.match((await search('ü'))[0]?.snippet ?? '', /Ü/);
  assert.match((await search('あcaféい'))[0]?.snippet ?? '', /あCAFÉい/);
  assert.match((await search('école'))[0]?.snippet ?? '', /İ ÉCOLE/);
  assert.match((await search('İ'))[0]?.snippet ?? '', /İ/);
  await updateDocument(d1, bucket, VIEWER, id, { html: '<p>Cloudflare Workers</p>' });
  assert.deepEqual(await search('café'), []);
  assert.deepEqual(await search('ü'), []);
  assert.equal(db.doc(id)?.search_lower, null);
  assert.equal((await search('workers'))[0]?.snippet, 'Cloudflare Workers');
  await updateDocument(d1, bucket, VIEWER, id, { html: '<p>CAFÉ</p>' });
  assert.equal((await search('café'))[0]?.snippet, 'CAFÉ');
  for (const letter of ['İ', '𠮷']) {
    const padding = letter.repeat(400);
    await updateDocument(d1, bucket, VIEWER, id, { html: `<p>${padding}CAFÉ${padding}</p>` });
    assert.match((await search('café'))[0]?.snippet ?? '', new RegExp(`^…${letter}+CAFÉ${letter}+…$`, 'u'));
  }
});

test('pre-0010 indexes rebuild from R2 in bounded batches, including after an older Worker writes', async (t) => {
  const { db, d1, r2, bucket } = createStorage(t);
  for (let i = 0; i < 5; i++) {
    await createDocument(d1, bucket, VIEWER, {
      project: '移行', title: String(i), html: '<head><title>題名</title><body><p>CAFÉ</p>',
    });
  }
  // Migration 0010 leaves existing rows with both new columns NULL.
  db.sql.exec("UPDATE documents SET search_lower_key = NULL, search_lower = NULL, search_text = ''");
  const search = async (query: string) => (await listDocuments(d1, VIEWER, { query, bucket })).documents;
  await search('');
  assert.equal(r2.getCount, 0);
  assert.equal((await search('café')).length, 4);
  assert.equal(r2.getCount, 4);
  const [first, ...rest] = await search('café');
  assert.equal(rest.length, 4);
  assert.equal(r2.getCount, 5);

  // A Worker from before 0010 replaces the body without touching the new columns.
  const key = `docs/${first.id}/v2-oldworker.html`;
  db.sql.prepare('UPDATE documents SET version = 2, r2_key = ?, search_indexed_key = ?, search_text = ? WHERE id = ?')
    .run(key, key, 'ÉCOLE', first.id);
  assert.equal((await search('café')).length, 4, 'no stale match while the replacement is missing');
  assert.equal(db.doc(first.id)?.search_retries, 1);
  await r2.put(key, '<p>ÉCOLE</p>');
  assert.equal((await search('école'))[0]?.id, first.id);
  assert.equal(db.doc(first.id)?.search_retries, 0);
  assert.equal(db.doc(first.id)?.search_lower_key, key);
  assert.equal((await search('café')).length, 4);
  assert.equal(r2.getCount, 7);
});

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
  const entry = await trashDocument(d1, VIEWER, id);
  assert.deepEqual(await search('巻末資料'), []);
  await restoreDocument(d1, VIEWER, id, entry.version, entry.trashGeneration);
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
