import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createDocument,
  deleteDocumentWithTitleCheck,
  listDocuments,
  moveDocumentProject,
  trashDocument,
} from '../../src/shared/db.js';
import { projectListQuery } from '../../src/shared/document-queries.js';
import { backfillSearchIndex } from '../../src/shared/document-search.js';
import { buildSearchSnippet, tokenizeSearchQuery } from '../../src/shared/html.js';
import type { ProjectSummary } from '../../src/shared/types.js';
import { createStorage } from './helpers.js';

const VIEWER = 'https://viewer.example';

test('search matches full-width / half-width forms in title, summary, project, and backfilled legacy rows', async (t) => {
  const { db, d1, bucket, r2 } = createStorage(t);
  const created = await createDocument(d1, bucket, VIEWER, {
    project: 'Ｐｒｏｊｅｃｔ',
    title: 'ＡＢＣ レポート',
    summary: 'ｶﾀｶﾅ の概要',
    html: '<html><body>ﾃｽﾄ本文</body></html>',
  });
  const search = async (query: string) =>
    (await listDocuments(d1, bucket, VIEWER, { query })).map((doc) => doc.id);

  assert.deepEqual(await search('ＡＢＣ'), [created.id]);
  assert.deepEqual(await search('abc'), [created.id]);
  assert.deepEqual(await search('カタカナ'), [created.id]);
  assert.deepEqual(await search('project'), [created.id]);
  // search_text is selected only for keyword searches, and still feeds the body snippet.
  const [hit] = await listDocuments(d1, bucket, VIEWER, { query: '本文' });
  assert.match(hit?.snippet ?? '', /本文/);

  // Rows from before 0003 have neither of the index keys added in 0007 and 0010.
  db.sql.prepare(
    `UPDATE documents SET title = 'ＸＹＺ', summary = '', search_meta = '', search_text = 'ﾃｽﾄ本文',
       search_indexed_key = NULL, search_lower_key = NULL WHERE id = ?`,
  ).run(created.id);
  assert.deepEqual(await search('xyz'), [created.id]);
  assert.deepEqual(await search('テスト'), [created.id]);
  assert.equal(db.doc(created.id)?.search_text, 'テスト本文');
  assert.equal(r2.getCount, 1);
});

test('project filter matches full-width / half-width names, and projects emptied by move or delete are hidden', async (t) => {
  const { d1, bucket } = createStorage(t);
  const create = (project: string, title: string) =>
    createDocument(d1, bucket, VIEWER, {
      project,
      title,
      html: `<html><body>${title}</body></html>`,
    });
  const alpha = await create('Ｐｒｏｊｅｃｔ Alpha', 'A');
  const beta = await create('Beta', 'B');

  const byProject = async (projectName: string) =>
    (await listDocuments(d1, bucket, VIEWER, { projectName })).map((doc) => doc.id);
  assert.deepEqual(await byProject('project alpha'), [alpha.id]);
  assert.deepEqual(await byProject('ＰＲＯＪＥＣＴ　ＡＬＰＨＡ'), [alpha.id]);
  assert.deepEqual(await byProject('Missing'), []);

  const projectNames = async () =>
    (await projectListQuery(d1, false).all<ProjectSummary>()).results.map((p) => `${p.name}:${p.documentCount}`).sort();
  assert.deepEqual(await projectNames(), ['Beta:1', 'Ｐｒｏｊｅｃｔ Alpha:1']);

  await moveDocumentProject(d1, VIEWER, alpha.id, { projectName: 'Beta' });
  assert.deepEqual(await projectNames(), ['Beta:2']);

  // Trashing hides the project at once; purging keeps it hidden.
  const trashedBeta = await trashDocument(d1, VIEWER, beta.id);
  const trashedAlpha = await trashDocument(d1, VIEWER, alpha.id);
  assert.deepEqual(await projectNames(), []);
  await deleteDocumentWithTitleCheck(d1, bucket, beta.id, 'B', beta.version, trashedBeta.trashGeneration);
  await deleteDocumentWithTitleCheck(d1, bucket, alpha.id, 'A', alpha.version, trashedAlpha.trashGeneration);
  assert.deepEqual(await projectNames(), []);

  // The hidden project row is reused when a document is registered into it again.
  const again = await create('Beta', 'C');
  assert.equal(again.projectId, beta.projectId);
  assert.deepEqual(await projectNames(), ['Beta:1']);
});

test('search reads only a window of the body for snippets, yet builds the same snippet as from the full text', async (t) => {
  const { db, d1, bucket } = createStorage(t);
  const filler = (n: number) => 'あいうえおかきくけこ𠮷'.repeat(Math.ceil(n / 11)).slice(0, n);
  const bodies = {
    deep: `${filler(150_000)}DeepMatch${filler(20_000)}`,
    head: `Lead ${filler(5_000)}`,
    tail: `${filler(5_000)} tail`,
    multi: `${filler(3_000)}second${filler(400)}first${filler(3_000)}`,
  };
  const ids: Record<string, string> = {};
  for (const [key, body] of Object.entries(bodies)) {
    const created = await createDocument(d1, bucket, VIEWER, {
      project: 'P',
      title: key,
      summary: '概要に TitleOnly を含む',
      html: `<html><body><p>${body}</p></body></html>`,
    });
    ids[key] = created.id;
  }
  const fullText = (id: string) => (db.doc(id) as { search_text: string }).search_text;

  let rowsTextLength = 0;
  db.onRows = (rows) => {
    for (const row of rows) rowsTextLength += String(row.search_text ?? '').length;
  };

  for (const [query, key] of [['deepmatch', 'deep'], ['lead', 'head'], ['TAIL', 'tail'], ['first second', 'multi']] as const) {
    rowsTextLength = 0;
    const documents = await listDocuments(d1, bucket, VIEWER, { query });
    assert.deepEqual(documents.map((doc) => doc.id), [ids[key]], query);
    assert.equal(documents[0].snippet, buildSearchSnippet(fullText(ids[key]), tokenizeSearchQuery(query)), query);
    assert.ok(rowsTextLength <= 300, `${query}: read ${rowsTextLength} chars of search_text`);
  }

  // A match only in the summary leaves the body window empty and falls back to the summary.
  const documents = await listDocuments(d1, bucket, VIEWER, { query: 'titleonly' });
  assert.equal(documents.length, 4);
  for (const doc of documents) assert.match(doc.snippet ?? '', /TitleOnly/);
});

test('the search backfill walks the pending index in retry order without sorting', async (t) => {
  const { db, d1, bucket } = createStorage(t);
  const prepare = t.mock.method(db, 'prepare');
  await backfillSearchIndex(d1, bucket);
  const [sql] = prepare.mock.calls[0].arguments;
  const plan = db.sql.prepare('EXPLAIN QUERY PLAN ' + sql).all().map((row) => row.detail).join('\n');
  assert.match(plan, /idx_documents_search_lower_rebuild/);
  assert.doesNotMatch(plan, /TEMP B-TREE/);
});

test('search binds a bounded number of parameters however many projects match', async (t) => {
  const { db, d1, bucket } = createStorage(t);
  for (let i = 1; i <= 120; i += 1) {
    await createDocument(d1, bucket, VIEWER, { project: `生成AI ${i}`, title: 'doc', html: '<p>sample</p>' });
  }
  db.maxBoundParams = 0;
  assert.equal((await listDocuments(d1, bucket, VIEWER, { query: '生成 AI' })).length, 120);
  assert.equal((await listDocuments(d1, bucket, VIEWER, { query: 'AI', limit: 10 })).length, 10);
  assert.equal((await listDocuments(d1, bucket, VIEWER, { projectName: '生成ＡＩ 7' })).length, 1);
  assert.ok(db.maxBoundParams <= 100, `bound ${db.maxBoundParams} parameters`);
});
