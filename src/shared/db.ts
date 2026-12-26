import {
  assertValidDocumentId,
  HttpError,
  normalizeIdempotencyKey,
  normalizeSource,
  normalizeSummary,
  normalizeTags,
  prepareHtmlEdits,
  requireProjectName,
  requireTitle,
  validateHtmlPayload,
} from './document-input.js';
import { TRASH_RETENTION_MS } from './document-limits.js';
import {
  buildViewerUrl,
  getDocumentRowById,
  parseTagsJson,
  readOriginalHtml,
  rowSource,
  rowSummary,
  toDocumentSummary,
} from './document-queries.js';
import { searchChunkStatements, searchLower, searchParts } from './document-search.js';
import { buildSearchMeta, generateRandomId, searchKey, sha256Hex } from './html.js';
import { writeListingBatch } from './listing-revision.js';
import { validatePdf } from './pdf.js';
import type {
  CreateDocumentPayload,
  DocumentContent,
  DocumentRow,
  DocumentStatePatch,
  DocumentSummary,
  DocumentWriteResult,
  EditDocumentPayload,
  MoveDocumentPayload,
  UpdateDocumentPayload,
} from './types.js';

export { applyHtmlEdits, HttpError } from './document-input.js';
export { MAX_ADMIN_JSON_BODY_BYTES, TRASH_RETENTION_DAYS } from './document-limits.js';
export {
  buildViewerUrl,
  getDocumentRowById,
  getDocumentWithContent,
  isRowRead,
  listDocuments,
  listTrashedDocuments,
  loadDocumentObject,
  toDocumentSummary,
  trashPurgeAt,
} from './document-queries.js';

const TRASH_PURGE_BATCH_LIMIT = 50;
const R2_PUT_RECHECK_DELAY_MS = 5 * 60_000;

async function ensureProjectByName(
  db: D1Database,
  name: string,
  nowIso: string,
): Promise<{ id: string; name: string }> {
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

function prepareContent(payload: Partial<DocumentContent>, maxHtmlBytes?: number) {
  if (payload.pdf !== undefined) {
    validatePdf(payload.pdf);
    return { format: 'pdf' as const, body: payload.pdf, sizeBytes: payload.pdf.byteLength };
  }
  const { html, sizeBytes } = validateHtmlPayload(payload.html, maxHtmlBytes);
  return { format: 'html' as const, body: html, sizeBytes };
}

async function putDocumentContent(
  db: D1Database,
  bucket: R2Bucket,
  content: ReturnType<typeof prepareContent>,
  meta: { documentId: string; version: number; sha256: string },
): Promise<string> {
  const r2Key = `docs/${meta.documentId}/v${meta.version}-${generateRandomId(8)}.${content.format}`;
  try {
    await bucket.put(r2Key, content.body, {
      sha256: meta.sha256,
      httpMetadata: {
        contentType: content.format === 'pdf' ? 'application/pdf' : 'text/html; charset=utf-8',
        cacheControl: 'no-store',
      },
      customMetadata: {
        documentId: meta.documentId,
        version: String(meta.version),
        sha256: meta.sha256,
      },
    });
  } catch (error) {
    // This new key has never been submitted to D1. If the PUT isn't visible
    // yet, it may finish after our DELETE, so schedule a second cleanup too.
    let visible = false;
    try {
      visible = (await bucket.head(r2Key)) !== null;
    } catch {
      // An inconclusive HEAD also needs the second cleanup.
    }
    await rollbackR2Upload(db, bucket, r2Key, false, { recheck: !visible });
    throw error;
  }
  return r2Key;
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

/** A failed upload may have committed. Only delete immediately when we know it did not. */
async function rollbackR2Upload(
  db: D1Database,
  bucket: R2Bucket,
  r2Key: string,
  referenced: false | null,
  { recheck = false } = {},
): Promise<void> {
  async function tryDeleteOrphan(): Promise<boolean> {
    if (referenced !== false) return false;
    try {
      await bucket.delete(r2Key);
      return true;
    } catch {
      return false;
    }
  }

  if (await tryDeleteOrphan() && !recheck) return;
  const now = Date.now();
  const notBefore = recheck ? new Date(now + R2_PUT_RECHECK_DELAY_MS).toISOString() : null;
  try {
    await db
      .prepare(
        `INSERT OR IGNORE INTO r2_cleanup_queue (r2_key, created_at, not_before)
         SELECT ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM documents WHERE r2_key = ?)`,
      )
      .bind(r2Key, new Date(now).toISOString(), notBefore, r2Key)
      .run();
  } catch {
    // Retry once when D1 is also unavailable. Preserve the original error or idempotent replay.
    if (!(await tryDeleteOrphan()) || recheck) console.error('Failed to schedule R2 cleanup after a document write failure');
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
           AND (q.not_before IS NULL OR q.not_before <= ?)
         ORDER BY q.created_at ASC LIMIT ?`,
      )
      .bind(new Date().toISOString(), limit)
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
  const content = prepareContent(payload, options.maxHtmlBytes);
  const { format, sizeBytes } = content;
  const projectName = requireProjectName(payload.project ?? '');
  const title = requireTitle(payload.title);
  const summary = normalizeSummary(payload.summary);
  const tags = normalizeTags(payload.tags);
  const tagsJson = JSON.stringify(tags);
  const source = normalizeSource(payload.source);
  const cleanIdempotencyKey = normalizeIdempotencyKey(idempotencyKey);

  const contentSha256 = await sha256Hex(content.body);
  const htmlRequestFields = { projectName, title, contentSha256, summary, tags, source };
  const requestHash = await sha256Hex(JSON.stringify(format === 'html' ? htmlRequestFields : { ...htmlRequestFields, format }));

  if (cleanIdempotencyKey) {
    const replay = await findIdempotentReplay(db, viewerOrigin, cleanIdempotencyKey, requestHash);
    if (replay) return replay;
  }

  const nowIso = new Date().toISOString();
  const project = await ensureProjectByName(db, projectName, nowIso);
  const documentId = generateRandomId(16);
  const parts = content.format === 'html' ? searchParts(content.body) : [''];
  const r2Key = await putDocumentContent(db, bucket, content, { documentId, version: 1, sha256: contentSha256 });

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
            id, project_id, title, summary, tags_json, source, search_text, search_lower, search_meta,
            search_indexed_key, search_lower_key, r2_key, content_sha256,
            size_bytes, version, is_favorite, read_version_at, read_state_at,
            created_at, updated_at, format
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, NULL, NULL, ?, ?, ?)`,
        )
        .bind(
          documentId,
          project.id,
          title,
          summary,
          tagsJson,
          source,
          parts[0],
          searchLower(parts[0]),
          buildSearchMeta(title, summary),
          r2Key,
          r2Key,
          r2Key,
          contentSha256,
          sizeBytes,
          nowIso,
          nowIso,
          format,
        ),
      ...searchChunkStatements(db, documentId, r2Key, parts, false),
      ...buildTagInsertStatements(db, documentId, tags),
      db
        .prepare('UPDATE projects SET updated_at = ? WHERE id = ?')
        .bind(nowIso, project.id),
    );

    await writeListingBatch(db, statements);
  } catch (error) {
    const committed = await isR2KeyReferenced(db, r2Key);
    if (committed !== true) {
      await rollbackR2Upload(db, bucket, r2Key, committed);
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
    format,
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
    trashGeneration: 0,
    purgeAt: null,
    created: true,
  };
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

  const content = payload.html !== undefined || payload.pdf !== undefined
    ? prepareContent(payload, options.maxHtmlBytes)
    : null;
  if ((content?.format ?? 'html') !== existing.format) {
    throw new HttpError(400, '同じ形式のファイルでのみ差し替えできます');
  }
  const hasTitle = payload.title !== undefined;
  const hasProject = payload.project !== undefined;
  const hasSummary = payload.summary !== undefined;
  const hasTags = payload.tags !== undefined;

  if (!content && !hasTitle && !hasProject && !hasSummary && !hasTags) {
    throw new HttpError(400, '更新する項目（html / title / project / summary / tags）を1つ以上指定してください');
  }

  const nowIso = new Date(Math.max(Date.now(), Date.parse(existing.updated_at) + 1)).toISOString();

  // Only change project_id when explicitly requested, so a concurrent move in the console is kept.
  const requestedProject = hasProject
    ? await ensureProjectByName(db, requireProjectName(payload.project ?? ''), nowIso)
    : null;

  const nextTitle = hasTitle ? requireTitle(payload.title) : existing.title;
  const nextSummary = hasSummary ? normalizeSummary(payload.summary) : rowSummary(existing);
  const nextTags = hasTags ? normalizeTags(payload.tags) : parseTagsJson(existing.tags_json);
  const nextTagsJson = JSON.stringify(nextTags);
  const nextSearchMeta = buildSearchMeta(nextTitle, nextSummary);
  const nextVersion = existing.version + 1;

  if (content) {
    const { sizeBytes } = content;
    const parts = content.format === 'html' ? searchParts(content.body) : [''];
    const contentSha256 = await sha256Hex(content.body);

    // 1. Write new version under a distinct R2 key so the old version stays intact on failure.
    const nextR2Key = await putDocumentContent(db, bucket, content, { documentId: validId, version: nextVersion, sha256: contentSha256 });

    // 2. Atomically switch D1 pointer to newR2Key and schedule oldR2Key for cleanup.
    //    User state columns (is_favorite, read_version_at, source) are preserved.
    let committed: boolean;
    try {
      const guarded = buildVersionGuardedStatements(db, validId, existing.version, {
        tags: hasTags ? nextTags : undefined,
        supersededR2Key: existing.r2_key,
        nowIso,
      });
      const results = await writeListingBatch(db, [
        ...guarded,
        db
          .prepare(
            `UPDATE documents
             SET project_id = COALESCE(?, project_id),
                 title = ?,
                 summary = ?,
                 tags_json = ?,
                 search_text = ?,
                 search_lower = ?,
                 search_meta = ?,
                 search_indexed_key = ?,
                 search_lower_key = ?,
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
            parts[0],
            searchLower(parts[0]),
            nextSearchMeta,
            nextR2Key,
            nextR2Key,
            nextR2Key,
            contentSha256,
            sizeBytes,
            nextVersion,
            nowIso,
            validId,
            existing.version,
          ),
        ...searchChunkStatements(db, validId, nextR2Key, parts, true),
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
        await rollbackR2Upload(db, bucket, nextR2Key, referenced);
        throw error;
      }
      committed = true;
    }
    if (!committed) {
      await rollbackR2Upload(db, bucket, nextR2Key, false);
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
    const results = await writeListingBatch(db, [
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
                 WHEN julianday(read_version_at) >= julianday(updated_at) THEN ?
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
    format: existing.format,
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
  const { edits, ...changes } = payload;
  if (!Number.isInteger(changes.expectedVersion) || changes.expectedVersion < 1) {
    throw new HttpError(400, 'expected_version は1以上の整数で指定してください');
  }
  const applyEdits = prepareHtmlEdits(edits);

  const existing = await getDocumentRowById(db, validId);
  if (!existing) {
    throw new HttpError(404, '編集対象の資料が見つかりません');
  }
  if (existing.format !== 'html') throw new HttpError(400, 'HTML資料のみ編集できます');
  if (existing.version !== changes.expectedVersion) {
    throw new HttpError(
      409,
      `バージョンが一致しません（指定: v${changes.expectedVersion} / 現在: v${existing.version}）。最新の本文を取得してから再実行してください`,
    );
  }

  const object = await bucket.get(existing.r2_key);
  if (!object) {
    const latest = await getDocumentRowById(db, validId);
    if (latest && latest.version !== changes.expectedVersion) {
      throw new HttpError(
        409,
        `バージョンが一致しません（指定: v${changes.expectedVersion} / 現在: v${latest.version}）。最新の本文を取得してから再実行してください`,
      );
    }
    throw new HttpError(404, '資料のHTML本体が見つかりません');
  }

  const html = applyEdits(await readOriginalHtml(object));
  return updateDocument(db, bucket, viewerOrigin, validId, { ...changes, html }, options);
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
    const shownAt = new Date(patch.readUpdatedAt).toISOString();
    assignments.push(
      `read_version_at = CASE
         WHEN read_version_at IS NULL OR julianday(read_version_at) < julianday(MIN(?, updated_at)) THEN MIN(?, updated_at)
         ELSE read_version_at
       END`,
      'read_state_at = ?',
    );
    params.push(shownAt, shownAt, nowIso);
  } else if (patch.isRead !== undefined) {
    assignments.push(patch.isRead ? 'read_version_at = updated_at' : 'read_version_at = NULL', 'read_state_at = ?');
    params.push(nowIso);
  }

  if (assignments.length > 0) {
    await writeListingBatch(db, [
      db.prepare(`UPDATE documents SET ${assignments.join(', ')} WHERE id = ? AND deleted_at IS NULL`)
        .bind(...params, documentId),
    ]);
  }

  const updated = await getDocumentRowById(db, documentId);
  if (!updated) {
    throw new HttpError(404, '資料が見つかりません');
  }
  return toDocumentSummary(updated, viewerOrigin);
}

export async function markDocumentReadByViewer(db: D1Database, documentId: string, updatedAt: string): Promise<void> {
  const nowIso = new Date().toISOString();
  const shownAt = new Date(updatedAt).toISOString();
  await writeListingBatch(db, [
    db.prepare(
      `UPDATE documents
       SET read_version_at = ?, read_state_at = ?
       WHERE id = ? AND deleted_at IS NULL AND (read_version_at IS NULL OR julianday(read_version_at) < julianday(?))`,
    ).bind(shownAt, nowIso, documentId, shownAt),
  ]);
}

export async function moveDocumentProject(
  db: D1Database,
  viewerOrigin: string,
  documentId: string,
  target: MoveDocumentPayload,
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
    destination = await ensureProjectByName(db, requireProjectName(target.projectName), nowIso);
  } else {
    throw new HttpError(400, '移動先のプロジェクトを指定してください');
  }

  await writeListingBatch(db, [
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
  const generation = existing.trash_generation + 1;
  const results = await writeListingBatch(db, [
    db
      .prepare(
        `UPDATE documents SET deleted_at = ?, trash_generation = ?
         WHERE id = ? AND version = ? AND trash_generation = ? AND deleted_at IS NULL`,
      )
      .bind(nowIso, generation, documentId, existing.version, existing.trash_generation),
    db
      .prepare(
        'DELETE FROM ingest_idempotency WHERE document_id = ? AND EXISTS (SELECT 1 FROM documents WHERE id = ? AND deleted_at = ?)',
      )
      .bind(documentId, documentId, nowIso),
  ]);
  if ((results[0]?.meta?.changes ?? 0) !== 1) {
    throw new HttpError(409, '資料が同時に更新されたため削除を中止しました。再度確認してください');
  }

  // Undo must target this write, even if another tab restores and trashes the row before we respond.
  return toDocumentSummary({ ...existing, deleted_at: nowIso, trash_generation: generation }, viewerOrigin);
}

/** Restore only the trash entry shown to the owner. A new entry may have the same version and timestamp. */
export async function restoreDocument(
  db: D1Database,
  viewerOrigin: string,
  documentId: string,
  expectedVersion: number,
  expectedTrashGeneration: number,
): Promise<DocumentSummary> {
  const [result] = await writeListingBatch(db, [
    db.prepare(
      `UPDATE documents SET deleted_at = NULL
       WHERE id = ? AND version = ? AND trash_generation = ? AND deleted_at IS NOT NULL`,
    ).bind(documentId, expectedVersion, expectedTrashGeneration),
  ]);
  if ((result.meta?.changes ?? 0) !== 1) {
    const current = await getDocumentRowById(db, documentId, { includeTrashed: true });
    if (current?.deleted_at) {
      throw new HttpError(409, 'ゴミ箱の内容が変わったため復元できません。一覧を再読み込みして確認してください');
    }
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

function purgeStatements(db: D1Database, row: PurgeTarget, nowIso: string, generation?: number): D1PreparedStatement[] {
  const remove = 'DELETE FROM documents WHERE id = ? AND deleted_at = ? AND version = ?';
  return [
    generation === undefined
      ? db.prepare(remove).bind(row.id, row.deleted_at, row.version)
      : db.prepare(`${remove} AND trash_generation = ?`).bind(row.id, row.deleted_at, row.version, generation),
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

function didPurgeDocument(result: D1Result | undefined): boolean {
  // The DELETE targets one primary key, but D1 also counts cascaded tags and search chunks.
  return (result?.meta?.changes ?? 0) > 0;
}

async function purgeTrashedRow(db: D1Database, bucket: R2Bucket, row: DocumentRow): Promise<boolean> {
  const results = await writeListingBatch(db, purgeStatements(db, row, new Date().toISOString(), row.trash_generation));
  if (!didPurgeDocument(results[0])) {
    return false;
  }

  await deleteSupersededR2Key(db, bucket, row.r2_key);
  return true;
}

/**
 * Permanently deletes one trashed document from the console ("今すぐ完全に削除").
 * Two trash entries can have the same timestamp and content version.
 */
export async function deleteDocumentWithTitleCheck(
  db: D1Database,
  bucket: R2Bucket,
  documentId: string,
  confirmTitle: string,
  expectedVersion: number,
  expectedTrashGeneration: number,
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
  if (expectedVersion !== existing.version || expectedTrashGeneration !== existing.trash_generation) {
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
    const batches = rows.map((row) => purgeStatements(db, row, nowIso));
    const results = await writeListingBatch(db, batches.flat());
    const statementsPerRow = batches[0].length;
    purged = rows.filter((_, index) => didPurgeDocument(results[index * statementsPerRow])).length;
  }
  // Purged rows queued their R2 keys; leave room for keys queued earlier.
  await flushPendingR2Cleanups(db, bucket, TRASH_PURGE_BATCH_LIMIT * 2);
  return { purged };
}
