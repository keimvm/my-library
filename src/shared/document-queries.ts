import { assertValidDocumentId, HttpError, normalizeProjectName, normalizeTags } from './document-input.js';
import { TRASH_RETENTION_MS } from './document-limits.js';
import { buildSearchMeta, buildSearchSnippet, normalizeForSearch, searchKey, tokenizeSearchQuery } from './html.js';
import type { DocumentContentResult, DocumentRow, DocumentSummary, ProjectSummary } from './types.js';

// Keep storage details out of list queries. Keyword searches add only a window of search_text.
type SummaryRow = Omit<DocumentRow, 'r2_key' | 'content_sha256' | 'read_state_at'>;
const SUMMARY_COLUMNS = `d.id, d.project_id, d.title, d.summary, d.tags_json, d.source,
  d.size_bytes, d.version, d.is_favorite, d.read_version_at, d.created_at, d.updated_at,
  d.deleted_at, p.name AS project_name`;

export function trashPurgeAt(deletedAt: string): string {
  return new Date(Date.parse(deletedAt) + TRASH_RETENTION_MS).toISOString();
}

export function buildViewerUrl(viewerOrigin: string, documentId: string): string {
  const base = viewerOrigin.replace(/\/+$/, '');
  return `${base}/d/${encodeURIComponent(documentId)}`;
}

export function parseTagsJson(raw?: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  } catch {
    return [];
  }
}

export function isRowRead(row: Pick<DocumentRow, 'read_version_at' | 'updated_at'>): boolean {
  if (!row.read_version_at) return false;
  return Date.parse(row.read_version_at) >= Date.parse(row.updated_at);
}

export function rowSummary(row: Pick<DocumentRow, 'summary'>): string {
  return typeof row.summary === 'string' ? row.summary : '';
}

export function rowSource(row: Pick<DocumentRow, 'source'>): string | null {
  return typeof row.source === 'string' && row.source.trim() ? row.source : null;
}

export function toDocumentSummary(
  row: SummaryRow,
  viewerOrigin: string,
  searchTokens: string[] = [],
): DocumentSummary {
  const isRead = isRowRead(row);
  const summary = rowSummary(row);
  const snippet = searchTokens.length > 0
    ? (buildSearchSnippet(row.search_text ?? '', searchTokens) ?? buildSearchSnippet(summary, searchTokens))
    : undefined;
  return {
    id: row.id,
    projectId: row.project_id,
    projectName: row.project_name,
    title: row.title,
    summary,
    tags: parseTagsJson(row.tags_json),
    source: rowSource(row),
    viewerUrl: buildViewerUrl(viewerOrigin, row.id),
    version: row.version,
    sizeBytes: row.size_bytes,
    isFavorite: row.is_favorite === 1,
    isRead,
    isUnread: !isRead,
    readVersionAt: row.read_version_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at ?? null,
    purgeAt: row.deleted_at ? trashPurgeAt(row.deleted_at) : null,
    ...(snippet ? { snippet } : {}),
  };
}

/**
 * Loads a live document. Trashed documents are treated as missing unless `includeTrashed` is set
 * (only the viewer preview and the console's trash operations need them).
 */
export async function getDocumentRowById(
  db: D1Database,
  documentId: string,
  options: { includeTrashed?: boolean } = {},
): Promise<DocumentRow | null> {
  const row = await db
    .prepare(
      `SELECT ${SUMMARY_COLUMNS}, d.r2_key, d.content_sha256, d.read_state_at
       FROM documents d
       JOIN projects p ON p.id = d.project_id
       WHERE d.id = ?${options.includeTrashed ? '' : ' AND d.deleted_at IS NULL'}`,
    )
    .bind(documentId)
    .first<DocumentRow>();
  return row ?? null;
}

/**
 * Loads a document row and its current R2 object via `read` (get or head). An update can replace and
 * delete the object between the D1 read and the R2 read, so a missing object is read once more from the
 * re-read row. Returns null when the row is gone; `object` is null only when the current object is missing.
 */
export async function loadDocumentObject<T>(
  db: D1Database,
  documentId: string,
  options: { includeTrashed?: boolean },
  read: (r2Key: string) => Promise<T | null>,
): Promise<{ row: DocumentRow; object: T | null } | null> {
  const row = await getDocumentRowById(db, documentId, options);
  if (!row) return null;
  const object = await read(row.r2_key);
  if (object) return { row, object };
  const latest = await getDocumentRowById(db, documentId, options);
  if (!latest) return null;
  if (latest.r2_key === row.r2_key) return { row: latest, object: null };
  return { row: latest, object: await read(latest.r2_key) };
}

export async function getDocumentWithContent(
  db: D1Database,
  bucket: R2Bucket,
  viewerOrigin: string,
  documentId: string,
): Promise<DocumentContentResult> {
  const validId = assertValidDocumentId(documentId);
  const loaded = await loadDocumentObject(db, validId, {}, (key) => bucket.get(key));
  if (!loaded) {
    throw new HttpError(404, '指定された資料が見つかりません');
  }
  if (!loaded.object) {
    throw new HttpError(404, '資料のHTML本体が見つかりません');
  }
  const html = await loaded.object.text();
  return {
    document: toDocumentSummary(loaded.row, viewerOrigin),
    html,
  };
}

/**
 * Projects that currently hold at least one live document. A project left empty by a move or delete
 * keeps its row (so a concurrent create that just resolved it can still insert) but is hidden,
 * and is reused by name if a document is registered into it again.
 */
async function listProjects(db: D1Database): Promise<ProjectSummary[]> {
  const result = await db
    .prepare(
      `SELECT p.id, p.name, p.created_at, p.updated_at, d.doc_count
       FROM projects p
       JOIN (
         SELECT project_id, COUNT(*) AS doc_count, MAX(updated_at) AS latest
         FROM documents WHERE deleted_at IS NULL GROUP BY project_id
       ) d ON d.project_id = p.id
       ORDER BY d.latest DESC, p.name ASC`,
    )
    .all<{
      id: string;
      name: string;
      created_at: string;
      updated_at: string;
      doc_count: number;
    }>();

  return (result.results ?? []).map((row) => ({
    id: row.id,
    name: row.name,
    documentCount: Number(row.doc_count ?? 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}

/** Chars of search_text read on each side of the earliest match; at least the snippet length (130). */
const SNIPPET_SOURCE_CONTEXT = 130;

const SEARCH_BACKFILL_BATCH_SIZE = 25;
const SEARCH_BACKFILL_MAX_BATCHES = 8;

/**
 * Normalize search columns of documents written before migration 0003 (search_meta = '').
 * NFKC is unavailable in SQLite, so this runs in the Worker, bounded per request; any remainder
 * is picked up by the next search.
 */
async function backfillSearchIndex(db: D1Database): Promise<void> {
  for (let i = 0; i < SEARCH_BACKFILL_MAX_BATCHES; i += 1) {
    const pending = await db
      .prepare(`SELECT id, title, summary, search_text FROM documents WHERE search_meta = '' LIMIT ?`)
      .bind(SEARCH_BACKFILL_BATCH_SIZE)
      .all<{ id: string; title: string; summary: string | null; search_text: string }>();
    const rows = pending.results ?? [];
    if (rows.length === 0) return;
    // `search_meta = ''` in the WHERE keeps a concurrent create/update (which writes search_meta) intact.
    await db.batch(
      rows.map((row) =>
        db
          .prepare(`UPDATE documents SET search_meta = ?, search_text = ? WHERE id = ? AND search_meta = ''`)
          .bind(buildSearchMeta(row.title, row.summary ?? ''), normalizeForSearch(row.search_text), row.id),
      ),
    );
    if (rows.length < SEARCH_BACKFILL_BATCH_SIZE) return;
  }
}

interface ListDocumentsOptions {
  query?: string;
  projectId?: string;
  projectName?: string;
  tags?: string[];
  limit?: number;
  includeProjects?: boolean;
}

/** Documents in the trash, most recently deleted first. Search and filters don't apply to the trash. */
export async function listTrashedDocuments(db: D1Database, viewerOrigin: string): Promise<DocumentSummary[]> {
  const result = await db
    .prepare(
      `SELECT ${SUMMARY_COLUMNS}
       FROM documents d
       JOIN projects p ON p.id = d.project_id
       WHERE d.deleted_at IS NOT NULL
       ORDER BY d.deleted_at DESC, d.updated_at DESC`,
    )
    .all<SummaryRow>();
  return (result.results ?? []).map((row) => toDocumentSummary(row, viewerOrigin));
}

export async function listDocuments(
  db: D1Database,
  viewerOrigin: string,
  options: ListDocumentsOptions = {},
): Promise<{ documents: DocumentSummary[]; projects: ProjectSummary[] }> {
  const tokens = [...new Set(tokenizeSearchQuery(options.query ?? ''))];
  const whereClauses: string[] = ['d.deleted_at IS NULL'];
  const params: unknown[] = [];

  if (options.projectId) {
    whereClauses.push('d.project_id = ?');
    params.push(options.projectId);
  }

  if (options.tags && options.tags.length > 0) {
    const filterTags = normalizeTags(options.tags);
    for (const tag of filterTags) {
      whereClauses.push(
        'EXISTS (SELECT 1 FROM document_tags dt WHERE dt.document_id = d.id AND dt.tag_lower = ?)',
      );
      params.push(searchKey(tag));
    }
  }

  if (tokens.length > 0) {
    await backfillSearchIndex(db);
  }
  // MCP needs names for keyword/project matching but never needs the console's counts.
  const projects = options.includeProjects === false ? [] : await listProjects(db);
  const needsNames = tokens.length > 0 || Boolean(options.projectName?.trim());
  const names = options.includeProjects === false && needsNames
    ? (await db.prepare('SELECT id, name FROM projects').all<{ id: string; name: string }>()).results
    : projects;
  const projectKeys = needsNames ? names.map(({ id, name }) => ({ id, key: searchKey(name) })) : [];

  if (options.projectName !== undefined && options.projectName.trim() !== '') {
    // Match project names in the Worker with NFKC + lower case, like keyword search does,
    // so full-width / half-width variants of a name select the same project.
    const projectKey = searchKey(normalizeProjectName(options.projectName));
    const matchingIds = projectKeys
      .filter((project) => project.key === projectKey)
      .map((project) => project.id);
    if (matchingIds.length === 0) {
      return { documents: [], projects };
    }
    // One JSON parameter keeps any number of matching projects under D1's bound-parameter limit.
    whereClauses.push('d.project_id IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(matchingIds));
  }

  // SQLite LOWER folds ASCII only. Japanese and numeric terms can use the stored
  // NFKC text directly, without allocating a lower-cased copy of every body.
  const bodyFor = (token: string) => /[a-z]/.test(token) ? 'LOWER(d.search_text)' : 'd.search_text';
  for (const token of tokens) {
    // Project names are few and not normalized in D1, so match them in the Worker with the same normalization.
    const matchingProjectIds = projectKeys
      .filter((project) => project.key.includes(token))
      .map((project) => project.id);
    const projectClause = matchingProjectIds.length > 0
      ? ' OR d.project_id IN (SELECT value FROM json_each(?))'
      : '';
    // Match literal substrings without D1's byte limit on LIKE patterns.
    whereClauses.push(
      `(instr(d.search_meta, ?) > 0${projectClause} OR instr(${bodyFor(token)}, ?) > 0
        OR EXISTS (SELECT 1 FROM document_tags dt WHERE dt.document_id = d.id AND instr(dt.tag_lower, ?) > 0))`,
    );
    params.push(token);
    if (matchingProjectIds.length > 0) params.push(JSON.stringify(matchingProjectIds));
    params.push(token, token);
  }

  const whereSql = `WHERE ${whereClauses.join(' AND ')}`;
  let limitSql = '';
  if (options.limit !== undefined) {
    const safeLimit = Math.max(1, Math.min(50, Math.trunc(options.limit)));
    limitSql = 'LIMIT ?';
    params.push(safeLimit);
  }

  // For snippets, read only a window of search_text around its earliest token match instead of the
  // whole body (up to 200,000 chars per document). The window reaches SNIPPET_SOURCE_CONTEXT chars
  // past the match on both sides, so buildSearchSnippet cuts the same snippet from it as from the
  // full text. No match in the body leaves it NULL, and the snippet falls back to the summary.
  const selectParams: unknown[] = [];
  let snippetSourceSql = '';
  if (tokens.length > 0) {
    // MIN ignores NULLs. Compute each match position once, without re-scanning
    // every matching body for both a WHERE predicate and the aggregate.
    const firstMatch = tokens.length === 1
      ? `NULLIF(instr(${bodyFor(tokens[0])}, ?), 0)`
      : `(SELECT MIN(NULLIF(instr(${bodyFor(tokens.join(''))}, t.value), 0)) FROM json_each(?) t)`;
    snippetSourceSql = `,
      substr(d.search_text, max(1, ${firstMatch} - ${SNIPPET_SOURCE_CONTEXT}), ?) AS search_text`;
    const longestToken = Math.max(...tokens.map((token) => token.length));
    selectParams.push(tokens.length === 1 ? tokens[0] : JSON.stringify(tokens), SNIPPET_SOURCE_CONTEXT * 2 + longestToken);
  }

  const sql = `
    SELECT ${SUMMARY_COLUMNS}${snippetSourceSql}
    FROM documents d
    JOIN projects p ON p.id = d.project_id
    ${whereSql}
    ORDER BY d.updated_at DESC, d.created_at DESC
    ${limitSql}
  `;

  const docsResult = await db.prepare(sql).bind(...selectParams, ...params).all<SummaryRow>();

  const documents = (docsResult.results ?? []).map((row) =>
    toDocumentSummary(row, viewerOrigin, tokens),
  );

  return { documents, projects };
}
