export const OWNER_API_HEADER = 'x-my-library-client';
export const OWNER_API_HEADER_VALUE = 'console';

/** CSP for responses that are never rendered as documents (JSON, icons, redirects, MCP). */
export const NON_DOCUMENT_CSP = "default-src 'none'; frame-ancestors 'none'";

export const ADMIN_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "manifest-src 'self'",
  // The reading pane shows this origin's own /d/<id>?embed=1, which sandboxes the document again.
  "frame-src 'self'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join('; ');

/**
 * Viewer shell CSP:
 * - Allows inline script/style so the sandboxed srcdoc iframe (which inherits the parent CSP)
 *   can run calculation/chart JavaScript and inline styles.
 * - Ordinary documents run scripts automatically; documents that need consent start with the
 *   iframe sandbox's scripts disabled. Network and navigation restrictions apply either way;
 *   Chromium and WebKit do not enforce `webrtc 'block'`, so the srcdoc's script guard pins WebRTC
 *   constructors and removes nested frames.
 * - Allows `img-src 'self'` on the shell so browsers can load the viewer's own favicon and touch
 *   icon; the sandboxed document's inner meta CSP keeps `img-src data: blob:` so documents still
 *   cannot load any HTTP(S) image, even from the viewer origin.
 * - Allows `base-uri about:` so the srcdoc document can set `<base href="about:srcdoc">` and
 *   resolve `#fragment` links (such as table-of-contents anchors) within `about:srcdoc` instead
 *   of against the parent viewer URL (which would trigger a cross-document load blocked by `frame-src 'none'`).
 */
export const VIEWER_SHELL_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src data:",
  "media-src data:",
  "connect-src 'none'",
  "webrtc 'block'",
  "frame-src 'none'",
  "child-src 'none'",
  "worker-src 'none'",
  "object-src 'none'",
  "form-action 'none'",
  'base-uri about:',
  "frame-ancestors 'none'",
].join('; ');

/**
 * CSP for the document viewer shell. Identical to VIEWER_SHELL_CSP except that the shell's own
 * "mark as read" form may post to the viewer origin and follow the redirect back to the console.
 * The sandboxed document iframe still cannot submit forms (no `allow-forms`, and its inner meta CSP
 * keeps `form-action 'none'`).
 */
export function buildViewerDocumentCsp(adminOrigin: string): string {
  return VIEWER_SHELL_CSP.replace(
    "form-action 'none'",
    `form-action 'self' ${normalizeOrigin(adminOrigin)}`,
  );
}

/**
 * CSP for the shell shown inside the console's reading pane. Identical to VIEWER_SHELL_CSP except
 * that this origin may frame it. It has no form, so `form-action 'none'` stays as well.
 */
export const EMBEDDED_SHELL_CSP = VIEWER_SHELL_CSP.replace("frame-ancestors 'none'", "frame-ancestors 'self'");

/**
 * Accept the viewer's "mark as read" form only from the viewer origin itself, so other sites
 * (and the sandboxed document, which cannot submit forms anyway) cannot change read state.
 *
 * The viewer sends `Referrer-Policy: no-referrer`, under which browsers serialize the Origin of
 * a same-origin form POST as "null". `Sec-Fetch-Site` is therefore the primary check; only
 * browsers that do not send it must present the exact viewer Origin.
 */
export function verifyViewerFormRequest(
  request: Request,
  expectedViewerOrigin: string,
): { ok: true } | { ok: false; status: 403; error: string } {
  const expected = normalizeOrigin(expectedViewerOrigin);
  const origin = request.headers.get('origin');
  if (origin !== null && origin !== 'null' && origin !== expected) {
    return { ok: false, status: 403, error: 'Cross-origin request rejected' };
  }
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite !== null) {
    return fetchSite === 'same-origin'
      ? { ok: true }
      : { ok: false, status: 403, error: 'Cross-site request rejected' };
  }
  return origin === expected
    ? { ok: true }
    : { ok: false, status: 403, error: 'Cross-origin request rejected' };
}

/**
 * Meta CSP placed inside the sandboxed srcdoc document as defense-in-depth.
 * (`frame-ancestors` is ignored inside <meta>, so it is omitted here.)
 */
export const VIEWER_INNER_META_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "media-src data:",
  "connect-src 'none'",
  "webrtc 'block'",
  "frame-src 'none'",
  "child-src 'none'",
  "worker-src 'none'",
  "object-src 'none'",
  "form-action 'none'",
  'base-uri about:',
].join('; ');

export function baseSecurityHeaders(csp: string, extra: Record<string, string> = {}): Headers {
  return new Headers({
    'Content-Security-Policy': csp,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow, noarchive',
    // Deny powerful features nothing here uses. clipboard-write stays allowed for the console's URL copy.
    'Permissions-Policy': [
      'camera=()', 'microphone=()', 'geolocation=()', 'payment=()', 'usb=()', 'serial=()', 'hid=()',
      'bluetooth=()', 'midi=()', 'clipboard-read=()', 'display-capture=()', 'screen-wake-lock=()',
      'publickey-credentials-get=()', 'publickey-credentials-create=()', 'identity-credentials-get=()',
      'otp-credentials=()', 'storage-access=()', 'browsing-topics=()', 'attribution-reporting=()',
      'local-fonts=()', 'idle-detection=()', 'window-management=()', 'xr-spatial-tracking=()',
      'accelerometer=()', 'gyroscope=()', 'magnetometer=()', 'ambient-light-sensor=()',
    ].join(', '),
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Cache-Control': 'no-store, max-age=0',
    ...extra,
  });
}

export const HSTS_HEADER_VALUE = 'max-age=31536000; includeSubDomains';

/**
 * Attach HTTPS-only transport and browsing-context isolation headers on production HTTPS responses
 * (skipped on plain HTTP local-dev).
 */
export function withTransportSecurity(response: Response, url: URL): Response {
  if (url.protocol !== 'https:') {
    return response;
  }
  const headers = new Headers(response.headers);
  if (!headers.has('strict-transport-security')) {
    headers.set('Strict-Transport-Security', HSTS_HEADER_VALUE);
  }
  if (
    headers.get('content-type')?.toLowerCase().startsWith('text/html')
    && !headers.has('cross-origin-opener-policy')
  ) {
    headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Response {
  const headers = baseSecurityHeaders(NON_DOCUMENT_CSP, {
    'Content-Type': 'application/json; charset=utf-8',
    ...extraHeaders,
  });
  return new Response(JSON.stringify(data), { status, headers });
}

function normalizeOrigin(urlOrOrigin: string): string {
  return new URL(urlOrOrigin).origin;
}

/**
 * Reads a request body up to `maxBytes`, also for chunked bodies without Content-Length.
 * Returns null when the declared or actual size exceeds the limit.
 */
export async function readBodyWithLimit(
  request: Pick<Request, 'headers' | 'body'>,
  maxBytes: number,
): Promise<{ text: string; byteLength: number } | null> {
  const declared = Number.parseInt(request.headers.get('content-length') ?? '', 10);
  if (Number.isFinite(declared) && declared > maxBytes) return null;
  if (!request.body) return { text: '', byteLength: 0 };

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { text: new TextDecoder().decode(bytes), byteLength: total };
}

/**
 * Enforce strict same-origin + anti-CSRF checks on /api/owner/* routes so that
 * even if an attacker somehow triggered a request from a document iframe or external site,
 * it cannot read or mutate owner state.
 */
export function verifyOwnerApiRequest(
  request: Request,
  expectedAdminOrigin: string,
  allowPdf = false,
): { ok: true; isPdf: boolean } | { ok: false; status: 403; error: string } {
  const expected = normalizeOrigin(expectedAdminOrigin);

  // Require a non-simple custom header on all owner API calls (blocks <form>, <img>, no-cors fetch).
  const clientHeader = request.headers.get(OWNER_API_HEADER);
  if (clientHeader !== OWNER_API_HEADER_VALUE) {
    return { ok: false, status: 403, error: 'Missing required client header' };
  }

  // If browser sent Origin, it MUST match the admin origin exactly (rejects "null" from sandboxed iframes).
  const origin = request.headers.get('origin');
  if (origin !== null && origin !== expected) {
    return { ok: false, status: 403, error: 'Cross-origin request rejected' };
  }

  // If browser sent Sec-Fetch-Site, only same-origin is permitted.
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite !== null && fetchSite !== 'same-origin') {
    return { ok: false, status: 403, error: 'Cross-site fetch rejected' };
  }

  const method = request.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    const contentType = request.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    if (allowPdf && contentType === 'application/pdf') return { ok: true, isPdf: true };
    if (contentType !== 'application/json') {
      return { ok: false, status: 403, error: '対応していないリクエスト形式です' };
    }
  }

  return { ok: true, isPdf: false };
}
