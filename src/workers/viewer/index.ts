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
  '<meta name="theme-color" content="#f1f5fb" media="(prefers-color-scheme: light)">',
  '<meta name="theme-color" content="#111b2c" media="(prefers-color-scheme: dark)">',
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
  adminUrl: string;
  updatedAt: string;
  isRead: boolean;
}): string {
  const check = '<path d="m5 12.5 4.5 4.5L19 7.5"/>';
  if (options.isRead) {
    return `<a class="read-ctl read-done" href="${escapeHtmlAttr(options.adminUrl)}" rel="noopener noreferrer" data-theme-link aria-label="既読・戻る">
      <svg viewBox="0 0 24 24" role="img" aria-label="既読済み">${check}</svg>既読・戻る
    </a>`;
  }
  return `<form class="read-form" method="post" action="/d/${escapeHtmlAttr(encodeURIComponent(options.documentId))}/read">
    <input type="hidden" name="updated_at" value="${escapeHtmlAttr(options.updatedAt)}">
    <button type="submit" class="read-ctl read-btn" title="既読にして一覧へ戻る">
      <svg viewBox="0 0 24 24" aria-hidden="true">${check}</svg>既読にして戻る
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
    --paper: #fff;
    --bar-line: #105fc91c;
    --ctl-bg: #f1f5fb;
    --home-bg: #edf3fc;
    --ctl-hover: #e1eeff;
    --ctl-ink: #526682;
    --ctl-ink-hover: #152c49;
    --focus: #105fc9;
    --read-bg: #1465d7;
    --done-ink: #0f766e;
    --done-bg: rgba(236, 253, 245, .9);
    --trash-ink: #b42318;
    --trash-bg: rgba(254, 243, 242, .92);
  }
  /* The selected mode also applies inside the frame when the document has a matching palette. */
  @media (prefers-color-scheme: dark) {
    :root {
      --paper: #141413;
      --bar-line: #85c0ff29;
      --ctl-bg: #111b2c;
      --home-bg: #283851;
      --ctl-hover: #233e62;
      --ctl-ink: #b7c8da;
      --ctl-ink-hover: #eff6ff;
      --focus: #85c0ff;
      --read-bg: #1763bd;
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
    background: var(--ctl-bg);
    overflow-x: hidden;
    font-family: -apple-system, BlinkMacSystemFont, "Hiragino Sans", "Yu Gothic UI", "Noto Sans JP", sans-serif;
  }
  body {
    display: flex;
    flex-direction: column;
    height: 100vh;
    height: 100dvh;
  }
  .viewer-frame {
    width: 100%;
    flex: 1;
    min-height: 0;
    border: 0;
    /* Browsers paint an opaque light canvas behind a document whose color scheme is light (the
       default), so a legacy document stays readable on the dark page without a white flash. */
    background: var(--paper);
  }
  .viewer-bar {
    --inset: 4%;
    --size: 2.375rem;
    position: sticky;
    top: 0;
    display: flex;
    align-items: center;
    gap: .5rem;
    padding: calc(.625rem + env(safe-area-inset-top, 0px)) max(var(--inset), env(safe-area-inset-right, 0px))
      .625rem max(var(--inset), env(safe-area-inset-left, 0px));
    background: var(--ctl-bg);
    border-bottom: 1px solid var(--bar-line);
    font-size: .8125rem;
    font-weight: 600;
    line-height: 1.4;
  }
  .viewer-bar :where(a, button, p) {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex: none;
    gap: .4375rem;
    min-width: var(--size);
    height: var(--size);
    margin: 0;
    padding: 0;
    border: 0;
    border-radius: 1rem;
    background: var(--ctl-bg);
    color: var(--ctl-ink);
    font: inherit;
    white-space: nowrap;
    text-decoration: none;
    transition: background .16s ease, color .16s ease;
  }
  .viewer-bar :is(a, button) { cursor: pointer; }
  .viewer-bar :focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
  .theme-btn { margin-right: auto; }
  .home-btn, .read-ctl, .trash-ctl { padding: 0 .9375rem; }
  .home-btn { background: var(--home-bg); color: var(--ctl-ink-hover); }
  .home-btn:hover, .theme-btn:hover, .enable-scripts:hover, .ask-btn:hover {
    background: var(--ctl-hover);
    color: var(--ctl-ink-hover);
  }
  .read-ctl, .trash-ctl { border-radius: 999px; }
  .read-btn {
    background: var(--read-bg);
    color: white;
    box-shadow: 0 1px 2px #18223320, inset 0 0 0 1px #0001;
  }
  .read-btn:hover, .read-done:hover { filter: brightness(1.1); }
  .read-btn:disabled { opacity: .6; cursor: default; }
  .read-done { color: var(--done-ink); background: var(--done-bg); }
  .trash-ctl { color: var(--trash-ink); background: var(--trash-bg); }
  .viewer-bar svg {
    width: 1.125rem;
    height: 1.125rem;
    fill: none;
    stroke: currentColor;
    stroke-width: 1.9;
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  @media (max-width: 40rem) {
    .viewer-bar { --inset: .625rem; --size: 2.625rem; gap: .1875rem; padding-bottom: .5rem; }
    .home-btn, .read-ctl, .trash-ctl { padding-inline: .625rem; }
  }
  @media (max-width: 23rem) {
    .viewer-bar { --inset: .375rem; --size: 2.5rem; gap: .125rem; font-size: .75rem; }
    .home-btn, .read-ctl, .trash-ctl { padding-inline: .375rem; gap: .25rem; }
    .viewer-bar svg { width: 1rem; height: 1rem; }
  }
`, theme)}</style>
</head>
<body>
  <header class="viewer-bar">
    <a class="home-btn" href="${safeAdminHref}" rel="noopener noreferrer" data-theme-link aria-label="My Library 一覧へ戻る" title="My Library 一覧へ戻る">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 12H4m7-7-7 7 7 7"/></svg>一覧
    </a>
    <button type="button" id="theme-toggle" class="theme-btn" aria-label="表示モードを切り替える" title="表示モードを切り替える"></button>
    ${options.requireScriptConsent
      ? `<button type="button" id="enable-scripts" class="enable-scripts" aria-label="この資料を信頼して操作を有効にする" title="この資料は通信・動的実行・埋め込みフレームなどに関わる処理を含むため、スクリプトを止めています。信頼できる場合のみ有効にしてください">
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13 3 5 13.5h6L10.5 21 19 10.5h-6L13 3z"/></svg>
    </button>`
      : ''}
    ${options.askControlHtml}
    ${options.readControlHtml}
  </header>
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
  html, body { margin: 0; min-height: 100%; background: #f1f5fb; color: #152c49; font-family: -apple-system, BlinkMacSystemFont, "Hiragino Sans", sans-serif; display: grid; place-items: center; }
  main { margin: 1rem; text-align: center; padding: 2rem 1.5rem; background: #fff; border-radius: 1.25rem; box-shadow: 0 5px 16px #17385d08; max-width: 26rem; }
  h1 { margin: 0 0 .75rem; font-size: 1.15rem; }
  p { margin: 0 0 1.25rem; color: #526682; font-size: .9rem; line-height: 1.7; }
  a { display: inline-flex; align-items: center; padding: .75rem 1.1rem; border-radius: 999px; background: #1465d7; color: #fff; text-decoration: none; font-weight: 650; font-size: .85rem; }
  @media (prefers-color-scheme: dark) {
    html, body { background: #111b2c; color: #eff6ff; }
    main { background: #1d2a40; }
    p { color: #b7c8da; }
    a { background: #1763bd; }
  }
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
    headers: baseSecurityHeaders("default-src 'none'", {
      Location: `${adminHomeUrl}?theme=${theme}#read=${encodeURIComponent(doc.id)}`,
    }),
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
  const adminUrl = `${homeUrl}#from=${encodeURIComponent(doc.id)}`;
  const shellHtml = renderViewerShell({
    title: doc.title,
    adminUrl,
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
        adminUrl,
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
