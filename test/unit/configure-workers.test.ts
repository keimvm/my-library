import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { buildWorkerConfigs } from '../../scripts/configure-workers.mjs';

const example = JSON.parse(readFileSync(new URL('../../config/access.example.json', import.meta.url), 'utf8'));
const access = {
  ...example,
  accountId: 'test-account',
  ownerEmail: 'user@example.com',
  teamDomain: 'sample.cloudflareaccess.com',
  adminHost: 'library.example.org',
  viewerHost: 'my-library-view.sample.workers.dev',
  mcpHost: 'my-library-mcp.sample.workers.dev',
  workers: {
    databaseId: '00000000-0000-0000-0000-000000000002',
    adminOwnerAud: 'admin-audience',
    viewerOwnerAud: 'viewer-audience',
    mcpOwnerAud: 'mcp-audience',
  },
};

test('production generation selects the deployment fields and keeps the three origins aligned', () => {
  const configs = buildWorkerConfigs({
    ...access, workers: { ...access.workers, AUTH_MODE: 'local-dev', MCP_PORTAL_TOKEN: 'do-not-copy' },
  });
  const { admin, viewer, mcp } = configs;
  for (const config of [admin, viewer, mcp]) {
    assert.equal(config.account_id, access.accountId);
    assert.equal(config.d1_databases[0].database_id, access.workers.databaseId);
    assert.equal(config.vars.ADMIN_ORIGIN, 'https://library.example.org');
    assert.equal(config.vars.VIEWER_ORIGIN, 'https://my-library-view.sample.workers.dev');
    assert.equal(config.vars.ACCESS_TEAM_DOMAIN, access.teamDomain);
    assert.equal(config.vars.OWNER_EMAIL, access.ownerEmail);
    assert.equal(config.vars.AUTH_MODE, 'cloudflare-access');
    assert.equal(config.env, undefined);
    assert.doesNotMatch(JSON.stringify(config), /do-not-copy|REPLACE_|LOCAL_DEV_/);
  }
  assert.equal(admin.routes[0].pattern, access.adminHost);
  assert.equal(admin.vars.OWNER_ACCESS_AUD, access.workers.adminOwnerAud);
  assert.equal(viewer.vars.OWNER_ACCESS_AUD, access.workers.viewerOwnerAud);
  assert.equal(mcp.vars.MCP_ACCESS_AUD, access.workers.mcpOwnerAud);
  assert.equal(mcp.vars.MCP_ORIGIN, 'https://my-library-mcp.sample.workers.dev');
  assert.equal(mcp.vars.MCP_ALLOW_DIRECT_OWNER_OAUTH, 'true');
  assert.equal(mcp.vars.MCP_PORTAL_SERVICE_TOKEN_CLIENT_ID, '');
});

test('Portal-only deployment passes the client ID to MCP and keeps the Access token ID out', () => {
  const configs = buildWorkerConfigs({
    ...access,
    mcpAllowDirectOwnerOAuth: false,
    mcpOriginPortalServiceTokenId: 'policy-token-id',
    workers: { ...access.workers, mcpPortalServiceTokenClientId: 'origin-client.access' },
  });
  assert.equal(configs.mcp.vars.MCP_ALLOW_DIRECT_OWNER_OAUTH, 'false');
  assert.equal(configs.mcp.vars.MCP_PORTAL_SERVICE_TOKEN_CLIENT_ID, 'origin-client.access');
  assert.doesNotMatch(JSON.stringify(configs), /policy-token-id/);
});

test('site navigation is an explicit boolean opt-in on the admin worker alone', () => {
  const configure = (siteNavigation: unknown) => buildWorkerConfigs({
    ...access, workers: { ...access.workers, siteNavigation },
  });
  assert.equal(buildWorkerConfigs(access).admin.vars.SITE_NAVIGATION, undefined);
  assert.equal(configure(false).admin.vars.SITE_NAVIGATION, undefined);
  const { admin, viewer, mcp } = configure(true);
  assert.equal(admin.vars.SITE_NAVIGATION, '1');
  assert.equal(viewer.vars.SITE_NAVIGATION, undefined);
  assert.equal(mcp.vars.SITE_NAVIGATION, undefined);
  for (const invalid of ['true', 'false', null, 1]) {
    assert.throws(() => configure(invalid), /workers\.siteNavigation/);
  }
});

test('generation rejects incomplete, inconsistent, or placeholder deployment settings', () => {
  assert.throws(() => buildWorkerConfigs(example), /placeholder/);
  assert.throws(() => buildWorkerConfigs({ ...access, workers: example.workers }), /databaseId/);
  assert.throws(() => buildWorkerConfigs({ ...access, workers: { ...access.workers, viewerOwnerAud: '' } }), /viewerOwnerAud/);
  assert.throws(() => buildWorkerConfigs({ ...access, mcpHost: '' }), /ホスト名/);
  assert.throws(() => buildWorkerConfigs({ ...access, adminHost: 'https://' + access.viewerHost }), /異なるホスト名/);
  assert.throws(() => buildWorkerConfigs({ ...access, mcpHost: 'my-library-mcp.other.workers.dev' }), /workers.dev/);
  assert.throws(() => buildWorkerConfigs({ ...access, mcpOriginPortalServiceTokenId: 'policy-token-id' }), /Client ID/);
});
