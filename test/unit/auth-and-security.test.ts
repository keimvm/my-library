import assert from 'node:assert/strict';
import test from 'node:test';
import {
  authenticateMcpOwner,
  authenticateOwner,
  LOCAL_OWNER_COOKIE,
  MCP_PORTAL_TOKEN_HEADER,
  verifyCloudflareAccessJwt,
} from '../../src/shared/auth.js';
import {
  ADMIN_CSP,
  buildViewerDocumentCsp,
  HSTS_HEADER_VALUE,
  OWNER_API_HEADER,
  OWNER_API_HEADER_VALUE,
  VIEWER_INNER_META_CSP,
  VIEWER_SHELL_CSP,
  verifyOwnerApiRequest,
  verifyViewerFormRequest,
  withTransportSecurity,
} from '../../src/shared/security.js';
import type { BaseWorkerEnv } from '../../src/shared/worker-env.js';
import { base64Url, createRsaJwt } from './helpers.js';


function makeEnv(overrides: Partial<BaseWorkerEnv> = {}): BaseWorkerEnv {
  return {
    DB: {} as D1Database,
    DOCUMENTS_BUCKET: {} as R2Bucket,
    AUTH_MODE: 'cloudflare-access',
    OWNER_EMAIL: 'owner@example.com',
    ADMIN_ORIGIN: 'https://my-library-admin.example.workers.dev',
    VIEWER_ORIGIN: 'https://my-library-view.example.workers.dev',
    ACCESS_TEAM_DOMAIN: 'myteam.cloudflareaccess.com',
    OWNER_ACCESS_AUD: 'aud-owner-123',
    MCP_ACCESS_AUD: 'aud-mcp-999',
    MCP_ALLOW_DIRECT_OWNER_OAUTH: 'true',
    ...overrides,
  };
}

test('Cloudflare Access JWT verification allows exact owner email and rejects service tokens or other emails', async () => {
  const now = Math.floor(Date.now() / 1000);
  const env = makeEnv();

  const ownerJwt = await createRsaJwt({
    aud: ['aud-owner-123'],
    iss: 'https://myteam.cloudflareaccess.com',
    exp: now + 600,
    email: 'owner@example.com',
  });
  const okReq = new Request('https://my-library-admin.example.workers.dev/api/owner/documents', {
    headers: { 'cf-access-jwt-assertion': ownerJwt.token },
  });
  const okRes = await authenticateOwner(okReq, env, async () => ownerJwt.jwks);
  assert.equal(okRes.ok, true);
  const afterExpiry = await verifyCloudflareAccessJwt(ownerJwt.token, {
    teamDomain: env.ACCESS_TEAM_DOMAIN!,
    expectedAud: env.OWNER_ACCESS_AUD!,
    nowSeconds: now + 601,
    jwksLoader: async () => ownerJwt.jwks,
  });
  assert.equal(afterExpiry, null);

  // Different email must be rejected with 403.
  const otherUserJwt = await createRsaJwt({
    aud: ['aud-owner-123'],
    iss: 'https://myteam.cloudflareaccess.com',
    exp: now + 600,
    email: 'stranger@example.com',
  });
  const otherReq = new Request('https://my-library-admin.example.workers.dev/', {
    headers: { 'cf-access-jwt-assertion': otherUserJwt.token },
  });
  const otherRes = await authenticateOwner(otherReq, env, async () => otherUserJwt.jwks);
  assert.equal(otherRes.ok, false);
  if (!otherRes.ok) assert.equal(otherRes.status, 403);

  // Service token JWT (has common_name, no email) must be rejected on owner routes even if AUD matches.
  const svcJwt = await createRsaJwt({
    aud: ['aud-owner-123'],
    iss: 'https://myteam.cloudflareaccess.com',
    exp: now + 600,
    common_name: 'svc-client-id-789.access',
  });
  const svcReq = new Request('https://my-library-admin.example.workers.dev/api/owner/documents', {
    headers: { 'cf-access-jwt-assertion': svcJwt.token },
  });
  const svcRes = await authenticateOwner(svcReq, env, async () => svcJwt.jwks);
  assert.equal(svcRes.ok, false);
  if (!svcRes.ok) assert.equal(svcRes.status, 403);

  // An assertion carrying common_name is rejected explicitly, even alongside the owner email.
  const svcWithEmailJwt = await createRsaJwt({
    aud: ['aud-owner-123'],
    iss: 'https://myteam.cloudflareaccess.com',
    exp: now + 600,
    email: 'owner@example.com',
    common_name: 'svc-client-id-789.access',
  });
  const svcWithEmailReq = new Request('https://my-library-view.example.workers.dev/d/abcdef123456', {
    headers: { 'cf-access-jwt-assertion': svcWithEmailJwt.token },
  });
  const svcWithEmailRes = await authenticateOwner(svcWithEmailReq, env, async () => svcWithEmailJwt.jwks);
  assert.equal(svcWithEmailRes.ok, false);
  if (!svcWithEmailRes.ok) assert.match(svcWithEmailRes.error, /Service token/);
});

test('local-dev auth mode is strictly disabled on non-localhost hosts', async () => {
  const env = makeEnv({
    AUTH_MODE: 'local-dev',
    LOCAL_DEV_OWNER_TOKEN: 'secret-local-token',
  });
  const prodHostReq = new Request('https://my-library-admin.example.workers.dev/', {
    headers: { cookie: `${LOCAL_OWNER_COOKIE}=secret-local-token` },
  });
  const res = await authenticateOwner(prodHostReq, env);
  assert.equal(res.ok, false);
});

test('verifyOwnerApiRequest blocks null origin, cross-site fetches, and missing client header', () => {
  const adminOrigin = 'https://my-library-admin.example.workers.dev';

  const valid = new Request(`${adminOrigin}/api/owner/documents`, {
    method: 'GET',
    headers: {
      [OWNER_API_HEADER]: OWNER_API_HEADER_VALUE,
      'sec-fetch-site': 'same-origin',
    },
  });
  assert.equal(verifyOwnerApiRequest(valid, adminOrigin).ok, true);

  // Sandboxed iframe sends Origin: null
  const nullOrigin = new Request(`${adminOrigin}/api/owner/documents`, {
    method: 'GET',
    headers: {
      [OWNER_API_HEADER]: OWNER_API_HEADER_VALUE,
      origin: 'null',
      'sec-fetch-site': 'cross-site',
    },
  });
  assert.equal(verifyOwnerApiRequest(nullOrigin, adminOrigin).ok, false);

  // Form POST lacks custom header and JSON Content-Type
  const formPost = new Request(`${adminOrigin}/api/owner/documents/abc12345/move`, {
    method: 'POST',
    headers: {
      origin: adminOrigin,
      'content-type': 'application/x-www-form-urlencoded',
    },
  });
  assert.equal(verifyOwnerApiRequest(formPost, adminOrigin).ok, false);
});

test('authenticateMcpOwner enforces dedicated MCP_ACCESS_AUD, exact owner email, and rejects cookies/service tokens', async () => {
  const now = Math.floor(Date.now() / 1000);
  const env = makeEnv();

  // Valid owner JWT with MCP_ACCESS_AUD succeeds.
  const mcpOwnerJwt = await createRsaJwt({
    aud: ['aud-mcp-999'],
    iss: 'https://myteam.cloudflareaccess.com',
    sub: 'owner-sub-1',
    exp: now + 600,
    email: 'owner@example.com',
  });
  const okReq = new Request('https://my-library-mcp.example.workers.dev/mcp', {
    method: 'POST',
    headers: { 'cf-access-jwt-assertion': mcpOwnerJwt.token },
  });
  const okRes = await authenticateMcpOwner(okReq, env, async () => mcpOwnerJwt.jwks);
  assert.equal(okRes.ok, true);
  if (okRes.ok) {
    assert.equal(okRes.identity.email, 'owner@example.com');
    assert.equal(okRes.identity.subject, 'owner-sub-1');
  }

  // Cookie-only presentation must be rejected (no ambient cookie CSRF on MCP).
  const cookieOnlyReq = new Request('https://my-library-mcp.example.workers.dev/mcp', {
    method: 'POST',
    headers: { cookie: `CF_Authorization=${mcpOwnerJwt.token}` },
  });
  const cookieRes = await authenticateMcpOwner(cookieOnlyReq, env, async () => mcpOwnerJwt.jwks);
  assert.equal(cookieRes.ok, false);
  if (!cookieRes.ok) assert.equal(cookieRes.status, 401);

  // Admin AUD JWT replayed against MCP endpoint must be rejected.
  const wrongAudJwt = await createRsaJwt({
    aud: ['aud-owner-123'],
    iss: 'https://myteam.cloudflareaccess.com',
    exp: now + 600,
    email: 'owner@example.com',
  });
  const wrongAudReq = new Request('https://my-library-mcp.example.workers.dev/mcp', {
    method: 'POST',
    headers: { 'cf-access-jwt-assertion': wrongAudJwt.token },
  });
  const wrongAudRes = await authenticateMcpOwner(wrongAudReq, env, async () => wrongAudJwt.jwks);
  assert.equal(wrongAudRes.ok, false);
  if (!wrongAudRes.ok) assert.equal(wrongAudRes.status, 401);

  // Different email (third party) must be rejected with 403.
  const strangerJwt = await createRsaJwt({
    aud: ['aud-mcp-999'],
    iss: 'https://myteam.cloudflareaccess.com',
    exp: now + 600,
    email: 'stranger@example.com',
  });
  const strangerReq = new Request('https://my-library-mcp.example.workers.dev/mcp', {
    method: 'POST',
    headers: { 'cf-access-jwt-assertion': strangerJwt.token },
  });
  const strangerRes = await authenticateMcpOwner(strangerReq, env, async () => strangerJwt.jwks);
  assert.equal(strangerRes.ok, false);
  if (!strangerRes.ok) assert.equal(strangerRes.status, 403);

  // Service token JWT must be rejected even with matching AUD.
  const svcJwt = await createRsaJwt({
    aud: ['aud-mcp-999'],
    iss: 'https://myteam.cloudflareaccess.com',
    exp: now + 600,
    common_name: 'svc-client-id-789.access',
  });
  const svcReq = new Request('https://my-library-mcp.example.workers.dev/mcp', {
    method: 'POST',
    headers: { 'cf-access-jwt-assertion': svcJwt.token },
  });
  const svcRes = await authenticateMcpOwner(svcReq, env, async () => svcJwt.jwks);
  assert.equal(svcRes.ok, false);
  if (!svcRes.ok) assert.equal(svcRes.status, 403);

  // Placeholder MCP_ACCESS_AUD fails closed.
  const placeholderEnv = makeEnv({ MCP_ACCESS_AUD: 'REPLACE_WITH_MCP_ACCESS_AUD' });
  const placeholderRes = await authenticateMcpOwner(okReq, placeholderEnv, async () => mcpOwnerJwt.jwks);
  assert.equal(placeholderRes.ok, false);
  if (!placeholderRes.ok) assert.equal(placeholderRes.status, 403);

  // Local-dev Bearer mode cannot be used on remote hostnames.
  const localEnv = makeEnv({ AUTH_MODE: 'local-dev', LOCAL_DEV_MCP_TOKEN: 'dev-secret' });
  const remoteReq = new Request('https://my-library-mcp.example.workers.dev/mcp', {
    method: 'POST',
    headers: { authorization: 'Bearer dev-secret' },
  });
  const remoteRes = await authenticateMcpOwner(remoteReq, localEnv);
  assert.equal(remoteRes.ok, false);
});

test('viewer CSP allows only about: base-uri while keeping frames and network connections blocked', () => {
  for (const csp of [VIEWER_SHELL_CSP, VIEWER_INNER_META_CSP]) {
    assert.match(csp, /(?:^|;\s*)base-uri about:(?:;|$)/);
    assert.match(csp, /(?:^|;\s*)frame-src 'none'(?:;|$)/);
    assert.match(csp, /(?:^|;\s*)connect-src 'none'(?:;|$)/);
  }
  assert.match(VIEWER_SHELL_CSP, /(?:^|;\s*)frame-ancestors 'none'(?:;|$)/);
  // Shell allows same-origin icons (favicon/apple-touch-icon); inner sandboxed document never allows 'self'.
  assert.match(VIEWER_SHELL_CSP, /(?:^|;\s*)img-src 'self' data: blob:(?:;|$)/);
  assert.match(VIEWER_INNER_META_CSP, /(?:^|;\s*)img-src data: blob:(?:;|$)/);
});

test('viewer document CSP lets only the shell read form post to the viewer and redirect to the console', () => {
  const csp = buildViewerDocumentCsp('https://admin.example.com/');
  assert.match(csp, /(?:^|;\s*)form-action 'self' https:\/\/admin\.example\.com(?:;|$)/);
  assert.match(csp, /(?:^|;\s*)connect-src 'none'(?:;|$)/);
  assert.match(csp, /(?:^|;\s*)frame-src 'none'(?:;|$)/);
  // The sandboxed document keeps its own form-action 'none'.
  assert.match(VIEWER_INNER_META_CSP, /(?:^|;\s*)form-action 'none'(?:;|$)/);
});

test('viewer read form accepts only same-origin posts', () => {
  const viewer = 'https://view.example.com';
  const post = (headers: Record<string, string>) =>
    verifyViewerFormRequest(new Request(`${viewer}/d/abcdef/read`, { method: 'POST', headers }), viewer);
  assert.equal(post({ origin: viewer, 'sec-fetch-site': 'same-origin' }).ok, true);
  // Referrer-Policy: no-referrer makes browsers send Origin: null on same-origin form posts.
  assert.equal(post({ origin: 'null', 'sec-fetch-site': 'same-origin' }).ok, true);
  assert.equal(post({ origin: viewer }).ok, true);
  assert.equal(post({}).ok, false);
  assert.equal(post({ origin: 'null' }).ok, false);
  assert.equal(post({ origin: 'null', 'sec-fetch-site': 'cross-site' }).ok, false);
  assert.equal(post({ origin: 'https://evil.example.com' }).ok, false);
  assert.equal(post({ origin: 'https://evil.example.com', 'sec-fetch-site': 'same-origin' }).ok, false);
  assert.equal(post({ origin: viewer, 'sec-fetch-site': 'cross-site' }).ok, false);
  assert.equal(post({ 'sec-fetch-site': 'same-site' }).ok, false);
});

test('ADMIN_CSP disallows unsafe-inline scripts and withTransportSecurity sets HSTS and HTML COOP only over HTTPS', () => {
  assert.match(ADMIN_CSP, /(?:^|;\s*)script-src 'self'(?:;|$)/);
  assert.doesNotMatch(ADMIN_CSP, /script-src[^;]*'unsafe-inline'/);

  const httpsHtml = withTransportSecurity(
    new Response('<html/>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } }),
    new URL('https://my-library-admin.example.workers.dev/'),
  );
  assert.equal(httpsHtml.headers.get('strict-transport-security'), HSTS_HEADER_VALUE);
  assert.equal(httpsHtml.headers.get('cross-origin-opener-policy'), 'same-origin');

  const httpsJson = withTransportSecurity(
    new Response('{}', { headers: { 'Content-Type': 'application/json; charset=utf-8' } }),
    new URL('https://my-library-admin.example.workers.dev/api/owner/documents'),
  );
  assert.equal(httpsJson.headers.get('strict-transport-security'), HSTS_HEADER_VALUE);
  assert.equal(httpsJson.headers.get('cross-origin-opener-policy'), null);

  const httpRes = withTransportSecurity(
    new Response('<html/>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } }),
    new URL('http://admin.localhost:8787/'),
  );
  assert.equal(httpRes.headers.get('strict-transport-security'), null);
  assert.equal(httpRes.headers.get('cross-origin-opener-policy'), null);
});

test('verifyCloudflareAccessJwt returns null cleanly on malformed signatures, missing kid, or placeholder config', async () => {
  const now = Math.floor(Date.now() / 1000);
  const env = makeEnv();
  const valid = await createRsaJwt({
    aud: ['aud-owner-123'],
    iss: 'https://myteam.cloudflareaccess.com',
    exp: now + 600,
    email: 'owner@example.com',
  });
  const [h, p] = valid.token.split('.');

  // Malformed base64url signature must return null (401), never throw (500).
  const badSig = await verifyCloudflareAccessJwt(`${h}.${p}.!!!invalid-base64!!!`, {
    teamDomain: env.ACCESS_TEAM_DOMAIN!,
    expectedAud: env.OWNER_ACCESS_AUD!,
    jwksLoader: async () => valid.jwks,
  });
  assert.equal(badSig, null);

  // Missing kid header must be rejected.
  const noKidHeader = base64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const noKid = await verifyCloudflareAccessJwt(`${noKidHeader}.${p}.AAAA`, {
    teamDomain: env.ACCESS_TEAM_DOMAIN!,
    expectedAud: env.OWNER_ACCESS_AUD!,
    jwksLoader: async () => valid.jwks,
  });
  assert.equal(noKid, null);

  // Placeholder OWNER_ACCESS_AUD fails closed with 403.
  const placeholderRes = await authenticateOwner(
    new Request('https://my-library-admin.example.workers.dev/', {
      headers: { 'cf-access-jwt-assertion': valid.token },
    }),
    makeEnv({ OWNER_ACCESS_AUD: 'REPLACE_WITH_AUD' }),
    async () => valid.jwks,
  );
  assert.equal(placeholderRes.ok, false);
  if (!placeholderRes.ok) assert.equal(placeholderRes.status, 403);
});

test('authenticateMcpOwner supports defense-in-depth Portal origin auth while keeping Admin/Viewer and direct bypasses blocked', async () => {
  const now = Math.floor(Date.now() / 1000);
  const originClientId = 'portal-origin-st-001.access';
  const localAgentClientId = 'local-agent-codex-002.access';
  const portalSecret = 'super-secret-portal-origin-token-256bit';

  const env = makeEnv({
    MCP_PORTAL_SERVICE_TOKEN_CLIENT_ID: originClientId,
    MCP_PORTAL_TOKEN: portalSecret,
    MCP_ALLOW_DIRECT_OWNER_OAUTH: 'true',
  });

  const originSvcJwt = await createRsaJwt({
    aud: ['aud-mcp-999'],
    iss: 'https://myteam.cloudflareaccess.com',
    exp: now + 600,
    common_name: originClientId,
  });

  // 1. Valid Portal origin request (Access Service Token JWT + X-MCP-Portal-Token + Access headers) succeeds.
  const portalOkReq = new Request('https://my-library-mcp.example.workers.dev/mcp', {
    method: 'POST',
    headers: {
      'cf-access-jwt-assertion': originSvcJwt.token,
      'cf-access-client-id': originClientId,
      'cf-access-client-secret': 'cfast_example_secret',
      [MCP_PORTAL_TOKEN_HEADER]: portalSecret,
    },
  });
  const portalOk = await authenticateMcpOwner(portalOkReq, env, async () => originSvcJwt.jwks);
  assert.equal(portalOk.ok, true);
  if (portalOk.ok) {
    assert.equal(portalOk.identity.email, 'owner@example.com');
    assert.equal(portalOk.identity.subject, `mcp-portal:${originClientId}`);
  }

  // 2. The Portal token is accepted only via X-MCP-Portal-Token, never via Authorization: Bearer.
  const portalBearerReq = new Request('https://my-library-mcp.example.workers.dev/mcp', {
    method: 'POST',
    headers: {
      'cf-access-jwt-assertion': originSvcJwt.token,
      authorization: `Bearer ${portalSecret}`,
    },
  });
  const portalBearerRes = await authenticateMcpOwner(portalBearerReq, env, async () => originSvcJwt.jwks);
  assert.equal(portalBearerRes.ok, false);
  if (!portalBearerRes.ok) assert.equal(portalBearerRes.status, 401);

  // 3. Valid Portal origin JWT WITHOUT Portal secret header is rejected with 401.
  const missingSecretReq = new Request('https://my-library-mcp.example.workers.dev/mcp', {
    method: 'POST',
    headers: { 'cf-access-jwt-assertion': originSvcJwt.token },
  });
  const missingSecretRes = await authenticateMcpOwner(missingSecretReq, env, async () => originSvcJwt.jwks);
  assert.equal(missingSecretRes.ok, false);
  if (!missingSecretRes.ok) assert.equal(missingSecretRes.status, 401);

  // 4. Valid Portal origin JWT with WRONG Portal secret header is rejected with 403.
  const wrongSecretReq = new Request('https://my-library-mcp.example.workers.dev/mcp', {
    method: 'POST',
    headers: {
      'cf-access-jwt-assertion': originSvcJwt.token,
      [MCP_PORTAL_TOKEN_HEADER]: 'wrong-secret',
    },
  });
  const wrongSecretRes = await authenticateMcpOwner(wrongSecretReq, env, async () => originSvcJwt.jwks);
  assert.equal(wrongSecretRes.ok, false);
  if (!wrongSecretRes.ok) assert.equal(wrongSecretRes.status, 403);

  // 5. Valid Portal secret WITHOUT Cloudflare Access JWT is rejected with 401.
  const noJwtReq = new Request('https://my-library-mcp.example.workers.dev/mcp', {
    method: 'POST',
    headers: { [MCP_PORTAL_TOKEN_HEADER]: portalSecret },
  });
  const noJwtRes = await authenticateMcpOwner(noJwtReq, env, async () => originSvcJwt.jwks);
  assert.equal(noJwtRes.ok, false);
  if (!noJwtRes.ok) assert.equal(noJwtRes.status, 401);

  // 6. Local agent Service Token sent directly to MCP origin is rejected with 403 even with matching AUD & secret.
  const localAgentJwt = await createRsaJwt({
    aud: ['aud-mcp-999'],
    iss: 'https://myteam.cloudflareaccess.com',
    exp: now + 600,
    common_name: localAgentClientId,
  });
  const localDirectReq = new Request('https://my-library-mcp.example.workers.dev/mcp', {
    method: 'POST',
    headers: {
      'cf-access-jwt-assertion': localAgentJwt.token,
      'cf-access-client-id': localAgentClientId,
      [MCP_PORTAL_TOKEN_HEADER]: portalSecret,
    },
  });
  const localDirectRes = await authenticateMcpOwner(localDirectReq, env, async () => localAgentJwt.jwks);
  assert.equal(localDirectRes.ok, false);
  if (!localDirectRes.ok) assert.equal(localDirectRes.status, 403);

  // 7. Mismatched cf-access-client-id header is rejected with 403.
  const mismatchHeaderReq = new Request('https://my-library-mcp.example.workers.dev/mcp', {
    method: 'POST',
    headers: {
      'cf-access-jwt-assertion': originSvcJwt.token,
      'cf-access-client-id': localAgentClientId,
      [MCP_PORTAL_TOKEN_HEADER]: portalSecret,
    },
  });
  const mismatchHeaderRes = await authenticateMcpOwner(mismatchHeaderReq, env, async () => originSvcJwt.jwks);
  assert.equal(mismatchHeaderRes.ok, false);
  if (!mismatchHeaderRes.ok) assert.equal(mismatchHeaderRes.status, 403);

  // 8. Fails closed if MCP_PORTAL_TOKEN or MCP_PORTAL_SERVICE_TOKEN_CLIENT_ID is missing/placeholder.
  const noSecretEnv = makeEnv({ MCP_PORTAL_SERVICE_TOKEN_CLIENT_ID: originClientId });
  const noSecretRes = await authenticateMcpOwner(portalOkReq, noSecretEnv, async () => originSvcJwt.jwks);
  assert.equal(noSecretRes.ok, false);
  if (!noSecretRes.ok) assert.equal(noSecretRes.status, 403);

  // 9. Direct owner OAuth works while MCP_ALLOW_DIRECT_OWNER_OAUTH="true" and is rejected when "false".
  const ownerJwt = await createRsaJwt({
    aud: ['aud-mcp-999'],
    iss: 'https://myteam.cloudflareaccess.com',
    sub: 'owner-sub',
    exp: now + 600,
    email: 'owner@example.com',
  });
  const directOAuthReq = new Request('https://my-library-mcp.example.workers.dev/mcp', {
    method: 'POST',
    headers: { 'cf-access-jwt-assertion': ownerJwt.token },
  });
  assert.equal((await authenticateMcpOwner(directOAuthReq, env, async () => ownerJwt.jwks)).ok, true);

  const portalOnlyEnv = { ...env, MCP_ALLOW_DIRECT_OWNER_OAUTH: 'false' };
  const cutoverDirectRes = await authenticateMcpOwner(directOAuthReq, portalOnlyEnv, async () => ownerJwt.jwks);
  assert.equal(cutoverDirectRes.ok, false);
  if (!cutoverDirectRes.ok) assert.equal(cutoverDirectRes.status, 403);
  assert.equal((await authenticateMcpOwner(portalOkReq, portalOnlyEnv, async () => originSvcJwt.jwks)).ok, true);

  // Any value other than the exact literals "true" / "false" fails closed for direct OAuth.
  for (const value of [undefined, '', '0', 'no', 'off', 'False', 'TRUE', 'yes']) {
    const res = await authenticateMcpOwner(
      directOAuthReq,
      { ...env, MCP_ALLOW_DIRECT_OWNER_OAUTH: value },
      async () => ownerJwt.jwks,
    );
    assert.equal(res.ok, false, `MCP_ALLOW_DIRECT_OWNER_OAUTH=${String(value)} must not allow direct OAuth`);
    if (!res.ok) assert.equal(res.status, 403);
  }

  // 10. Admin / Viewer routes (authenticateOwner) MUST still reject the Portal origin Service Token & secret.
  const adminSvcJwt = await createRsaJwt({
    aud: ['aud-owner-123'],
    iss: 'https://myteam.cloudflareaccess.com',
    exp: now + 600,
    common_name: originClientId,
  });
  const adminBypassReq = new Request('https://my-library-admin.example.workers.dev/api/owner/documents', {
    headers: {
      'cf-access-jwt-assertion': adminSvcJwt.token,
      [MCP_PORTAL_TOKEN_HEADER]: portalSecret,
    },
  });
  const adminBypassRes = await authenticateOwner(adminBypassReq, env, async () => adminSvcJwt.jwks);
  assert.equal(adminBypassRes.ok, false);
  if (!adminBypassRes.ok) assert.equal(adminBypassRes.status, 403);
});
