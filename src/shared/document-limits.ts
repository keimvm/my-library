export const MAX_HTML_BYTES = 10 * 1024 * 1024; // 10 MiB (storage ceiling)
export const DEFAULT_MCP_MAX_HTML_BYTES = 5 * 1024 * 1024; // 5 MiB (MCP default ceiling)
export const MAX_ADMIN_HTML_BYTES = DEFAULT_MCP_MAX_HTML_BYTES; // 5 MiB (Admin upload ceiling)
export const MAX_ADMIN_PDF_BYTES = 50 * 1024 * 1024;
// JSON.stringify doubles quotes, backslashes and line breaks. Reserve a separate envelope
// for metadata and JSON-RPC without increasing the decoded HTML limit.
export const MAX_JSON_UPLOAD_BYTES = DEFAULT_MCP_MAX_HTML_BYTES + 1024 * 1024;
export const MAX_ADMIN_JSON_BODY_BYTES = MAX_JSON_UPLOAD_BYTES + MAX_ADMIN_HTML_BYTES;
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

/** Days a trashed document stays restorable before the daily purge removes it permanently. */
export const TRASH_RETENTION_DAYS = 30;
export const TRASH_RETENTION_MS = TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000;
