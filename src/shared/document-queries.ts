import { assertValidDocumentId, HttpError, normalizeProjectName, normalizeTags } from './document-input.js';
import { TRASH_RETENTION_MS } from './document-limits.js';
import { backfillSearchIndex } from './document-search.js';
import { buildSearchSnippet, searchKey, tokenizeSearchQuery } from './html.js';
import type { DocumentContentResult, DocumentFormat, DocumentRow, DocumentSummary, ProjectSummary } from './types.js';

// Keep storage details out of list queries. Keyword searches add only a window of search_text.
export type SummaryRow = Omit<DocumentRow, 'r2_key' | 'content_sha256' | 'read_state_at'>;
export const SUMMARY_COLUMNS = `d.id, d.format, d.project_id, d.title, d.summary, d.tags_json, d.source,
  d.size_bytes, d.version, d.is_favorite, d.read_version_at, d.created_at, d.updated_at,
  d.deleted_at, d.trash_generation, p.name AS project_name`;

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
    format: row.format,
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
    trashGeneration: row.trash_generation,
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
  read: (row: DocumentRow) => Promise<T | null>,
): Promise<{ row: DocumentRow; object: T | null } | null> {
  const row = await getDocumentRowById(db, documentId, options);
  if (!row) return null;
  const object = await read(row);
  if (object) return { row, object };
  const latest = await getDocumentRowById(db, documentId, options);
  if (!latest) return null;
  if (latest.r2_key === row.r2_key) return { row: latest, object: null };
  return { row: latest, object: await read(latest) };
}

/** R2ObjectBody.text() strips a leading UTF-8 BOM. Reads and exact edits need the original string. */
export async function readOriginalHtml(object: R2ObjectBody): Promise<string> {
  const bytes = await object.arrayBuffer();
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

export async function getDocumentWithContent(
  db: D1Database,
  bucket: R2Bucket,
  viewerOrigin: string,
  documentId: string,
  expectedVersion?: number,
): Promise<DocumentContentResult> {
  const validId = assertValidDocumentId(documentId);
  const loaded = await loadDocumentObject(db, validId, {}, (row) => {
    if (row.format !== 'html') throw new HttpError(400, 'HTML資料のみ取得できます');
    // Check both the initial lookup and a retry after a concurrent replacement.
    if (expectedVersion !== undefined && row.version !== expectedVersion) {
      throw new HttpError(
        409,
        `資料の版が変わりました（指定: v${expectedVersion} / 現在: v${row.version}）。取得済みの断片を破棄し、expected_version を外して先頭から取得し直してください。`,
      );
    }
    return bucket.get(row.r2_key);
  });
  if (!loaded) {
    throw new HttpError(404, '指定された資料が見つかりません');
  }
  if (!loaded.object) {
    throw new HttpError(404, '資料のHTML本体が見つかりません');
  }
  const html = await readOriginalHtml(loaded.object);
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
export function projectListQuery(db: D1Database, compact: boolean) {
  // The console's move/upload menus only need names in recent-activity order.
  const details = compact ? '' : `, p.created_at AS createdAt, p.updated_at AS updatedAt,
    (SELECT count(*) FROM documents WHERE project_id = p.id AND deleted_at IS NULL) AS documentCount`;
  return db.prepare(`
    SELECT p.id, p.name${details} FROM projects p
    WHERE EXISTS (SELECT 1 FROM documents WHERE project_id = p.id AND deleted_at IS NULL)
    ORDER BY (SELECT updated_at FROM documents WHERE project_id = p.id AND deleted_at IS NULL
              ORDER BY updated_at DESC, created_at DESC, id DESC LIMIT 1) DESC, p.name ASC`);
}

/** Chars of search_text read on each side of the earliest match; at least the snippet length (130). */
const SNIPPET_SOURCE_CONTEXT = 130;

interface ListDocumentsOptions {
  format?: DocumentFormat;
  bucket?: R2Bucket;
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
       ORDER BY d.deleted_at DESC, d.updated_at DESC, d.created_at DESC, d.id DESC`,
    )
    .all<SummaryRow>();
  return (result.results ?? []).map((row) => toDocumentSummary(row, viewerOrigin));
}

// The management pages, their counts, and MCP use identical search and tag predicates.
export function documentSelection(
  options: ListDocumentsOptions,
  tokens: string[],
  names: Pick<ProjectSummary, 'id' | 'name'>[],
) {
  const whereClauses: string[] = ['d.deleted_at IS NULL'];
  const params: unknown[] = [];

  if (options.format) {
    whereClauses.push('d.format = ?');
    params.push(options.format);
  }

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

  const needsNames = tokens.length > 0 || Boolean(options.projectName?.trim());
  const projectKeys = needsNames ? names.map(({ id, name }) => ({ id, key: searchKey(name) })) : [];

  if (options.projectName !== undefined && options.projectName.trim() !== '') {
    // Match project names in the Worker with NFKC + lower case, like keyword search does,
    // so full-width / half-width variants of a name select the same project.
    const projectKey = searchKey(normalizeProjectName(options.projectName));
    const matchingIds = projectKeys
      .filter((project) => project.key === projectKey)
      .map((project) => project.id);
    // One JSON parameter keeps any number of matching projects under D1's bound-parameter limit.
    whereClauses.push('d.project_id IN (SELECT value FROM json_each(?))');
    params.push(JSON.stringify(matchingIds));
  }

  // A Worker-supplied lowercase part takes precedence over SQLite's ASCII-only
  // LOWER. Keep the original spelling for snippets and ignore stale lower keys.
  const bodyFor = (token: string) => /[a-z]/.test(token) ? 'COALESCE(folded, LOWER(body))' : 'COALESCE(folded, body)';
  const bodyParts = `(
    SELECT 0 AS part, d.search_text AS body, CASE WHEN d.search_lower_key = d.r2_key THEN d.search_lower END AS folded
    UNION ALL
    SELECT part, search_text, CASE WHEN d.search_lower_key = d.r2_key THEN search_lower END FROM document_search_chunks
    WHERE document_id = d.id AND d.search_indexed_key = d.r2_key
  )`;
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
      `(instr(d.search_meta, ?) > 0${projectClause}
        OR EXISTS (SELECT 1 FROM ${bodyParts} WHERE instr(${bodyFor(token)}, ?) > 0)
        OR EXISTS (SELECT 1 FROM document_tags dt WHERE dt.document_id = d.id AND instr(dt.tag_lower, ?) > 0))`,
    );
    params.push(token);
    if (matchingProjectIds.length > 0) params.push(JSON.stringify(matchingProjectIds));
    params.push(token, token);
  }

  const whereSql = `WHERE ${whereClauses.join(' AND ')}`;
  // Return one small window around the earliest body match, even for multi-part documents.
  const selectParams: unknown[] = [];
  let snippetSourceSql = '';
  if (tokens.length > 0) {
    const firstMatch = tokens.length === 1
      ? `NULLIF(instr(${bodyFor(tokens[0])}, ?), 0)`
      : `(SELECT MIN(NULLIF(instr(${bodyFor(tokens.join(''))}, t.value), 0)) FROM json_each(?) t)`;
    snippetSourceSql = `,
      (SELECT substr(body, max(1, pos - ${SNIPPET_SOURCE_CONTEXT}), ?)
       FROM (SELECT part, body, ${firstMatch} AS pos FROM ${bodyParts})
       WHERE pos IS NOT NULL ORDER BY part LIMIT 1) AS search_text`;
    const longestToken = Math.max(...tokens.map((token) => token.length));
    selectParams.push(SNIPPET_SOURCE_CONTEXT * 2 + longestToken, tokens.length === 1 ? tokens[0] : JSON.stringify(tokens));
  }

  return { whereSql, params, columns: SUMMARY_COLUMNS + snippetSourceSql, selectParams };
}

export const LIST_ORDER = 'd.updated_at DESC, d.created_at DESC, d.id DESC';

export async function listDocuments(
  db: D1Database,
  viewerOrigin: string,
  options: ListDocumentsOptions = {},
): Promise<{ documents: DocumentSummary[]; projects: ProjectSummary[] }> {
  const tokens = [...new Set(tokenizeSearchQuery(options.query ?? ''))];
  if (tokens.length > 0) {
    await backfillSearchIndex(db, options.bucket);
  }
  // MCP needs names for keyword/project matching but never needs the console's counts.
  const projects = options.includeProjects === false ? []
    : (await projectListQuery(db, false).all<ProjectSummary>()).results;
  const needsNames = tokens.length > 0 || Boolean(options.projectName?.trim());
  const names = options.includeProjects === false && needsNames
    ? (await db.prepare('SELECT id, name FROM projects').all<{ id: string; name: string }>()).results
    : projects;
  const { whereSql, params, columns, selectParams } = documentSelection(options, tokens, names);
  let limitSql = '';
  if (options.limit !== undefined) {
    const safeLimit = Math.max(1, Math.min(50, Math.trunc(options.limit)));
    limitSql = 'LIMIT ?';
    params.push(safeLimit);
  }

  const sql = `
    SELECT ${columns}
    FROM documents d
    JOIN projects p ON p.id = d.project_id
    ${whereSql}
    ORDER BY ${LIST_ORDER}
    ${limitSql}
  `;

  const docsResult = await db.prepare(sql).bind(...selectParams, ...params).all<SummaryRow>();

  const documents = (docsResult.results ?? []).map((row) =>
    toDocumentSummary(row, viewerOrigin, tokens),
  );

  return { documents, projects };
}
