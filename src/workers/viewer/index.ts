import { authenticateOwner, handleLocalDevAuth } from '../../shared/auth.js';
import {
  buildViewerUrl,
  getDocumentRowById,
  isRowRead,
  loadDocumentObject,
  markDocumentReadByViewer,
  trashPurgeAt,
} from '../../shared/db.js';
import {
  base64ToBytes,
  documentRequiresScriptConsent,
  escapeHtmlAttr,
  escapeHtmlText,
  prepareDocumentForViewer,
} from '../../shared/html.js';
import {
  baseSecurityHeaders,
  buildViewerDocumentCsp,
  EMBEDDED_SHELL_CSP,
  jsonResponse,
  NON_DOCUMENT_CSP,
  verifyViewerFormRequest,
  VIEWER_INNER_META_CSP,
  VIEWER_SHELL_CSP,
  withTransportSecurity,
} from '../../shared/security.js';
import {
  documentPaperColor,
  forceColorScheme,
  forceDocumentColorScheme,
  readThemePreference,
  themeCookieHeader,
  type ThemePreference,
} from '../../shared/theme.js';
import type { BaseWorkerEnv } from '../../shared/worker-env.js';
import type { DocumentRow } from '../../shared/types.js';
import {
  APP_ICON_LINKS,
  VIEWER_ASK_AI_SCRIPT,
  VIEWER_HELPERS,
  VIEWER_ICON_ASSETS,
  VIEWER_THEME_TOGGLE_SCRIPT,
} from '../../generated/viewer-helpers.js';

function adminHomeUrl(env: BaseWorkerEnv): string {
  return `${env.ADMIN_ORIGIN.replace(/\/+$/, '')}/`;
}

function serveViewerIcon(pathname: string): Response | null {
  if (!Object.hasOwn(VIEWER_ICON_ASSETS, pathname)) return null;
  const asset = VIEWER_ICON_ASSETS[pathname];
  const headers = baseSecurityHeaders(NON_DOCUMENT_CSP, { 'Content-Type': asset.contentType });
  return new Response(base64ToBytes(asset.base64), { status: 200, headers });
}

function originalHeaders({ id, title, format, size_bytes, content_sha256 }: DocumentRow, download: boolean): Headers {
  const stem = title.replace(format === 'pdf' ? /\.pdf$/i : /\.html?$/i, '').replace(/[<>:"/\\|?*\p{Cc}\p{Cs}\p{Bidi_Control}]/gu, '_');
  // Leave room for the extension within a 255-byte UTF-8 filename.
  const name = [...stem].slice(0, 60).join('').replace(/^[.\s]+|[.\s]+$/g, '');
  const filename = encodeURIComponent(`${name || id}.${format}`)
    .replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return baseSecurityHeaders(NON_DOCUMENT_CSP, {
    'Content-Type': format === 'pdf' ? 'application/pdf' : 'application/octet-stream',
    'Content-Disposition': `${download ? 'attachment' : 'inline'}; filename="${id}.${format}"; filename*=UTF-8''${filename}`,
    ...(format === 'pdf' && {
      'Accept-Ranges': 'bytes',
      'Content-Length': String(size_bytes),
      ETag: `"${content_sha256}"`,
    }),
  });
}

// Ignore unknown units, malformed fields and multipart requests. Normalize a single byte range
// against the current version's size before asking R2, which throws for unsatisfiable ranges.
function pdfRange(value: string | null, size: number) {
  const match = value && /^bytes=(\d*)-(\d*)$/i.exec(value);
  if (!match || (!match[1] && !match[2])) return null;
  const [, first, last] = match;
  const offset = first ? Number(first) : Math.max(0, size - Number(last));
  const end = first && last ? Math.min(Number(last), size - 1) : size - 1;
  return offset > end ? 'unsatisfiable' : { offset, length: end - offset + 1 };
}

async function servePdf(request: Request, bucket: R2Bucket, row: DocumentRow, headers: Headers) {
  const ifRange = request.headers.get('If-Range');
  const range = ifRange === null || ifRange === headers.get('ETag')
    ? pdfRange(request.headers.get('Range'), row.size_bytes)
    : null;
  if (range === 'unsatisfiable') {
    // Still distinguish a missing (or concurrently replaced) object from an invalid range.
    if (!await bucket.head(row.r2_key)) return null;
    headers.set('Content-Range', `bytes */${row.size_bytes}`);
    headers.set('Content-Length', '0');
    return new Response(null, { status: 416, headers });
  }
  const object = await bucket.get(row.r2_key, range ? { range } : undefined);
  if (!object) return null;
  if (!range) return new Response(object.body, { headers });
  const { offset, length } = range;
  headers.set('Content-Range', `bytes ${offset}-${offset + length - 1}/${row.size_bytes}`);
  headers.set('Content-Length', String(length));
  return new Response(object.body, { status: 206, headers });
}

function renderReadControl(options: {
  documentId: string;
  adminUrl: string;
  updatedAt: string;
  isRead: boolean;
}): string {
  if (options.isRead) {
    return `<a class="read-done" href="${escapeHtmlAttr(options.adminUrl)}" rel="noopener noreferrer" data-theme-link aria-label="既読・資料一覧へ戻る" title="既読済み・資料一覧へ戻る">
      <svg viewBox="0 0 24 24" role="img" aria-label="既読済み"><circle cx="12" cy="12" r="9.5"/><path d="m8 12 2.75 2.75L16 9.5"/></svg>
    </a>`;
  }
  return `<form class="read-form" method="post" action="/d/${escapeHtmlAttr(encodeURIComponent(options.documentId))}/read">
    <input type="hidden" name="updated_at" value="${escapeHtmlAttr(options.updatedAt)}">
    <button type="submit" class="read-btn" aria-label="既読にして戻る" title="既読にして資料一覧へ戻る">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m4.5 12.5 5 5L20 7" stroke-width="2.5"/></svg>
    </button>
  </form>`;
}

/**
 * Shown instead of the read control while previewing a trashed document: it can't be marked read
 * (or changed at all) until it is restored from the console.
 */
function renderTrashedNotice(purgeAt: string): string {
  const purgeLabel = new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo',
    month: 'numeric',
    day: 'numeric',
  }).format(new Date(purgeAt));
  const label = `ゴミ箱内の資料（${purgeLabel}に完全削除）`;
  return `<p class="trash-ctl" role="note" aria-label="${escapeHtmlAttr(label)}" title="${escapeHtmlAttr(`${label}。管理画面のゴミ箱から元に戻せます`)}">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l.8 12.5h9.4l.8-12.5"/></svg>
    <span>ゴミ箱</span>
  </p>`;
}

/**
 * Selects an AI service to ask about this document through the My Library MCP
 * connector (web/ask-ai.js). Not shown for trashed documents, which MCP cannot read.
 */
function renderAskControl(options: {
  documentId: string;
  title: string;
  projectName: string;
  viewerUrl: string;
}): string {
  return `<button type="button" id="ask-ai" aria-haspopup="dialog" aria-label="この資料についてAIに質問する" title="この資料についてAIに質問する"
    data-id="${escapeHtmlAttr(options.documentId)}"
    data-title="${escapeHtmlAttr(options.title)}"
    data-project-name="${escapeHtmlAttr(options.projectName)}"
    data-viewer-url="${escapeHtmlAttr(options.viewerUrl)}">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 3.5h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3h-8l-5 4v-4.2a3 3 0 0 1-2-2.8v-8a3 3 0 0 1 3-3Z"/><path d="M9.8 8.6a2.25 2.25 0 1 1 3.1 2.1c-.7.3-.9.6-.9 1.1m0 2.6v.1"/></svg>
  </button>`;
}

function renderConsentButton(label = ''): string {
  return `<button type="button" id="enable-scripts" aria-label="この資料を信頼して操作を有効にする" title="この資料は通信・動的実行・埋め込みフレームなどに関わる処理を含むため、スクリプトを止めています。信頼できる場合のみ有効にしてください">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 3 5 13.5h6L10.5 21 19 10.5h-6L13 3z"/></svg>${label}
    </button>`;
}

/** The one frame that runs a stored document. Every shell uses it, so the sandbox cannot differ. */
function renderDocumentFrame(options: { title: string; srcdocHtml: string; requireScriptConsent: boolean }): string {
  return `<iframe
    id="document-sandbox"
    class="viewer-frame"
    title="${escapeHtmlAttr(options.title)}"
    sandbox="${options.requireScriptConsent ? '' : 'allow-scripts'}"
    referrerpolicy="no-referrer"
    srcdoc="${escapeHtmlAttr(options.srcdocHtml)}"
  ></iframe>`;
}

// Chrome can start a sandboxed document before it knows the size of its frame, and a chart that
// measures itself while loading then gets a width of zero. Lay the frame out first, then fill it.
const PLACE_DOCUMENT_SCRIPT = `function placeDocument(frame, insert) {
      const html = frame.getAttribute('srcdoc');
      frame.removeAttribute('srcdoc');
      insert(frame);
      frame.getBoundingClientRect();
      frame.setAttribute('srcdoc', html);
    }`;

// Only documents that need consent start with scripts disabled; the button is single-use.
const CONSENT_SCRIPT = `${PLACE_DOCUMENT_SCRIPT}
    document.getElementById('enable-scripts')?.addEventListener('click', function () {
      const current = document.getElementById('document-sandbox');
      const interactive = current.cloneNode(false);
      interactive.setAttribute('sandbox', 'allow-scripts');
      placeDocument(interactive, (frame) => current.replaceWith(frame));
      this.remove();
    });`;

function renderViewerShell(options: {
  title: string;
  adminUrl: string;
  srcdocHtml: string;
  readControlHtml: string;
  askControlHtml: string;
  requireScriptConsent: boolean;
  theme: ThemePreference;
}): string {
  const safeTitle = escapeHtmlText(options.title);
  const safeAdminHref = escapeHtmlAttr(options.adminUrl);
  const { theme } = options;
  const paper = theme === 'dark' ? '#141413' : '#faf9f5';

  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow, noarchive">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="${theme}">
<meta name="theme-color" content="${paper}">
<title>${safeTitle}｜My Library</title>
${APP_ICON_LINKS}
<style>${forceColorScheme(`
  :root {
    --ctl-bg: rgba(255, 255, 254, .86);
    --ctl-solid: #fffffe;
    --ctl-border: rgba(20, 20, 19, .14);
    --ctl-ink: #4c4b45;
    --ctl-shadow: 0 2px 8px rgba(20, 20, 19, .08);
    --focus: #105fc9;
    --read-ink: #1465d7;
    --done-ink: #0f766e;
    --done-bg: rgba(236, 253, 245, .9);
    --trash-ink: #b42318;
    --trash-bg: rgba(254, 243, 242, .92);
  }
  /* The selected mode also applies inside the frame when the document has a matching palette. */
  @media (prefers-color-scheme: dark) {
    :root {
      --ctl-bg: rgba(31, 31, 29, .86);
      --ctl-solid: #1f1f1d;
      --ctl-border: rgba(250, 249, 245, .18);
      --ctl-ink: #d5d3ca;
      --ctl-shadow: 0 2px 8px rgba(0, 0, 0, .28);
      --focus: #85c0ff;
      --read-ink: #88baff;
      --done-ink: #2dd4bf;
      --done-bg: rgba(19, 52, 50, .9);
      --trash-ink: #ffb4a9;
      --trash-bg: rgba(59, 28, 26, .92);
    }
  }
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    background: ${paper};
    overflow-x: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "Hiragino Sans", "Yu Gothic UI", "Noto Sans JP", sans-serif;
  }
  .viewer-frame {
    display: block;
    width: 100%;
    height: 100vh;
    height: 100dvh;
    padding: env(safe-area-inset-top, 0px) env(safe-area-inset-right, 0px) 0 env(safe-area-inset-left, 0px);
    border: 0;
    /* Browsers paint an opaque light canvas behind a document whose color scheme is light (the
       default), so a legacy document stays readable on the dark page without a white flash. */
    background: ${paper};
  }
  @media (display-mode: standalone) {
    /* WebKit samples a full-width fixed or sticky surface at the top to suppress its scroll edge blur. */
    .viewer-frame { position: sticky; top: 0; }
  }
  .viewer-controls {
    position: fixed;
    z-index: 1;
    top: calc(8px + env(safe-area-inset-top, 0px));
    left: max(12px, env(safe-area-inset-left, 0px));
    right: max(12px, env(safe-area-inset-right, 0px));
    display: flex;
    align-items: center;
    gap: 8px;
    pointer-events: none;
  }
  .viewer-controls :where(a, button, p) {
    pointer-events: auto;
    display: flex;
    align-items: center;
    justify-content: center;
    flex: none;
    width: 44px;
    height: 44px;
    margin: 0;
    padding: 0;
    border: 1px solid var(--ctl-border);
    border-radius: 50%;
    background: var(--ctl-bg);
    color: var(--ctl-ink);
    box-shadow: var(--ctl-shadow);
    -webkit-backdrop-filter: blur(12px);
    backdrop-filter: blur(12px);
    text-decoration: none;
    transition: background .16s, border-color .16s, transform .14s;
  }
  .viewer-controls :is(a, button) { cursor: pointer; }
  .viewer-controls :is(a, button):hover { background: var(--ctl-solid); border-color: currentColor; }
  @media (prefers-reduced-motion: no-preference) {
    .viewer-controls :is(a, button):active { transform: scale(.94); }
  }
  .viewer-controls :focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
  .theme-btn { margin-right: auto; }
  .read-btn { color: var(--read-ink); }
  .read-btn:disabled { opacity: .6; cursor: default; }
  .read-done { color: var(--done-ink); background: var(--done-bg); }
  .trash-ctl {
    width: auto;
    padding: 0 12px;
    gap: 4px;
    border-radius: 999px;
    color: var(--trash-ink);
    background: var(--trash-bg);
    font-size: .8125rem;
    font-weight: 600;
    white-space: nowrap;
  }
  .viewer-controls svg {
    width: 21px;
    height: 21px;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.9;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  @media (prefers-reduced-transparency: reduce) {
    .viewer-controls :where(a, button, p) {
      background: var(--ctl-solid);
      -webkit-backdrop-filter: none;
      backdrop-filter: none;
    }
  }
`, theme)}</style>
</head>
<body>
  <header class="viewer-controls">
    <a class="home-btn" href="${safeAdminHref}" rel="noopener noreferrer" data-theme-link aria-label="My Library 資料一覧へ戻る" title="My Library 資料一覧へ戻る">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m3 11 9-8 9 8M5.5 9v11h5v-6h3v6h5V9"/></svg>
    </a>
    <button type="button" id="theme-toggle" class="theme-btn" aria-label="表示モードを切り替える" title="表示モードを切り替える"></button>
    ${options.requireScriptConsent ? renderConsentButton() : ''}
    ${options.askControlHtml}
    ${options.readControlHtml}
  </header>
  ${renderDocumentFrame(options)}
  ${options.askControlHtml ? `<script>${forceColorScheme(VIEWER_ASK_AI_SCRIPT, theme)}</script>` : ''}
  <script>${VIEWER_THEME_TOGGLE_SCRIPT}</script>
  <script>
    ${CONSENT_SCRIPT}
    const askButton = document.getElementById('ask-ai');
    askButton?.addEventListener('click', () => window.MyLibraryAskAI.choose(askButton.dataset));
    const readForm = document.querySelector('.read-form');
    if (readForm) {
      readForm.addEventListener('submit', function () {
        readForm.querySelector('button').disabled = true;
      });
    }
  </script>
</body>
</html>`;
}

/**
 * The same sandboxed document without the floating controls, for the console's reading pane. The
 * console has its own bar, so only the consent button stays. The attributes on <html> tell the
 * console which version is on screen and which paper color to continue around it.
 */
function renderEmbeddedShell(options: {
  title: string;
  srcdocHtml: string;
  updatedAt: string;
  paper: string;
  requireScriptConsent: boolean;
  theme: ThemePreference;
}): string {
  const { paper, theme } = options;
  return `<!doctype html>
<html lang="ja" data-updated-at="${escapeHtmlAttr(options.updatedAt)}" data-paper="${escapeHtmlAttr(paper)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow, noarchive">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="${theme}">
<title>${escapeHtmlText(options.title)}｜My Library</title>
<style>
  html, body { margin: 0; height: 100%; overflow: hidden; background: ${escapeHtmlText(paper)}; }
  #document-sandbox { display: block; width: 100%; height: 100%; border: 0; }
  #enable-scripts {
    position: fixed; z-index: 1; top: 12px; right: 12px;
    display: flex; align-items: center; gap: 6px; min-height: 44px; padding: 0 16px 0 12px;
    border: 0; border-radius: 11px; background: #1b1b19; color: #fff; box-shadow: 0 2px 12px #0000003d;
    font: 700 13px/1.4 -apple-system, BlinkMacSystemFont, "Hiragino Sans", "Noto Sans JP", sans-serif;
    cursor: pointer;
  }
  #enable-scripts:focus-visible { outline: 2px solid #fff; outline-offset: -5px; }
  #enable-scripts svg { width: 18px; height: 18px; fill: none; stroke: currentColor; stroke-width: 1.9; stroke-linejoin: round; }
</style>
</head>
<body>
  ${options.requireScriptConsent ? renderConsentButton('<span>操作を有効にする</span>') : ''}
  <template>${renderDocumentFrame(options)}</template>
  <script>
    ${CONSENT_SCRIPT}
    // The console calls this when the reader opens the document. One that was only fetched ahead runs nothing.
    function openDocument() {
      const { content } = document.querySelector('template');
      const frame = document.importNode(content.firstElementChild);
      return new Promise((resolve) => {
        // Consent can replace the first frame before it finishes. Wait for the live srcdoc, not about:blank.
        function loaded(event) {
          const current = document.getElementById('document-sandbox');
          if (event.target !== current || !current.hasAttribute('srcdoc')) return;
          document.removeEventListener('load', loaded, true);
          resolve();
        }
        document.addEventListener('load', loaded, true);
        placeDocument(frame, () => document.body.append(frame));
      });
    }
  </script>
</body>
</html>`;
}

function renderNotFoundPage(adminUrl: string, theme: ThemePreference): Response {
  const safeAdminHref = escapeHtmlAttr(adminUrl);
  const html = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow, noarchive">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#eaeae8" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#232322" media="(prefers-color-scheme: dark)">
<title>資料が見つかりません｜My Library</title>
${APP_ICON_LINKS}
<style>
  html, body { margin: 0; min-height: 100%; background: #eaeae8; color: #1b1b19; font-family: -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif; display: grid; place-items: center; }
  main { margin: 1rem; text-align: center; padding: 2rem 1.5rem; background: #fff; border-radius: 1.25rem; box-shadow: 0 5px 16px #00000008; max-width: 26rem; }
  h1 { margin: 0 0 .75rem; font-size: 1.15rem; }
  p { margin: 0 0 1.25rem; color: #5e5e5a; font-size: .9rem; line-height: 1.7; }
  a { display: inline-flex; align-items: center; padding: .75rem 1.1rem; border-radius: 999px; background: #1b1b19; color: #fff; text-decoration: none; font-weight: 650; font-size: .85rem; }
  @media (prefers-color-scheme: dark) {
    html, body { background: #232322; color: #ededea; }
    main { background: #30302e; }
    p { color: #a5a5a0; }
    a { background: #ededea; color: #1b1b19; }
  }
</style>
</head>
<body>
  <main>
    <h1>資料が見つかりません</h1>
    <p>この資料は削除されたか、URLが誤っています。</p>
    <a href="${safeAdminHref}" rel="noopener noreferrer">My Library 資料一覧へ戻る</a>
  </main>
</body>
</html>`;
  return new Response(forceColorScheme(html, theme), {
    status: 404,
    headers: baseSecurityHeaders(VIEWER_SHELL_CSP, { 'Content-Type': 'text/html; charset=utf-8' }),
  });
}

/**
 * Mark the version the owner just read as read, then return to the console.
 * The form carries the `updated_at` the page was rendered with, so a document updated while it
 * was open stays unread for the newer version.
 */
async function handleMarkRead(
  request: Request,
  env: BaseWorkerEnv,
  documentId: string,
  shellOrigin: string,
  adminHomeUrl: string,
  theme: ThemePreference,
): Promise<Response> {
  const check = verifyViewerFormRequest(request, shellOrigin);
  if (!check.ok) {
    return jsonResponse({ error: check.error }, check.status);
  }

  const form = await request.formData().catch(() => null);
  const readUpdatedAt = form?.get('updated_at');
  if (typeof readUpdatedAt !== 'string' || Number.isNaN(Date.parse(readUpdatedAt))) {
    return jsonResponse({ error: 'updated_at is required' }, 400);
  }

  const doc = await getDocumentRowById(env.DB, documentId);
  if (!doc) {
    return renderNotFoundPage(adminHomeUrl, theme);
  }
  if (Date.parse(readUpdatedAt) > Date.parse(doc.updated_at)) {
    return jsonResponse({ error: 'updated_at is newer than the document' }, 400);
  }

  await markDocumentReadByViewer(env.DB, doc.id, readUpdatedAt);
  return new Response(null, {
    status: 303,
    headers: baseSecurityHeaders("default-src 'none'", {
      Location: `${adminHomeUrl}?theme=${theme}#read=${encodeURIComponent(doc.id)}`,
    }),
  });
}

/**
 * Serves sandboxed HTML, inline PDFs, original downloads and the read form for an authenticated
 * owner. The HTML shell can run on the viewer or admin origin. Returns null for other routes.
 */
export async function handleDocumentRequest(
  request: Request,
  env: BaseWorkerEnv,
  url: URL,
  shellOrigin: string,
): Promise<Response | null> {
  const match = url.pathname.match(/^\/d\/([a-z0-9_-]{6,64})(?:\/(read|download))?$/i);
  if (!match) return null;
  const documentId = match[1];
  const action = match[2]?.toLowerCase();
  const homeUrl = adminHomeUrl(env);
  const { theme, fromQuery } = readThemePreference(request);
  // Only the console may frame a document, and only on its own origin. The viewer ignores the parameter.
  const embedded = !action && shellOrigin === env.ADMIN_ORIGIN && url.searchParams.get('embed') === '1';

  if (action === 'read') {
    return request.method === 'POST'
      ? handleMarkRead(request, env, documentId, shellOrigin, homeUrl, theme)
      : null;
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return null;
  }

  // Trashed documents stay previewable (read-only) until they are purged.
  const isDownload = action === 'download';
  const rowOptions = { includeTrashed: !isDownload };

  const viewerHeaders = (row: DocumentRow) => {
    if (isDownload || row.format === 'pdf') return originalHeaders(row, isDownload);
    const headers = baseSecurityHeaders(embedded ? EMBEDDED_SHELL_CSP : buildViewerDocumentCsp(env.ADMIN_ORIGIN), {
      'X-DNS-Prefetch-Control': 'off',
      'Content-Type': 'text/html; charset=utf-8',
      ...(embedded && { 'X-Frame-Options': 'SAMEORIGIN' }),
    });
    // A per-frame rendering hint must not change the console's own choice, even on prefetch.
    if (fromQuery && !embedded) headers.append('Set-Cookie', themeCookieHeader(theme, url));
    return headers;
  };

  // HEAD only confirms the object exists, so it never reads or renders the document body.
  if (request.method === 'HEAD') {
    const loaded = await loadDocumentObject(env.DB, documentId, rowOptions, (row) => env.DOCUMENTS_BUCKET.head(row.r2_key));
    if (!loaded?.object) return renderNotFoundPage(homeUrl, theme);
    return new Response(null, {
      status: 200,
      headers: viewerHeaders(loaded.row),
    });
  }

  const loaded = await loadDocumentObject(env.DB, documentId, rowOptions, async (row) => {
    if (row.format === 'pdf') return servePdf(request, env.DOCUMENTS_BUCKET, row, viewerHeaders(row));
    return env.DOCUMENTS_BUCKET.get(row.r2_key);
  });
  if (!loaded?.object) return renderNotFoundPage(homeUrl, theme);
  const { row: doc, object } = loaded;
  if (object instanceof Response) return object;
  if (isDownload) {
    return new Response(object.body, { headers: viewerHeaders(doc) });
  }

  // Scripts run automatically unless the document needs consent (network, WebRTC, eval, nested
  // frames, obfuscation); CSP and the sandbox isolate it either way.
  // Opening a document no longer marks it read; only the read button at the top right does.
  const rawHtml = await object.text();
  const themedHtml = forceDocumentColorScheme(rawHtml, theme);
  const preparedDocHtml = prepareDocumentForViewer(themedHtml, VIEWER_INNER_META_CSP, VIEWER_HELPERS, { embedded });
  const documentOptions = {
    title: doc.title,
    srcdocHtml: preparedDocHtml,
    requireScriptConsent: documentRequiresScriptConsent(rawHtml),
    theme,
  };
  if (embedded) {
    const embeddedHtml = renderEmbeddedShell({
      ...documentOptions, updatedAt: doc.updated_at, paper: documentPaperColor(themedHtml, theme),
    });
    return new Response(embeddedHtml, { status: 200, headers: viewerHeaders(doc) });
  }
  const adminUrl = `${homeUrl}#from=${encodeURIComponent(doc.id)}`;
  const shellHtml = renderViewerShell({
    ...documentOptions,
    adminUrl,
    askControlHtml: doc.deleted_at
      ? ''
      : renderAskControl({
        documentId: doc.id,
        title: doc.title,
        projectName: doc.project_name,
        viewerUrl: buildViewerUrl(env.VIEWER_ORIGIN, doc.id),
      }),
    readControlHtml: doc.deleted_at
      ? renderTrashedNotice(trashPurgeAt(doc.deleted_at))
      : renderReadControl({
        documentId: doc.id,
        adminUrl,
        updatedAt: doc.updated_at,
        isRead: isRowRead(doc),
      }),
  });

  return new Response(shellHtml, { status: 200, headers: viewerHeaders(doc) });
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

      // Every viewer endpoint requires owner authentication (never service tokens).
      const auth = await authenticateOwner(request, env);
      if (!auth.ok) {
        return finish(jsonResponse({ error: auth.error }, auth.status));
      }

      const documentResponse = await handleDocumentRequest(request, env, url, env.VIEWER_ORIGIN);
      if (documentResponse) return finish(documentResponse);

      if (request.method !== 'GET' && request.method !== 'HEAD') {
        return finish(jsonResponse({ error: 'Method not allowed' }, 405));
      }

      const iconResponse = serveViewerIcon(pathname);
      if (iconResponse) {
        return finish(
          request.method === 'HEAD'
            ? new Response(null, { status: iconResponse.status, headers: iconResponse.headers })
            : iconResponse,
        );
      }

      return finish(renderNotFoundPage(adminHomeUrl(env), readThemePreference(request).theme));
    } catch (error) {
      // Never log HTML body, cookies, tokens, or secrets.
      console.error('Viewer worker error:', error instanceof Error ? error.message : 'unknown error');
      return finish(jsonResponse({ error: 'Internal server error' }, 500));
    }
  },
};
