import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { LOCAL_OWNER_COOKIE } from '../../src/shared/auth.js';
import {
  createDocument, markDocumentReadByViewer, moveDocumentProject, patchDocumentState,
  restoreDocument, trashDocument, updateDocument,
} from '../../src/shared/db.js';
import { OWNER_API_HEADER, OWNER_API_HEADER_VALUE } from '../../src/shared/security.js';
import type { DocumentSummary } from '../../src/shared/types.js';
import adminWorker from '../../src/workers/admin/index.js';
import type { SqliteD1 } from './helpers.js';
import { createLocalWorker } from './local-worker.js';

interface Page {
  documents: DocumentSummary[];
  trash: DocumentSummary[];
  nextCursor: string | null;
  total?: number;
  counts?: Record<string, number>;
  scopeCounts?: Record<string, number>;
  unread?: number;
  groups?: { projectId: string; count: number; unread: number }[];
  days?: Record<string, number>;
  returnDocument?: DocumentSummary;
}

function fixture(t: TestContext) {
  const { db, env, r2 } = createLocalWorker(t);
  const list = (params: Record<string, string> = {}, etag = '') => {
    const query = new URLSearchParams({ view: 'console', filter: 'all', ...params });
    return adminWorker.fetch(new Request(`${env.ADMIN_ORIGIN}/api/owner/documents?${query}`, {
      headers: {
        [OWNER_API_HEADER]: OWNER_API_HEADER_VALUE,
        'sec-fetch-site': 'same-origin',
        cookie: `${LOCAL_OWNER_COOKIE}=${env.LOCAL_DEV_OWNER_TOKEN}`,
        'If-None-Match': etag,
      },
    }), env);
  };
  const create = (title: string) => createDocument(env.DB, env.DOCUMENTS_BUCKET, env.VIEWER_ORIGIN, {
    title, project: '元の場所', html: '<p>本文</p>',
  });
  return { db, env, r2, list, create };
}

// All active documents tie on both timestamps. Trash entries also tie on deletion time.
function seedPages(db: SqliteD1) {
  const time = '2026-05-09T15:00:00.000Z';
  const project = db.sql.prepare('INSERT INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)');
  project.run('prj_01', 'Ａ班', time, time);
  project.run('prj_02', 'Ｂ班', time, time);
  const insert = db.sql.prepare(`INSERT INTO documents
    (id, project_id, title, search_meta, search_text, r2_key, search_indexed_key, search_lower_key,
     content_sha256, size_bytes, tags_json, is_favorite, read_version_at, created_at, updated_at, deleted_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'hash', 20, ?, ?, ?, ?, ?, ?)`);
  const tag = db.sql.prepare("INSERT INTO document_tags (document_id, tag, tag_lower) VALUES (?, 'Ｔａｇ', 'tag')");
  return Array.from({ length: 1101 }, (_, i) => {
    const id = 'doc_' + String(i).padStart(4, '0');
    const projectId = i % 3 === 0 ? 'prj_01' : 'prj_02';
    const favorite = i % 5 === 0;
    const tagged = i % 4 < 2;
    const match = i % 2 === 0;
    const trash = i >= 1000;
    const readAt = i % 7 === 0 ? null : i % 7 < 5 ? '2026-05-01T00:00:00.000Z' : time;
    insert.run(id, projectId, id, id, match ? '本文の検索語' : '別の本文', id, id, id,
      tagged ? '["Ｔａｇ"]' : '[]', Number(favorite), readAt, time, time, trash ? time : null);
    if (tagged) tag.run(id);
    return { id, projectId, favorite, tagged, match, trash, unread: readAt !== time };
  }).reverse();
}

test('console pages cover 1,000 tied documents exactly once and fetch at most 51 rows per request', async (t) => {
  const { db, r2, list } = fixture(t);
  const docs = seedPages(db);
  const live = docs.filter((doc) => !doc.trash);
  const cases: [Record<string, string>, typeof docs][] = [
    [{}, live],
    [{ q: '検索語' }, live.filter((doc) => doc.match)],
    [{ filter: 'unread' }, live.filter((doc) => doc.unread)],
    [{ filter: 'favorite' }, live.filter((doc) => doc.favorite)],
    [{ tag: 'tag' }, live.filter((doc) => doc.tagged)],
    [{ projectId: 'prj_01' }, live.filter((doc) => doc.projectId === 'prj_01')],
    [{ projectId: 'prj_01', filter: 'unread' }, live.filter((doc) => doc.projectId === 'prj_01' && doc.unread)],
    [{ projectId: 'prj_02', tag: 'tag', filter: 'favorite' },
      live.filter((doc) => doc.projectId === 'prj_02' && doc.tagged && doc.favorite)],
    [{ q: 'Ａ班 検索語', tag: 'Tag', filter: 'unread' },
      live.filter((doc) => doc.projectId === 'prj_01' && doc.match && doc.tagged && doc.unread)],
    [{ filter: 'trash' }, docs.filter((doc) => doc.trash)],
  ];
  for (const [params, expected] of cases) {
    const trash = params.filter === 'trash';
    let cursor: string | null = null;
    for (let start = 0; start < expected.length; start += 50) {
      let rowsRead = 0;
      let aggregates = 0;
      db.onRows = (rows) => {
        const first = rows[0] ?? {};
        if ('title' in first) rowsRead += rows.length;
        if ('all' in first || 'key' in first) aggregates++;
      };
      db.calls = 0;
      const response = await list(cursor ? { ...params, cursor } : params);
      assert.equal(response.status, 200);
      const page = await response.json() as Page;
      const shown = trash ? page.trash : page.documents;
      assert.deepEqual(shown.map((d) => d.id), expected.slice(start, start + 50).map((d) => d.id), JSON.stringify(params));
      assert.deepEqual(trash ? page.documents : page.trash, []);
      assert.equal(Boolean(page.nextCursor), start + 50 < expected.length);
      assert.ok(rowsRead >= shown.length && rowsRead <= 51, `read ${rowsRead} rows for ${shown.length} documents`);
      assert.equal(aggregates, start ? 0 : Number(!params.q) + Number(!trash));
      assert.equal(page.total, start ? undefined : expected.length);
      assert.deepEqual(page.days, start || trash ? undefined : { '2026-05-10': expected.length });
      assert.deepEqual(page.counts, start || params.q ? undefined : { all: 1000, unread: 715, favorite: 200, trash: 101 });
      // The tabs count the project or tag; "next unread" also needs the pages that are not loaded yet.
      assert.equal(page.unread, start || trash ? undefined : expected.filter((doc) => doc.unread).length);
      const scope = live.filter((doc) => (!params.projectId || doc.projectId === params.projectId) && (!params.tag || doc.tagged));
      assert.deepEqual(page.scopeCounts, start || params.q || (!params.projectId && !params.tag) ? undefined : {
        all: scope.length, unread: scope.filter((doc) => doc.unread).length, favorite: scope.filter((doc) => doc.favorite).length,
      });
      if (start) assert.ok(db.calls <= (params.q ? 2 : 1));
      cursor = page.nextCursor;

      if (!start) {
        const etag = response.headers.get('ETag');
        assert.ok(etag);
        db.calls = rowsRead = aggregates = 0;
        const unchanged = await list(params, etag);
        assert.equal(unchanged.status, 304);
        assert.equal(db.calls, 1, 'only the listing revision, even during search');
        assert.equal(rowsRead, 0);
        assert.equal(aggregates, 0);
      }
    }
  }
  assert.equal(r2.getCount, 0);
});

test('JST day counts span pages and a return target outside the page does not change its contents', async (t) => {
  const { list, create } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-05-09T14:59:59.999Z') });
  const older = await create('前日');
  t.mock.timers.tick(1);
  await create('日付の境界');
  t.mock.timers.tick(1);
  const newest = await create('最新');
  const page = await (await list({ limit: '1', returnId: older.id })).json() as Page;
  assert.deepEqual(page.days, { '2026-05-09': 1, '2026-05-10': 2 });
  assert.deepEqual(page.documents.map((doc) => doc.id), [newest.id]);
  assert.equal(page.returnDocument?.id, older.id);
  assert.equal(page.total, 3);
});

test('a return target in the trash is found from the trash only', async (t) => {
  const { env, list, create } = fixture(t);
  const [live, removed] = [await create('一覧の資料'), await create('捨てた資料')];
  await trashDocument(env.DB, env.VIEWER_ORIGIN, removed.id);
  const returned = async (filter: string, returnId: string) => (
    (await (await list({ filter, limit: '1', returnId })).json() as Page).returnDocument
  );
  assert.equal(await returned('all', removed.id), undefined);
  assert.ok((await returned('trash', removed.id))?.deletedAt);
  assert.equal((await returned('trash', live.id))?.deletedAt, null);
});

test('the unread page and count compare instants even when a read timestamp has a UTC offset', async (t) => {
  const { db, env, list, create } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-05-09T15:00:00.000Z') });
  const read = await create('既読');
  const stale = await create('未読');
  const same = '2026-05-09T10:00:00.000-05:00';
  const earlier = '2026-05-09T23:59:59.999+09:00';
  // Existing rows may already contain offsets accepted by the read form or owner API.
  const setRead = db.sql.prepare('UPDATE documents SET read_version_at = ? WHERE id = ? AND deleted_at IS NULL');
  setRead.run(same, read.id);
  setRead.run(earlier, stale.id);
  const verify = async () => {
    const page = await (await list({ filter: 'unread' })).json() as Page;
    assert.equal(page.counts?.unread, 1);
    assert.equal(page.total, 1);
    assert.deepEqual(page.documents.map(doc => [doc.id, doc.isUnread]), [[stale.id, true]]);
  };
  await verify();
  setRead.run(null, read.id);
  setRead.run(null, stale.id);
  await markDocumentReadByViewer(env.DB, read.id, same);
  await patchDocumentState(env.DB, env.VIEWER_ORIGIN, stale.id, { isRead: true, readUpdatedAt: earlier });
  assert.equal(db.doc(read.id)?.read_version_at, read.updatedAt);
  assert.equal(db.doc(stale.id)?.read_version_at, '2026-05-09T14:59:59.999Z');
  await verify();
});

test('a cursor belongs to one query and one revision, including writes between the two listing batches', async (t) => {
  const { db, env, list, create } = fixture(t);
  const doc = await create('資料1');
  await create('資料2');
  const { nextCursor: cursor } = await (await list({ limit: '1' })).json() as Page;
  assert.ok(cursor);
  const otherScopes: Record<string, string>[] = [{ q: '本文' }, { tag: '案' }, { projectId: doc.projectId }, { filter: 'unread' }];
  for (const params of otherScopes) {
    assert.equal((await list({ cursor, ...params })).status, 400);
  }
  for (const limit of ['0', '51', '1.5']) assert.equal((await list({ limit })).status, 400);
  assert.equal((await list({ cursor: '!invalid' })).status, 400);
  await patchDocumentState(env.DB, env.VIEWER_ORIGIN, doc.id, { isFavorite: true });
  assert.equal((await list({ cursor })).status, 409);

  db.beforeNextBatch = async () => {
    db.beforeNextBatch = () => moveDocumentProject(env.DB, env.VIEWER_ORIGIN, doc.id, { projectName: '移動先' });
  };
  assert.equal((await list({ q: '元の場所' })).status, 409);
  const restarted = await (await list({ q: '元の場所' })).json() as Page;
  assert.deepEqual(restarted.documents.map((row) => row.title), ['資料2']);
});

test('ETags change on viewer reads, project moves, content changes, trash and restore', async (t) => {
  const { env, list, create } = fixture(t);
  let etag = '';
  const refresh = async () => {
    const response = await list({}, etag);
    assert.equal(response.status, 200);
    const updated = response.headers.get('ETag');
    assert.ok(updated && updated !== etag);
    etag = updated;
    return await response.json() as Page;
  };
  await refresh();
  const doc = await create('初版');
  assert.equal((await refresh()).total, 1);
  await markDocumentReadByViewer(env.DB, doc.id, doc.updatedAt);
  assert.equal((await refresh()).counts?.unread, 0);
  await moveDocumentProject(env.DB, env.VIEWER_ORIGIN, doc.id, { projectName: '移動先' });
  assert.equal((await refresh()).documents[0].projectName, '移動先');
  await updateDocument(env.DB, env.DOCUMENTS_BUCKET, env.VIEWER_ORIGIN, doc.id, { html: '<p>改訂</p>' });
  assert.equal((await refresh()).documents[0].version, 2);
  const removed = await trashDocument(env.DB, env.VIEWER_ORIGIN, doc.id);
  assert.equal((await refresh()).counts?.trash, 1);
  await restoreDocument(env.DB, env.VIEWER_ORIGIN, doc.id, removed.version, removed.trashGeneration);
  assert.equal((await refresh()).documents[0].id, doc.id);
});

test('project previews and their independent continuations preserve project names, filters and ties', async (t) => {
  const { db, env, list } = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-05-09T15:00:00.000Z') });
  const ids = new Map<string, string[]>();
  for (let number = 12; number > 0; number--) {
    const project = `計画${number}`;
    const projectIds: string[] = [];
    for (let i = 0; i < (number === 1 ? 60 : 6); i++) {
      const doc = await createDocument(env.DB, env.DOCUMENTS_BUCKET, env.VIEWER_ORIGIN, {
        title: `資料${i}`, html: '<p>資料本文</p>', project, tags: ['目印'],
      });
      projectIds.push(doc.id);
    }
    ids.set(project, projectIds.sort().reverse());
  }
  const params = { group: 'projects', tag: '目印', q: '本文' };
  type GroupPage = Page & { groups: { projectId: string; count: number; nextCursor: string }[] };
  const first = await (await list(params)).json() as GroupPage;
  assert.equal(first.total, 126);
  assert.equal(first.documents.length, 50);
  assert.ok(first.nextCursor);
  const rest = await (await list({ ...params, cursor: first.nextCursor })).json() as GroupPage;
  assert.equal(rest.nextCursor, null);
  assert.deepEqual([...first.documents, ...rest.documents].map((d) => d.id),
    Array.from({ length: 12 }, (_, i) => ids.get(`計画${i + 1}`)!.slice(0, 5)).flat());
  const group = first.groups[0];
  assert.equal(group.count, 60);
  const projectParams = { projectId: group.projectId, tag: params.tag, q: params.q };
  const next = await (await list({ ...projectParams, cursor: group.nextCursor })).json() as Page;
  assert.ok(next.nextCursor);
  const last = await (await list({ ...projectParams, cursor: next.nextCursor })).json() as Page;
  assert.equal(last.nextCursor, null);
  assert.deepEqual([...first.documents.slice(0, 5), ...next.documents, ...last.documents].map((d) => d.id), ids.get('計画1'));
  assert.equal((await list({ cursor: group.nextCursor, ...params })).status, 400);
  const empty = await (await list({ group: 'projects', filter: 'favorite' })).json() as GroupPage;
  assert.deepEqual(empty.groups, []);
  assert.equal(empty.total, 0);
  assert.equal(db.maxBoundParams <= 100, true);
});

test('small project previews share a page without splitting the next five-row preview', async (t) => {
  const { env, list } = fixture(t);
  for (let number = 1; number <= 49; number++) {
    for (let i = 0; i < (number === 48 ? 5 : 1); i++) {
      await createDocument(env.DB, env.DOCUMENTS_BUCKET, env.VIEWER_ORIGIN, {
        title: `資料${i}`, html: '<p>本文</p>', project: `計画${number}`,
      });
    }
  }
  const first = await (await list({ group: 'projects' })).json() as Page;
  assert.equal(first.documents.length, 47);
  assert.equal(first.total, 53);
  assert.ok(first.nextCursor);
  const second = await (await list({ group: 'projects', cursor: first.nextCursor })).json() as Page;
  assert.equal(second.nextCursor, null);
  assert.deepEqual(second.documents.map((doc) => doc.projectName), [...Array(5).fill('計画48'), '計画49']);
});

test('project groups carry their unread count and the filter menu lists projects and shared tags', async (t) => {
  const { env, list } = fixture(t);
  const add = (project: string, title: string, tags: string[]) => createDocument(env.DB, env.DOCUMENTS_BUCKET, env.VIEWER_ORIGIN, {
    title, project, tags, html: '<p>本文</p>',
  });
  await add('甲', '一', ['共通', '一度だけ']);
  const read = await add('甲', '二', ['共通']);
  await add('乙', '三', ['共通', '組']);
  const removed = await add('乙', '四', ['組', '組２']);
  await markDocumentReadByViewer(env.DB, read.id, read.updatedAt);
  await trashDocument(env.DB, env.VIEWER_ORIGIN, removed.id);

  const grouped = await (await list({ group: 'projects' })).json() as Page;
  assert.equal(grouped.unread, 2);
  const names = new Map(grouped.documents.map((doc) => [doc.projectId, doc.projectName]));
  assert.deepEqual(grouped.groups?.map((group) => [names.get(group.projectId), group.count, group.unread]).sort(),
    [['乙', 1, 1], ['甲', 2, 1]]);

  const scopes = (headers: Record<string, string>) => adminWorker.fetch(new Request(`${env.ADMIN_ORIGIN}/api/owner/scopes`, {
    headers: { cookie: `${LOCAL_OWNER_COOKIE}=${env.LOCAL_DEV_OWNER_TOKEN}`, 'sec-fetch-site': 'same-origin', ...headers },
  }), env);
  assert.equal((await scopes({})).status, 403);
  const { projects, tags } = await (await scopes({ [OWNER_API_HEADER]: OWNER_API_HEADER_VALUE })).json() as {
    projects: { name: string; documentCount: number }[]; tags: { name: string; documentCount: number }[];
  };
  assert.deepEqual(projects.map((p) => [p.name, p.documentCount]), [['乙', 1], ['甲', 2]]);
  assert.deepEqual(tags, [{ name: '共通', documentCount: 3 }], 'a tag used once, or only in the trash, is no useful filter');
});
