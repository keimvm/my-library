import assert from 'node:assert/strict';
import test from 'node:test';
import { reconcileAccess, validateAccessConfig } from '../../scripts/apply-access.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileSha256, readExportedDocuments, safeObjectPath } from '../../scripts/backup.mjs';
import { sha256Hex } from '../../src/shared/html.js';

test('validateAccessConfig rejects identical admin/viewer hosts or placeholder values', () => {
  assert.throws(
    () => validateAccessConfig({
      accountId: 'acc123',
      teamDomain: 'team.cloudflareaccess.com',
      ownerEmail: 'me@example.com',
      adminHost: 'same.workers.dev',
      viewerHost: 'same.workers.dev',
    }),
    /distinct hostnames/,
  );

  assert.throws(
    () => validateAccessConfig({
      accountId: 'REPLACE_WITH_CLOUDFLARE_ACCOUNT_ID',
      teamDomain: 'team.cloudflareaccess.com',
      ownerEmail: 'me@example.com',
      adminHost: 'admin.workers.dev',
      viewerHost: 'view.workers.dev',
    }),
    /placeholder/,
  );

  assert.throws(
    () => validateAccessConfig({
      accountId: 'acc123',
      teamDomain: 'team.cloudflareaccess.com',
      ownerEmail: 'me@example.com',
      adminHost: 'admin.workers.dev',
      viewerHost: 'view.workers.dev',
      mcpHost: 'admin.workers.dev',
    }),
    /mcpHost must be distinct/,
  );

  assert.throws(
    () => validateAccessConfig({
      accountId: 'acc123',
      teamDomain: 'team.cloudflareaccess.com',
      ownerEmail: 'me@example.com',
      adminHost: 'admin.workers.dev',
      viewerHost: 'view.workers.dev',
      otpIdpId: 'idp-otp-1',
    }),
    /otpIdpId.*githubIdpId/,
  );
});

test('reconcileAccess resolves GitHub IdP, creates 2 Access apps/policies and is idempotent on re-run', async () => {
  const state = {
    idps: [
      { id: 'idp-otp-1', type: 'onetimepin', name: 'One-Time PIN' },
      { id: 'idp-github-1', type: 'github', name: 'GitHub' },
    ] as Array<Record<string, unknown>>,
    apps: [] as Array<Record<string, unknown>>,
    policies: new Map<string, Array<Record<string, unknown>>>(),
  };

  const mockFetch = async (url: string | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const pathname = new URL(String(url)).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;

    const ok = (result: unknown) =>
      new Response(JSON.stringify({ success: true, result }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    if (pathname.endsWith('/identity_providers') && method === 'GET') return ok(state.idps);
    if (pathname.endsWith('/apps') && method === 'GET') return ok(state.apps);
    if (pathname.endsWith('/apps') && method === 'POST') {
      const id = `app-${state.apps.length + 1}`;
      const created = { id, aud: `aud-${id}`, ...body };
      state.apps.push(created);
      state.policies.set(id, []);
      return ok(created);
    }
    const appUpdate = pathname.match(/\/apps\/([^/]+)$/);
    if (appUpdate && method === 'PUT') {
      const id = appUpdate[1];
      const existing = state.apps.find((a) => a.id === id)!;
      Object.assign(existing, body);
      return ok(existing);
    }
    const polList = pathname.match(/\/apps\/([^/]+)\/policies$/);
    if (polList && method === 'GET') return ok(state.policies.get(polList[1]) ?? []);
    if (polList && method === 'POST') {
      const appId = polList[1];
      const list = state.policies.get(appId) ?? [];
      const created = { id: `pol-${appId}-${list.length + 1}`, ...body };
      list.push(created);
      state.policies.set(appId, list);
      return ok(created);
    }
    const polItem = pathname.match(/\/apps\/([^/]+)\/policies\/([^/]+)$/);
    if (polItem && method === 'PUT') {
      const list = state.policies.get(polItem[1]) ?? [];
      const existing = list.find((p) => p.id === polItem[2])!;
      Object.assign(existing, body);
      return ok(existing);
    }
    if (polItem && method === 'DELETE') {
      const list = state.policies.get(polItem[1]) ?? [];
      state.policies.set(polItem[1], list.filter((p) => p.id !== polItem[2]));
      return ok({ id: polItem[2] });
    }
    throw new Error(`Unhandled mock API call: ${method} ${pathname}`);
  };

  const config = {
    accountId: 'acc-999',
    teamDomain: 'myteam.cloudflareaccess.com',
    ownerEmail: 'owner@example.com',
    adminHost: 'my-library-admin.demo.workers.dev',
    viewerHost: 'my-library-view.demo.workers.dev',
  };

  // First run: creates apps/policies pinned to GitHub IdP.
  const first = await reconcileAccess(config, {
    apiToken: 'cf-api-token',
    fetchImpl: mockFetch as typeof fetch,
  });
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
  const second = await reconcileAccess(config, {
    apiToken: 'cf-api-token',
    fetchImpl: mockFetch as typeof fetch,
  });
  assert.equal(state.apps.length, 2);
  assert.equal(second.summary.adminOwnerAud, first.summary.adminOwnerAud);
  assert.equal(second.summary.githubIdpId, 'idp-github-1');
});

test('reconcileAccess configures 3rd Managed OAuth app with GitHub SSO when mcpHost is specified', async () => {
  const state = {
    idps: [{ id: 'idp-github-1', type: 'github', name: 'GitHub' }] as Array<Record<string, unknown>>,
    apps: [] as Array<Record<string, unknown>>,
    policies: new Map<string, Array<Record<string, unknown>>>(),
  };

  const mockFetch = async (url: string | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const pathname = new URL(String(url)).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const ok = (result: unknown) =>
      new Response(JSON.stringify({ success: true, result }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    if (pathname.endsWith('/identity_providers')) return ok(state.idps);
    if (pathname.endsWith('/apps') && method === 'GET') return ok(state.apps);
    if (pathname.endsWith('/apps') && method === 'POST') {
      const id = `app-${state.apps.length + 1}`;
      const created = { id, aud: `aud-${id}`, ...body };
      state.apps.push(created);
      state.policies.set(id, []);
      return ok(created);
    }
    const appUpdate = pathname.match(/\/apps\/([^/]+)$/);
    if (appUpdate && method === 'PUT') {
      const existing = state.apps.find((a) => a.id === appUpdate[1])!;
      Object.assign(existing, body);
      return ok(existing);
    }
    const polList = pathname.match(/\/apps\/([^/]+)\/policies$/);
    if (polList && method === 'GET') return ok(state.policies.get(polList[1]) ?? []);
    if (polList && method === 'POST') {
      const list = state.policies.get(polList[1]) ?? [];
      const created = { id: `pol-${polList[1]}-${list.length + 1}`, ...body };
      list.push(created);
      state.policies.set(polList[1], list);
      return ok(created);
    }
    const polItem = pathname.match(/\/apps\/([^/]+)\/policies\/([^/]+)$/);
    if (polItem && method === 'PUT') {
      const list = state.policies.get(polItem[1]) ?? [];
      const existing = list.find((p) => p.id === polItem[2])!;
      Object.assign(existing, body);
      return ok(existing);
    }
    throw new Error(`Unhandled mock API call: ${method} ${pathname}`);
  };

  const result = await reconcileAccess(
    {
      accountId: 'acc-999',
      teamDomain: 'myteam.cloudflareaccess.com',
      ownerEmail: 'owner@example.com',
      adminHost: 'my-library-admin.demo.workers.dev',
      viewerHost: 'my-library-view.demo.workers.dev',
      mcpHost: 'my-library-mcp.demo.workers.dev',
    },
    { apiToken: 'cf-api-token', fetchImpl: mockFetch as typeof fetch },
  );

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
  const policies = new Map<string, Array<Record<string, unknown>>>([
    ['app-admin', [{ id: 'p1', name: 'Allow Owner Email OTP Only', decision: 'allow', precedence: 1, include: [{ email: { email: 'owner@example.com' } }] }]],
    ['app-viewer', [{ id: 'p3', name: 'Allow Owner Email OTP Only', decision: 'allow', precedence: 1, include: [{ email: { email: 'owner@example.com' } }] }]],
    ['app-mcp', [{ id: 'p4', name: 'Allow Owner Email OTP Only', decision: 'allow', precedence: 1, include: [{ email: { email: 'owner@example.com' } }] }]],
  ]);
  const deletedPolicies: string[] = [];

  const fetchImpl = async (url: string | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const pathname = new URL(String(url)).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const ok = (result: unknown) =>
      new Response(JSON.stringify({ success: true, result }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    if (pathname.endsWith('/identity_providers') && method === 'GET') {
      if (listing.forbidIdpList) {
        return new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: 'Forbidden' }] }), {
          status: 403,
          headers: { 'content-type': 'application/json' },
        });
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
        return new Response(
          JSON.stringify({ success: false, errors: [{ code: 12130, message: 'access.api.error.invalid_request: policy precedences must be unique' }] }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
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
        return new Response(
          JSON.stringify({ success: false, errors: [{ code: 12130, message: 'access.api.error.invalid_request: policy precedences must be unique' }] }),
          { status: 400, headers: { 'content-type': 'application/json' } },
        );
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

  return { existingApps, policies, deletedPolicies, fetchImpl: fetchImpl as typeof fetch };
}

const EXISTING_DEPLOYMENT_CONFIG = {
  accountId: 'acc-999',
  teamDomain: 'myteam.cloudflareaccess.com',
  ownerEmail: 'owner@example.com',
  adminHost: 'my-library-admin.demo.workers.dev',
  viewerHost: 'my-library-view.demo.workers.dev',
  mcpHost: 'my-library-mcp.demo.workers.dev',
};

test('reconcileAccess validates GitHub IdP existence, uniqueness, type, and least-privilege token pinning', async () => {
  // Least-privilege token cannot list IdPs -> requires explicit githubIdpId.
  const forbidden = existingDeploymentMock({ forbidIdpList: true });
  await assert.rejects(
    reconcileAccess(EXISTING_DEPLOYMENT_CONFIG, { apiToken: 't', fetchImpl: forbidden.fetchImpl }),
    /githubIdpId/,
  );

  // Account has only OTP IdP (no GitHub IdP configured yet).
  const noGithub = existingDeploymentMock({ idps: [{ id: 'idp-otp-old', type: 'onetimepin' }] });
  await assert.rejects(
    reconcileAccess(EXISTING_DEPLOYMENT_CONFIG, { apiToken: 't', fetchImpl: noGithub.fetchImpl }),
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
    reconcileAccess(EXISTING_DEPLOYMENT_CONFIG, { apiToken: 't', fetchImpl: multipleGithub.fetchImpl }),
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
    reconcileAccess({ ...EXISTING_DEPLOYMENT_CONFIG, githubIdpId: 'idp-otp-old' }, { apiToken: 't', fetchImpl: listed.fetchImpl }),
    /not a GitHub identity provider/,
  );
  await assert.rejects(
    reconcileAccess({ ...EXISTING_DEPLOYMENT_CONFIG, githubIdpId: 'idp-missing' }, { apiToken: 't', fetchImpl: listed.fetchImpl }),
    /not a GitHub identity provider/,
  );
});

test('reconcileAccess migrates OTP apps to GitHub SSO under least-privilege tokens and keeps MCP OAuth settings', async () => {
  const mock = existingDeploymentMock({ forbidIdpList: true });
  const result = await reconcileAccess(
    { ...EXISTING_DEPLOYMENT_CONFIG, githubIdpId: 'idp-github-existing', sessionDuration: '168h' },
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
  const fetchImpl = async (url: string | URL, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const pathname = new URL(String(url)).pathname;
    const ok = (result: unknown) =>
      new Response(JSON.stringify({ success: true, result }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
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

  await reconcileAccess(
    {
      accountId: 'acc-999',
      teamDomain: 'myteam.cloudflareaccess.com',
      ownerEmail: 'owner@example.com',
      adminHost: 'my-library-admin.demo.workers.dev',
      viewerHost: 'my-library-view.demo.workers.dev',
    },
    { apiToken: 't', fetchImpl: fetchImpl as typeof fetch },
  );
  assert.deepEqual(deleted.sort(), ['p-dup', 'p-stray']);
});

test('backup safeObjectPath rejects leading slashes and traversal segments', () => {
  assert.match(safeObjectPath('/tmp/backup/r2', 'docs/abc123/v1-xyz.html'), /\/tmp\/backup\/r2\/docs\/abc123\/v1-xyz\.html$/);
  for (const bad of ['/etc/passwd', '../escape.html', 'docs/../escape.html', 'docs//double.html', 'docs/./dot.html']) {
    assert.throws(() => safeObjectPath('/tmp/backup/r2', bad));
  }
});

test('backup takes R2 keys and hashes from the exported SQL and hashes downloads the same way', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'backup-test-'));
  try {
    const sqlFile = path.join(dir, 'export.sql');
    writeFileSync(sqlFile, [
      'PRAGMA defer_foreign_keys=TRUE;',
      'CREATE TABLE documents (id TEXT PRIMARY KEY, r2_key TEXT NOT NULL, content_sha256 TEXT NOT NULL);',
      "INSERT INTO \"documents\" VALUES('b','docs/b/v2-x.html','hash-b');",
      "INSERT INTO \"documents\" VALUES('a','docs/a/v1-y.html','hash-a');",
    ].join('\n'));
    assert.deepEqual(readExportedDocuments(sqlFile), [
      { id: 'a', r2_key: 'docs/a/v1-y.html', content_sha256: 'hash-a' },
      { id: 'b', r2_key: 'docs/b/v2-x.html', content_sha256: 'hash-b' },
    ]);

    const html = '<p>日本語の本文</p>';
    const objectFile = path.join(dir, 'object.html');
    writeFileSync(objectFile, html);
    assert.equal(fileSha256(objectFile), await sha256Hex(html));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reconcileAccess adds MCP Origin Service Token policy alongside OAuth in transition mode and disables direct OAuth on cutover', async () => {
  const { existingApps, policies, fetchImpl } = existingDeploymentMock({
    idps: [{ id: 'idp-gh-1', type: 'github', name: 'GitHub' }],
  });

  // Transition mode: keeps Managed OAuth enabled + Owner GitHub policy (prec 1) + Origin Service Token (prec 2).
  await reconcileAccess(
    {
      accountId: 'acc-999',
      teamDomain: 'myteam.cloudflareaccess.com',
      ownerEmail: 'owner@example.com',
      adminHost: 'my-library-admin.demo.workers.dev',
      viewerHost: 'my-library-view.demo.workers.dev',
      mcpHost: 'my-library-mcp.demo.workers.dev',
      mcpOriginPortalServiceTokenId: 'st-origin-uuid-1',
      mcpAllowDirectOwnerOAuth: true,
    },
    { apiToken: 't', fetchImpl: fetchImpl as typeof fetch },
  );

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
  await reconcileAccess(
    {
      accountId: 'acc-999',
      teamDomain: 'myteam.cloudflareaccess.com',
      ownerEmail: 'owner@example.com',
      adminHost: 'my-library-admin.demo.workers.dev',
      viewerHost: 'my-library-view.demo.workers.dev',
      mcpHost: 'my-library-mcp.demo.workers.dev',
      mcpOriginPortalServiceTokenId: 'st-origin-uuid-1',
      mcpAllowDirectOwnerOAuth: false,
    },
    { apiToken: 't', fetchImpl: fetchImpl as typeof fetch },
  );

  assert.equal((mcpApp.oauth_configuration as { enabled: boolean }).enabled, false);
  const cutoverPols = policies.get('app-mcp') ?? [];
  assert.equal(cutoverPols.length, 1);
  assert.equal(cutoverPols[0].decision, 'non_identity');
  assert.equal(cutoverPols[0].precedence, 1);
  assert.deepEqual(cutoverPols[0].include, [{ service_token: { token_id: 'st-origin-uuid-1' } }]);

  // Rolling back the cutover re-adds the Owner GitHub policy at precedence 1 while the Origin Service
  // Token policy (currently at 1) moves to 2, without a 12130 precedence collision.
  await reconcileAccess(
    {
      accountId: 'acc-999',
      teamDomain: 'myteam.cloudflareaccess.com',
      ownerEmail: 'owner@example.com',
      adminHost: 'my-library-admin.demo.workers.dev',
      viewerHost: 'my-library-view.demo.workers.dev',
      mcpHost: 'my-library-mcp.demo.workers.dev',
      mcpOriginPortalServiceTokenId: 'st-origin-uuid-1',
      mcpAllowDirectOwnerOAuth: true,
    },
    { apiToken: 't', fetchImpl: fetchImpl as typeof fetch },
  );
  assert.equal((mcpApp.oauth_configuration as { enabled: boolean }).enabled, true);
  const rollbackPols = (policies.get('app-mcp') ?? []).sort((a, b) => Number(a.precedence) - Number(b.precedence));
  assert.deepEqual(
    rollbackPols.map((p) => [p.precedence, p.decision]),
    [[1, 'allow'], [2, 'non_identity']],
  );

  // Rejects cutover config if mcpOriginPortalServiceTokenId is missing.
  assert.throws(
    () =>
      validateAccessConfig({
        accountId: 'acc-999',
        teamDomain: 'myteam.cloudflareaccess.com',
        ownerEmail: 'owner@example.com',
        adminHost: 'admin.workers.dev',
        viewerHost: 'view.workers.dev',
        mcpHost: 'mcp.workers.dev',
        mcpAllowDirectOwnerOAuth: false,
      }),
    /mcpOriginPortalServiceTokenId/,
  );

  // Non-boolean values (e.g. the string "false") are rejected instead of being coerced to true.
  for (const value of ['false', 'true', 0, 1]) {
    assert.throws(
      () =>
        validateAccessConfig({
          accountId: 'acc-999',
          teamDomain: 'myteam.cloudflareaccess.com',
          ownerEmail: 'owner@example.com',
          adminHost: 'admin.workers.dev',
          viewerHost: 'view.workers.dev',
          mcpHost: 'mcp.workers.dev',
          mcpOriginPortalServiceTokenId: 'st-origin-uuid-1',
          mcpAllowDirectOwnerOAuth: value,
        }),
      /must be a JSON boolean/,
    );
  }
});
