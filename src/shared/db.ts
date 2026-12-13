import {
  buildSearchMeta,
  buildSearchSnippet,
  extractSearchText,
  generateRandomId,
  normalizeForSearch,
  searchKey,
  sha256Hex,
  tokenizeSearchQuery,
} from './html.js';
import type {
  DocumentContentResult,
  DocumentHtmlEdit,
  DocumentRow,
  DocumentStatePatch,
  DocumentSummary,
  CreateDocumentPayload,
  DocumentWriteResult,
  EditDocumentPayload,
  UpdateDocumentPayload,
  ProjectSummary,
} from './types.js';

const MAX_HTML_BYTES = 10 * 1024 * 1024; // 10 MiB (storage ceiling)
export const DEFAULT_MCP_MAX_HTML_BYTES = 5 * 1024 * 1024; // 5 MiB (MCP default ceiling)
export const MAX_ADMIN_HTML_BYTES = DEFAULT_MCP_MAX_HTML_BYTES; // 5 MiB (Admin upload ceiling)
export const MAX_ADMIN_JSON_BODY_BYTES = 7 * 1024 * 1024; // 7 MiB raw JSON body ceiling for Admin upload
export const DEFAULT_MCP_GET_DOCUMENT_MAX_CHARS = 200_000;
export const MAX_DOCUMENT_EDITS = 200;
export const MAX_TITLE_LENGTH = 200;
export const MAX_PROJECT_NAME_LENGTH = 120;
export const MAX_SUMMARY_LENGTH = 1000;
export const MAX_SOURCE_LENGTH = 64;
export const MAX_TAGS_COUNT = 20;
export const MAX_TAG_LENGTH = 50;
export const MAX_IDEMPOTENCY_KEY_LENGTH = 128;
export const DOCUMENT_ID_PATTERN = /^[A-Za-z0-9_-]{6,64}$/;

// Keep storage details out of list queries. Keyword searches add only a window of search_text.
type SummaryRow = Omit<DocumentRow, 'r2_key' | 'content_sha256' | 'read_state_at'>;
const SUMMARY_COLUMNS = `d.id, d.project_id, d.title, d.summary, d.tags_json, d.source,
  d.size_bytes, d.version, d.is_favorite, d.read_version_at, d.created_at, d.updated_at,
  d.deleted_at, p.name AS project_name`;

/** Days a trashed document stays restorable before the daily purge removes it permanently. */
export const TRASH_RETENTION_DAYS = 30;
const TRASH_RETENTION_MS = TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000;
const TRASH_PURGE_BATCH_LIMIT = 50;

export function trashPurgeAt(deletedAt: string): string {
  return new Date(Date.parse(deletedAt) + TRASH_RETENTION_MS).toISOString();
}

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function buildViewerUrl(viewerOrigin: string, documentId: string): string {
  const base = viewerOrigin.replace(/\/+$/, '');
  return `${base}/d/${encodeURIComponent(documentId)}`;
}

function assertNoNullByte(value: string, label: string): void {
  if (value.includes('\u0000')) {
    throw new HttpError(400, `${label}に不正な制御文字が含まれています`);
  }
}

function assertValidDocumentId(raw: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!DOCUMENT_ID_PATTERN.test(trimmed)) {
    throw new HttpError(400, '資料IDの形式が正しくありません');
  }
  return trimmed;
}

function normalizeProjectName(raw: string): string {
  assertNoNullByte(raw, 'プロジェクト名');
  return raw.replace(/\s+/g, ' ').trim();
}

/** Normalized project name that must be non-empty and within the length limit. */
function requireProjectName(raw: string): string {
  const name = normalizeProjectName(raw);
  if (!name) {
    throw new HttpError(400, 'プロジェクト名を指定してください');
  }
  if (name.length > MAX_PROJECT_NAME_LENGTH) {
    throw new HttpError(400, `プロジェクト名は${MAX_PROJECT_NAME_LENGTH}文字以内にしてください`);
  }
  return name;
}

/** Normalized title that must be non-empty and within the length limit. */
function requireTitle(raw: unknown): string {
  const title = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
  assertNoNullByte(title, 'タイトル');
  if (!title) {
    throw new HttpError(400, 'タイトルを指定してください');
  }
  if (title.length > MAX_TITLE_LENGTH) {
    throw new HttpError(400, `タイトルは${MAX_TITLE_LENGTH}文字以内にしてください`);
  }
  return title;
}

function normalizeSummary(raw?: string | null): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw !== 'string') {
    throw new HttpError(400, '概要は文字列で指定してください');
  }
  assertNoNullByte(raw, '概要');
  const cleaned = raw.replace(/\r\n?/g, '\n').trim();
  if (cleaned.length > MAX_SUMMARY_LENGTH) {
    throw new HttpError(400, `概要は${MAX_SUMMARY_LENGTH}文字以内にしてください`);
  }
  return cleaned;
}

function normalizeTags(raw?: string[] | null): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new HttpError(400, 'タグは文字列の配列で指定してください');
  }
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') {
      throw new HttpError(400, 'タグの各要素は文字列で指定してください');
    }
    assertNoNullByte(item, 'タグ');
    const clean = item.replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    if (clean.length > MAX_TAG_LENGTH) {
      throw new HttpError(400, `各タグは${MAX_TAG_LENGTH}文字以内にしてください`);
    }
    const key = searchKey(clean);
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(clean);
    if (normalized.length > MAX_TAGS_COUNT) {
      throw new HttpError(400, `タグは${MAX_TAGS_COUNT}個以内にしてください`);
    }
  }
  return normalized;
}

function normalizeSource(raw?: string | null): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new HttpError(400, 'sourceは文字列で指定してください');
  }
  assertNoNullByte(raw, 'source');
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  if (clean.length > MAX_SOURCE_LENGTH) {
    throw new HttpError(400, `sourceは${MAX_SOURCE_LENGTH}文字以内にしてください`);
  }
  return clean;
}

function normalizeIdempotencyKey(raw?: string | null): string | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new HttpError(400, 'idempotency_keyは文字列で指定してください');
  }
  const clean = raw.trim();
  if (!clean) return null;
  if (/[\u0000-\u001f\u007f]/.test(clean)) {
    throw new HttpError(400, 'idempotency_keyに制御文字は使用できません');
  }
  if (clean.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
    throw new HttpError(400, `idempotency_keyは${MAX_IDEMPOTENCY_KEY_LENGTH}文字以内にしてください`);
  }
  return clean;
}

function parseTagsJson(raw?: string | null): string[] {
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

function rowSummary(row: Pick<DocumentRow, 'summary'>): string {
  return typeof row.summary === 'string' ? row.summary : '';
}

function rowSource(row: Pick<DocumentRow, 'source'>): string | null {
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

async function ensureProjectByName(
  db: D1Database,
  rawName: string,
  nowIso: string,
): Promise<{ id: string; name: string }> {
  const name = requireProjectName(rawName);

  const existing = await db
    .prepare('SELECT id, name FROM projects WHERE name = ?')
    .bind(name)
    .first<{ id: string; name: string }>();
  if (existing) return existing;

  const newId = `prj_${generateRandomId(12)}`;
  // INSERT OR IGNORE protects against a concurrent creation race on UNIQUE(name).
  await db
    .prepare('INSERT OR IGNORE INTO projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .bind(newId, name, nowIso, nowIso)
    .run();

  const resolved = await db
    .prepare('SELECT id, name FROM projects WHERE name = ?')
    .bind(name)
    .first<{ id: string; name: string }>();
  if (!resolved) {
    throw new Error('Failed to create or load project');
  }
  return resolved;
}

function validateHtmlPayload(
  html: unknown,
  maxBytes = MAX_HTML_BYTES,
): { html: string; sizeBytes: number } {
  if (typeof html !== 'string' || !html.trim()) {
    throw new HttpError(400, 'HTML本文が空です');
  }
  assertNoNullByte(html, 'HTML本文');
  if (!/<[a-z!][^>]*>/i.test(html)) {
    throw new HttpError(400, '有効なHTMLタグを含むHTML文字列を指定してください');
  }
  const sizeBytes = new TextEncoder().encode(html).byteLength;
  if (sizeBytes > maxBytes) {
    const limitLabel = maxBytes >= 1024 * 1024
      ? `${(maxBytes / (1024 * 1024)).toFixed(maxBytes % (1024 * 1024) === 0 ? 0 : 1)}MB`
      : `${maxBytes} bytes`;
    throw new HttpError(413, `HTMLサイズの上限（${limitLabel}）を超えています`);
  }
  return { html, sizeBytes };
}

function buildTagInsertStatements(
  db: D1Database,
  documentId: string,
  tags: string[],
): D1PreparedStatement[] {
  return tags.map((tag) =>
    db
      .prepare('INSERT OR IGNORE INTO document_tags (document_id, tag, tag_lower) VALUES (?, ?, ?)')
      .bind(documentId, tag, searchKey(tag)),
  );
}

/** Writes an HTML version under its own immutable key. */
async function putDocumentHtml(
  bucket: R2Bucket,
  r2Key: string,
  html: string,
  meta: { documentId: string; version: number; sha256: string },
): Promise<void> {
  await bucket.put(r2Key, html, {
    httpMetadata: {
      contentType: 'text/html; charset=utf-8',
      cacheControl: 'no-store',
    },
    customMetadata: {
      documentId: meta.documentId,
      version: String(meta.version),
      sha256: meta.sha256,
    },
  });
}

function newR2Key(documentId: string, version: number): string {
  return `docs/${documentId}/v${version}-${generateRandomId(8)}.html`;
}

/** Deletes an R2 object whose row no longer references it; on failure it stays in r2_cleanup_queue. */
async function deleteSupersededR2Key(db: D1Database, bucket: R2Bucket, r2Key: string): Promise<void> {
  try {
    await bucket.delete(r2Key);
    await db.prepare('DELETE FROM r2_cleanup_queue WHERE r2_key = ?').bind(r2Key).run();
  } catch {
    // Left in r2_cleanup_queue for flushPendingR2Cleanups.
  }
}

/**
 * After a D1 write batch threw, tells whether a document row references `r2Key`. D1 can report an error
 * for a write that did commit (e.g. the response was lost), so the object is only deleted on `false`.
 * Returns null when D1 can't answer; the caller must then keep the object.
 */
async function isR2KeyReferenced(db: D1Database, r2Key: string): Promise<boolean | null> {
  try {
    const row = await db.prepare('SELECT 1 AS found FROM documents WHERE r2_key = ?').bind(r2Key).first();
    return row !== null;
  } catch {
    return null;
  }
}

/**
 * Statements that must only take effect when the optimistic `UPDATE documents ... WHERE version = ?`
 * in the same batch succeeds. They run *before* that UPDATE and are guarded by the same version
 * condition: a D1 batch is a single transaction, so if the guard holds here the UPDATE also applies,
 * and if a concurrent update already bumped the version, every guarded statement is a no-op.
 */
function buildVersionGuardedStatements(
  db: D1Database,
  documentId: string,
  expectedVersion: number,
  options: { tags?: string[]; supersededR2Key?: string; nowIso: string },
): D1PreparedStatement[] {
  const guard = 'EXISTS (SELECT 1 FROM documents WHERE id = ? AND version = ? AND deleted_at IS NULL)';
  const statements: D1PreparedStatement[] = [];
  if (options.tags) {
    statements.push(
      db
        .prepare(`DELETE FROM document_tags WHERE document_id = ? AND ${guard}`)
        .bind(documentId, documentId, expectedVersion),
      ...options.tags.map((tag) =>
        db
          .prepare(
            `INSERT OR IGNORE INTO document_tags (document_id, tag, tag_lower) SELECT ?, ?, ? WHERE ${guard}`,
          )
          .bind(documentId, tag, searchKey(tag), documentId, expectedVersion),
      ),
    );
  }
  if (options.supersededR2Key) {
    statements.push(
      db
        .prepare(`INSERT OR IGNORE INTO r2_cleanup_queue (r2_key, created_at) SELECT ?, ? WHERE ${guard}`)
        .bind(options.supersededR2Key, options.nowIso, documentId, expectedVersion),
    );
  }
  return statements;
}

/**
 * Deletes queued R2 objects in one R2 call and one D1 call. A key a document still references is never
 * deleted, so a queue entry can't remove a live body.
 */
async function flushPendingR2Cleanups(db: D1Database, bucket: R2Bucket, limit = 10): Promise<void> {
  try {
    const queued = await db
      .prepare(
        `SELECT q.r2_key FROM r2_cleanup_queue q
         WHERE NOT EXISTS (SELECT 1 FROM documents d WHERE d.r2_key = q.r2_key)
         ORDER BY q.created_at ASC LIMIT ?`,
      )
      .bind(limit)
      .all<{ r2_key: string }>();
    const keys = (queued.results ?? []).map((row) => row.r2_key);
    if (keys.length === 0) return;
    await bucket.delete(keys);
    await db
      .prepare('DELETE FROM r2_cleanup_queue WHERE r2_key IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify(keys))
      .run();
  } catch {
    // Cleanup is best-effort and must not break user-facing requests; failed keys stay queued.
  }
}

type CreateDocumentResult = DocumentSummary & { created: boolean };

async function findIdempotentReplay(
  db: D1Database,
  viewerOrigin: string,
  idempotencyKey: string,
  requestHash: string,
): Promise<CreateDocumentResult | null> {
  const previous = await db
    .prepare('SELECT document_id, request_hash FROM ingest_idempotency WHERE idempotency_key = ?')
    .bind(idempotencyKey)
    .first<{ document_id: string; request_hash: string }>();
  if (!previous) return null;
  if (previous.request_hash !== requestHash) {
    throw new HttpError(409, '同じ Idempotency-Key で異なる内容が送信されました');
  }
  const existingDoc = await getDocumentRowById(db, previous.document_id);
  if (!existingDoc) return null;
  return { ...toDocumentSummary(existingDoc, viewerOrigin), created: false };
}

interface WriteDocumentOptions {
  maxHtmlBytes?: number;
}

export async function createDocument(
  db: D1Database,
  bucket: R2Bucket,
  viewerOrigin: string,
  payload: CreateDocumentPayload,
  idempotencyKey?: string | null,
  options: WriteDocumentOptions = {},
): Promise<CreateDocumentResult> {
  const { html, sizeBytes } = validateHtmlPayload(payload.html, options.maxHtmlBytes ?? MAX_HTML_BYTES);
  const projectName = requireProjectName(payload.project ?? '');
  const title = requireTitle(payload.title);
  const summary = normalizeSummary(payload.summary);
  const tags = normalizeTags(payload.tags);
  const tagsJson = JSON.stringify(tags);
  const source = normalizeSource(payload.source);
  const cleanIdempotencyKey = normalizeIdempotencyKey(idempotencyKey);

  const contentSha256 = await sha256Hex(html);
  const requestHash = await sha256Hex(
    JSON.stringify({ projectName, title, contentSha256, summary, tags, source }),
  );

  if (cleanIdempotencyKey) {
    const replay = await findIdempotentReplay(db, viewerOrigin, cleanIdempotencyKey, requestHash);
    if (replay) return replay;
  }

  const nowIso = new Date().toISOString();
  const project = await ensureProjectByName(db, projectName, nowIso);
  const documentId = generateRandomId(16);
  const r2Key = newR2Key(documentId, 1);
  const searchText = extractSearchText(html);

  // 1. Write HTML object to R2 first under an immutable key.
  await putDocumentHtml(bucket, r2Key, html, { documentId, version: 1, sha256: contentSha256 });

  // 2. Atomically insert D1 metadata (+ optional idempotency & tags records).
  try {
    const statements: D1PreparedStatement[] = [];
    if (cleanIdempotencyKey) {
      // Plain INSERT: a concurrent request with the same key hits the PRIMARY KEY constraint,
      // which aborts this whole batch (D1 batches are transactional).
      statements.push(
        db
          .prepare(
            'INSERT INTO ingest_idempotency (idempotency_key, document_id, request_hash, created_at) VALUES (?, ?, ?, ?)',
          )
          .bind(cleanIdempotencyKey, documentId, requestHash, nowIso),
      );
    }
    statements.push(
      db
        .prepare(
          `INSERT INTO documents (
            id, project_id, title, summary, tags_json, source, search_text, search_meta, r2_key, content_sha256,
            size_bytes, version, is_favorite, read_version_at, read_state_at,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, NULL, NULL, ?, ?)`,
        )
        .bind(
          documentId,
          project.id,
          title,
          summary,
          tagsJson,
          source,
          searchText,
          buildSearchMeta(title, summary),
          r2Key,
          contentSha256,
          sizeBytes,
          nowIso,
          nowIso,
        ),
      ...buildTagInsertStatements(db, documentId, tags),
      db
        .prepare('UPDATE projects SET updated_at = ? WHERE id = ?')
        .bind(nowIso, project.id),
    );

    await db.batch(statements);
  } catch (error) {
    const committed = await isR2KeyReferenced(db, r2Key);
    if (committed !== true) {
      // Roll back the orphaned R2 object only when D1 confirms no row references it.
      if (committed === false) await bucket.delete(r2Key).catch(() => {});
      // A concurrent request with the same key committed first: return its document instead.
      if (cleanIdempotencyKey) {
        const replay = await findIdempotentReplay(db, viewerOrigin, cleanIdempotencyKey, requestHash);
        if (replay) return replay;
      }
      throw error;
    }
    // The batch committed and only its response was lost: the registration succeeded.
  }

  await flushPendingR2Cleanups(db, bucket);

  // Return the state committed by this registration even if another request has since changed it.
  return {
    id: documentId,
    title,
    projectId: project.id,
    projectName: project.name,
    summary,
    tags,
    source,
    viewerUrl: buildViewerUrl(viewerOrigin, documentId),
    version: 1,
    sizeBytes,
    isFavorite: false,
    isRead: false,
    isUnread: true,
    readVersionAt: null,
    createdAt: nowIso,
    updatedAt: nowIso,
    deletedAt: null,
    purgeAt: null,
    created: true,
  };
}

function validateDocumentEdits(edits: unknown): DocumentHtmlEdit[] {
  if (!Array.isArray(edits) || edits.length === 0) {
    throw new HttpError(400, 'edits には1件以上の置換ペアを指定してください');
  }
  if (edits.length > MAX_DOCUMENT_EDITS) {
    throw new HttpError(400, `edits は1回あたり${MAX_DOCUMENT_EDITS}件以内にしてください`);
  }
  const normalized: DocumentHtmlEdit[] = [];
  for (let i = 0; i < edits.length; i += 1) {
    const item = edits[i] as Record<string, unknown> | null | undefined;
    if (!item || typeof item !== 'object' || typeof item.oldStr !== 'string' || typeof item.newStr !== 'string') {
      throw new HttpError(400, `edits[${i}] には文字列の old_str と new_str を指定してください`);
    }
    if (item.oldStr.length === 0) {
      throw new HttpError(400, `edits[${i}] の old_str が空です`);
    }
    assertNoNullByte(item.oldStr, `edits[${i}].old_str`);
    assertNoNullByte(item.newStr, `edits[${i}].new_str`);
    if (item.oldStr === item.newStr) {
      throw new HttpError(400, `edits[${i}] の old_str と new_str が同じです`);
    }
    normalized.push({ oldStr: item.oldStr, newStr: item.newStr });
  }
  return normalized;
}

/**
 * Applies ordered exact-substring replacements atomically in memory.
 * Rejects the entire batch if any `oldStr` does not match exactly once.
 * Uses `slice` rather than `String.prototype.replace` so `$&`/`$1`/`$$` in HTML/JS stay literal.
 */
export function applyHtmlEdits(html: string, edits: DocumentHtmlEdit[]): string {
  const validated = validateDocumentEdits(edits);
  let current = html;
  for (let i = 0; i < validated.length; i += 1) {
    const { oldStr, newStr } = validated[i];
    const firstIndex = current.indexOf(oldStr);
    if (firstIndex === -1) {
      throw new HttpError(400, `edits[${i}] の old_str が本文内に見つかりませんでした`);
    }
    const secondIndex = current.indexOf(oldStr, firstIndex + 1);
    if (secondIndex !== -1) {
      let matchCount = 2;
      let cursor = secondIndex + 1;
      while (matchCount < 20) {
        const nextIndex = current.indexOf(oldStr, cursor);
        if (nextIndex === -1) break;
        matchCount += 1;
        cursor = nextIndex + 1;
      }
      const countLabel = matchCount >= 20 ? '20か所以上' : `${matchCount}か所`;
      throw new HttpError(
        400,
        `edits[${i}] の old_str が本文内で${countLabel}一致しました。前後の文脈を含めて1か所だけに特定してください`,
      );
    }
    current = current.slice(0, firstIndex) + newStr + current.slice(firstIndex + oldStr.length);
  }
  return current;
}

export async function updateDocument(
  db: D1Database,
  bucket: R2Bucket,
  viewerOrigin: string,
  documentId: string,
  payload: UpdateDocumentPayload,
  options: WriteDocumentOptions = {},
): Promise<DocumentWriteResult> {
  const validId = assertValidDocumentId(documentId);
  if (payload.expectedVersion !== undefined) {
    if (!Number.isInteger(payload.expectedVersion) || payload.expectedVersion < 1) {
      throw new HttpError(400, 'expectedVersion は1以上の整数で指定してください');
    }
  }
  const existing = await getDocumentRowById(db, validId);
  if (!existing) {
    throw new HttpError(404, '更新対象の資料が見つかりません');
  }
  if (payload.expectedVersion !== undefined && existing.version !== payload.expectedVersion) {
    throw new HttpError(
      409,
      `資料がすでに更新されています（指定: v${payload.expectedVersion} / 現在: v${existing.version}）。最新の状態を確認してから再実行してください`,
    );
  }

  const hasHtml = payload.html !== undefined;
  const hasTitle = payload.title !== undefined;
  const hasProject = payload.project !== undefined;
  const hasSummary = payload.summary !== undefined;
  const hasTags = payload.tags !== undefined;

  if (!hasHtml && !hasTitle && !hasProject && !hasSummary && !hasTags) {
    throw new HttpError(400, '更新する項目（html / title / project / summary / tags）を1つ以上指定してください');
  }

  const nowIso = new Date().toISOString();

  // Only change project_id when explicitly requested, so a concurrent move in the console is kept.
  const requestedProject = hasProject
    ? await ensureProjectByName(db, payload.project ?? '', nowIso)
    : null;

  // Omitting `title` keeps the existing title, even when `html` changes.
  const nextTitle = hasTitle ? requireTitle(payload.title) : existing.title;
  const nextSummary = hasSummary ? normalizeSummary(payload.summary) : rowSummary(existing);
  const nextTags = hasTags ? normalizeTags(payload.tags) : parseTagsJson(existing.tags_json);
  const nextTagsJson = JSON.stringify(nextTags);
  const nextSearchMeta = buildSearchMeta(nextTitle, nextSummary);
  const nextVersion = existing.version + 1;

  if (hasHtml) {
    const { html, sizeBytes } = validateHtmlPayload(payload.html, options.maxHtmlBytes ?? MAX_HTML_BYTES);
    const contentSha256 = await sha256Hex(html);
    const searchText = extractSearchText(html);
    const nextR2Key = newR2Key(validId, nextVersion);

    // 1. Write new version under a distinct R2 key so the old version stays intact on failure.
    await putDocumentHtml(bucket, nextR2Key, html, { documentId: validId, version: nextVersion, sha256: contentSha256 });

    // 2. Atomically switch D1 pointer to newR2Key and schedule oldR2Key for cleanup.
    //    User state columns (is_favorite, read_version_at, source) are preserved.
    let committed: boolean;
    try {
      const guarded = buildVersionGuardedStatements(db, validId, existing.version, {
        tags: hasTags ? nextTags : undefined,
        supersededR2Key: existing.r2_key,
        nowIso,
      });
      const results = await db.batch([
        ...guarded,
        db
          .prepare(
            `UPDATE documents
             SET project_id = COALESCE(?, project_id),
                 title = ?,
                 summary = ?,
                 tags_json = ?,
                 search_text = ?,
                 search_meta = ?,
                 r2_key = ?,
                 content_sha256 = ?,
                 size_bytes = ?,
                 version = ?,
                 updated_at = ?
             WHERE id = ? AND version = ? AND deleted_at IS NULL`,
          )
          .bind(
            requestedProject?.id ?? null,
            nextTitle,
            nextSummary,
            nextTagsJson,
            searchText,
            nextSearchMeta,
            nextR2Key,
            contentSha256,
            sizeBytes,
            nextVersion,
            nowIso,
            validId,
            existing.version,
          ),
        db
          .prepare(
            'UPDATE projects SET updated_at = ? WHERE id = (SELECT project_id FROM documents WHERE id = ? AND r2_key = ?)',
          )
          .bind(nowIso, validId, nextR2Key),
      ]);

      committed = (results[guarded.length]?.meta?.changes ?? 0) === 1;
    } catch (error) {
      // D1 can report an error for a batch that committed; keep the new object if the row points to it.
      const referenced = await isR2KeyReferenced(db, nextR2Key);
      if (referenced !== true) {
        if (referenced === false) await bucket.delete(nextR2Key).catch(() => {});
        throw error;
      }
      committed = true;
    }
    if (!committed) {
      await bucket.delete(nextR2Key).catch(() => {});
      throw new HttpError(409, '資料が同時に更新されました。再度お試しください');
    }

    // 3. Delete superseded R2 key immediately (and sweep any queued keys).
    await deleteSupersededR2Key(db, bucket, existing.r2_key);
    await flushPendingR2Cleanups(db, bucket);
  } else {
    // Metadata-only update: keep existing R2 object, preserve read status if already read
    // (advance read_version_at alongside updated_at only when the document was already read).
    const guarded = buildVersionGuardedStatements(db, validId, existing.version, {
      tags: hasTags ? nextTags : undefined,
      nowIso,
    });
    const results = await db.batch([
      ...guarded,
      db
        .prepare(
          `UPDATE documents
           SET project_id = COALESCE(?, project_id),
               title = ?,
               summary = ?,
               tags_json = ?,
               search_meta = ?,
               version = ?,
               read_version_at = CASE
                 WHEN read_version_at IS NOT NULL AND read_version_at >= updated_at THEN ?
                 ELSE read_version_at
               END,
               updated_at = ?
           WHERE id = ? AND version = ? AND deleted_at IS NULL`,
        )
        .bind(
          requestedProject?.id ?? null,
          nextTitle,
          nextSummary,
          nextTagsJson,
          nextSearchMeta,
          nextVersion,
          nowIso,
          nowIso,
          validId,
          existing.version,
        ),
      db
        .prepare(
          'UPDATE projects SET updated_at = ? WHERE id = (SELECT project_id FROM documents WHERE id = ? AND version = ? AND updated_at = ?)',
        )
        .bind(nowIso, validId, nextVersion, nowIso),
    ]);

    const updatedRows = results[guarded.length]?.meta?.changes ?? 0;
    if (updatedRows !== 1) {
      throw new HttpError(409, '資料が同時に更新されました。再度お試しください');
    }
  }

  const current = await getDocumentRowById(db, validId);
  return {
    id: validId,
    title: nextTitle,
    projectId: current?.project_id ?? requestedProject?.id ?? existing.project_id,
    projectName: current?.project_name ?? requestedProject?.name ?? existing.project_name,
    summary: nextSummary,
    tags: nextTags,
    source: rowSource(current ?? existing),
    viewerUrl: buildViewerUrl(viewerOrigin, validId),
    version: nextVersion,
    createdAt: current?.created_at ?? existing.created_at,
    updatedAt: nowIso,
    created: false,
  };
}

export async function editDocument(
  db: D1Database,
  bucket: R2Bucket,
  viewerOrigin: string,
  documentId: string,
  payload: EditDocumentPayload,
  options: WriteDocumentOptions = {},
): Promise<DocumentWriteResult> {
  const validId = assertValidDocumentId(documentId);
  if (!Number.isInteger(payload.expectedVersion) || payload.expectedVersion < 1) {
    throw new HttpError(400, 'expected_version は1以上の整数で指定してください');
  }
  const validatedEdits = validateDocumentEdits(payload.edits);

  const existing = await getDocumentRowById(db, validId);
  if (!existing) {
    throw new HttpError(404, '編集対象の資料が見つかりません');
  }
  if (existing.version !== payload.expectedVersion) {
    throw new HttpError(
      409,
      `バージョンが一致しません（指定: v${payload.expectedVersion} / 現在: v${existing.version}）。最新の本文を取得してから再実行してください`,
    );
  }

  const object = await bucket.get(existing.r2_key);
  if (!object) {
    const latest = await getDocumentRowById(db, validId);
    if (latest && latest.version !== payload.expectedVersion) {
      throw new HttpError(
        409,
        `バージョンが一致しません（指定: v${payload.expectedVersion} / 現在: v${latest.version}）。最新の本文を取得してから再実行してください`,
      );
    }
    throw new HttpError(404, '資料のHTML本体が見つかりません');
  }

  const currentHtml = await object.text();
  const nextHtml = applyHtmlEdits(currentHtml, validatedEdits);

  return updateDocument(
    db,
    bucket,
    viewerOrigin,
    validId,
    {
      expectedVersion: payload.expectedVersion,
      html: nextHtml,
      ...(payload.title !== undefined ? { title: payload.title } : {}),
      ...(payload.project !== undefined ? { project: payload.project } : {}),
      ...(payload.summary !== undefined ? { summary: payload.summary } : {}),
      ...(payload.tags !== undefined ? { tags: payload.tags } : {}),
    },
    options,
  );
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

export async function patchDocumentState(
  db: D1Database,
  viewerOrigin: string,
  documentId: string,
  patch: DocumentStatePatch,
): Promise<DocumentSummary> {
  const nowIso = new Date().toISOString();
  // Update only the columns present in the patch so concurrent changes to other states survive.
  const assignments: string[] = [];
  const params: unknown[] = [];
  if (patch.isFavorite !== undefined) {
    assignments.push('is_favorite = ?');
    params.push(patch.isFavorite ? 1 : 0);
  }
  if (patch.isRead === true && patch.readUpdatedAt !== undefined) {
    // Mark only the version the owner saw as read, so a stale list can't mark a newer revision read.
    assignments.push(
      `read_version_at = CASE
         WHEN read_version_at IS NULL OR read_version_at < MIN(?, updated_at) THEN MIN(?, updated_at)
         ELSE read_version_at
       END`,
      'read_state_at = ?',
    );
    params.push(patch.readUpdatedAt, patch.readUpdatedAt, nowIso);
  } else if (patch.isRead !== undefined) {
    assignments.push(patch.isRead ? 'read_version_at = updated_at' : 'read_version_at = NULL', 'read_state_at = ?');
    params.push(nowIso);
  }

  if (assignments.length > 0) {
    await db
      .prepare(`UPDATE documents SET ${assignments.join(', ')} WHERE id = ? AND deleted_at IS NULL`)
      .bind(...params, documentId)
      .run();
  }

  const updated = await getDocumentRowById(db, documentId);
  if (!updated) {
    throw new HttpError(404, '資料が見つかりません');
  }
  return toDocumentSummary(updated, viewerOrigin);
}

export async function markDocumentReadByViewer(db: D1Database, documentId: string, updatedAt: string): Promise<void> {
  const nowIso = new Date().toISOString();
  await db
    .prepare(
      `UPDATE documents
       SET read_version_at = ?, read_state_at = ?
       WHERE id = ? AND deleted_at IS NULL AND (read_version_at IS NULL OR read_version_at < ?)`,
    )
    .bind(updatedAt, nowIso, documentId, updatedAt)
    .run();
}

export async function moveDocumentProject(
  db: D1Database,
  viewerOrigin: string,
  documentId: string,
  target: { projectId?: string; projectName?: string },
): Promise<DocumentSummary> {
  const existing = await getDocumentRowById(db, documentId);
  if (!existing) {
    throw new HttpError(404, '資料が見つかりません');
  }

  const nowIso = new Date().toISOString();
  let destination: { id: string; name: string } | null = null;

  if (target.projectId) {
    destination = await db
      .prepare('SELECT id, name FROM projects WHERE id = ?')
      .bind(target.projectId)
      .first<{ id: string; name: string }>();
    if (!destination) {
      throw new HttpError(404, '移動先のプロジェクトが見つかりません');
    }
  } else if (target.projectName) {
    destination = await ensureProjectByName(db, target.projectName, nowIso);
  } else {
    throw new HttpError(400, '移動先のプロジェクトを指定してください');
  }

  await db.batch([
    db
      .prepare('UPDATE documents SET project_id = ? WHERE id = ? AND deleted_at IS NULL')
      .bind(destination.id, documentId),
    db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').bind(nowIso, destination.id),
  ]);

  const updated = await getDocumentRowById(db, documentId);
  if (!updated) {
    throw new HttpError(404, '資料が見つかりません');
  }
  return toDocumentSummary(updated, viewerOrigin);
}

/**
 * Moves a live document to the trash. It disappears from the list, search, MCP, and project counts,
 * but keeps its R2 object, URL, and states (favorite / read / project) so it can be restored.
 * The idempotency record is dropped so a retried MCP registration creates a fresh document.
 */
export async function trashDocument(
  db: D1Database,
  viewerOrigin: string,
  documentId: string,
  expectedVersion?: number,
): Promise<DocumentSummary> {
  const existing = await getDocumentRowById(db, documentId);
  if (!existing) {
    throw new HttpError(404, '削除対象の資料が見つかりません');
  }
  if (expectedVersion !== undefined && expectedVersion !== existing.version) {
    throw new HttpError(409, '資料が更新されています。一覧を再読み込みして確認してください');
  }

  const nowIso = new Date().toISOString();
  const results = await db.batch([
    db
      .prepare('UPDATE documents SET deleted_at = ? WHERE id = ? AND version = ? AND deleted_at IS NULL')
      .bind(nowIso, documentId, existing.version),
    db
      .prepare(
        'DELETE FROM ingest_idempotency WHERE document_id = ? AND EXISTS (SELECT 1 FROM documents WHERE id = ? AND deleted_at = ?)',
      )
      .bind(documentId, documentId, nowIso),
  ]);
  if ((results[0]?.meta?.changes ?? 0) !== 1) {
    throw new HttpError(409, '資料が同時に更新されたため削除を中止しました。再度確認してください');
  }

  const trashed = await getDocumentRowById(db, documentId, { includeTrashed: true });
  if (!trashed) {
    throw new HttpError(404, '資料が見つかりません');
  }
  return toDocumentSummary(trashed, viewerOrigin);
}

/** Restores a trashed document with its URL, project, and states intact. */
export async function restoreDocument(
  db: D1Database,
  viewerOrigin: string,
  documentId: string,
): Promise<DocumentSummary> {
  const result = await db
    .prepare('UPDATE documents SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL')
    .bind(documentId)
    .run();
  if ((result.meta?.changes ?? 0) !== 1) {
    throw new HttpError(404, 'ゴミ箱に該当する資料が見つかりません');
  }
  const restored = await getDocumentRowById(db, documentId);
  if (!restored) {
    throw new HttpError(404, '資料が見つかりません');
  }
  return toDocumentSummary(restored, viewerOrigin);
}

/**
 * Permanently removes a trashed row (D1 + R2). The row is deleted only while it is still trashed with
 * the same `deleted_at` and version, so a concurrent restore or revision keeps the document.
 * Follow-up statements run only when the row is gone. Returns whether this call removed it.
 */
type PurgeTarget = Pick<DocumentRow, 'id' | 'r2_key' | 'deleted_at' | 'version'>;

/** Statements per purged row in purgeStatements; the first one deletes the row. */
const PURGE_STATEMENT_COUNT = 4;

function purgeStatements(db: D1Database, row: PurgeTarget, nowIso: string): D1PreparedStatement[] {
  return [
    db.prepare('DELETE FROM documents WHERE id = ? AND deleted_at = ? AND version = ?')
      .bind(row.id, row.deleted_at, row.version),
    db
      .prepare(
        'DELETE FROM document_tags WHERE document_id = ? AND NOT EXISTS (SELECT 1 FROM documents WHERE id = ?)',
      )
      .bind(row.id, row.id),
    db
      .prepare(
        'DELETE FROM ingest_idempotency WHERE document_id = ? AND NOT EXISTS (SELECT 1 FROM documents WHERE id = ?)',
      )
      .bind(row.id, row.id),
    db
      .prepare(
        'INSERT OR IGNORE INTO r2_cleanup_queue (r2_key, created_at) SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM documents WHERE id = ?)',
      )
      .bind(row.r2_key, nowIso, row.id),
  ];
}

async function purgeTrashedRow(db: D1Database, bucket: R2Bucket, row: PurgeTarget): Promise<boolean> {
  const results = await db.batch(purgeStatements(db, row, new Date().toISOString()));
  if ((results[0]?.meta?.changes ?? 0) !== 1) {
    return false;
  }

  await deleteSupersededR2Key(db, bucket, row.r2_key);
  return true;
}

/**
 * Permanently deletes one trashed document from the console ("今すぐ完全に削除").
 * Requires the exact title and version the owner confirmed.
 */
export async function deleteDocumentWithTitleCheck(
  db: D1Database,
  bucket: R2Bucket,
  documentId: string,
  confirmTitle: string,
  expectedVersion: number,
): Promise<{ deletedId: string; title: string }> {
  const existing = await getDocumentRowById(db, documentId, { includeTrashed: true });
  if (!existing) {
    throw new HttpError(404, '削除対象の資料が見つかりません');
  }
  if (!existing.deleted_at) {
    throw new HttpError(409, '完全に削除できるのはゴミ箱内の資料だけです');
  }

  if (confirmTitle.trim() !== existing.title.trim()) {
    throw new HttpError(400, '確認用タイトルが一致しません');
  }
  if (expectedVersion !== existing.version) {
    throw new HttpError(409, '資料が更新されています。一覧を再読み込みして確認してください');
  }

  if (!(await purgeTrashedRow(db, bucket, existing))) {
    throw new HttpError(409, '資料が同時に変更されたため削除を中止しました。再度確認してください');
  }
  await flushPendingR2Cleanups(db, bucket);
  return { deletedId: documentId, title: existing.title };
}

/**
 * Daily Cron job: permanently removes documents trashed more than TRASH_RETENTION_DAYS ago.
 * Bounded per run; any remainder is picked up by the next run. All rows go in one D1 batch and their
 * R2 objects are deleted through the cleanup queue in one R2 call, so a run stays within the free
 * plan's per-invocation limits.
 */
export async function purgeExpiredTrash(
  db: D1Database,
  bucket: R2Bucket,
  now: Date = new Date(),
): Promise<{ purged: number }> {
  const cutoffIso = new Date(now.getTime() - TRASH_RETENTION_MS).toISOString();
  const expired = await db
    .prepare(
      `SELECT id, r2_key, deleted_at, version FROM documents
       WHERE deleted_at IS NOT NULL AND deleted_at <= ?
       ORDER BY deleted_at ASC
       LIMIT ?`,
    )
    .bind(cutoffIso, TRASH_PURGE_BATCH_LIMIT)
    .all<PurgeTarget>();
  const rows = expired.results ?? [];

  let purged = 0;
  if (rows.length > 0) {
    const nowIso = new Date().toISOString();
    const results = await db.batch(rows.flatMap((row) => purgeStatements(db, row, nowIso)));
    purged = rows.filter((_, index) => (results[index * PURGE_STATEMENT_COUNT]?.meta?.changes ?? 0) === 1).length;
  }
  // Purged rows queued their R2 keys; leave room for keys queued earlier.
  await flushPendingR2Cleanups(db, bucket, TRASH_PURGE_BATCH_LIMIT * 2);
  return { purged };
}
