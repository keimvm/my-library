import assert from 'node:assert/strict';
import test from 'node:test';
import { type CreatedServiceToken, reconcileMcpPortal, validateMcpPortalConfig } from '../../scripts/apply-mcp-portal.mjs';
import { accessAppsMock, ok } from './cloudflare.js';

function makeValidPortalConfig(overrides: Record<string, unknown> = {}) {
  return {
    accountId: 'acc-123',
    teamDomain: 'myteam.cloudflareaccess.com',
    ownerEmail: 'owner@example.com',
    zoneName: 'example.com',
    portal: {
      id: 'personal',
      name: 'My MCP Portal',
      hostname: 'mcp.example.com',
      codeMode: 'opt_in',
      secureWebGateway: false,
    },
    sessionDuration: '336h',
    portalOAuthAllowedRedirectUris: ['https://chatgpt.com/connector/oauth/*'],
    localAgentServiceTokens: [
      { name: 'mcp-portal-codex', duration: '8760h', tags: { role: 'local-mcp-agent', client: 'codex' } },
      { name: 'mcp-portal-claude-code', duration: '8760h', tags: { role: 'local-mcp-agent', client: 'claude-code' } },
    ],
    servers: [
      {
        id: 'my-library',
        name: 'My Library',
        hostname: 'https://my-library-mcp.example.workers.dev/mcp',
        authType: 'bearer',
        originServiceTokenName: 'mcp-portal-origin-my-library',
        originServiceTokenDuration: '8760h',
        originServiceTokenTags: { role: 'mcp-portal-origin', server: 'my-library' },
        originServiceTokenIdEnv: 'MY_LIBRARY_ORIGIN_ST_CLIENT_ID',
        originServiceTokenSecretEnv: 'MY_LIBRARY_ORIGIN_ST_CLIENT_SECRET',
        portalTokenHeader: 'X-MCP-Portal-Token',
        portalTokenEnv: 'MY_LIBRARY_MCP_PORTAL_TOKEN',
        onBehalf: false,
        defaultDisabled: false,
        secureWebGateway: false,
        allowedLocalAgentTokens: ['mcp-portal-codex', 'mcp-portal-claude-code'],
      },
    ],
    ...overrides,
  };
}

test('validateMcpPortalConfig rejects invalid zone ownership, underscores in server id, and unknown token references', () => {
  const server = {
    name: 'My Library',
    hostname: 'https://my-library-mcp.example.workers.dev/mcp',
    authType: 'bearer',
  };
  const invalidZone = makeValidPortalConfig({
    portal: { id: 'personal', name: 'Portal', hostname: 'mcp.otherdomain.com' },
  });
  const invalidId = makeValidPortalConfig({ servers: [{ id: 'my_library', ...server }] });
  const unknownToken = makeValidPortalConfig({
    servers: [{ id: 'my-library', ...server, allowedLocalAgentTokens: ['nonexistent-token'] }],
  });

  assert.throws(() => validateMcpPortalConfig(invalidZone), /must belong to zone/);
  assert.throws(() => validateMcpPortalConfig(invalidId), /no underscores/);
  assert.throws(() => validateMcpPortalConfig(unknownToken), /unknown localAgentServiceToken/);
});

test('Portal settings preserve explicit restrictions and reject mistyped lists and switches', () => {
  const config = makeValidPortalConfig();
  const withServer = (fields: Record<string, unknown>) =>
    validateMcpPortalConfig({ ...config, servers: [{ ...config.servers[0], ...fields }] });
  const limits = { defaultDisabled: true, updatedTools: [{ name: 'a', enabled: false }], updatedPrompts: [] };
  assert.partialDeepStrictEqual(withServer(limits).servers[0], limits);
  for (const key of ['updatedTools', 'updatedPrompts', 'onBehalf', 'defaultDisabled', 'secureWebGateway']) {
    assert.throws(() => withServer({ [key]: 'false' }), new RegExp(key));
  }
  assert.throws(() => validateMcpPortalConfig({ ...config, localAgentServiceTokens: {} }), /localAgentServiceTokens.*配列/);
  const portal = { ...config.portal, secureWebGateway: 1 };
  assert.throws(() => validateMcpPortalConfig({ ...config, portal }), /portal\.secureWebGateway.*true/);
});

function portalMock() {
  const access = accessAppsMock('/access/apps');
  const state = {
    zones: [{ id: 'zone-1', name: 'example.com' }],
    dnsRecords: [] as Array<Record<string, unknown>>,
    idps: [{ id: 'idp-gh-1', type: 'github', name: 'GitHub' }],
    serviceTokens: [] as Array<Record<string, unknown>>,
    mcpServers: [] as Array<Record<string, unknown>>,
    mcpPortals: [] as Array<Record<string, unknown>>,
    apps: access.apps,
    policies: access.policies,
    syncCalls: [] as string[],
  };

  const fetchImpl: typeof fetch = async (url, init) => {
    const method = init?.method ?? 'GET';
    const parsed = new URL(String(url));
    const pathname = parsed.pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;

    if (pathname === '/client/v4/zones' && method === 'GET') return ok(state.zones);
    if (pathname === '/client/v4/zones/zone-1/dns_records' && method === 'GET') {
      const name = parsed.searchParams.get('name');
      return ok(name ? state.dnsRecords.filter((r) => r.name === name) : state.dnsRecords);
    }
    if (pathname === '/client/v4/zones/zone-1/dns_records' && method === 'POST') {
      const created = { id: `dns-${state.dnsRecords.length + 1}`, ...body };
      state.dnsRecords.push(created);
      return ok(created);
    }
    if (pathname.endsWith('/identity_providers') && method === 'GET') return ok(state.idps);

    if (pathname.endsWith('/service_tokens') && method === 'GET') return ok(state.serviceTokens);
    if (pathname.endsWith('/service_tokens') && method === 'POST') {
      const idx = state.serviceTokens.length + 1;
      const created = {
        id: `st-uuid-${idx}`,
        client_id: `client-${idx}.access`,
        client_secret: `cfast_secret_${idx}`,
        expires_at: '2027-12-05T00:00:00Z',
        ...body,
      };
      state.serviceTokens.push({ ...created, client_secret: undefined });
      return ok(created);
    }

    if (pathname.endsWith('/ai-controls/mcp/servers') && method === 'GET') return ok(state.mcpServers);
    if (pathname.endsWith('/ai-controls/mcp/servers') && method === 'POST') {
      const created = { ...body };
      state.mcpServers.push(created);
      return ok(created);
    }
    const srvUpdate = pathname.match(/\/ai-controls\/mcp\/servers\/([^/]+)$/);
    if (srvUpdate && method === 'PUT') {
      const existing = state.mcpServers.find((s) => s.id === srvUpdate[1])!;
      Object.assign(existing, body);
      return ok(existing);
    }
    const srvSync = pathname.match(/\/ai-controls\/mcp\/servers\/([^/]+)\/sync$/);
    if (srvSync && method === 'POST') {
      state.syncCalls.push(srvSync[1]);
      return ok({ status: 'ready', tools: [{ name: 'search_documents' }, { name: 'get_document' }] });
    }

    if (pathname.endsWith('/ai-controls/mcp/portals') && method === 'GET') return ok(state.mcpPortals);
    if (pathname.endsWith('/ai-controls/mcp/portals') && method === 'POST') {
      state.mcpPortals.push({ ...body });
      return ok(body);
    }
    const portalUpdate = pathname.match(/\/ai-controls\/mcp\/portals\/([^/]+)$/);
    if (portalUpdate && method === 'PUT') {
      const existing = state.mcpPortals.find((p) => p.id === portalUpdate[1])!;
      Object.assign(existing, body);
      return ok(existing);
    }

    return access.handle(method, pathname, body);
  };

  return { state, fetchImpl };
}

function assertAgentTokens(state: ReturnType<typeof portalMock>['state'], type: 'mcp' | 'mcp_portal', names: readonly string[]) {
  const app = state.apps.find((a) => a.type === type)!;
  const policies = state.policies.get(String(app.id))!.filter((p) => p.decision === 'non_identity');
  const includes = names.map((name) => ({ service_token: { token_id: state.serviceTokens.find((t) => t.name === name)!.id } }));
  assert.deepEqual(policies.map((p) => p.include), names.length ? [includes] : []);
}

test('reconcileMcpPortal provisions DNS, Service Tokens, MCP Server, Portal, Access apps/policies, and is idempotent', async () => {
  const { state, fetchImpl } = portalMock();
  const config = makeValidPortalConfig();
  // The server admits fewer local agents than the Portal, so mixing up the two policies is visible.
  config.servers[0].allowedLocalAgentTokens = ['mcp-portal-claude-code'];

  // Creating a Service Token without a place to save its one-time secret is refused before any POST.
  await assert.rejects(
    reconcileMcpPortal(config, { apiToken: 'cf-token', tokensAndDnsOnly: true, fetchImpl }),
    /requires --created-tokens-out/,
  );
  assert.equal(state.serviceTokens.length, 0);

  // Step 1: Bootstrap DNS + Service Tokens first.
  const createdSecrets: CreatedServiceToken[] = [];
  const boot = await reconcileMcpPortal(config, {
    apiToken: 'cf-token',
    tokensAndDnsOnly: true,
    fetchImpl,
    onServiceTokenCreated: (secret) => {
      createdSecrets.push(secret);
    },
  });
  assert.equal(state.dnsRecords.length, 1);
  assert.equal(state.dnsRecords[0].type, 'CNAME');
  assert.equal(state.dnsRecords[0].name, 'mcp.example.com');
  assert.equal(state.dnsRecords[0].content, 'gateway.agents.cloudflare.com');
  assert.equal(state.dnsRecords[0].proxied, true);
  assert.equal(createdSecrets.length, 3);
  assert.equal(JSON.stringify(boot).includes('cfast_secret'), false);

  const originSecret = createdSecrets.find((t) => t.name === 'mcp-portal-origin-my-library')!;

  // Step 2: Full apply with origin credentials in env.
  const applied = await reconcileMcpPortal(config, {
    apiToken: 'cf-token',
    env: {
      MY_LIBRARY_ORIGIN_ST_CLIENT_ID: originSecret.client_id,
      MY_LIBRARY_ORIGIN_ST_CLIENT_SECRET: originSecret.client_secret,
      MY_LIBRARY_MCP_PORTAL_TOKEN: 'origin-portal-secret-xyz',
    },
    fetchImpl,
  });
  assert.equal(state.mcpServers.length, 1);
  const creds = JSON.parse(String(state.mcpServers[0].auth_credentials)) as { headers: Record<string, string> };
  assert.equal(creds.headers['CF-Access-Client-Id'], originSecret.client_id);
  assert.equal(creds.headers['CF-Access-Client-Secret'], originSecret.client_secret);
  assert.equal(creds.headers['X-MCP-Portal-Token'], 'origin-portal-secret-xyz');

  assert.equal(state.mcpPortals.length, 1);
  assert.deepEqual(state.mcpPortals[0].servers, [
    { server_id: 'my-library', on_behalf: false, default_disabled: false },
  ]);

  // Both mcp_server app and mcp_portal app receive GitHub SSO (prec 1) + Local Agent Service Auth (prec 2).
  assert.equal(state.apps.length, 2);
  const portalApp = state.apps.find((a) => a.type === 'mcp_portal')!;
  assert.equal((portalApp.oauth_configuration as { enabled: boolean }).enabled, true);
  assert.equal(state.policies.get(String(portalApp.id))?.length, 2);
  const serverApp = state.apps.find((a) => a.type === 'mcp')!;
  assert.equal(state.policies.get(String(serverApp.id))?.length, 2);
  // The Portal admits every local agent and the server only its own list. Neither admits the Origin token.
  assertAgentTokens(state, 'mcp_portal', ['mcp-portal-codex', 'mcp-portal-claude-code']);
  assertAgentTokens(state, 'mcp', ['mcp-portal-claude-code']);
  assert.deepEqual(state.syncCalls, ['my-library']);
  assert.ok('sync' in applied.summary);
  assert.equal(applied.summary.sync?.['my-library'].status, 'ready');

  // Step 3: Idempotent re-run without env secrets preserves existing server credentials & creates nothing new.
  const rerun = await reconcileMcpPortal(config, {
    apiToken: 'cf-token',
    env: {},
    fetchImpl,
  });
  assert.equal(JSON.stringify(rerun).includes('cfast_secret'), false);
  assert.equal(state.dnsRecords.length, 1);
  assert.equal(state.serviceTokens.length, 3);
  assert.equal(state.apps.length, 2);
  assert.equal(state.mcpServers[0].auth_credentials, JSON.stringify(creds));

  // Step 4: Changing hostname or authType of an existing server is rejected instead of silently ignored.
  for (const change of [
    { hostname: 'https://my-library-mcp-v2.example.workers.dev/mcp' },
    { authType: 'oauth' },
  ]) {
    const changed = makeValidPortalConfig();
    changed.servers = [{ ...changed.servers[0], ...change }];
    await assert.rejects(
      reconcileMcpPortal(changed, { apiToken: 'cf-token', env: {}, fetchImpl }),
      /cannot be changed by update/,
    );
  }
  assert.equal(state.mcpServers[0].hostname, 'https://my-library-mcp.example.workers.dev/mcp');
  assert.equal(state.mcpServers[0].auth_type, 'bearer');
});

test('reconcileMcpPortal hands each new Service Token secret to the caller before a later step fails', async () => {
  const serviceTokens: Array<Record<string, unknown>> = [];
  const fetchImpl: typeof fetch = async (url, init) => {
    const method = init?.method ?? 'GET';
    const parsed = new URL(String(url));
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    if (parsed.pathname === '/client/v4/zones') return ok([{ id: 'zone-1', name: 'example.com' }]);
    if (parsed.pathname.endsWith('/dns_records')) return ok(method === 'GET' ? [] : { id: 'dns-1', ...body });
    if (parsed.pathname.endsWith('/service_tokens') && method === 'GET') return ok(serviceTokens);
    if (parsed.pathname.endsWith('/service_tokens') && method === 'POST') {
      const idx = serviceTokens.length + 1;
      const created = { id: `st-${idx}`, client_id: `client-${idx}.access`, client_secret: `cfast_secret_${idx}`, ...body };
      serviceTokens.push(created);
      return ok(created);
    }
    if (parsed.pathname.endsWith('/identity_providers')) return ok([{ id: 'idp-gh-1', type: 'github', name: 'GitHub' }]);
    if (parsed.pathname.endsWith('/ai-controls/mcp/servers') && method === 'GET') return ok([]);
    throw new Error(`Unhandled mock API call: ${method} ${parsed.pathname}`);
  };

  const saved: string[] = [];
  // MY_LIBRARY_MCP_PORTAL_TOKEN is missing, so building upstream credentials throws after token creation.
  await assert.rejects(
    reconcileMcpPortal(makeValidPortalConfig(), {
      apiToken: 'cf-token',
      env: {},
      fetchImpl,
      onServiceTokenCreated: (secret) => {
        saved.push(secret.client_secret);
      },
    }),
    /MY_LIBRARY_MCP_PORTAL_TOKEN/,
  );
  assert.deepEqual(saved, ['cfast_secret_1', 'cfast_secret_2', 'cfast_secret_3']);
});

test('allowedLocalAgentTokens defaults to every local agent, [] admits none, and other types stop before any request', async () => {
  const all = ['mcp-portal-codex', 'mcp-portal-claude-code'];
  const configWith = (allowed: unknown) => {
    const config = makeValidPortalConfig();
    Object.assign(config.servers[0], { allowedLocalAgentTokens: allowed });
    return config;
  };
  for (const [allowed, expected] of [
    [undefined, all],
    [null, all],
    [['mcp-portal-codex'], ['mcp-portal-codex']],
    [[], []],
  ] as const) {
    const { state, fetchImpl } = portalMock();
    await reconcileMcpPortal(configWith(allowed), {
      apiToken: 'cf-token',
      env: { MY_LIBRARY_MCP_PORTAL_TOKEN: 'origin-portal-secret-xyz' },
      fetchImpl,
      onServiceTokenCreated: () => {},
    });
    assertAgentTokens(state, 'mcp', expected);
    assertAgentTokens(state, 'mcp_portal', all);
  }

  const fetchImpl: typeof fetch = async () => assert.fail('no request may be sent');
  for (const invalid of ['mcp-portal-codex', '', { name: 'mcp-portal-codex' }, true, false, 0]) {
    await assert.rejects(reconcileMcpPortal(configWith(invalid), { apiToken: 'cf-token', fetchImpl }), /allowedLocalAgentTokens.*配列/);
  }
});

test('an Origin Service Token that shares a name with a local agent token stops before any request', async () => {
  const config = makeValidPortalConfig();
  // Compared after trimming, as the tokens are looked up by their trimmed names.
  config.servers[0].originServiceTokenName = ' mcp-portal-codex ';
  config.servers[0].allowedLocalAgentTokens = ['mcp-portal-claude-code'];
  const fetchImpl: typeof fetch = async () => assert.fail('no request may be sent');
  await assert.rejects(reconcileMcpPortal(config, { apiToken: 'cf-token', fetchImpl }), /originServiceTokenName.*異なる名前/);
});
