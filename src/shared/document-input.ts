import {
  DOCUMENT_ID_PATTERN,
  MAX_DOCUMENT_EDITS,
  MAX_HTML_BYTES,
  MAX_IDEMPOTENCY_KEY_LENGTH,
  MAX_PROJECT_NAME_LENGTH,
  MAX_SOURCE_LENGTH,
  MAX_SUMMARY_LENGTH,
  MAX_TAG_LENGTH,
  MAX_TAGS_COUNT,
  MAX_TITLE_LENGTH,
} from './document-limits.js';
import { searchKey } from './html.js';
import type { DocumentHtmlEdit } from './types.js';

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function assertNoNullByte(value: string, label: string): void {
  if (value.includes('\u0000')) {
    throw new HttpError(400, `${label}に不正な制御文字が含まれています`);
  }
}

export function assertValidDocumentId(raw: string): string {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!DOCUMENT_ID_PATTERN.test(trimmed)) {
    throw new HttpError(400, '資料IDの形式が正しくありません');
  }
  return trimmed;
}

export function normalizeProjectName(raw: string): string {
  assertNoNullByte(raw, 'プロジェクト名');
  return raw.replace(/\s+/g, ' ').trim();
}

/** Normalized project name that must be non-empty and within the length limit. */
export function requireProjectName(raw: string): string {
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
export function requireTitle(raw: unknown): string {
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

export function normalizeSummary(raw?: string | null): string {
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

export function normalizeTags(raw?: string[] | null): string[] {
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

export function normalizeSource(raw?: string | null): string | null {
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

export function normalizeIdempotencyKey(raw?: string | null): string | null {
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

export function validateHtmlPayload(
  html: unknown,
  maxBytes = MAX_HTML_BYTES,
): { html: string; sizeBytes: number } {
  if (typeof html !== 'string' || !html.trim()) {
    throw new HttpError(400, 'HTML本文が空です');
  }
  if (html.startsWith('%PDF-')) throw new HttpError(400, 'PDFは管理画面からPDFファイルとして登録してください');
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

export function prepareHtmlEdits(edits: unknown): (html: string) => string {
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
  return (html) => replaceHtml(html, normalized);
}

export function applyHtmlEdits(html: string, edits: DocumentHtmlEdit[]): string {
  return prepareHtmlEdits(edits)(html);
}

/**
 * Applies ordered exact-substring replacements atomically in memory.
 * Rejects the entire batch if any `oldStr` does not match exactly once.
 * Uses `slice` rather than `String.prototype.replace` so `$&`/`$1`/`$$` in HTML/JS stay literal.
 */
function replaceHtml(html: string, edits: DocumentHtmlEdit[]): string {
  let current = html;
  for (let i = 0; i < edits.length; i += 1) {
    const { oldStr, newStr } = edits[i];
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
