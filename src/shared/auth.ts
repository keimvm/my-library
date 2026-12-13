import { base64ToBytes } from './html.js';
import { jsonResponse } from './security.js';
import type { BaseWorkerEnv } from './worker-env.js';

export const LOCAL_OWNER_COOKIE = 'ml_local_owner';
export const MCP_PORTAL_TOKEN_HEADER = 'x-mcp-portal-token';

export interface OwnerIdentity {
  email: string;
}

export interface McpOwnerIdentity extends OwnerIdentity {
  subject: string;
}

export type AuthResult<T> =
  | { ok: true; identity: T }
  | { ok: false; status: 401 | 403; error: string };

interface JwtHeader {
  alg?: string;
  kid?: string;
  typ?: string;
}

interface AccessJwtPayload {
  aud?: string | string[];
  iss?: string;
  sub?: string;
  exp?: number;
  nbf?: number;
  iat?: number;
  email?: string;
  common_name?: string;
  type?: string;
}

interface JwkKey extends JsonWebKey {
  kid?: string;
  kty: string;
  alg?: string;
}

interface JwksResponse {
  keys?: JwkKey[];
}

type JwksLoader = (teamDomain: string, forceRefresh: boolean) => Promise<JwkKey[]>;

const jwksCache = new Map<string, { fetchedAt: number; expiresAt: number; keys: JwkKey[] }>();
const JWKS_TTL_MS = 5 * 60 * 1000;
const JWKS_MIN_REFRESH_INTERVAL_MS = 30 * 1000;

function parseCookies(cookieHeader: string | null): Record<string, string> {
  if (!cookieHeader) return {};
  const result: Record<string, string> = {};
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const rawValue = part.slice(eq + 1).trim();
    if (!name) continue;
    try {
      result[name] = decodeURIComponent(rawValue);
    } catch {
      result[name] = rawValue;
    }
  }
  return result;
}

function base64UrlToUint8Array(segment: string): Uint8Array<ArrayBuffer> {
  const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
  return base64ToBytes(normalized + '='.repeat((4 - (normalized.length % 4)) % 4));
}

function normalizeTeamDomain(teamDomain: string): string {
  return teamDomain.replace(/^https?:\/\//i, '').replace(/\/+$/, '');
}

function decodeJwtJson<T>(segment: string): T | null {
  try {
    const text = new TextDecoder().decode(base64UrlToUint8Array(segment));
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

function extractAccessJwt(request: Request): string | null {
  const headerToken = request.headers.get('cf-access-jwt-assertion')?.trim();
  if (headerToken) return headerToken;
  const cookies = parseCookies(request.headers.get('cookie'));
  return cookies.CF_Authorization?.trim() || null;
}

async function fetchJwks(teamDomain: string, forceRefresh = false): Promise<JwkKey[]> {
  const url = `https://${normalizeTeamDomain(teamDomain)}/cdn-cgi/access/certs`;
  const cached = jwksCache.get(url);
  const now = Date.now();
  if (cached) {
    if (!forceRefresh && cached.expiresAt > now) {
      return cached.keys;
    }
    // Prevent forced-refresh amplification when invalid/unknown kids arrive repeatedly.
    if (forceRefresh && now - cached.fetchedAt < JWKS_MIN_REFRESH_INTERVAL_MS) {
      return cached.keys;
    }
  }
  const response = await fetch(url, { cf: { cacheTtl: 60 } } as RequestInit);
  if (!response.ok) {
    throw new Error(`Failed to fetch Cloudflare Access JWKS (${response.status})`);
  }
  const body = (await response.json()) as JwksResponse;
  const keys = Array.isArray(body.keys) ? body.keys : [];
  jwksCache.set(url, { fetchedAt: now, expiresAt: now + JWKS_TTL_MS, keys });
  return keys;
}

function findMatchingRsaSigningKey(keys: JwkKey[], kid: string): JwkKey | undefined {
  return keys.find(
    (k) => k.kid === kid && k.kty === 'RSA' && (k.use === undefined || k.use === 'sig'),
  );
}

export async function verifyCloudflareAccessJwt(
  token: string,
  options: {
    teamDomain: string;
    expectedAud: string;
    nowSeconds?: number;
    jwksLoader?: JwksLoader;
  },
): Promise<AccessJwtPayload | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [encodedHeader, encodedPayload, encodedSig] = parts;
  const header = decodeJwtJson<JwtHeader>(encodedHeader);
  const payload = decodeJwtJson<AccessJwtPayload>(encodedPayload);
  if (!header || !payload) return null;
  if (header.alg !== 'RS256') return null;
  if (typeof header.kid !== 'string' || header.kid.trim().length === 0) return null;

  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= now) return null;
  if (typeof payload.nbf === 'number' && payload.nbf > now + 60) return null;

  const normalizedDomain = normalizeTeamDomain(options.teamDomain);
  const expectedIssuer = `https://${normalizedDomain}`;
  if (payload.iss !== expectedIssuer) return null;

  const audiences = Array.isArray(payload.aud)
    ? payload.aud
    : typeof payload.aud === 'string'
      ? [payload.aud]
      : [];
  if (!audiences.includes(options.expectedAud)) return null;

  const loader = options.jwksLoader ?? fetchJwks;
  let keys = await loader(normalizedDomain, false);
  let jwk = findMatchingRsaSigningKey(keys, header.kid);
  if (!jwk) {
    keys = await loader(normalizedDomain, true);
    jwk = findMatchingRsaSigningKey(keys, header.kid);
  }
  if (!jwk) return null;

  try {
    const cryptoKey = await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    );

    const signingInput = new TextEncoder().encode(`${encodedHeader}.${encodedPayload}`);
    const signature = base64UrlToUint8Array(encodedSig);
    const valid = await crypto.subtle.verify(
      'RSASSA-PKCS1-v1_5',
      cryptoKey,
      signature,
      signingInput,
    );
    return valid ? payload : null;
  } catch {
    return null;
  }
}

function isLocalHostname(urlString: string): boolean {
  try {
    const { hostname } = new URL(urlString);
    return hostname === 'localhost' || hostname.endsWith('.localhost') || hostname === '127.0.0.1';
  } catch {
    return false;
  }
}

export function isSafeLocalDevMode(request: Request, env: BaseWorkerEnv): boolean {
  if (env.AUTH_MODE !== 'local-dev') return false;
  // Never allow local-dev authentication on non-local hosts (e.g. workers.dev).
  return isLocalHostname(request.url);
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bytesA = new TextEncoder().encode(a);
  const bytesB = new TextEncoder().encode(b);
  if (bytesA.length !== bytesB.length) return false;
  let diff = 0;
  for (let i = 0; i < bytesA.length; i += 1) {
    diff |= bytesA[i] ^ bytesB[i];
  }
  return diff === 0;
}

function hasConfiguredValue(value: string | undefined): value is string {
  const trimmed = value?.trim();
  return Boolean(trimmed && !trimmed.includes('REPLACE_'));
}

/**
 * Authenticates Admin / Viewer owner routes.
 *
 * Production verifies the Cloudflare Access JWT (header or `CF_Authorization` cookie) against JWKS
 * (RS256, `iss`, `exp`, `nbf`, `OWNER_ACCESS_AUD`) and requires `email === OWNER_EMAIL`. Service Token
 * headers and Service Token assertions (`common_name`) are always rejected.
 */
export async function authenticateOwner(
  request: Request,
  env: BaseWorkerEnv,
  jwksLoader?: JwksLoader,
): Promise<AuthResult<OwnerIdentity>> {
  const ownerEmail = env.OWNER_EMAIL?.trim().toLowerCase();
  if (!ownerEmail) {
    return { ok: false, status: 403, error: 'OWNER_EMAIL is not configured' };
  }
  // Reject any attempt to present service-token credentials.
  if (request.headers.get('cf-access-client-id') || request.headers.get('cf-access-client-secret')) {
    return { ok: false, status: 403, error: 'Service token credentials are not allowed on owner routes' };
  }

  if (isSafeLocalDevMode(request, env)) {
    const expectedToken = env.LOCAL_DEV_OWNER_TOKEN?.trim();
    if (!expectedToken) {
      return { ok: false, status: 401, error: 'Authentication required' };
    }
    const token = parseCookies(request.headers.get('cookie'))[LOCAL_OWNER_COOKIE]?.trim() ?? '';
    if (!token) {
      return { ok: false, status: 401, error: 'Authentication required' };
    }
    if (!timingSafeStringEqual(token, expectedToken)) {
      return { ok: false, status: 403, error: 'Forbidden' };
    }
    return { ok: true, identity: { email: ownerEmail } };
  }

  if (env.AUTH_MODE !== 'cloudflare-access') {
    return { ok: false, status: 403, error: 'Invalid authentication mode for this host' };
  }

  const teamDomain = env.ACCESS_TEAM_DOMAIN?.trim();
  const expectedAud = env.OWNER_ACCESS_AUD?.trim();
  if (!hasConfiguredValue(teamDomain) || !hasConfiguredValue(expectedAud)) {
    return { ok: false, status: 403, error: 'Cloudflare Access verification is not configured' };
  }

  const jwt = extractAccessJwt(request);
  if (!jwt) {
    return { ok: false, status: 401, error: 'Cloudflare Access authentication required' };
  }

  const payload = await verifyCloudflareAccessJwt(jwt, { teamDomain, expectedAud, jwksLoader });
  if (!payload) {
    return { ok: false, status: 401, error: 'Invalid or expired Cloudflare Access token' };
  }

  // Service tokens omit `email` and populate `common_name`; deny them.
  if (payload.common_name) {
    return { ok: false, status: 403, error: 'Service token assertions are not allowed on owner routes' };
  }
  const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
  if (!email || email !== ownerEmail) {
    return { ok: false, status: 403, error: 'Authenticated identity is not the authorized owner' };
  }
  return { ok: true, identity: { email } };
}

/**
 * Local-dev login/logout endpoints shared by the Admin and Viewer Workers (`/__local_dev/*`).
 * Returns null on non-local hosts or unknown paths so the caller answers 404.
 */
export async function handleLocalDevAuth(request: Request, env: BaseWorkerEnv): Promise<Response | null> {
  if (!isSafeLocalDevMode(request, env) || request.method !== 'POST') return null;
  const { pathname } = new URL(request.url);

  let cookie: string;
  if (pathname === '/__local_dev/login') {
    const body = (await request.json().catch(() => null)) as { token?: unknown } | null;
    const expected = env.LOCAL_DEV_OWNER_TOKEN?.trim() ?? '';
    const token = typeof body?.token === 'string' ? body.token : '';
    if (!expected || !timingSafeStringEqual(token, expected)) {
      return jsonResponse({ error: 'Invalid local dev token' }, 401);
    }
    cookie = `${LOCAL_OWNER_COOKIE}=${encodeURIComponent(expected)}; Path=/; HttpOnly; SameSite=Lax`;
  } else if (pathname === '/__local_dev/logout') {
    cookie = `${LOCAL_OWNER_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax`;
  } else {
    return null;
  }
  return jsonResponse({ ok: true }, 200, { 'Set-Cookie': cookie });
}

function extractBearerToken(request: Request): string | null {
  const authHeader = request.headers.get('authorization')?.trim();
  if (!authHeader) return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

/**
 * Authenticates requests to the remote MCP server.
 *
 * Production (`AUTH_MODE === "cloudflare-access"`):
 * - Always requires the edge-injected `Cf-Access-Jwt-Assertion` header (never browser cookies) and
 *   verifies RS256 signature against Cloudflare Access JWKS, `iss`, `exp`, `nbf`, and `MCP_ACCESS_AUD`.
 * - Path A (Cloudflare MCP Server Portal origin auth, defense-in-depth):
 *   When `MCP_PORTAL_SERVICE_TOKEN_CLIENT_ID` and `MCP_PORTAL_TOKEN` are configured, accepts a
 *   verified Service Token JWT whose `common_name` matches `MCP_PORTAL_SERVICE_TOKEN_CLIENT_ID`
 *   EXACTLY, AND whose `X-MCP-Portal-Token` header matches `MCP_PORTAL_TOKEN`.
 *   Any other Service Token (e.g. a local agent token sent directly) is rejected with 403.
 * - Path B (Direct owner Managed OAuth, enabled only when `MCP_ALLOW_DIRECT_OWNER_OAUTH === "true"`;
 *   `"false"` disables it and any other value fails closed with 403):
 *   Rejects Service Token headers and `common_name`, and requires exact `email === OWNER_EMAIL`.
 *
 * Local development (strictly localhost / 127.0.0.1 only):
 * - Accepts `Authorization: Bearer <LOCAL_DEV_MCP_TOKEN>`.
 */
export async function authenticateMcpOwner(
  request: Request,
  env: BaseWorkerEnv,
  jwksLoader?: JwksLoader,
): Promise<AuthResult<McpOwnerIdentity>> {
  const ownerEmail = env.OWNER_EMAIL?.trim().toLowerCase();
  if (!ownerEmail) {
    return { ok: false, status: 403, error: 'OWNER_EMAIL is not configured' };
  }

  const hasServiceTokenHeaders = Boolean(
    request.headers.get('cf-access-client-id') || request.headers.get('cf-access-client-secret'),
  );

  if (isSafeLocalDevMode(request, env)) {
    if (hasServiceTokenHeaders) {
      return { ok: false, status: 403, error: 'Service token credentials are not allowed on MCP routes' };
    }
    const expectedToken = env.LOCAL_DEV_MCP_TOKEN?.trim();
    if (!expectedToken) {
      return { ok: false, status: 403, error: 'Local MCP token is not configured' };
    }
    const bearer = extractBearerToken(request);
    if (!bearer) {
      return { ok: false, status: 401, error: 'Bearer token authentication required' };
    }
    if (!timingSafeStringEqual(bearer, expectedToken)) {
      return { ok: false, status: 403, error: 'Invalid bearer token' };
    }
    return { ok: true, identity: { email: ownerEmail, subject: 'local-dev-mcp-owner' } };
  }

  if (env.AUTH_MODE !== 'cloudflare-access') {
    return { ok: false, status: 403, error: 'Invalid authentication mode for this host' };
  }

  const teamDomain = env.ACCESS_TEAM_DOMAIN?.trim();
  const expectedAud = env.MCP_ACCESS_AUD?.trim();
  if (!hasConfiguredValue(teamDomain) || !hasConfiguredValue(expectedAud)) {
    return { ok: false, status: 403, error: 'Cloudflare Access MCP verification is not configured' };
  }

  const portalAuthConfigured =
    hasConfiguredValue(env.MCP_PORTAL_SERVICE_TOKEN_CLIENT_ID) && hasConfiguredValue(env.MCP_PORTAL_TOKEN);

  // Accept ONLY the edge-injected Cf-Access-Jwt-Assertion header (never cookies) to eliminate CSRF.
  const jwt = request.headers.get('cf-access-jwt-assertion')?.trim() || null;
  if (!jwt) {
    if (hasServiceTokenHeaders && !portalAuthConfigured) {
      return { ok: false, status: 403, error: 'Service token credentials are not allowed on MCP routes' };
    }
    return { ok: false, status: 401, error: 'Cloudflare Access authentication required' };
  }

  const payload = await verifyCloudflareAccessJwt(jwt, {
    teamDomain,
    expectedAud,
    jwksLoader,
  });
  if (!payload) {
    return { ok: false, status: 401, error: 'Invalid or expired Cloudflare Access token' };
  }

  const commonName = typeof payload.common_name === 'string' ? payload.common_name.trim() : '';
  if (commonName) {
    if (!portalAuthConfigured) {
      return { ok: false, status: 403, error: 'Service token assertions are not allowed on MCP routes' };
    }
    const allowedPortalClientId = env.MCP_PORTAL_SERVICE_TOKEN_CLIENT_ID!.trim();
    const expectedPortalToken = env.MCP_PORTAL_TOKEN!.trim();
    if (!timingSafeStringEqual(commonName, allowedPortalClientId)) {
      return { ok: false, status: 403, error: 'Authenticated service token is not authorized for MCP origin access' };
    }
    const presentedClientId = request.headers.get('cf-access-client-id')?.trim();
    if (presentedClientId && !timingSafeStringEqual(presentedClientId, allowedPortalClientId)) {
      return { ok: false, status: 403, error: 'Service token header does not match verified assertion' };
    }
    const presentedPortalToken = request.headers.get(MCP_PORTAL_TOKEN_HEADER)?.trim();
    if (!presentedPortalToken) {
      return { ok: false, status: 401, error: 'Portal origin token required' };
    }
    if (!timingSafeStringEqual(presentedPortalToken, expectedPortalToken)) {
      return { ok: false, status: 403, error: 'Invalid portal origin token' };
    }
    return { ok: true, identity: { email: ownerEmail, subject: `mcp-portal:${allowedPortalClientId}` } };
  }

  // Direct owner Managed OAuth path.
  if (hasServiceTokenHeaders) {
    return { ok: false, status: 403, error: 'Service token credentials are not allowed on MCP routes' };
  }
  const allowDirectOAuth = env.MCP_ALLOW_DIRECT_OWNER_OAUTH?.trim();
  if (allowDirectOAuth === 'false') {
    return { ok: false, status: 403, error: 'Direct MCP OAuth access is disabled; connect via the MCP portal' };
  }
  if (allowDirectOAuth !== 'true') {
    return { ok: false, status: 403, error: 'MCP_ALLOW_DIRECT_OWNER_OAUTH must be "true" or "false"' };
  }
  const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
  if (!email || email !== ownerEmail) {
    return { ok: false, status: 403, error: 'Authenticated identity is not the authorized owner' };
  }
  const subject = typeof payload.sub === 'string' && payload.sub.trim() ? payload.sub.trim() : email;
  return { ok: true, identity: { email, subject } };
}
