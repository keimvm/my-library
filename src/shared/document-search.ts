import { alignSearchText, buildSearchMeta, extractSearchText, normalizeForSearch, searchSliceBoundary } from './html.js';
import { writeListingBatch } from './listing-revision.js';

// Each UTF-16 unit needs at most three UTF-8 bytes in either column. Even if an
// older Worker writes a 400k-unit first part while a 240k-unit lowercase column
// remains, both fit under D1's 2 MB row limit with room for metadata.
const PART_LENGTH = 240_000;
const OVERLAP = 16_384;

export function searchParts(html: string): string[] {
  const text = alignSearchText(extractSearchText(html));
  const parts: string[] = [];
  let start = 0;
  while (text.length - start > PART_LENGTH) {
    const end = searchSliceBoundary(text, start + PART_LENGTH);
    parts.push(text.slice(start, end));
    start = searchSliceBoundary(text, end - OVERLAP);
  }
  parts.push(text.slice(start));
  return parts;
}

/** SQLite LOWER handles ASCII. Avoid storing a duplicate of most Japanese and English text. */
export function searchLower(text: string): string | null {
  return /(?![A-Z])\p{Changes_When_Lowercased}/u.test(text) ? text.toLowerCase() : null;
}

/** Run after the document write in the same batch. A losing writer never owns the current key. */
export function searchChunkStatements(
  db: D1Database, id: string, key: string, parts: string[], replace: boolean,
): D1PreparedStatement[] {
  const guard = `EXISTS (SELECT 1 FROM documents WHERE id = ? AND r2_key = ? AND deleted_at IS NULL
    AND search_indexed_key = r2_key AND search_lower_key = r2_key)`;
  const statements: D1PreparedStatement[] = [];
  if (replace) {
    statements.push(db.prepare(`DELETE FROM document_search_chunks WHERE document_id = ? AND ${guard}`).bind(id, id, key));
  }
  for (let part = 1; part < parts.length; part++) {
    statements.push(db.prepare(
      `INSERT INTO document_search_chunks (document_id, part, search_text, search_lower)
       SELECT ?, ?, ?, ? WHERE ${guard}`,
    ).bind(id, part, parts[part], searchLower(parts[part]), id, key));
  }
  return statements;
}

/** Rebuild a bounded number of older indexes on keyword searches, never on list refreshes. */
export async function backfillSearchIndex(db: D1Database, bucket?: R2Bucket): Promise<void> {
  const pending = await db.prepare(
    `SELECT id, version, r2_key, title, summary,
            CASE WHEN search_indexed_key = r2_key AND search_lower_key = r2_key THEN search_text END AS normalized_source
     FROM documents INDEXED BY idx_documents_search_lower_rebuild
     WHERE deleted_at IS NULL AND format = 'html'
       AND (search_lower_key IS NOT r2_key OR search_indexed_key IS NOT r2_key OR search_meta = '')
     ORDER BY search_retries, id LIMIT 4`,
  ).all<{
    id: string; version: number; r2_key: string; title: string; summary: string; normalized_source: string | null;
  }>();
  for (const row of pending.results) {
    const meta = buildSearchMeta(row.title, row.summary);
    if (row.normalized_source !== null) {
      const text = alignSearchText(normalizeForSearch(row.normalized_source));
      await writeListingBatch(db, [
        db.prepare(
          `UPDATE documents SET search_meta = ?, search_text = ?, search_lower = ?
           WHERE id = ? AND version = ? AND deleted_at IS NULL AND search_meta = ''`,
        ).bind(meta, text, searchLower(text), row.id, row.version),
      ]);
      continue;
    }
    if (!bucket) continue;
    const object = await bucket.get(row.r2_key);
    if (!object) {
      // A missing original must not keep later documents out of every batch.
      await db.prepare(
        `UPDATE documents SET search_retries = search_retries + 1
         WHERE id = ? AND r2_key = ? AND deleted_at IS NULL
           AND (search_lower_key IS NOT r2_key OR search_indexed_key IS NOT r2_key)`,
      ).bind(row.id, row.r2_key).run();
      continue;
    }
    const parts = searchParts(await object.text());
    await writeListingBatch(db, [
      db.prepare(
        `UPDATE documents SET search_meta = ?, search_text = ?, search_lower = ?,
           search_indexed_key = r2_key, search_lower_key = r2_key, search_retries = 0
         WHERE id = ? AND version = ? AND r2_key = ? AND deleted_at IS NULL`,
      ).bind(meta, parts[0], searchLower(parts[0]), row.id, row.version, row.r2_key),
      ...searchChunkStatements(db, row.id, row.r2_key, parts, true),
    ]);
  }
}
