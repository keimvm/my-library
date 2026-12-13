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
  jsonResponse,
  NON_DOCUMENT_CSP,
  verifyViewerFormRequest,
  VIEWER_INNER_META_CSP,
  VIEWER_SHELL_CSP,
  withTransportSecurity,
} from '../../shared/security.js';
import {
  forceColorScheme,
  forceDocumentColorScheme,
  readThemePreference,
  themeCookieHeader,
  type ThemePreference,
} from '../../shared/theme.js';
import type { BaseWorkerEnv } from '../../shared/worker-env.js';
import {
  APP_ICON_LINKS,
  VIEWER_ASK_AI_SCRIPT,
  VIEWER_HELPERS,
  VIEWER_ICON_ASSETS,
  VIEWER_THEME_TOGGLE_SCRIPT,
} from '../../generated/viewer-helpers.js';

/** Browser chrome matches the selected display mode. */
const VIEWER_THEME_COLOR_METAS = [
  '<meta name="theme-color" content="#faf9f5" media="(prefers-color-scheme: light)">',
  '<meta name="theme-color" content="#141413" media="(prefers-color-scheme: dark)">',
].join('\n');

function adminHomeUrl(env: BaseWorkerEnv): string {
  return `${env.ADMIN_ORIGIN.replace(/\/+$/, '')}/`;
}

function serveViewerIcon(pathname: string): Response | null {
  if (!Object.hasOwn(VIEWER_ICON_ASSETS, pathname)) return null;
  const asset = VIEWER_ICON_ASSETS[pathname];
  const headers = baseSecurityHeaders(NON_DOCUMENT_CSP, { 'Content-Type': asset.contentType });
  return new Response(base64ToBytes(asset.base64), { status: 200, headers });
}

function documentDownloadHeaders(documentId: string, title: string): Headers {
  const stem = title.replace(/\.html?$/i, '').replace(/[<>:"/\\|?*\p{Cc}\p{Cs}\p{Bidi_Control}]/gu, '_');
  // Leave room for the extension within a 255-byte UTF-8 filename.
  const name = [...stem].slice(0, 60).join('').replace(/^[.\s]+|[.\s]+$/g, '');
  const filename = encodeURIComponent(`${name || documentId}.html`)
    .replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
  return baseSecurityHeaders(NON_DOCUMENT_CSP, {
    'Content-Type': 'application/octet-stream',
    'Content-Disposition': `attachment; filename="${documentId}.html"; filename*=UTF-8''${filename}`,
  });
}

function renderReadControl(options: {
  documentId: string;
  updatedAt: string;
  isRead: boolean;
}): string {
  const check = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
  if (options.isRead) {
    return `<p class="read-ctl read-done" role="img" aria-label="既読済み" title="既読済み">${check}</p>`;
  }
  return `<form class="read-form" method="post" action="/d/${escapeHtmlAttr(encodeURIComponent(options.documentId))}/read">
    <input type="hidden" name="updated_at" value="${escapeHtmlAttr(options.updatedAt)}">
    <button type="submit" class="read-ctl read-btn" aria-label="既読にする" title="既読にして一覧へ戻る">${check}</button>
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
  return `<button type="button" id="ask-ai" class="ask-btn" aria-haspopup="dialog" aria-label="この資料についてAIに質問する" title="この資料についてAIに質問する"
    data-id="${escapeHtmlAttr(options.documentId)}"
    data-title="${escapeHtmlAttr(options.title)}"
    data-project-name="${escapeHtmlAttr(options.projectName)}"
    data-viewer-url="${escapeHtmlAttr(options.viewerUrl)}">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5.5h14v10H10l-4.5 3.5v-3.5H5z"/><path d="M10 9.2a2 2 0 1 1 2.6 1.9c-.4.2-.6.5-.6.9v.4M12 14.2v.1"/></svg>
  </button>`;
}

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
  const safeSrcdoc = escapeHtmlAttr(options.srcdocHtml);
  const { theme } = options;

  return `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow, noarchive">
<meta name="referrer" content="no-referrer">
<meta name="color-scheme" content="${theme}">
${forceColorScheme(VIEWER_THEME_COLOR_METAS, theme)}
<title>${safeTitle}｜My Library</title>
${APP_ICON_LINKS}
<style>${forceColorScheme(`
  :root {
    --page: #faf9f5;
    --ctl-bg: rgba(255, 255, 254, .88);
    --ctl-solid: #fffffe;
    --ctl-border: rgba(20, 20, 19, .14);
    --ctl-ink: #4c4b45;
    --ctl-ink-hover: #141413;
    --ctl-shadow: 0 2px 8px rgba(20, 20, 19, .08), 0 12px 28px rgba(20, 20, 19, .10);
    --read-ink: #4f70a0;
    --done-ink: #0f766e;
    --done-bg: rgba(236, 253, 245, .9);
    --trash-ink: #b42318;
    --trash-bg: rgba(254, 243, 242, .92);
  }
  /* The selected mode also applies inside the frame when the document has a matching palette. */
  @media (prefers-color-scheme: dark) {
    :root {
      --page: #141413;
      --ctl-bg: rgba(31, 31, 29, .88);
      --ctl-solid: #1f1f1d;
      --ctl-border: rgba(250, 249, 245, .16);
      --ctl-ink: #b0aea5;
      --ctl-ink-hover: #fff;
      --ctl-shadow: 0 2px 8px rgba(0, 0, 0, .3), 0 12px 28px rgba(0, 0, 0, .38);
      --read-ink: #7191c0;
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
    background: var(--page);
    overflow-x: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "Hiragino Sans", "Yu Gothic UI", "Noto Sans JP", sans-serif;
  }
  .viewer-frame {
    display: block;
    width: 100%;
    height: 100vh;
    height: 100dvh;
    border: 0;
    /* Browsers paint an opaque light canvas behind a document whose color scheme is light (the
       default), so a legacy document stays readable on the dark page without a white flash. */
    background: var(--page);
  }
  @media (display-mode: standalone) {
    /* WebKit samples a full-width fixed or sticky surface at the top to suppress its scroll edge blur. */
    .viewer-frame { position: sticky; top: 0; }
  }
  .home-btn, .theme-btn, .enable-scripts, .ask-btn, .read-ctl, .trash-ctl {
    position: fixed;
    z-index: 10;
    top: calc(.5rem + env(safe-area-inset-top, 0px));
    left: max(.55rem, env(safe-area-inset-left, 0px));
    width: 2.75rem;
    height: 2.75rem;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    border: 1px solid var(--ctl-border);
    border-radius: 50%;
    background: var(--ctl-bg);
    color: var(--ctl-ink);
    text-decoration: none;
    box-shadow: var(--ctl-shadow);
    backdrop-filter: blur(20px) saturate(180%);
    -webkit-backdrop-filter: blur(20px) saturate(180%);
    -webkit-tap-highlight-color: transparent;
    transition: background .16s ease, color .16s ease, transform .14s ease;
  }
  /* Display mode toggle, right of the home button. */
  .theme-btn {
    left: calc(max(.55rem, env(safe-area-inset-left, 0px)) + 3.25rem);
    padding: 0;
    font: inherit;
    cursor: pointer;
  }
  /* Same frosted round controls as the home button, left of the read control: ask about the document, then
     (only for documents that need consent) enable scripts. */
  .ask-btn, .enable-scripts {
    left: auto;
    right: calc(max(.55rem, env(safe-area-inset-right, 0px)) + 3.25rem);
    padding: 0;
    font: inherit;
    cursor: pointer;
  }
  body:has(.ask-btn) .enable-scripts { right: calc(max(.55rem, env(safe-area-inset-right, 0px)) + 6.5rem); }
  /* Same frosted round control as the home button, top right. */
  .read-form { margin: 0; }
  .read-ctl {
    left: auto;
    right: max(.55rem, env(safe-area-inset-right, 0px));
    margin: 0;
    padding: 0;
    font: inherit;
  }
  .read-btn { color: var(--read-ink); cursor: pointer; }
  .read-btn:disabled { opacity: .6; cursor: default; }
  .read-done { color: var(--done-ink); background: var(--done-bg); }
  /* Pill in the read control's place while previewing a trashed document. */
  .trash-ctl {
    left: auto;
    right: max(.55rem, env(safe-area-inset-right, 0px));
    width: auto;
    margin: 0;
    padding: 0 .85rem 0 .7rem;
    gap: .3rem;
    border-radius: 999px;
    color: var(--trash-ink);
    background: var(--trash-bg);
    font-size: .78rem;
    font-weight: 700;
  }
  body:has(.trash-ctl) .enable-scripts { right: calc(max(.55rem, env(safe-area-inset-right, 0px)) + 6.6rem); }
  .home-btn:hover, .theme-btn:hover, .enable-scripts:hover, .ask-btn:hover, .read-btn:hover { background: var(--ctl-solid); color: var(--ctl-ink-hover); }
  .home-btn:active, .theme-btn:active, .enable-scripts:active, .ask-btn:active, .read-btn:active { transform: scale(.94); }
  .home-btn svg, .theme-btn svg, .enable-scripts svg, .ask-btn svg, .read-ctl svg, .trash-ctl svg {
    width: 1.15rem;
    height: 1.15rem;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.9;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  @media (min-width: 46.0625rem) {
    .home-btn, .theme-btn, .enable-scripts, .ask-btn, .read-ctl { border-radius: 1rem; }
  }
  @media (prefers-reduced-transparency: reduce) {
    .home-btn, .theme-btn, .enable-scripts, .ask-btn, .read-ctl, .trash-ctl { background: var(--ctl-solid); backdrop-filter: none; -webkit-backdrop-filter: none; }
  }
`, theme)}</style>
</head>
<body>
  <a class="home-btn" href="${safeAdminHref}" rel="noopener noreferrer" data-theme-link aria-label="My Library 一覧へ戻る" title="My Library 一覧へ戻る">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 11.2 12 4.5l8 6.7M6.4 9.6V19h11.2V9.6"/></svg>
  </a>
  <button type="button" id="theme-toggle" class="theme-btn" aria-label="表示モードを切り替える" title="表示モードを切り替える"></button>
  ${options.requireScriptConsent
    ? `<button type="button" id="enable-scripts" class="enable-scripts" aria-label="この資料を信頼して操作を有効にする" title="この資料は通信・動的実行・埋め込みフレームなどに関わる処理を含むため、スクリプトを止めています。信頼できる場合のみ有効にしてください">
    <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 3 5 13.5h6L10.5 21 19 10.5h-6L13 3z"/></svg>
  </button>`
    : ''}
  ${options.askControlHtml}
  ${options.readControlHtml}
  <iframe
    id="document-sandbox"
    class="viewer-frame"
    title="${escapeHtmlAttr(options.title)}"
    sandbox="${options.requireScriptConsent ? '' : 'allow-scripts'}"
    referrerpolicy="no-referrer"
    srcdoc="${safeSrcdoc}"
  ></iframe>
  ${options.askControlHtml ? `<script>${forceColorScheme(VIEWER_ASK_AI_SCRIPT, theme)}</script>` : ''}
  <script>${VIEWER_THEME_TOGGLE_SCRIPT}</script>
  <script>
    // Only documents that need consent start with scripts disabled; the button is single-use.
    const enableScripts = document.getElementById('enable-scripts');
    if (enableScripts) {
      enableScripts.addEventListener('click', function () {
        const current = document.getElementById('document-sandbox');
        const interactive = current.cloneNode(false);
        interactive.setAttribute('sandbox', 'allow-scripts');
        current.replaceWith(interactive);
        this.remove();
      });
    }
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

function renderNotFoundPage(adminUrl: string, theme: ThemePreference): Response {
  const safeAdminHref = escapeHtmlAttr(adminUrl);
  const html = `<!doctype html>
<html lang="ja">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow, noarchive">
<meta name="color-scheme" content="light dark">
${VIEWER_THEME_COLOR_METAS}
<title>資料が見つかりません｜My Library</title>
${APP_ICON_LINKS}
<style>
  html, body { margin: 0; min-height: 100%; background: #faf9f5; color: #141413; font-family: -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif; display: grid; place-items: center; }
  main { text-align: center; padding: 2rem 1.5rem; background: #fffffe; border-radius: 1.25rem; box-shadow: inset 0 0 0 1px rgba(20,20,19,.11); max-width: 26rem; }
  h1 { margin: 0 0 .75rem; font-size: 1.15rem; }
  p { margin: 0 0 1.25rem; color: #4c4b45; font-size: .9rem; line-height: 1.7; }
  @media (prefers-color-scheme: dark) {
    html, body { background: #141413; color: #faf9f5; }
    main { background: #1f1f1d; box-shadow: inset 0 0 0 1px rgba(250,249,245,.09); }
    p { color: #b0aea5; }
    main a { background: #faf9f5; color: #141413; }
  }
  a { display: inline-flex; align-items: center; padding: .6rem 1.1rem; border-radius: 999px; background: #141413; color: #faf9f5; text-decoration: none; font-weight: 650; font-size: .85rem; }
</style>
</head>
<body>
  <main>
    <h1>資料が見つかりません</h1>
    <p>この資料は削除されたか、URLが誤っています。</p>
    <a href="${safeAdminHref}" rel="noopener noreferrer">My Library 一覧へ戻る</a>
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
    // Carries the display mode back to the console origin.
    headers: baseSecurityHeaders("default-src 'none'", { Location: `${adminHomeUrl}?theme=${theme}` }),
  });
}

/**
 * Serves the document shell, HTML download, and read form for an
 * already authenticated owner; returns null for any other route. `shellOrigin` is the origin
 * serving the shell: the viewer origin, or the console origin for the iOS home screen app, which
 * opens other origins outside the app (the document stays in the same sandboxed iframe there).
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

  const viewerHeaders = () => {
    const headers = baseSecurityHeaders(buildViewerDocumentCsp(env.ADMIN_ORIGIN), {
      'X-DNS-Prefetch-Control': 'off',
      'Content-Type': 'text/html; charset=utf-8',
    });
    if (fromQuery) headers.append('Set-Cookie', themeCookieHeader(theme, url));
    return headers;
  };

  // HEAD only confirms the object exists, so it never reads or renders the document body.
  if (request.method === 'HEAD') {
    const loaded = await loadDocumentObject(env.DB, documentId, rowOptions, (key) => env.DOCUMENTS_BUCKET.head(key));
    if (!loaded?.object) return renderNotFoundPage(homeUrl, theme);
    return new Response(null, {
      status: 200,
      headers: isDownload ? documentDownloadHeaders(loaded.row.id, loaded.row.title) : viewerHeaders(),
    });
  }

  const loaded = await loadDocumentObject(env.DB, documentId, rowOptions, (key) => env.DOCUMENTS_BUCKET.get(key));
  if (!loaded?.object) return renderNotFoundPage(homeUrl, theme);
  const { row: doc, object } = loaded;
  if (isDownload) {
    return new Response(object.body, { headers: documentDownloadHeaders(doc.id, doc.title) });
  }

  // Scripts run automatically unless the document needs consent (network, WebRTC, eval, nested
  // frames, obfuscation); CSP and the sandbox isolate it either way.
  // Opening a document no longer marks it read; only the read button at the top right does.
  const rawHtml = await object.text();
  const preparedDocHtml = prepareDocumentForViewer(
    forceDocumentColorScheme(rawHtml, theme),
    VIEWER_INNER_META_CSP,
    VIEWER_HELPERS,
  );
  const shellHtml = renderViewerShell({
    title: doc.title,
    adminUrl: homeUrl,
    srcdocHtml: preparedDocHtml,
    requireScriptConsent: documentRequiresScriptConsent(rawHtml),
    theme,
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
        updatedAt: doc.updated_at,
        isRead: isRowRead(doc),
      }),
  });

  return new Response(shellHtml, { status: 200, headers: viewerHeaders() });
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
