import { authenticateOwner, handleLocalDevAuth } from '../../shared/auth.js';
import {
  createDocument,
  deleteDocumentWithTitleCheck,
  getDocumentRowById,
  HttpError,
  listDocuments,
  listTrashedDocuments,
  moveDocumentProject,
  patchDocumentState,
  purgeExpiredTrash,
  restoreDocument,
  toDocumentSummary,
  trashDocument,
  updateDocument,
} from '../../shared/db.js';
import { MAX_ADMIN_HTML_BYTES, MAX_ADMIN_JSON_BODY_BYTES } from '../../shared/document-limits.js';
import { base64ToBytes, sha256Hex } from '../../shared/html.js';
import { readPdfUpload } from '../../shared/pdf.js';
import {
  ADMIN_CSP,
  baseSecurityHeaders,
  jsonResponse,
  NON_DOCUMENT_CSP,
  readBodyWithLimit,
  verifyOwnerApiRequest,
  withTransportSecurity,
} from '../../shared/security.js';
import type {
  CreateDocumentPayload,
  DocumentContent,
  DocumentStatePatch,
  MoveDocumentPayload,
  UpdateDocumentPayload,
} from '../../shared/types.js';
import type { BaseWorkerEnv } from '../../shared/worker-env.js';
import { forceColorScheme, readThemePreference, themeCookieHeader } from '../../shared/theme.js';
import { ADMIN_ASSETS } from '../../generated/admin-assets.js';
import { handleDocumentRequest } from '../viewer/index.js';

const MAX_CONTROL_JSON_BODY_BYTES = 64 * 1024;

function serveAdminAsset(assetPath: string, request: Request, url: URL): Response | null {
  const asset = ADMIN_ASSETS[assetPath];
  if (!asset) return null;

  const isHtml = asset.contentType.startsWith('text/html');
  const headers = baseSecurityHeaders(isHtml ? ADMIN_CSP : NON_DOCUMENT_CSP, { 'Content-Type': asset.contentType });
  if (asset.encoding === 'base64') {
    return new Response(base64ToBytes(asset.content), { status: 200, headers });
  }
  // The display mode chosen with the toggle applies to the console page and its scripts' styles.
  const { theme, fromQuery } = readThemePreference(request);
  if (isHtml && fromQuery) headers.append('Set-Cookie', themeCookieHeader(theme, url));
  return new Response(forceColorScheme(asset.content, theme), { status: 200, headers });
}

async function readJsonObject(
  request: Request,
  maxBytes = MAX_CONTROL_JSON_BODY_BYTES,
): Promise<Record<string, unknown>> {
  const raw = await readBodyWithLimit(request, maxBytes);
  if (raw === null) {
    throw new HttpError(413, 'リクエストサイズの上限を超えています');
  }

  let body: unknown;
  try {
    body = JSON.parse(raw.text);
  } catch {
    throw new HttpError(400, 'JSONの形式が正しくありません');
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new HttpError(400, 'JSONオブジェクトを指定してください');
  }
  return body as Record<string, unknown>;
}

function optionalString(body: Record<string, unknown>, key: string, label: string): string | undefined {
  const value = body[key];
  if (value !== undefined && typeof value !== 'string') {
    throw new HttpError(400, `${label}は文字列で指定してください`);
  }
  return value;
}

function requiredString(body: Record<string, unknown>, key: string, label: string): string {
  const value = body[key];
  if (typeof value !== 'string') {
    throw new HttpError(400, `${label}を文字列で指定してください`);
  }
  return value;
}

function parseExpectedVersion(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new HttpError(400, 'expectedVersion は1以上の整数で指定してください');
  }
  return value;
}

function optionalExpectedVersion(body: Record<string, unknown>): number | undefined {
  const value = body.expectedVersion;
  return value === undefined ? undefined : parseExpectedVersion(value);
}

function parseTrashEntry(body: Record<string, unknown>) {
  const { expectedTrashGeneration } = body;
  // Entries that were already in the trash when migration 0008 ran have generation zero.
  if (typeof expectedTrashGeneration !== 'number' || !Number.isSafeInteger(expectedTrashGeneration) || expectedTrashGeneration < 0) {
    throw new HttpError(400, 'ゴミ箱の情報が古いため、一覧を再読み込みして確認してください');
  }
  return { expectedVersion: parseExpectedVersion(body.expectedVersion), expectedTrashGeneration };
}

function optionalTags(body: Record<string, unknown>): string[] | undefined {
  const raw = body.tags;
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string')) {
    throw new HttpError(400, 'tags は文字列の配列で指定してください');
  }
  return raw as string[];
}

function parseStatePatch(body: Record<string, unknown>): DocumentStatePatch {
  const patch: DocumentStatePatch = {};
  for (const key of ['isRead', 'isFavorite'] as const) {
    const value = body[key];
    if (value === undefined) continue;
    if (typeof value !== 'boolean') {
      throw new HttpError(400, `${key} は true / false で指定してください`);
    }
    patch[key] = value;
  }
  if (patch.isRead === true) {
    // The console sends the updatedAt of the row it showed, so a stale list can't mark a newer revision read.
    const readUpdatedAt = body.readUpdatedAt;
    if (typeof readUpdatedAt !== 'string' || Number.isNaN(Date.parse(readUpdatedAt))) {
      throw new HttpError(400, '既読にする版の readUpdatedAt を指定してください');
    }
    patch.readUpdatedAt = readUpdatedAt;
  }
  return patch;
}

function parseMovePayload(body: Record<string, unknown>): MoveDocumentPayload {
  return {
    projectId: optionalString(body, 'projectId', 'projectId '),
    projectName: optionalString(body, 'projectName', 'projectName '),
  };
}

interface Upload {
  metadata: Record<string, unknown>;
  content: DocumentContent;
}

async function readUpload(request: Request, isPdf: boolean): Promise<Upload> {
  if (isPdf) return readPdfUpload(request);
  const metadata = await readJsonObject(request, MAX_ADMIN_JSON_BODY_BYTES);
  return { metadata, content: { html: requiredString(metadata, 'html', 'HTML本文') } };
}

function parseCreateDocumentPayload({ metadata: body, content }: Upload): CreateDocumentPayload {
  return {
    title: requiredString(body, 'title', 'タイトル'),
    project: requiredString(body, 'project', 'プロジェクト名'),
    ...content,
    summary: optionalString(body, 'summary', '概要'),
    tags: optionalTags(body),
    source: 'console',
  };
}

function parseReplaceContentPayload({ metadata: body, content }: Upload): UpdateDocumentPayload {
  return {
    ...content,
    expectedVersion: 'pdf' in content ? parseExpectedVersion(body.expectedVersion) : optionalExpectedVersion(body),
    title: optionalString(body, 'title', 'タイトル'),
    project: optionalString(body, 'project', 'プロジェクト名'),
    summary: optionalString(body, 'summary', '概要'),
    tags: optionalTags(body),
  };
}

const DOCUMENT_ROUTE = /^\/api\/owner\/documents\/([a-z0-9_-]{6,64})(?:\/(content|state|move|trash|restore))?$/i;

async function handleOwnerApiRoute(request: Request, env: BaseWorkerEnv, url: URL): Promise<Response> {
  const auth = await authenticateOwner(request, env);
  if (!auth.ok) {
    return jsonResponse({ error: auth.error }, auth.status);
  }

  const { pathname } = url;
  const { method } = request;
  const match = pathname.match(DOCUMENT_ROUTE);
  const action = match?.[2]?.toLowerCase();
  const create = pathname === '/api/owner/documents' && method === 'POST';
  const replace = action === 'content' && method === 'PUT';
  const csrfCheck = verifyOwnerApiRequest(request, env.ADMIN_ORIGIN, create || replace);
  if (!csrfCheck.ok) {
    return jsonResponse({ error: csrfCheck.error }, csrfCheck.status);
  }

  if (pathname === '/api/owner/documents' && method === 'GET') {
    const query = url.searchParams.get('q') ?? '';
    const projectId = url.searchParams.get('projectId') ?? undefined;
    const consoleView = url.searchParams.get('view') === 'console';
    const [{ documents, projects }, trash] = await Promise.all([
      listDocuments(env.DB, env.VIEWER_ORIGIN, { query, projectId, bucket: env.DOCUMENTS_BUCKET }),
      consoleView && query.trim() ? [] : listTrashedDocuments(env.DB, env.VIEWER_ORIGIN),
    ]);
    if (consoleView) {
      // The open console can revalidate its in-memory view without caching private
      // responses. Hash the actual representation, including moves and read state.
      const body = JSON.stringify({ documents, projects: projects.map(({ id, name }) => ({ id, name })), trash, query });
      const etag = `W/"${await sha256Hex(body)}"`;
      const headers = baseSecurityHeaders(NON_DOCUMENT_CSP, { 'Content-Type': 'application/json; charset=utf-8', ETag: etag });
      if (request.headers.get('If-None-Match') === etag) return new Response(null, { status: 304, headers });
      return new Response(body, { headers });
    }
    return jsonResponse({ documents, projects, trash, query, generatedAt: new Date().toISOString() });
  }

  if (create) {
    const upload = await readUpload(request, csrfCheck.isPdf);
    const payload = parseCreateDocumentPayload(upload);
    // The upload modal resends the same key when it retries, so a lost response can't register twice.
    const idempotencyKey = optionalString(upload.metadata, 'idempotencyKey', 'idempotencyKey ');
    const { created, ...document } = await createDocument(
      env.DB,
      env.DOCUMENTS_BUCKET,
      env.VIEWER_ORIGIN,
      payload,
      idempotencyKey,
      { maxHtmlBytes: MAX_ADMIN_HTML_BYTES },
    );
    return jsonResponse({ document }, created ? 201 : 200);
  }

  if (!match) {
    return jsonResponse({ error: 'Not found' }, 404);
  }
  const documentId = match[1];

  if (replace) {
    const payload = parseReplaceContentPayload(await readUpload(request, csrfCheck.isPdf));
    const updated = await updateDocument(env.DB, env.DOCUMENTS_BUCKET, env.VIEWER_ORIGIN, documentId, payload, {
      maxHtmlBytes: MAX_ADMIN_HTML_BYTES,
    });
    const row = await getDocumentRowById(env.DB, updated.id);
    if (!row) {
      throw new HttpError(404, '資料が見つかりません');
    }
    return jsonResponse({ document: toDocumentSummary(row, env.VIEWER_ORIGIN) });
  }

  if (action === 'state' && method === 'PATCH') {
    const patch = parseStatePatch(await readJsonObject(request));
    return jsonResponse({ document: await patchDocumentState(env.DB, env.VIEWER_ORIGIN, documentId, patch) });
  }

  if (action === 'move' && method === 'POST') {
    const payload = parseMovePayload(await readJsonObject(request));
    return jsonResponse({ document: await moveDocumentProject(env.DB, env.VIEWER_ORIGIN, documentId, payload) });
  }

  if (action === 'trash' && method === 'POST') {
    const expectedVersion = optionalExpectedVersion(await readJsonObject(request));
    return jsonResponse({ document: await trashDocument(env.DB, env.VIEWER_ORIGIN, documentId, expectedVersion) });
  }

  if (action === 'restore' && method === 'POST') {
    const { expectedVersion, expectedTrashGeneration } = parseTrashEntry(await readJsonObject(request));
    const document = await restoreDocument(env.DB, env.VIEWER_ORIGIN, documentId, expectedVersion, expectedTrashGeneration);
    return jsonResponse({ document });
  }

  // Permanent deletion requires the exact trash entry the owner confirmed.
  if (action === undefined && method === 'DELETE') {
    const body = await readJsonObject(request);
    if (typeof body.confirmTitle !== 'string') {
      throw new HttpError(400, '削除の確認用タイトルを指定してください');
    }
    const { expectedVersion, expectedTrashGeneration } = parseTrashEntry(body);
    const result = await deleteDocumentWithTitleCheck(
      env.DB,
      env.DOCUMENTS_BUCKET,
      documentId,
      body.confirmTitle,
      expectedVersion,
      expectedTrashGeneration,
    );
    return jsonResponse({ ok: true, ...result });
  }

  return jsonResponse({ error: 'Not found' }, 404);
}

export default {
  async fetch(request: Request, env: BaseWorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    const finish = (response: Response) => withTransportSecurity(response, url);
    try {
      const { pathname } = url;

      if (pathname.startsWith('/__local_dev/')) {
        const localResponse = await handleLocalDevAuth(request, env);
        if (localResponse) return finish(localResponse);
        return finish(jsonResponse({ error: 'Not found' }, 404));
      }

      if (pathname.startsWith('/api/owner/')) {
        return finish(await handleOwnerApiRoute(request, env, url));
      }

      // All console pages and static assets require authenticated owner access.
      const auth = await authenticateOwner(request, env);
      if (!auth.ok) {
        return finish(jsonResponse({ error: auth.error }, auth.status));
      }

      const documentResponse = await handleDocumentRequest(request, env, url, env.ADMIN_ORIGIN);
      if (documentResponse) return finish(documentResponse);

      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return finish(jsonResponse({ error: 'Method not allowed' }, 405));
      }

      const normalizedPath =
        pathname === '/' || pathname === '/app' || pathname === '/app/' || pathname === '/app/index.html'
          ? '/index.html'
          : pathname;

      const assetResponse = serveAdminAsset(normalizedPath, request, url);
      if (assetResponse) {
        return finish(
          request.method === 'HEAD'
            ? new Response(null, { status: assetResponse.status, headers: assetResponse.headers })
            : assetResponse,
        );
      }

      return finish(jsonResponse({ error: 'Not found' }, 404));
    } catch (error) {
      if (error instanceof HttpError) {
        return finish(jsonResponse({ error: error.message }, error.status));
      }
      // Never log HTML body, cookies, tokens, or secrets.
      console.error('Admin worker error:', error instanceof Error ? error.message : 'unknown error');
      return finish(jsonResponse({ error: 'Internal server error' }, 500));
    }
  },

  // Daily Cron Trigger: permanently delete documents that have been in the trash for 30 days.
  async scheduled(_controller: ScheduledController, env: BaseWorkerEnv, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      purgeExpiredTrash(env.DB, env.DOCUMENTS_BUCKET)
        .then(({ purged }) => {
          if (purged > 0) console.log(`Purged ${purged} expired trashed document(s)`);
        })
        .catch((error: unknown) => {
          console.error('Trash purge failed:', error instanceof Error ? error.message : 'unknown error');
        }),
    );
  },
};
