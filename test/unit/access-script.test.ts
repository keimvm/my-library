import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcileAccess, reconcileAppPolicies, validateAccessConfig } from '../../scripts/apply-access.mjs';
import { accessAppsMock, ok } from './cloudflare.js';

const ACCESS_CONFIG = {
  accountId: 'acc-999',
  teamDomain: 'myteam.cloudflareaccess.com',
  ownerEmail: 'owner@example.com',
  adminHost: 'my-library-admin.demo.workers.dev',
  viewerHost: 'my-library-view.demo.workers.dev',
};

const MCP_CONFIG = {
  ...ACCESS_CONFIG,
  mcpHost: 'my-library-mcp.demo.workers.dev',
};

test('validateAccessConfig rejects identical admin/viewer hosts or placeholder values', () => {
  const valid = {
    accountId: 'acc123',
    teamDomain: 'team.cloudflareaccess.com',
    ownerEmail: 'me@example.com',
    adminHost: 'admin.workers.dev',
    viewerHost: 'view.workers.dev',
  };
  assert.throws(
    () => validateAccessConfig({ ...valid, adminHost: 'same.workers.dev', viewerHost: 'same.workers.dev' }),
    /distinct hostnames/,
  );
  assert.throws(
    () => validateAccessConfig({ ...valid, accountId: 'REPLACE_WITH_CLOUDFLARE_ACCOUNT_ID' }),
    /placeholder/,
  );
  assert.throws(
    () => validateAccessConfig({ ...valid, mcpHost: 'admin.workers.dev' }),
    /mcpHost must be distinct/,
  );
  assert.throws(
    () => validateAccessConfig({ ...valid, otpIdpId: 'idp-otp-1' }),
    /otpIdpId.*githubIdpId/,
  );
});

test('reconcileAccess resolves GitHub IdP, creates 2 Access apps/policies and is idempotent on re-run', async () => {
  const state = accessAppsMock('/apps');
  const idps = [
    { id: 'idp-otp-1', type: 'onetimepin', name: 'One-Time PIN' },
    { id: 'idp-github-1', type: 'github', name: 'GitHub' },
  ];
  const fetchImpl: typeof fetch = async (url, init) => {
    const method = init?.method ?? 'GET';
    const pathname = new URL(String(url)).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (pathname.endsWith('/identity_providers') && method === 'GET') return ok(idps);
    return state.handle(method, pathname, body);
  };

  // First run: creates apps/policies pinned to GitHub IdP.
  const first = await reconcileAccess(ACCESS_CONFIG, { apiToken: 'cf-api-token', fetchImpl });
  assert.equal(first.summary.githubIdpId, 'idp-github-1');
  assert.equal(state.apps.length, 2);
  const viewerApp = state.apps.find((a) => a.domain === 'my-library-view.demo.workers.dev')!;
  assert.deepEqual(viewerApp.allowed_idps, ['idp-github-1']);
  assert.equal(viewerApp.auto_redirect_to_identity, true);
  const viewerPols = state.policies.get(String(viewerApp.id))!;
  assert.equal(viewerPols.length, 1);
  assert.equal(viewerPols[0].name, 'Allow Owner Email GitHub Only');
  assert.equal(viewerPols[0].decision, 'allow');
  assert.deepEqual(viewerPols[0].include, [{ email: { email: 'owner@example.com' } }]);
  assert.deepEqual(viewerPols[0].require, [{ login_method: { id: 'idp-github-1' } }]);

  // Second run: idempotent — reuses existing IdP, apps, policies without recreating.
  const second = await reconcileAccess(ACCESS_CONFIG, { apiToken: 'cf-api-token', fetchImpl });
  assert.equal(state.apps.length, 2);
  assert.equal(second.summary.adminOwnerAud, first.summary.adminOwnerAud);
  assert.equal(second.summary.githubIdpId, 'idp-github-1');
});

test('reconcileAccess configures 3rd Managed OAuth app with GitHub SSO when mcpHost is specified', async () => {
  const state = accessAppsMock('/apps', { allowDelete: false });
  const fetchImpl: typeof fetch = async (url, init) => {
    const method = init?.method ?? 'GET';
    const pathname = new URL(String(url)).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (pathname.endsWith('/identity_providers')) return ok([{ id: 'idp-github-1', type: 'github', name: 'GitHub' }]);
    return state.handle(method, pathname, body);
  };

  const result = await reconcileAccess(MCP_CONFIG, { apiToken: 'cf-api-token', fetchImpl });

  assert.equal(state.apps.length, 3);
  assert.ok(result.summary.mcpOwnerAud);
  const mcpApp = state.apps.find((a) => a.domain === 'my-library-mcp.demo.workers.dev')!;
  assert.deepEqual(mcpApp.allowed_idps, ['idp-github-1']);
  assert.deepEqual(mcpApp.oauth_configuration, {
    enabled: true,
    dynamic_client_registration: { allow_any_on_localhost: true, allow_any_on_loopback: true, enabled: true },
    grant: { session_duration: '336h' },
  });
  // All three apps default to a two-week Access session.
  assert.deepEqual(state.apps.map((a) => a.session_duration), ['336h', '336h', '336h']);
  const mcpPolicies = state.policies.get(String(mcpApp.id))!;
  assert.equal(mcpPolicies.length, 1);
  assert.equal(mcpPolicies[0].decision, 'allow');
  assert.deepEqual(mcpPolicies[0].include, [{ email: { email: 'owner@example.com' } }]);
  assert.deepEqual(mcpPolicies[0].require, [{ login_method: { id: 'idp-github-1' } }]);
});

function existingDeploymentMock(listing: { idps?: Array<Record<string, unknown>>; forbidIdpList?: boolean }) {
  const existingApps: Array<Record<string, unknown>> = [
    { id: 'app-admin', aud: 'aud-admin', domain: 'my-library-admin.demo.workers.dev', allowed_idps: ['idp-otp-old'] },
    { id: 'app-viewer', aud: 'aud-viewer', domain: 'my-library-view.demo.workers.dev', allowed_idps: ['idp-otp-old'] },
    {
      id: 'app-mcp',
      aud: 'aud-mcp',
      domain: 'my-library-mcp.demo.workers.dev',
      allowed_idps: ['idp-otp-old'],
      oauth_configuration: {
        enabled: true,
        dynamic_client_registration: { enabled: false, allowed_uris: ['https://client.example/callback'] },
        grant: { access_token_lifetime: '10m', session_duration: '24h' },
      },
    },
  ];
  const otpPolicy = (id: string) => ({
    id,
    name: 'Allow Owner Email OTP Only',
    decision: 'allow',
    precedence: 1,
    include: [{ email: { email: 'owner@example.com' } }],
  });
  const policies = new Map<string, Array<Record<string, unknown>>>([
    ['app-admin', [otpPolicy('p1')]],
    ['app-viewer', [otpPolicy('p3')]],
    ['app-mcp', [otpPolicy('p4')]],
  ]);
  const deletedPolicies: string[] = [];

  function precedenceConflict() {
    return Response.json({
      success: false,
      errors: [{ code: 12130, message: 'access.api.error.invalid_request: policy precedences must be unique' }],
    }, { status: 400 });
  }

  const fetchImpl: typeof fetch = async (url, init) => {
    const method = init?.method ?? 'GET';
    const pathname = new URL(String(url)).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;

    if (pathname.endsWith('/identity_providers') && method === 'GET') {
      if (listing.forbidIdpList) {
        return Response.json({ success: false, errors: [{ code: 10000, message: 'Forbidden' }] }, { status: 403 });
      }
      return ok(listing.idps ?? []);
    }
    if (pathname.endsWith('/apps') && method === 'GET') return ok(existingApps);
    const appUpdate = pathname.match(/\/apps\/([^/]+)$/);
    if (appUpdate && method === 'PUT') {
      const existing = existingApps.find((a) => a.id === appUpdate[1])!;
      Object.assign(existing, body);
      return ok(existing);
    }
    const polList = pathname.match(/\/apps\/([^/]+)\/policies$/);
    if (polList && method === 'GET') return ok(policies.get(polList[1]) ?? []);
    if (polList && method === 'POST') {
      const list = policies.get(polList[1]) ?? [];
      if (list.some((p) => p.precedence === body.precedence)) {
        return precedenceConflict();
      }
      const created = { id: `pol-${polList[1]}-new`, ...body };
      list.push(created);
      policies.set(polList[1], list);
      return ok(created);
    }
    const polItem = pathname.match(/\/apps\/([^/]+)\/policies\/([^/]+)$/);
    if (polItem && method === 'PUT') {
      const list = policies.get(polItem[1]) ?? [];
      if (list.some((p) => p.id !== polItem[2] && p.precedence === body.precedence)) {
        return precedenceConflict();
      }
      const existing = list.find((p) => p.id === polItem[2])!;
      Object.assign(existing, body);
      return ok(existing);
    }
    if (polItem && method === 'DELETE') {
      const list = policies.get(polItem[1]) ?? [];
      policies.set(polItem[1], list.filter((p) => p.id !== polItem[2]));
      deletedPolicies.push(polItem[2]);
      return ok({ id: polItem[2] });
    }
    throw new Error(`Unexpected call: ${method} ${pathname}`);
  };

  return { existingApps, policies, deletedPolicies, fetchImpl };
}

test('reconcileAccess validates GitHub IdP existence, uniqueness, type, and least-privilege token pinning', async () => {
  // Least-privilege token cannot list IdPs -> requires explicit githubIdpId.
  const forbidden = existingDeploymentMock({ forbidIdpList: true });
  await assert.rejects(
    reconcileAccess(MCP_CONFIG, { apiToken: 't', fetchImpl: forbidden.fetchImpl }),
    /githubIdpId/,
  );

  // Account has only OTP IdP (no GitHub IdP configured yet).
  const noGithub = existingDeploymentMock({ idps: [{ id: 'idp-otp-old', type: 'onetimepin' }] });
  await assert.rejects(
    reconcileAccess(MCP_CONFIG, { apiToken: 't', fetchImpl: noGithub.fetchImpl }),
    /No GitHub identity provider found/,
  );

  // Account has multiple GitHub IdPs -> requires explicit githubIdpId.
  const multipleGithub = existingDeploymentMock({
    idps: [
      { id: 'idp-gh-1', type: 'github', name: 'GitHub 1' },
      { id: 'idp-gh-2', type: 'github', name: 'GitHub 2' },
    ],
  });
  await assert.rejects(
    reconcileAccess(MCP_CONFIG, { apiToken: 't', fetchImpl: multipleGithub.fetchImpl }),
    /Multiple GitHub identity providers/,
  );

  // Configured githubIdpId points to an OTP IdP or nonexistent IdP -> rejected.
  const listed = existingDeploymentMock({
    idps: [
      { id: 'idp-otp-old', type: 'onetimepin' },
      { id: 'idp-gh-1', type: 'github' },
    ],
  });
  await assert.rejects(
    reconcileAccess({ ...MCP_CONFIG, githubIdpId: 'idp-otp-old' }, { apiToken: 't', fetchImpl: listed.fetchImpl }),
    /not a GitHub identity provider/,
  );
  await assert.rejects(
    reconcileAccess({ ...MCP_CONFIG, githubIdpId: 'idp-missing' }, { apiToken: 't', fetchImpl: listed.fetchImpl }),
    /not a GitHub identity provider/,
  );
});

test('reconcileAccess migrates OTP apps to GitHub SSO under least-privilege tokens and keeps MCP OAuth settings', async () => {
  const mock = existingDeploymentMock({ forbidIdpList: true });
  const result = await reconcileAccess(
    { ...MCP_CONFIG, githubIdpId: 'idp-github-existing', sessionDuration: '168h' },
    { apiToken: 'cf-least-priv-token', fetchImpl: mock.fetchImpl },
  );

  assert.equal(result.summary.mcpOwnerAud, 'aud-mcp');
  assert.equal(result.summary.githubIdpId, 'idp-github-existing');
  for (const app of mock.existingApps) {
    assert.deepEqual(app.allowed_idps, ['idp-github-existing']);
    const appPolicies = mock.policies.get(String(app.id))!;
    assert.equal(appPolicies.length, 1);
    assert.equal(appPolicies[0].name, 'Allow Owner Email GitHub Only');
    assert.deepEqual(appPolicies[0].require, [{ login_method: { id: 'idp-github-existing' } }]);
  }
  // Old OTP policies at precedence 1 were updated in-place without triggering precedence collisions.
  assert.deepEqual(mock.deletedPolicies, []);
  assert.deepEqual(
    mock.existingApps.map((app) => mock.policies.get(String(app.id))![0].id),
    ['p1', 'p3', 'p4'],
  );

  const mcpApp = mock.existingApps.find((a) => a.id === 'app-mcp')!;
  // DCR is forced on while dashboard-provided redirect URIs are preserved.
  assert.deepEqual(mcpApp.oauth_configuration, {
    enabled: true,
    dynamic_client_registration: {
      allow_any_on_localhost: true,
      allow_any_on_loopback: true,
      enabled: true,
      allowed_uris: ['https://client.example/callback'],
    },
    // The grant session follows the configured Access session; other grant settings are kept.
    grant: { access_token_lifetime: '10m', session_duration: '168h' },
  });
  assert.equal(mcpApp.session_duration, '168h');
});

test('reconcileAccess deletes duplicate policies that share the managed policy name', async () => {
  const deleted: string[] = [];
  const existingApps = [
    { id: 'app-admin', aud: 'aud-admin', domain: 'my-library-admin.demo.workers.dev', allowed_idps: ['idp-gh-1'] },
    { id: 'app-viewer', aud: 'aud-viewer', domain: 'my-library-view.demo.workers.dev', allowed_idps: ['idp-gh-1'] },
  ];
  const policies = new Map<string, Array<Record<string, unknown>>>([
    [
      'app-admin',
      [
        { id: 'p-keep', name: 'Allow Owner Email GitHub Only', decision: 'allow' },
        { id: 'p-dup', name: 'Allow Owner Email GitHub Only', decision: 'allow' },
        { id: 'p-stray', name: 'Stray Policy', decision: 'allow' },
      ],
    ],
    ['app-viewer', [{ id: 'p-v', name: 'Allow Owner Email GitHub Only', decision: 'allow' }]],
  ]);
  const fetchImpl: typeof fetch = async (url, init) => {
    const method = init?.method ?? 'GET';
    const pathname = new URL(String(url)).pathname;
    if (pathname.endsWith('/identity_providers')) return ok([{ id: 'idp-gh-1', type: 'github', name: 'GitHub' }]);
    if (pathname.endsWith('/apps') && method === 'GET') return ok(existingApps);
    const appUpdate = pathname.match(/\/apps\/([^/]+)$/);
    if (appUpdate && method === 'PUT') return ok(existingApps.find((a) => a.id === appUpdate[1]));
    const polList = pathname.match(/\/apps\/([^/]+)\/policies$/);
    if (polList && method === 'GET') return ok(policies.get(polList[1]) ?? []);
    const polItem = pathname.match(/\/apps\/([^/]+)\/policies\/([^/]+)$/);
    if (polItem && method === 'PUT') return ok({ id: polItem[2] });
    if (polItem && method === 'DELETE') {
      deleted.push(polItem[2]);
      return ok({ id: polItem[2] });
    }
    throw new Error(`Unexpected call: ${method} ${pathname}`);
  };

  await reconcileAccess(ACCESS_CONFIG, { apiToken: 't', fetchImpl });
  assert.deepEqual(deleted.sort(), ['p-dup', 'p-stray']);
});

test('reconcileAppPolicies creates the new policies before deleting the old ones when nothing matches', async () => {
  const calls: string[] = [];
  const cf = async (method: string, path: string, body?: { precedence: number }) => {
    if (method === 'GET') return [{ id: 'old-1', name: 'Old 1', precedence: 3 }, { id: 'old-2', name: 'Old 2', precedence: 4 }];
    calls.push(`${method} ${body?.precedence ?? path.split('/').at(-1)}`);
  };
  const desired = [{ name: 'Owner', precedence: 1 }, { name: 'Service Auth', precedence: 2 }];
  await reconcileAppPolicies(cf, '/access', 'app-1', desired, 'mcpOwner', []);
  assert.deepEqual(calls, ['POST 1', 'POST 2', 'DELETE old-1', 'DELETE old-2']);
});

test('reconcileAccess adds MCP Origin Service Token policy alongside OAuth in transition mode and disables direct OAuth on cutover', async () => {
  const { existingApps, policies, fetchImpl } = existingDeploymentMock({
    idps: [{ id: 'idp-gh-1', type: 'github', name: 'GitHub' }],
  });

  const config = { ...MCP_CONFIG, mcpOriginPortalServiceTokenId: 'st-origin-uuid-1' };

  // Transition mode: keeps Managed OAuth enabled + Owner GitHub policy (prec 1) + Origin Service Token (prec 2).
  await reconcileAccess({ ...config, mcpAllowDirectOwnerOAuth: true }, { apiToken: 't', fetchImpl });

  const mcpApp = existingApps.find((a) => a.id === 'app-mcp')!;
  assert.equal((mcpApp.oauth_configuration as { enabled: boolean }).enabled, true);
  const transitionPols = (policies.get('app-mcp') ?? []).sort((a, b) => Number(a.precedence) - Number(b.precedence));
  assert.equal(transitionPols.length, 2);
  assert.equal(transitionPols[0].decision, 'allow');
  assert.equal(transitionPols[0].precedence, 1);
  assert.equal(transitionPols[1].decision, 'non_identity');
  assert.equal(transitionPols[1].precedence, 2);
  assert.deepEqual(transitionPols[1].include, [{ service_token: { token_id: 'st-origin-uuid-1' } }]);

  // Admin & Viewer apps remain strictly 1 Owner GitHub policy (never receive Service Auth).
  assert.equal(policies.get('app-admin')?.length, 1);
  assert.equal(policies.get('app-viewer')?.length, 1);

  // Cutover mode: disables Managed OAuth on mcpHost and leaves ONLY the Origin Service Token policy at precedence 1.
  await reconcileAccess({ ...config, mcpAllowDirectOwnerOAuth: false }, { apiToken: 't', fetchImpl });

  assert.equal((mcpApp.oauth_configuration as { enabled: boolean }).enabled, false);
  const cutoverPols = policies.get('app-mcp') ?? [];
  assert.equal(cutoverPols.length, 1);
  assert.equal(cutoverPols[0].decision, 'non_identity');
  assert.equal(cutoverPols[0].precedence, 1);
  assert.deepEqual(cutoverPols[0].include, [{ service_token: { token_id: 'st-origin-uuid-1' } }]);

  // Rolling back the cutover re-adds the Owner GitHub policy at precedence 1 while the Origin Service
  // Token policy (currently at 1) moves to 2, without a 12130 precedence collision.
  await reconcileAccess({ ...config, mcpAllowDirectOwnerOAuth: true }, { apiToken: 't', fetchImpl });
  assert.equal((mcpApp.oauth_configuration as { enabled: boolean }).enabled, true);
  const rollbackPols = (policies.get('app-mcp') ?? []).sort((a, b) => Number(a.precedence) - Number(b.precedence));
  assert.deepEqual(
    rollbackPols.map((p) => [p.precedence, p.decision]),
    [[1, 'allow'], [2, 'non_identity']],
  );

  const cutover = {
    ...ACCESS_CONFIG,
    adminHost: 'admin.workers.dev',
    viewerHost: 'view.workers.dev',
    mcpHost: 'mcp.workers.dev',
  };
  assert.throws(
    () => validateAccessConfig({ ...cutover, mcpAllowDirectOwnerOAuth: false }),
    /mcpOriginPortalServiceTokenId/,
  );

  // Non-boolean values (e.g. the string "false") are rejected instead of being coerced to true.
  for (const value of ['false', 'true', 0, 1]) {
    assert.throws(
      () =>
        validateAccessConfig({
          ...cutover,
          mcpOriginPortalServiceTokenId: 'st-origin-uuid-1',
          mcpAllowDirectOwnerOAuth: value,
        }),
      /must be a JSON boolean/,
    );
  }
});
