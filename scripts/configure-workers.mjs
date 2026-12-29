import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { validateAccessConfig } from './apply-access.mjs';

const workersDir = fileURLToPath(new URL('../src/workers/', import.meta.url));

function readTemplate(role) {
  const file = path.join(workersDir, role, 'wrangler.jsonc');
  const { config, error } = ts.parseConfigFileTextToJson(file, readFileSync(file, 'utf8'));
  if (error) throw new Error(`${role} の wrangler.jsonc を解析できません。`);
  return config;
}

export function buildWorkerConfigs(raw) {
  const access = validateAccessConfig(raw);
  const { adminHost, viewerHost, mcpHost, teamDomain } = access;
  const hosts = [adminHost, viewerHost, mcpHost, teamDomain];
  if (hosts.some(host => !host || !/^[a-z0-9.-]+$/i.test(host) || host.endsWith('.'))) {
    throw new Error('各 Worker と Access のホスト名を確認してください。');
  }
  if (new Set(hosts.map(host => host.toLowerCase())).size !== hosts.length) {
    throw new Error('各 Worker と Access に異なるホスト名を指定してください。');
  }

  const settings = raw.workers;
  for (const key of ['databaseId', 'adminOwnerAud', 'viewerOwnerAud', 'mcpOwnerAud']) {
    const value = settings?.[key];
    if (typeof value !== 'string' || !value.trim() || value.includes('REPLACE_')) {
      throw new Error(`workers.${key} を設定してください。`);
    }
  }
  if (settings.siteNavigation !== undefined && typeof settings.siteNavigation !== 'boolean') {
    throw new Error('workers.siteNavigation には true または false を指定してください。');
  }
  const clientId = settings.mcpPortalServiceTokenClientId?.trim() ?? '';
  if (Boolean(access.mcpOriginPortalServiceTokenId) !== Boolean(clientId) || clientId.includes('REPLACE_')) {
    throw new Error('Portal 用 Service Token の ID と Client ID は両方を設定してください。');
  }

  const configs = { admin: readTemplate('admin'), viewer: readTemplate('viewer'), mcp: readTemplate('mcp') };
  // workers.dev routes are fixed by the Worker names and the account subdomain.
  const suffix = viewerHost.slice(configs.viewer.name.length);
  if (!/^\.[a-z0-9-]+\.workers\.dev$/.test(suffix)
      || viewerHost !== configs.viewer.name + suffix || mcpHost !== configs.mcp.name + suffix) {
    throw new Error('viewerHost と mcpHost を Worker 名と同じアカウントの workers.dev サブドメインに合わせてください。');
  }
  for (const [role, config] of Object.entries(configs)) {
    // Only copy deployment identifiers. Local credentials and arbitrary overrides stay out.
    delete config.env;
    config.account_id = access.accountId;
    config.d1_databases[0].database_id = settings.databaseId.trim();
    const vars = config.vars;
    vars.OWNER_EMAIL = access.ownerEmail;
    vars.ACCESS_TEAM_DOMAIN = teamDomain;
    vars.ADMIN_ORIGIN = `https://${adminHost}`;
    vars.VIEWER_ORIGIN = `https://${viewerHost}`;
    if (role === 'mcp') {
      vars.MCP_ORIGIN = `https://${mcpHost}`;
      vars.MCP_ACCESS_AUD = settings.mcpOwnerAud.trim();
      vars.MCP_PORTAL_SERVICE_TOKEN_CLIENT_ID = clientId;
      vars.MCP_ALLOW_DIRECT_OWNER_OAUTH = String(access.mcpAllowDirectOwnerOAuth);
    } else {
      vars.OWNER_ACCESS_AUD = settings[`${role}OwnerAud`].trim();
    }
  }
  configs.admin.routes[0].pattern = adminHost;
  if (settings.siteNavigation === true) configs.admin.vars.SITE_NAVIGATION = '1';
  return configs;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const source = process.env.MY_LIBRARY_ACCESS_CONFIG || 'config/access.local.json';
  try {
    const configs = buildWorkerConfigs(JSON.parse(readFileSync(source, 'utf8')));
    for (const [role, config] of Object.entries(configs)) {
      const file = path.join(workersDir, role, 'wrangler.production.jsonc');
      writeFileSync(file, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
    }
    console.log('3 つの Worker の本番設定を生成しました。');
  } catch (error) {
    if (error.code === 'ENOENT') console.error('設定ファイルがありません。README の「本番構築とデプロイ」を確認してください。');
    else if (error instanceof SyntaxError) console.error('Access 設定の JSON が正しくありません。');
    else console.error(error.message);
    process.exitCode = 1;
  }
}
