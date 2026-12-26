import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import {
  createDocument,
  editDocument,
  getDocumentWithContent,
  HttpError,
  listDocuments,
  updateDocument,
} from '../../shared/db.js';
import {
  DEFAULT_MCP_GET_DOCUMENT_MAX_CHARS,
  DEFAULT_MCP_MAX_HTML_BYTES,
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
} from '../../shared/document-limits.js';
import type { DocumentWriteResult } from '../../shared/types.js';
import type { BaseWorkerEnv } from '../../shared/worker-env.js';

const MCP_SERVER_NAME = 'my-library-mcp';
const MCP_SERVER_VERSION = '1.0.0';

const OAUTH_SECURITY_META = {
  securitySchemes: [{ type: 'oauth2' }],
};

function resolvePositiveInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return Math.min(parsed, max);
}

/** A code point starting just before the boundary occupies two UTF-16 units only for a surrogate pair. */
function splitsSurrogatePair(html: string, offset: number): boolean {
  return (html.codePointAt(offset - 1) ?? 0) > 0xffff;
}

// Input fields shared by several tools.
const documentIdField = z.string().trim().regex(DOCUMENT_ID_PATTERN, 'Invalid document_id format').describe('Target document ID');
const titleField = z.string().trim().min(1).max(MAX_TITLE_LENGTH);
const projectField = z.string().trim().min(1).max(MAX_PROJECT_NAME_LENGTH);
const summaryField = z.string().max(MAX_SUMMARY_LENGTH);
const tagsField = z.array(z.string().trim().min(1).max(MAX_TAG_LENGTH)).max(MAX_TAGS_COUNT);

const metadataPatchFields = {
  title: titleField.optional().describe('Optional new title'),
  project: projectField.optional().describe('Optional new project name'),
  summary: summaryField.optional().describe('Optional new summary'),
  tags: tagsField.optional().describe('Optional replacement tag list'),
};

// Output shape of update_document and edit_document.
const writeOutputFields = {
  document_id: z.string(),
  title: z.string(),
  project: z.string(),
  summary: z.string(),
  tags: z.array(z.string()),
  url: z.string(),
  version: z.number(),
  updated_at: z.string(),
};

function writeOutput(updated: DocumentWriteResult) {
  return {
    document_id: updated.id,
    title: updated.title,
    project: updated.projectName,
    summary: updated.summary,
    tags: updated.tags,
    url: updated.viewerUrl,
    version: updated.version,
    updated_at: updated.updatedAt,
  };
}

/** Successful tool result: the same JSON as text (for older clients) and as structured content. */
function jsonResult<T extends Record<string, unknown>>(output: T) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(output, null, 2) }],
    structuredContent: output,
  };
}

function errorResult(payload: Record<string, unknown>) {
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }],
  };
}

function errorCodeFromStatus(status: number): string {
  switch (status) {
    case 400:
      return 'invalid_input';
    case 401:
      return 'unauthorized';
    case 403:
      return 'forbidden';
    case 404:
      return 'not_found';
    case 409:
      return 'conflict';
    case 413:
      return 'payload_too_large';
    case 429:
      return 'rate_limit_exceeded';
    default:
      return 'internal_error';
  }
}

function toolErrorResult(error: unknown) {
  if (error instanceof HttpError) {
    return errorResult({ error: errorCodeFromStatus(error.status), status: error.status, message: error.message });
  }
  // Unexpected failures (D1 / R2 outages, bugs) must stay diagnosable via `wrangler tail`.
  // Log only the message: never the HTML body, tool arguments, tokens, or secrets.
  console.error('MCP tool error:', error instanceof Error ? error.message : 'unknown error');
  return errorResult({
    error: 'internal_error',
    status: 500,
    message: '処理中に内部エラーが発生しました。時間をおいて再度お試しください。',
  });
}

async function enforceWriteRateLimit(env: BaseWorkerEnv, ownerEmail: string): Promise<void> {
  if (!env.MCP_WRITE_RATE_LIMITER) return;
  const result = await env.MCP_WRITE_RATE_LIMITER.limit({ key: `mcp:write:${ownerEmail}` });
  if (!result.success) {
    throw new HttpError(429, '書き込みのレート制限に達しました。しばらく待ってから再試行してください。');
  }
}

const PUBLISH_HTML_GUIDANCE = [
  'Register a new self-contained HTML document into the private My Library viewer and return its immutable viewer URL.',
  'Pass the full HTML string directly (not a local file path).',
  'Design & security contract for the viewer: produce a single self-contained HTML5 document with inline CSS and inline SVG/data-URI images; do NOT depend on external CDNs, stylesheets, web fonts, images, or fetch/XHR calls because the private viewer runs inside a strict sandbox CSP (`connect-src \'none\'`, `frame-src \'none\'`).',
  'Make the main content readable with scripts disabled. The reader can enable interactivity for a trusted document.',
  'Use a responsive layout that works on desktop and at a mobile viewport width of 390px.',
].join(' ');

const HTML_DESIGN_GUIDE_RESOURCE = `# My Library HTML Design Guide

My Library opens documents in a sandbox. Documents that require script consent run scripts only after the reader enables them for the current view.

## Mandatory Rules for Self-Contained HTML
- Output one complete HTML5 document (\`<!doctype html><html lang="ja">...\`).
- Keep all CSS, SVG diagrams, and small images inline (inline \`<style>\`, inline \`<svg>\`, or \`data:\` URIs).
- Do NOT load external CDN scripts, external CSS, Google Fonts, external images, or call external APIs — the viewer CSP restricts network requests (\`connect-src 'none'\`, \`img-src data: blob:\`, \`frame-src 'none'\`).
- Keep the main content readable with scripts disabled.

## Mobile Layout
- Use a responsive layout that fits a 390px viewport without horizontal scrolling.
- Avoid \`min-width\` or \`white-space: nowrap\` on tables so the viewer's mobile helper folds tables cleanly on iPhone (390px) without horizontal overflow.
- Include \`<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\` and descriptive \`<title>\`.
- Keep total HTML size under 5 MB (ideally <= 1 MB).
`;

export function createMyLibraryMcpServer(env: BaseWorkerEnv, ownerEmail: string): McpServer {
  const maxHtmlBytes = resolvePositiveInt(env.MAX_MCP_HTML_BYTES, DEFAULT_MCP_MAX_HTML_BYTES, 1024, MAX_HTML_BYTES);
  const maxGetDocumentChars = resolvePositiveInt(
    env.MAX_MCP_GET_DOCUMENT_CHARS,
    DEFAULT_MCP_GET_DOCUMENT_MAX_CHARS,
    1_000,
    1_000_000,
  );

  const server = new McpServer({
    name: MCP_SERVER_NAME,
    version: MCP_SERVER_VERSION,
  });

  // Read-only reference resource so remote AI clients (ChatGPT, Claude, etc.) can inspect
  // the My Library self-contained HTML guidelines without local filesystem access.
  server.registerResource(
    'html-design-guide',
    'my-library://guides/html-v2-light',
    {
      title: 'My Library HTML Design Guide',
      description: 'Self-contained HTML design rules and viewer CSP constraints for My Library documents.',
      mimeType: 'text/markdown',
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: 'text/markdown',
          text: HTML_DESIGN_GUIDE_RESOURCE,
        },
      ],
    }),
  );

  // 1. publish_html
  server.registerTool(
    'publish_html',
    {
      title: 'Publish HTML Document',
      description: PUBLISH_HTML_GUIDANCE,
      inputSchema: z.object({
        title: titleField.describe('Document title'),
        html: z.string().min(1).describe('Full self-contained HTML string (not a local file path)'),
        project: projectField.describe('Project name to group the document under (auto-created if new)'),
        summary: summaryField.optional().describe('Optional short summary of the document'),
        tags: tagsField.optional().describe('Optional list of tags for categorization and search'),
        source: z.string().trim().max(MAX_SOURCE_LENGTH).optional().describe('Optional AI client/source identifier (e.g. chatgpt, claude, codex, claude-code)'),
        idempotency_key: z.string().trim().min(1).max(MAX_IDEMPOTENCY_KEY_LENGTH).optional().describe('Optional idempotency key to prevent duplicate registration on retry'),
      }),
      outputSchema: z.object({
        document_id: z.string(),
        title: z.string(),
        url: z.string(),
        created_at: z.string(),
        project: z.string(),
        version: z.number(),
        created: z.boolean(),
      }),
      annotations: {
        title: 'Publish HTML Document',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: OAUTH_SECURITY_META,
    },
    async ({ idempotency_key, ...payload }) => {
      try {
        await enforceWriteRateLimit(env, ownerEmail);
        const created = await createDocument(
          env.DB,
          env.DOCUMENTS_BUCKET,
          env.VIEWER_ORIGIN,
          payload,
          idempotency_key ?? null,
          { maxHtmlBytes },
        );

        return jsonResult({
          document_id: created.id,
          title: created.title,
          url: created.viewerUrl,
          created_at: created.createdAt,
          project: created.projectName,
          version: created.version,
          created: created.created,
        });
      } catch (error) {
        return toolErrorResult(error);
      }
    },
  );

  // 2. search_documents
  server.registerTool(
    'search_documents',
    {
      title: 'Search Documents',
      description:
        'Search registered HTML documents across title, summary, tags, project, and body text (supports Japanese and English keywords). Returns metadata and viewer URLs without full HTML bodies.',
      inputSchema: z.object({
        query: z.string().max(300).describe('Search keywords (Japanese or English; empty string lists recent documents)'),
        project: z.string().trim().max(MAX_PROJECT_NAME_LENGTH).optional().describe('Optional project name filter'),
        tags: tagsField.optional().describe('Optional tag filters (matches documents containing all specified tags)'),
        limit: z.number().int().min(1).max(50).optional().describe('Maximum number of results to return (default 10, max 50)'),
      }),
      outputSchema: z.object({
        query: z.string(),
        total_returned: z.number(),
        documents: z.array(
          z.object({
            document_id: z.string(),
            title: z.string(),
            project: z.string(),
            summary: z.string(),
            tags: z.array(z.string()),
            url: z.string(),
            updated_at: z.string(),
            snippet: z.string().optional(),
          }),
        ),
      }),
      annotations: {
        title: 'Search Documents',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: OAUTH_SECURITY_META,
    },
    async ({ query, project, tags, limit }) => {
      try {
        const effectiveLimit = limit ?? 10;
        const { documents } = await listDocuments(env.DB, env.VIEWER_ORIGIN, {
          query,
          format: 'html',
          includeProjects: false,
          bucket: env.DOCUMENTS_BUCKET,
          ...(project ? { projectName: project } : {}),
          ...(tags && tags.length > 0 ? { tags } : {}),
          limit: effectiveLimit,
        });

        return jsonResult({
          query,
          total_returned: documents.length,
          documents: documents.map((doc) => ({
            document_id: doc.id,
            title: doc.title,
            project: doc.projectName,
            summary: doc.summary,
            tags: doc.tags,
            url: doc.viewerUrl,
            updated_at: doc.updatedAt,
            ...(doc.snippet ? { snippet: doc.snippet } : {}),
          })),
        });
      } catch (error) {
        return toolErrorResult(error);
      }
    },
  );

  // 3. get_document
  server.registerTool(
    'get_document',
    {
      title: 'Get Document',
      description:
        'Retrieve metadata, viewer URL, and HTML by document_id. For large documents use offset/max_chars, then pass chunk.next_offset as offset and the initial version as expected_version. On conflict discard previous chunks and restart at offset 0 without expected_version.',
      inputSchema: z.object({
        document_id: documentIdField,
        expected_version: z.number().int().min(1).optional().describe('Reject with 409 if this version no longer matches the document'),
        offset: z.number().int().min(0).optional().describe('Start at 0 or the previous chunk.next_offset (UTF-16 code units, on a Unicode code point boundary)'),
        max_chars: z.number().int().min(1_000).max(maxGetDocumentChars).optional().describe(`Maximum UTF-16 code units per call (up to ${maxGetDocumentChars}). Chunks never split a surrogate pair.`),
      }),
      outputSchema: z.object({
        document_id: z.string(),
        title: z.string(),
        project: z.string(),
        summary: z.string(),
        tags: z.array(z.string()),
        source: z.string().optional(),
        version: z.number(),
        size_bytes: z.number(),
        is_read: z.boolean(),
        is_favorite: z.boolean(),
        created_at: z.string(),
        updated_at: z.string(),
        url: z.string(),
        html: z.string(),
        chunk: z
          .object({
            offset: z.number(),
            length: z.number(),
            total_length: z.number(),
            has_more: z.boolean(),
            next_offset: z.number().optional(),
          })
          .optional(),
      }),
      annotations: {
        title: 'Get Document',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: OAUTH_SECURITY_META,
    },
    async ({ document_id, expected_version, offset, max_chars }) => {
      try {
        const { document, html } = await getDocumentWithContent(
          env.DB,
          env.DOCUMENTS_BUCKET,
          env.VIEWER_ORIGIN,
          document_id,
          expected_version,
        );

        const isChunkedRequest = offset !== undefined || max_chars !== undefined;
        if (!isChunkedRequest && html.length > maxGetDocumentChars) {
          return errorResult({
            error: 'document_too_large',
            status: 413,
            message:
              `このHTML資料は取得上限（UTF-16 で ${maxGetDocumentChars.toLocaleString('en-US')} コード単位）を超えています。`
              + 'chunk_example に従って取得し、続きは offset に chunk.next_offset を指定して同じ expected_version を使ってください。',
            document_id: document.id,
            version: document.version,
            title: document.title,
            project: document.projectName,
            summary: document.summary,
            url: document.viewerUrl,
            size_bytes: document.sizeBytes,
            total_chars: html.length,
            max_chars: maxGetDocumentChars,
            chunk_example: {
              tool: 'get_document',
              arguments: { document_id: document.id, expected_version: document.version, offset: 0, max_chars: maxGetDocumentChars },
            },
          });
        }

        const startOffset = offset ?? 0;
        if (startOffset > html.length) {
          throw new HttpError(400, `offset（${startOffset}）がHTMLの長さ（UTF-16 で ${html.length} コード単位）を超えています`);
        }
        if (splitsSurrogatePair(html, startOffset)) {
          throw new HttpError(400, 'offset がサロゲートペアの途中です。先頭の 0 または直前の chunk.next_offset を指定してください。');
        }

        let endOffset = Math.min(startOffset + (max_chars ?? maxGetDocumentChars), html.length);
        if (splitsSurrogatePair(html, endOffset)) endOffset -= 1;
        const bodySlice = html.slice(startOffset, endOffset);
        const nextOffset = endOffset < html.length ? endOffset : undefined;

        return jsonResult({
          document_id: document.id,
          title: document.title,
          project: document.projectName,
          summary: document.summary,
          tags: document.tags,
          ...(document.source ? { source: document.source } : {}),
          version: document.version,
          size_bytes: document.sizeBytes,
          is_read: document.isRead,
          is_favorite: document.isFavorite,
          created_at: document.createdAt,
          updated_at: document.updatedAt,
          url: document.viewerUrl,
          html: bodySlice,
          ...(isChunkedRequest
            ? {
                chunk: {
                  offset: startOffset,
                  length: bodySlice.length,
                  total_length: html.length,
                  has_more: nextOffset !== undefined,
                  ...(nextOffset !== undefined ? { next_offset: nextOffset } : {}),
                },
              }
            : {}),
        });
      } catch (error) {
        return toolErrorResult(error);
      }
    },
  );

  // 4. update_document
  server.registerTool(
    'update_document',
    {
      title: 'Update Document',
      description:
        'Replace an existing HTML document and/or update its metadata (title, project, summary, tags) while keeping document_id and viewer URL unchanged. For partial text/section revisions of existing HTML, prefer edit_document to avoid regenerating the full HTML. Replacing html permanently discards the previous HTML body, and each call creates a new version. Preserves unspecified metadata and user states (favorite, read state on metadata-only edits).',
      inputSchema: z.object({
        document_id: documentIdField,
        expected_version: z.number().int().min(1).optional().describe('Optional optimistic lock: reject with 409 if the current document version does not match'),
        html: z.string().min(1).optional().describe('Optional full replacement self-contained HTML string'),
        ...metadataPatchFields,
      }),
      outputSchema: z.object(writeOutputFields),
      annotations: {
        title: 'Update Document',
        readOnlyHint: false,
        // Replacing html discards the previous body, and every call bumps version / updated_at.
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: OAUTH_SECURITY_META,
    },
    async ({ document_id, expected_version, ...changes }) => {
      try {
        await enforceWriteRateLimit(env, ownerEmail);
        const updated = await updateDocument(
          env.DB,
          env.DOCUMENTS_BUCKET,
          env.VIEWER_ORIGIN,
          document_id,
          { ...changes, expectedVersion: expected_version },
          { maxHtmlBytes },
        );

        return jsonResult(writeOutput(updated));
      } catch (error) {
        return toolErrorResult(error);
      }
    },
  );

  // 5. edit_document
  server.registerTool(
    'edit_document',
    {
      title: 'Edit Document',
      description:
        'Apply targeted exact-string replacements (old_str -> new_str) to an existing HTML document on the server without regenerating or resending the full HTML. Prefer this tool over update_document when copyediting or revising sections of an existing document. Requires expected_version from get_document; fails atomically without modifying the document if the version conflicts or if any old_str does not match exactly once. Keeps document_id, viewer URL, unspecified metadata, and user states (favorite).',
      inputSchema: z.object({
        document_id: documentIdField,
        expected_version: z.number().int().min(1).describe('Current document version from get_document; rejects with 409 if the document changed'),
        edits: z
          .array(
            z.object({
              old_str: z.string().min(1).describe('Exact substring to replace (must match exactly once in the document)'),
              new_str: z.string().describe('Replacement string (may be empty to delete old_str)'),
            }),
          )
          .min(1)
          .max(MAX_DOCUMENT_EDITS)
          .describe('Ordered list of exact string replacements applied atomically'),
        ...metadataPatchFields,
      }),
      outputSchema: z.object({ ...writeOutputFields, edits_applied: z.number() }),
      annotations: {
        title: 'Edit Document',
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: OAUTH_SECURITY_META,
    },
    async ({ document_id, expected_version, edits, ...metadata }) => {
      try {
        await enforceWriteRateLimit(env, ownerEmail);
        const updated = await editDocument(
          env.DB,
          env.DOCUMENTS_BUCKET,
          env.VIEWER_ORIGIN,
          document_id,
          {
            ...metadata,
            expectedVersion: expected_version,
            edits: edits.map((edit) => ({ oldStr: edit.old_str, newStr: edit.new_str })),
          },
          { maxHtmlBytes },
        );

        return jsonResult({ ...writeOutput(updated), edits_applied: edits.length });
      } catch (error) {
        return toolErrorResult(error);
      }
    },
  );

  return server;
}
