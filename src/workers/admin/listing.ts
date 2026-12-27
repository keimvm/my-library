import { assertValidDocumentId, HttpError } from '../../shared/document-input.js';
import { DOCUMENT_ID_PATTERN } from '../../shared/document-limits.js';
import {
  documentSelection, LIST_ORDER, projectListQuery, SUMMARY_COLUMNS,
  toDocumentSummary, type SummaryRow,
} from '../../shared/document-queries.js';
import { backfillSearchIndex } from '../../shared/document-search.js';
import { sha256Hex, tokenizeSearchQuery } from '../../shared/html.js';
import { listingRevision } from '../../shared/listing-revision.js';
import { baseSecurityHeaders, jsonResponse, NON_DOCUMENT_CSP } from '../../shared/security.js';
import type { ProjectSummary } from '../../shared/types.js';
import type { BaseWorkerEnv } from '../../shared/worker-env.js';

const PAGE_SIZE = 50;
const PROJECT_PREVIEW = 5;
const SCOPE_TAGS = 12;
const projectNames = new Intl.Collator('ja', { numeric: true });
// Older read forms accepted timestamps with offsets. Match isRowRead's comparison of instants.
const UNREAD = '(d.read_version_at IS NULL OR julianday(d.read_version_at) < julianday(d.updated_at))';

interface Scope {
  query: string;
  filter: string;
  projectId?: string;
  tag?: string;
  grouped: boolean;
}

interface Cursor {
  revision: number;
  scope: string;
  keys: string[];
}

function scopeKey({ query, filter, projectId, tag, grouped }: Scope) {
  return sha256Hex(JSON.stringify([query, filter, projectId, tag, grouped]));
}

function encodeCursor(revision: number, scope: string, keys: string[]) {
  return btoa(JSON.stringify({ revision, scope, keys })).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}

function parseCursor(value: string | null, scope: string, keyCount: number): Cursor | null {
  if (value === null) return null;
  const invalid = new HttpError(400, '一覧の続きの指定が正しくありません。先頭から読み込み直してください');
  if (value.length > 512 || !/^[\w-]+$/.test(value)) throw invalid;
  let cursor: Cursor;
  try {
    cursor = JSON.parse(atob(value.replaceAll('-', '+').replaceAll('_', '/')));
  } catch {
    throw invalid;
  }
  if (cursor?.scope !== scope || !Number.isSafeInteger(cursor.revision) || cursor.revision < 0
    || !Array.isArray(cursor.keys) || cursor.keys.length !== keyCount
    || cursor.keys.some((key, index) => typeof key !== 'string' || (index === keyCount - 1
      ? !DOCUMENT_ID_PATTERN.test(key) : Number.isNaN(Date.parse(key))))) throw invalid;
  return cursor;
}

function checkRevision(result: D1Result, expected?: number) {
  const { revision } = result.results[0] as { revision: number };
  if (expected !== undefined && expected !== revision) {
    throw new HttpError(409, '一覧が更新されました。先頭から読み込み直してください');
  }
  return revision;
}

type Selection = ReturnType<typeof documentSelection>;
type ProjectName = Pick<ProjectSummary, 'id' | 'name'>;

function pageQuery(
  db: D1Database, selection: Selection, limit: number, after: string[] = [], trash = false,
) {
  const keys = `${trash ? 'd.deleted_at, ' : ''}d.updated_at, d.created_at, d.id`;
  const seek = after.length ? `AND (${keys}) < (${after.map(() => '?').join(', ')})` : '';
  return db.prepare(`
    SELECT ${selection.columns} FROM documents d JOIN projects p ON p.id = d.project_id
    ${selection.whereSql} ${seek}
    ORDER BY ${trash ? 'd.deleted_at DESC, ' : ''}${LIST_ORDER} LIMIT ?
  `).bind(...selection.selectParams, ...selection.params, ...after, limit);
}

function rowCursor(row: SummaryRow, revision: number, scope: string) {
  const keys = [row.updated_at, row.created_at, row.id];
  if (row.deleted_at) keys.unshift(row.deleted_at);
  return encodeCursor(revision, scope, keys);
}

const trashSelection: Selection = {
  columns: SUMMARY_COLUMNS, whereSql: 'WHERE d.deleted_at IS NOT NULL', selectParams: [], params: [],
};

// Only fetch the visible rows per card. A project with many documents must not
// push every other project off the first page or force a full read on expansion.
async function projectPage(
  db: D1Database, selection: Selection, projects: ProjectName[], counts: Map<string, number>,
  scope: Scope, key: string, revision: number, cursor: Cursor | null, limit: number,
) {
  const sorted = projects.map((p) => ({ ...p, count: counts.get(p.id) ?? 0 })).filter((p) => p.count)
    .sort((a, b) => projectNames.compare(a.name, b.name) || a.id.localeCompare(b.id));
  const start = cursor ? sorted.findIndex((p) => p.id === cursor.keys[0]) + 1 : 0;
  if (cursor && !start) throw new HttpError(400, 'プロジェクトの続きの指定が正しくありません');
  const preview = Math.min(limit, PROJECT_PREVIEW);
  let end = start;
  let remaining = limit;
  while (end < sorted.length && Math.min(sorted[end].count, preview) <= remaining) {
    remaining -= Math.min(sorted[end].count, preview);
    end++;
  }
  const page = sorted.slice(start, end);
  if (!page.length) return { rows: [], groups: [], nextCursor: null };

  // Pass the ordered project IDs in one parameter. Each subquery can stop at
  // the preview limit in the project index, even for a very large project.
  const query = db.prepare(`
    SELECT ${selection.columns} FROM json_each(?) AS requested
    JOIN projects p ON p.id = requested.value
    JOIN documents d ON d.id IN (
      SELECT d.id FROM documents d
      ${selection.whereSql} AND d.project_id = p.id
      ORDER BY ${LIST_ORDER} LIMIT ?
    )
    ORDER BY requested.key, ${LIST_ORDER}
  `).bind(...selection.selectParams, JSON.stringify(page.map((p) => p.id)), ...selection.params, preview);
  const [snapshot, result] = await db.batch([listingRevision(db), query]);
  checkRevision(snapshot, revision);
  const rows = result.results as SummaryRow[];
  const groups = await Promise.all(page.map(async ({ id, count }) => {
    const nextCursor = count > preview
      ? rowCursor(rows.findLast((row) => row.project_id === id)!, revision,
        await scopeKey({ ...scope, grouped: false, projectId: id })) : null;
    return { projectId: id, count, nextCursor };
  }));
  return {
    rows, groups,
    nextCursor: end < sorted.length ? encodeCursor(revision, key, [sorted[end - 1].id]) : null,
  };
}

export async function listOwnerDocuments(request: Request, env: BaseWorkerEnv, url: URL): Promise<Response> {
  const db = env.DB;
  const params = url.searchParams;
  const consoleView = params.get('view') === 'console';
  const query = params.get('q') ?? '';
  const filter = params.get('filter') ?? 'all';
  const projectId = params.get('projectId') || undefined;
  const tag = params.get('tag') || undefined;
  const grouped = params.get('group') === 'projects';
  const trash = filter === 'trash';
  const returnId = params.get('returnId');
  const limit = Number(params.get('limit') ?? PAGE_SIZE);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > PAGE_SIZE) {
    throw new HttpError(400, `一覧の件数は1〜${PAGE_SIZE}件で指定してください`);
  }
  if (!['all', 'unread', 'favorite', 'trash'].includes(filter) || (trash && (query.trim() || tag || projectId || grouped))) {
    throw new HttpError(400, '一覧の絞り込み条件が正しくありません');
  }
  const scope = { query, filter, projectId, tag, grouped };
  const key = await scopeKey(scope);
  const cursor = parseCursor(params.get('cursor'), key, grouped ? 1 : trash ? 4 : 3);
  const prefix = `W/"pages-1-${await sha256Hex(JSON.stringify([env.VIEWER_ORIGIN, url.search]))}-`;
  const validator = request.headers.get('If-None-Match');
  if (consoleView && validator?.startsWith(prefix)) {
    const current = await listingRevision(db).first<{ revision: number }>();
    if (current && validator === `${prefix}${current.revision}"`) {
      return new Response(null, { status: 304, headers: baseSecurityHeaders(NON_DOCUMENT_CSP, { ETag: validator }) });
    }
  }

  // Backfill only on a new search, never on an unchanged refresh or a continuation.
  const tokens = [...new Set(tokenizeSearchQuery(query))];
  if (tokens.length && !cursor) await backfillSearchIndex(db, env.DOCUMENTS_BUCKET);

  // Names are needed for NFKC matching. Check the revision again with the page
  // so that a move between these two batches cannot mix two different views.
  let expected = cursor?.revision;
  let projects: ProjectName[] = [];
  if (!cursor || tokens.length || grouped) {
    const [snapshot, names] = await db.batch([listingRevision(db), projectListQuery(db, consoleView)]);
    expected = checkRevision(snapshot, expected);
    projects = names.results as ProjectName[];
  }
  const selection = trash ? trashSelection : documentSelection({ projectId, tags: tag ? [tag] : [] }, tokens, projects);
  if (filter === 'unread') selection.whereSql += ` AND ${UNREAD}`;
  if (filter === 'favorite') selection.whereSql += ' AND d.is_favorite = 1';

  const statements = [listingRevision(db)];
  const add = (statement: D1PreparedStatement) => statements.push(statement) - 1;
  // Inside a project or tag the tabs count that scope only. Read both in the same scan.
  const scoped = !trash && Boolean(projectId || tag);
  const inScope = documentSelection({ projectId, tags: tag ? [tag] : [] }, [], []);
  const scopeCounts = scoped ? `,
           count(*) FILTER (${inScope.whereSql}) AS scopeAll,
           count(*) FILTER (${inScope.whereSql} AND ${UNREAD}) AS scopeUnread,
           count(*) FILTER (${inScope.whereSql} AND d.is_favorite = 1) AS scopeFavorite` : '';
  const rowsIndex = grouped ? -1 : add(pageQuery(db, selection, limit + 1, cursor?.keys, trash));
  const countsIndex = !cursor && !tokens.length ? add(db.prepare(`
    SELECT count(*) FILTER (WHERE d.deleted_at IS NULL) AS "all",
           count(*) FILTER (WHERE d.deleted_at IS NULL AND ${UNREAD}) AS unread,
           count(*) FILTER (WHERE d.deleted_at IS NULL AND d.is_favorite = 1) AS favorite,
           count(d.deleted_at) AS trash${scopeCounts} FROM documents d`)
    .bind(...(scoped ? [inScope.params, inScope.params, inScope.params].flat() : []))) : -1;
  // Aggregate only dates or project IDs. No extra titles, bodies or snippets leave D1.
  const groupKey = grouped ? 'd.project_id' : "date(d.updated_at, '+9 hours')";
  const totalsIndex = grouped || (!cursor && !trash) ? add(db.prepare(`
    SELECT ${groupKey} AS key, count(*) AS n, count(*) FILTER (WHERE ${UNREAD}) AS unread FROM documents d
    ${selection.whereSql} GROUP BY ${groupKey}`).bind(...selection.params)) : -1;
  // The original owner API includes both lists without a filter. The console
  // requests one explicitly and never preloads another list's rows.
  const trashIndex = !cursor && !params.has('filter') && !tokens.length && !grouped
    ? add(pageQuery(db, trashSelection, limit, [], true)) : -1;
  const returnIndex = !cursor && returnId ? add(db.prepare(`
    SELECT ${SUMMARY_COLUMNS} FROM documents d JOIN projects p ON p.id = d.project_id
    WHERE d.id = ?${trash ? '' : ' AND d.deleted_at IS NULL'}`).bind(assertValidDocumentId(returnId))) : -1;

  const results = await db.batch(statements);
  const revision = checkRevision(results[0], expected);
  const { scopeAll, scopeUnread, scopeFavorite, ...libraryCounts } =
    (results[countsIndex]?.results[0] ?? {}) as Record<string, number>;
  const counts = countsIndex < 0 ? undefined : libraryCounts;
  const groupTotals = (results[totalsIndex]?.results ?? []) as { key: string; n: number; unread: number }[];
  const totals = new Map(groupTotals.map(({ key, n }) => [key, n]));
  const unreadByGroup = new Map(groupTotals.map(({ key, unread }) => [key, unread]));
  const total = trash ? counts?.trash : [...totals.values()].reduce((sum, n) => sum + n, 0);
  const returned = results[returnIndex]?.results[0] as SummaryRow | undefined;
  const rows = (results[rowsIndex]?.results ?? []) as SummaryRow[];
  const page = grouped
    ? await projectPage(db, selection, projects, totals, scope, key, revision, cursor, limit)
    : {
      rows: rows.slice(0, limit), groups: undefined,
      nextCursor: rows.length > limit ? rowCursor(rows[limit - 1], revision, key) : null,
    };
  const groups = page.groups?.map((group) => ({ ...group, unread: unreadByGroup.get(group.projectId) ?? 0 }));
  const documents = page.rows.map((row) => toDocumentSummary(row, env.VIEWER_ORIGIN, tokens));
  const extraTrash = (results[trashIndex]?.results ?? []) as SummaryRow[];
  return jsonResponse({
    documents: trash ? [] : documents,
    trash: trash ? documents : extraTrash.map((row) => toDocumentSummary(row, env.VIEWER_ORIGIN)),
    query,
    nextCursor: page.nextCursor,
    groups,
    ...(!cursor && {
      projects,
      total, counts,
      ...(scoped && counts && { scopeCounts: { all: scopeAll, unread: scopeUnread, favorite: scopeFavorite } }),
      // Unread documents in this very selection, including the pages not loaded yet.
      ...(!trash && { unread: groupTotals.reduce((sum, group) => sum + group.unread, 0) }),
      ...(!grouped && !trash && { days: Object.fromEntries(totals) }),
      ...(returned && { returnDocument: toDocumentSummary(returned, env.VIEWER_ORIGIN) }),
    }),
    ...(!consoleView && { generatedAt: new Date().toISOString() }),
  }, 200, consoleView ? { ETag: `${prefix}${revision}"` } : {});
}

/** Every project with its document count, and the tags shared by several documents, for the filter menu. */
export async function listOwnerScopes(env: BaseWorkerEnv): Promise<Response> {
  const [projects, tags] = await env.DB.batch([
    projectListQuery(env.DB, false),
    env.DB.prepare(`
      SELECT min(t.tag) AS name, count(*) AS documentCount
      FROM document_tags t JOIN documents d ON d.id = t.document_id
      WHERE d.deleted_at IS NULL
      GROUP BY t.tag_lower HAVING count(*) > 1
      ORDER BY documentCount DESC, t.tag_lower LIMIT ?`).bind(SCOPE_TAGS),
  ]);
  const summarize = (row: unknown) => {
    const { id, name, documentCount } = row as { id?: string; name: string; documentCount: number };
    return { id, name, documentCount };
  };
  return jsonResponse({ projects: projects.results.map(summarize), tags: tags.results.map(summarize) });
}
