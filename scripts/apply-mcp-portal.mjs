#!/usr/bin/env node
/**
 * Idempotently provisions and reconciles Cloudflare MCP Server Portal infrastructure:
 * 1. Proxied DNS CNAME (<portal.hostname> -> gateway.agents.cloudflare.com)
 * 2. Access Service Tokens (local agent tokens + optional per-server origin tokens)
 * 3. Upstream MCP Servers in AI Controls (/access/ai-controls/mcp/servers) + their Access apps & policies
 * 4. MCP Server Portal (/access/ai-controls/mcp/portals) + its Managed OAuth & Service Auth Access app
 * 5. Upstream capability sync
 *
 * Security notes:
 * - Never commit secrets, config/mcp-portal.local.json, or *.secret.json files.
 * - Newly created Service Token secrets are NEVER printed to stdout. Creating a token requires
 *   --created-tokens-out: each secret is written to that 0600 file right after creation (before any
 *   later step can fail), so transfer them to 1Password and delete the file immediately.
 */
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseStrictArgs } from './cli-args.mjs';
import {
  buildMcpOAuthConfiguration,
  buildOwnerGitHubPolicy,
  buildServiceAuthPolicy,
  createCloudflareClient,
  reconcileAppPolicies,
  resolveGitHubIdp,
} from './apply-access.mjs';

const DEFAULT_API_BASE = 'https://api.cloudflare.com/client/v4';
const MCP_PORTAL_CNAME_TARGET = 'gateway.agents.cloudflare.com';
const VALID_AUTH_TYPES = new Set(['bearer', 'oauth', 'unauthenticated']);
const VALID_CODE_MODES = new Set(['off', 'opt_in', 'default_on', 'enforced']);
const SERVER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/i;
const USAGE = `使い方: node scripts/apply-mcp-portal.mjs [オプション]
  --config <path>              Portal の設定ファイル（既定は config/mcp-portal.local.json）
  --dry-run                    変更予定の表示だけを行い、Cloudflare には書き込まない
  --tokens-and-dns-only        DNS と Service Token だけを設定する
  --skip-sync                  上流サーバーのツール情報を同期しない
  --created-tokens-out <path>  新しい Service Token の Secret を保存するファイル（発行時は必須、上書き不可）
環境変数 CLOUDFLARE_API_TOKEN が必要です。npm から実行するときは npm run portal:apply -- --dry-run のように -- を挟みます。`;

const stripHost = (value) => value.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase();

function requireNonPlaceholderString(value, field) {
  if (typeof value !== 'string' || !value.trim() || value.includes('REPLACE_')) {
    throw new Error(`Invalid or placeholder value for "${field}" in MCP Portal config`);
  }
  return value.trim();
}

function optionalString(value, field) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  if (typeof value !== 'string' || value.includes('REPLACE_')) {
    throw new Error(`Invalid or placeholder value for "${field}" in MCP Portal config`);
  }
  return value.trim();
}

function optionalArray(value, field) {
  if (value == null) return undefined;
  if (!Array.isArray(value)) throw new Error(`${field} には配列を指定してください。`);
  return value;
}

function booleanOption(value, field) {
  if (value == null) return false;
  if (typeof value !== 'boolean') throw new Error(`${field} には true または false を指定してください。`);
  return value;
}

function normalizeTags(raw, field) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`"${field}" must be a key-value object`);
  }
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== 'string' || !k.trim() || !v.trim()) {
      throw new Error(`"${field}" entries must be non-empty string key-value pairs`);
    }
    out[k.trim()] = v.trim();
  }
  return out;
}

export function validateMcpPortalConfig(raw) {
  const accountId = requireNonPlaceholderString(raw?.accountId, 'accountId');
  const teamDomain = stripHost(requireNonPlaceholderString(raw?.teamDomain, 'teamDomain'));
  const ownerEmail = requireNonPlaceholderString(raw?.ownerEmail, 'ownerEmail').toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(ownerEmail)) {
    throw new Error(`ownerEmail does not look like a single email address: ${raw.ownerEmail}`);
  }
  const zoneName = stripHost(requireNonPlaceholderString(raw?.zoneName, 'zoneName'));

  if (!raw?.portal || typeof raw.portal !== 'object') {
    throw new Error('"portal" object is required in MCP Portal config');
  }
  const portalId = requireNonPlaceholderString(raw.portal.id, 'portal.id');
  if (!SERVER_ID_PATTERN.test(portalId)) {
    throw new Error(`"portal.id" must match ${SERVER_ID_PATTERN} (letters, digits, hyphens, max 32 chars)`);
  }
  const portalName = requireNonPlaceholderString(raw.portal.name, 'portal.name');
  const portalHostname = stripHost(requireNonPlaceholderString(raw.portal.hostname, 'portal.hostname'));
  if (portalHostname !== zoneName && !portalHostname.endsWith(`.${zoneName}`)) {
    throw new Error(`"portal.hostname" (${portalHostname}) must belong to zone "${zoneName}"`);
  }
  const codeMode = (raw.portal.codeMode ?? 'opt_in').trim();
  if (!VALID_CODE_MODES.has(codeMode)) {
    throw new Error(`Invalid "portal.codeMode": ${codeMode}`);
  }

  let portalOAuthAllowedRedirectUris = null;
  if (raw.portalOAuthAllowedRedirectUris !== undefined && raw.portalOAuthAllowedRedirectUris !== null) {
    if (
      !Array.isArray(raw.portalOAuthAllowedRedirectUris)
      || raw.portalOAuthAllowedRedirectUris.some((u) => typeof u !== 'string' || !u.trim())
    ) {
      throw new Error('"portalOAuthAllowedRedirectUris" must be an array of non-empty strings');
    }
    portalOAuthAllowedRedirectUris = raw.portalOAuthAllowedRedirectUris.map((u) => u.trim());
  }

  const localAgentServiceTokens = [];
  const localTokenNames = new Set();
  for (const item of optionalArray(raw.localAgentServiceTokens, 'localAgentServiceTokens') ?? []) {
    const name = requireNonPlaceholderString(item?.name, 'localAgentServiceTokens[].name');
    if (localTokenNames.has(name)) {
      throw new Error(`Duplicate localAgentServiceTokens name: ${name}`);
    }
    localTokenNames.add(name);
    localAgentServiceTokens.push({
      name,
      duration: optionalString(item?.duration, `localAgentServiceTokens[${name}].duration`) ?? '8760h',
      tags: normalizeTags(item?.tags, `localAgentServiceTokens[${name}].tags`),
    });
  }

  if (!Array.isArray(raw.servers) || raw.servers.length === 0) {
    throw new Error('"servers" must be a non-empty array');
  }
  const serverIds = new Set();
  const servers = raw.servers.map((srv, idx) => {
    const id = requireNonPlaceholderString(srv?.id, `servers[${idx}].id`);
    if (!SERVER_ID_PATTERN.test(id)) {
      throw new Error(`"servers[${idx}].id" (${id}) must use only letters, digits, and hyphens (no underscores)`);
    }
    if (serverIds.has(id)) {
      throw new Error(`Duplicate server id: ${id}`);
    }
    serverIds.add(id);

    const name = requireNonPlaceholderString(srv?.name, `servers[${id}].name`);
    const hostname = requireNonPlaceholderString(srv?.hostname, `servers[${id}].hostname`);
    let parsedUrl;
    try {
      parsedUrl = new URL(hostname);
    } catch {
      throw new Error(`"servers[${id}].hostname" must be a valid URL`);
    }
    if (parsedUrl.protocol !== 'https:') {
      throw new Error(`"servers[${id}].hostname" must use https://`);
    }

    const authType = requireNonPlaceholderString(srv?.authType, `servers[${id}].authType`);
    if (!VALID_AUTH_TYPES.has(authType)) {
      throw new Error(`Invalid authType "${authType}" for server "${id}"`);
    }

    // Omission and null allow every local agent. An empty array allows none.
    const tokenField = `servers[${id}].allowedLocalAgentTokens`;
    const allowedLocalAgentTokens = optionalArray(srv.allowedLocalAgentTokens, tokenField)?.map((token) => {
      const tokenName = requireNonPlaceholderString(token, `${tokenField}[]`);
      if (!localTokenNames.has(tokenName)) {
        throw new Error(`Server "${id}" references unknown localAgentServiceToken "${tokenName}"`);
      }
      return tokenName;
    }) ?? [...localTokenNames];

    const originServiceTokenName = optionalString(srv?.originServiceTokenName, `servers[${id}].originServiceTokenName`);
    // Service Tokens are looked up by name, so a shared name would make one token serve both purposes.
    if (localTokenNames.has(originServiceTokenName)) {
      throw new Error(`servers[${id}].originServiceTokenName には localAgentServiceTokens と異なる名前を指定してください。`);
    }

    return {
      id,
      name,
      hostname,
      description: optionalString(srv?.description, `servers[${id}].description`) ?? undefined,
      authType,
      originServiceTokenName,
      originServiceTokenDuration:
        optionalString(srv?.originServiceTokenDuration, `servers[${id}].originServiceTokenDuration`) ?? '8760h',
      originServiceTokenTags: normalizeTags(srv?.originServiceTokenTags, `servers[${id}].originServiceTokenTags`),
      originServiceTokenIdEnv: optionalString(srv?.originServiceTokenIdEnv, `servers[${id}].originServiceTokenIdEnv`),
      originServiceTokenSecretEnv: optionalString(
        srv?.originServiceTokenSecretEnv,
        `servers[${id}].originServiceTokenSecretEnv`,
      ),
      portalTokenHeader: optionalString(srv?.portalTokenHeader, `servers[${id}].portalTokenHeader`) ?? 'X-MCP-Portal-Token',
      portalTokenEnv: optionalString(srv?.portalTokenEnv, `servers[${id}].portalTokenEnv`),
      bearerTokenEnv: optionalString(srv?.bearerTokenEnv, `servers[${id}].bearerTokenEnv`),
      onBehalf: booleanOption(srv.onBehalf, `servers[${id}].onBehalf`),
      defaultDisabled: booleanOption(srv.defaultDisabled, `servers[${id}].defaultDisabled`),
      secureWebGateway: booleanOption(srv.secureWebGateway, `servers[${id}].secureWebGateway`),
      updatedTools: optionalArray(srv.updatedTools, `servers[${id}].updatedTools`),
      updatedPrompts: optionalArray(srv.updatedPrompts, `servers[${id}].updatedPrompts`),
      allowedLocalAgentTokens,
    };
  });

  return {
    accountId,
    teamDomain,
    ownerEmail,
    zoneName,
    portal: {
      id: portalId,
      name: portalName,
      hostname: portalHostname,
      description: optionalString(raw.portal.description, 'portal.description') ?? undefined,
      codeMode,
      secureWebGateway: booleanOption(raw.portal.secureWebGateway, 'portal.secureWebGateway'),
    },
    sessionDuration: (raw.sessionDuration || '336h').trim(),
    githubIdpId: optionalString(raw.githubIdpId, 'githubIdpId'),
    portalOAuthAllowedRedirectUris,
    localAgentServiceTokens,
    servers,
  };
}

function tagsEqual(a = {}, b = {}) {
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k, i) => k === keysB[i] && a[k] === b[k]);
}

async function reconcilePortalDns(cf, zoneName, portalHostname, actions, { dryRun }) {
  const zones = (await cf('GET', `/zones?name=${encodeURIComponent(zoneName)}`)) ?? [];
  const zone = zones.find((z) => String(z.name).toLowerCase() === zoneName.toLowerCase());
  if (!zone) {
    throw new Error(`Cloudflare zone "${zoneName}" not found in this account (ensure zone is active and API token has Zone:Read & DNS:Edit)`);
  }

  const records = (await cf('GET', `/zones/${encodeURIComponent(zone.id)}/dns_records?name=${encodeURIComponent(portalHostname)}`)) ?? [];
  const conflicting = records.find((r) => String(r.type).toUpperCase() !== 'CNAME');
  if (conflicting) {
    throw new Error(
      `Conflicting DNS ${conflicting.type} record already exists for ${portalHostname} (id=${conflicting.id}). Remove it manually before creating the MCP portal CNAME.`,
    );
  }

  const existingCname = records.find((r) => String(r.type).toUpperCase() === 'CNAME');
  const desiredRecord = {
    type: 'CNAME',
    name: portalHostname,
    content: MCP_PORTAL_CNAME_TARGET,
    proxied: true,
    ttl: 1,
    comment: 'Managed by My Library apply-mcp-portal.mjs for Cloudflare MCP Server Portal',
  };

  if (!existingCname) {
    actions.push({ resource: 'dns_record', action: 'create', name: portalHostname, target: MCP_PORTAL_CNAME_TARGET });
    if (!dryRun) {
      await cf('POST', `/zones/${encodeURIComponent(zone.id)}/dns_records`, desiredRecord);
    }
  } else if (
    String(existingCname.content).toLowerCase() !== MCP_PORTAL_CNAME_TARGET
    || existingCname.proxied !== true
  ) {
    actions.push({
      resource: 'dns_record',
      action: 'update',
      id: existingCname.id,
      name: portalHostname,
      target: MCP_PORTAL_CNAME_TARGET,
    });
    if (!dryRun) {
      await cf('PUT', `/zones/${encodeURIComponent(zone.id)}/dns_records/${encodeURIComponent(existingCname.id)}`, desiredRecord);
    }
  } else {
    actions.push({ resource: 'dns_record', action: 'keep', id: existingCname.id, name: portalHostname, target: MCP_PORTAL_CNAME_TARGET });
  }

  return { zoneId: zone.id, zoneName: zone.name };
}

async function ensureServiceToken(cf, base, existingTokens, spec, actions, { dryRun, onServiceTokenCreated }) {
  const match = existingTokens.find((t) => t.name === spec.name);
  if (!match) {
    actions.push({ resource: 'service_token', action: 'create', name: spec.name, duration: spec.duration });
    if (dryRun) {
      return {
        id: `dry-run-st-${spec.name}`,
        name: spec.name,
        client_id: `dry-run-${spec.name}.access`,
        duration: spec.duration,
      };
    }
    // Cloudflare returns client_secret only once, so refuse to create a token whose secret cannot be saved.
    if (!onServiceTokenCreated) {
      throw new Error(
        `Creating Service Token "${spec.name}" requires --created-tokens-out so its client_secret (returned only once) is saved`,
      );
    }
    const body = {
      name: spec.name,
      duration: spec.duration,
      ...(Object.keys(spec.tags ?? {}).length > 0 ? { tags: spec.tags } : {}),
    };
    const created = await cf('POST', `${base}/service_tokens`, body);
    existingTokens.push(created);
    await onServiceTokenCreated({
      name: created.name,
      id: created.id,
      client_id: created.client_id,
      client_secret: created.client_secret,
      expires_at: created.expires_at ?? null,
    });
    return created;
  }

  // Update tags only if explicitly configured and different (does not rotate secret).
  const desiredTags = spec.tags ?? {};
  const currentTags = match.tags ?? {};
  if (Object.keys(desiredTags).length > 0 && !tagsEqual(currentTags, desiredTags)) {
    actions.push({ resource: 'service_token', action: 'update_tags', id: match.id, name: spec.name });
    if (!dryRun) {
      await cf('PUT', `${base}/service_tokens/${encodeURIComponent(match.id)}`, {
        name: match.name,
        duration: spec.duration,
        tags: desiredTags,
      });
    }
  } else {
    actions.push({ resource: 'service_token', action: 'keep', id: match.id, name: spec.name });
  }
  return match;
}

export function buildUpstreamAuthCredentials(server, { originToken, env }) {
  if (server.authType !== 'bearer') return undefined;

  if (server.originServiceTokenName) {
    const clientSecret = originToken?.client_secret
      || (server.originServiceTokenSecretEnv ? env[server.originServiceTokenSecretEnv]?.trim() : '');
    const portalToken = server.portalTokenEnv ? env[server.portalTokenEnv]?.trim() : '';

    // On idempotent re-runs without rotation secrets in env, omit auth_credentials so Cloudflare preserves them.
    if (!clientSecret && !portalToken) {
      return undefined;
    }
    const clientId = originToken?.client_secret
      ? originToken.client_id
      : (server.originServiceTokenIdEnv ? env[server.originServiceTokenIdEnv]?.trim() : '') || originToken?.client_id || '';
    if (!clientId || !clientSecret) {
      throw new Error(
        `Server "${server.id}" needs origin Service Token credentials (${server.originServiceTokenIdEnv ?? 'client_id'} and ${server.originServiceTokenSecretEnv ?? 'client_secret'})`,
      );
    }
    if (server.portalTokenEnv && !portalToken) {
      throw new Error(`Environment variable "${server.portalTokenEnv}" is required to configure upstream auth for server "${server.id}"`);
    }
    const headers = {
      'CF-Access-Client-Id': clientId,
      'CF-Access-Client-Secret': clientSecret,
      ...(portalToken ? { [server.portalTokenHeader]: portalToken } : {}),
    };
    return JSON.stringify({ headers });
  }

  if (server.bearerTokenEnv) {
    const token = env[server.bearerTokenEnv]?.trim();
    return token || undefined;
  }
  return undefined;
}

/** @typedef {{ name: string, id: string, client_id: string, client_secret: string, expires_at: string | null }} CreatedServiceToken */

export async function reconcileMcpPortal(
  rawConfig,
  {
    apiToken,
    apiBase = DEFAULT_API_BASE,
    dryRun = false,
    tokensAndDnsOnly = false,
    skipSync = false,
    env = process.env,
    fetchImpl = fetch,
    onServiceTokenCreated = /** @type {((token: CreatedServiceToken) => void | Promise<void>) | null} */ (null),
  },
) {
  const config = validateMcpPortalConfig(rawConfig);
  const cf = createCloudflareClient({ apiToken, apiBase, fetchImpl });
  const base = `/accounts/${encodeURIComponent(config.accountId)}/access`;
  const mcpBase = `${base}/ai-controls/mcp`;
  const actions = [];

  // 1. Reconcile DNS CNAME (<portal.hostname> -> gateway.agents.cloudflare.com, proxied).
  const dns = await reconcilePortalDns(cf, config.zoneName, config.portal.hostname, actions, { dryRun });

  // 2. Reconcile Service Tokens (local agents + per-server origin tokens).
  const existingTokens = (await cf('GET', `${base}/service_tokens`)) ?? [];
  const resolvedLocalTokens = new Map();
  for (const tokenSpec of config.localAgentServiceTokens) {
    const token = await ensureServiceToken(cf, base, existingTokens, tokenSpec, actions, { dryRun, onServiceTokenCreated });
    resolvedLocalTokens.set(tokenSpec.name, token);
  }
  const resolvedOriginTokens = new Map();
  for (const server of config.servers) {
    if (!server.originServiceTokenName) continue;
    const token = await ensureServiceToken(
      cf,
      base,
      existingTokens,
      {
        name: server.originServiceTokenName,
        duration: server.originServiceTokenDuration,
        tags: server.originServiceTokenTags,
      },
      actions,
      { dryRun, onServiceTokenCreated },
    );
    resolvedOriginTokens.set(server.id, token);
  }

  const tokenSummary = {
    localAgents: [...resolvedLocalTokens.values()].map((t) => ({ name: t.name, id: t.id, clientId: t.client_id })),
    origins: [...resolvedOriginTokens.entries()].map(([serverId, t]) => ({
      serverId,
      name: t.name,
      id: t.id,
      clientId: t.client_id,
    })),
  };

  if (tokensAndDnsOnly) {
    return {
      dryRun,
      tokensAndDnsOnly: true,
      actions,
      summary: {
        zoneId: dns.zoneId,
        portalHostname: config.portal.hostname,
        tokens: tokenSummary,
      },
    };
  }

  // 3. Resolve GitHub Identity Provider.
  const githubIdp = await resolveGitHubIdp(cf, base, config.githubIdpId, actions);

  // 4. Reconcile upstream MCP servers in AI Controls.
  const existingServers = (await cf('GET', `${mcpBase}/servers`)) ?? [];
  for (const server of config.servers) {
    const existing = existingServers.find((s) => s.id === server.id);
    const originToken = resolvedOriginTokens.get(server.id);
    const authCredentials = buildUpstreamAuthCredentials(server, { originToken, env });

    if (!existing) {
      if (server.authType === 'bearer' && !authCredentials && !dryRun) {
        throw new Error(
          `Creating bearer MCP server "${server.id}" requires upstream credentials via env vars (${[server.originServiceTokenSecretEnv, server.portalTokenEnv, server.bearerTokenEnv].filter(Boolean).join(', ')})`,
        );
      }
      actions.push({ resource: 'mcp_server', action: 'create', id: server.id, hostname: server.hostname, authType: server.authType });
      if (!dryRun) {
        await cf('POST', `${mcpBase}/servers`, {
          id: server.id,
          name: server.name,
          hostname: server.hostname,
          auth_type: server.authType,
          ...(server.description ? { description: server.description } : {}),
          ...(authCredentials ? { auth_credentials: authCredentials } : {}),
          secure_web_gateway: server.secureWebGateway,
        });
      }
    } else {
      // The update API does not change hostname / auth_type, so never report a change it would ignore.
      for (const [field, desiredValue] of [['hostname', server.hostname], ['auth_type', server.authType]]) {
        if (typeof existing[field] === 'string' && existing[field] !== desiredValue) {
          throw new Error(
            `Server "${server.id}" ${field} differs from Cloudflare (${existing[field]} -> ${desiredValue}); `
              + 'it cannot be changed by update. Delete and recreate the MCP server (or use a new id) to change it.',
          );
        }
      }
      actions.push({
        resource: 'mcp_server',
        action: authCredentials ? 'update_with_credentials' : 'update',
        id: server.id,
        hostname: server.hostname,
      });
      if (!dryRun) {
        await cf('PUT', `${mcpBase}/servers/${encodeURIComponent(server.id)}`, {
          name: server.name,
          ...(server.description ? { description: server.description } : {}),
          ...(authCredentials ? { auth_credentials: authCredentials } : {}),
          secure_web_gateway: server.secureWebGateway,
        });
      }
    }
  }

  // 5. Reconcile MCP Server Portal.
  const existingPortals = (await cf('GET', `${mcpBase}/portals`)) ?? [];
  const existingPortal = existingPortals.find((p) => p.id === config.portal.id || p.hostname === config.portal.hostname);
  const portalServersPayload = config.servers.map((s) => ({
    server_id: s.id,
    on_behalf: s.onBehalf,
    default_disabled: s.defaultDisabled,
    ...(s.updatedTools ? { updated_tools: s.updatedTools } : {}),
    ...(s.updatedPrompts ? { updated_prompts: s.updatedPrompts } : {}),
  }));
  const portalBody = {
    id: config.portal.id,
    name: config.portal.name,
    hostname: config.portal.hostname,
    ...(config.portal.description ? { description: config.portal.description } : {}),
    code_mode: config.portal.codeMode,
    secure_web_gateway: config.portal.secureWebGateway,
    servers: portalServersPayload,
  };

  if (!existingPortal) {
    actions.push({ resource: 'mcp_portal', action: 'create', id: config.portal.id, hostname: config.portal.hostname });
    if (!dryRun) {
      await cf('POST', `${mcpBase}/portals`, portalBody);
    }
  } else {
    actions.push({ resource: 'mcp_portal', action: 'update', id: existingPortal.id, hostname: config.portal.hostname });
    if (!dryRun) {
      const { id: _ignoreId, ...updateBody } = portalBody;
      await cf('PUT', `${mcpBase}/portals/${encodeURIComponent(existingPortal.id)}`, updateBody);
    }
  }

  // 6. Reconcile Access Applications & Policies for each MCP server (type="mcp") and the Portal (type="mcp_portal").
  const existingApps = (await cf('GET', `${base}/apps`)) ?? [];

  const resolvedServerApps = {};
  for (const server of config.servers) {
    const match = existingApps.find(
      (a) =>
        a.type === 'mcp'
        && Array.isArray(a.destinations)
        && a.destinations.some((d) => d.type === 'via_mcp_server_portal' && d.mcp_server_id === server.id),
    );
    const appPayload = {
      name: `${server.name} (MCP Server)`,
      type: 'mcp',
      session_duration: config.sessionDuration,
      allowed_idps: [githubIdp.id],
      auto_redirect_to_identity: true,
      destinations: [{ type: 'via_mcp_server_portal', mcp_server_id: server.id }],
    };
    let appResult;
    if (!match) {
      actions.push({ resource: 'mcp_server_app', action: 'create', serverId: server.id });
      appResult = dryRun
        ? { id: `dry-run-mcp-app-${server.id}`, aud: `dry-run-mcp-aud-${server.id}` }
        : await cf('POST', `${base}/apps`, appPayload);
    } else {
      actions.push({ resource: 'mcp_server_app', action: 'update', serverId: server.id, id: match.id });
      appResult = dryRun ? match : await cf('PUT', `${base}/apps/${encodeURIComponent(match.id)}`, appPayload);
    }

    const allowedTokenIds = server.allowedLocalAgentTokens
      .map((name) => resolvedLocalTokens.get(name)?.id)
      .filter(Boolean);
    const serverPolicies = [
      buildOwnerGitHubPolicy(config.ownerEmail, githubIdp.id, 1),
      ...(allowedTokenIds.length > 0
        ? [buildServiceAuthPolicy('Allow Authorized Local Agent Service Tokens', allowedTokenIds, 2)]
        : []),
    ];
    await reconcileAppPolicies(cf, base, appResult.id, serverPolicies, `mcpServer:${server.id}`, actions, { dryRun });
    resolvedServerApps[server.id] = { id: appResult.id, aud: appResult.aud };
  }

  // Portal Access App (type="mcp_portal") with Managed OAuth + GitHub SSO + Service Auth.
  const portalAppMatch = existingApps.find(
    (a) =>
      a.type === 'mcp_portal'
      && (a.domain === config.portal.hostname
        || (Array.isArray(a.destinations) && a.destinations.some((d) => d.uri === config.portal.hostname))),
  );
  const portalOAuth = buildMcpOAuthConfiguration(
    {
      sessionDuration: config.sessionDuration,
      mcpOAuthAllowedRedirectUris: config.portalOAuthAllowedRedirectUris,
    },
    portalAppMatch?.oauth_configuration,
  );
  const portalAppPayload = {
    name: config.portal.name,
    type: 'mcp_portal',
    domain: config.portal.hostname,
    session_duration: config.sessionDuration,
    allowed_idps: [githubIdp.id],
    auto_redirect_to_identity: true,
    destinations: [{ type: 'public', uri: config.portal.hostname }],
    oauth_configuration: portalOAuth,
  };
  let portalAppResult;
  if (!portalAppMatch) {
    actions.push({ resource: 'mcp_portal_app', action: 'create', hostname: config.portal.hostname });
    portalAppResult = dryRun
      ? { id: 'dry-run-portal-app', aud: 'dry-run-portal-aud', domain: config.portal.hostname }
      : await cf('POST', `${base}/apps`, portalAppPayload);
  } else {
    actions.push({ resource: 'mcp_portal_app', action: 'update', id: portalAppMatch.id, hostname: config.portal.hostname });
    portalAppResult = dryRun
      ? portalAppMatch
      : await cf('PUT', `${base}/apps/${encodeURIComponent(portalAppMatch.id)}`, portalAppPayload);
  }

  const allLocalTokenIds = [...resolvedLocalTokens.values()].map((t) => t.id).filter(Boolean);
  const portalPolicies = [
    buildOwnerGitHubPolicy(config.ownerEmail, githubIdp.id, 1),
    ...(allLocalTokenIds.length > 0
      ? [buildServiceAuthPolicy('Allow Authorized Local Agent Service Tokens', allLocalTokenIds, 2)]
      : []),
  ];
  await reconcileAppPolicies(cf, base, portalAppResult.id, portalPolicies, 'mcpPortal', actions, { dryRun });

  // 7. Trigger capability sync for each server so status becomes Ready immediately.
  /** @type {Record<string, { status: string, toolCount?: number, errorDetails?: unknown }>} */
  const syncResults = {};
  if (!dryRun && !skipSync) {
    for (const server of config.servers) {
      actions.push({ resource: 'mcp_server_sync', action: 'sync', id: server.id });
      const syncRes = await cf('POST', `${mcpBase}/servers/${encodeURIComponent(server.id)}/sync`);
      syncResults[server.id] = {
        status: syncRes?.status ?? 'unknown',
        toolCount: Array.isArray(syncRes?.tools) ? syncRes.tools.length : undefined,
        errorDetails: syncRes?.error_details ?? undefined,
      };
    }
  }

  return {
    dryRun,
    actions,
    summary: {
      zoneId: dns.zoneId,
      portalId: config.portal.id,
      portalHostname: config.portal.hostname,
      portalEndpoint: `https://${config.portal.hostname}/mcp`,
      portalAppAud: portalAppResult.aud,
      githubIdpId: githubIdp.id,
      tokens: tokenSummary,
      serverApps: resolvedServerApps,
      ...(Object.keys(syncResults).length > 0 ? { sync: syncResults } : {}),
    },
  };
}

export function parseCliArgs(argv = process.argv.slice(2), env = process.env) {
  return parseStrictArgs(argv, {
    config: { type: 'string', default: 'config/mcp-portal.local.json' },
    'dry-run': { type: 'boolean', default: false },
    'tokens-and-dns-only': { type: 'boolean', default: false },
    'skip-sync': { type: 'boolean', default: false },
    'created-tokens-out': { type: 'string' },
  }, USAGE, env);
}

async function main() {
  const args = parseCliArgs();
  if (args.help) return console.log(USAGE);
  const apiToken = process.env.CLOUDFLARE_API_TOKEN?.trim();
  if (!apiToken) {
    console.error('CLOUDFLARE_API_TOKEN environment variable is required.');
    process.exit(2);
  }
  const configPath = path.resolve(process.cwd(), args.config);
  const rawConfig = JSON.parse(readFileSync(configPath, 'utf8'));

  let onServiceTokenCreated = null;
  if (args['created-tokens-out'] && !args['dry-run']) {
    const outPath = path.resolve(process.cwd(), args['created-tokens-out']);
    // Refuse to overwrite a file that may still hold secrets from a previous run.
    if (existsSync(outPath)) {
      throw new Error(`${outPath} already exists. Move its secrets to 1Password and delete it before re-running.`);
    }
    const createdSecrets = [];
    onServiceTokenCreated = (secret) => {
      createdSecrets.push(secret);
      writeFileSync(
        outPath,
        `${JSON.stringify({ created_at: new Date().toISOString(), tokens: createdSecrets }, null, 2)}\n`,
        { mode: 0o600 },
      );
      chmodSync(outPath, 0o600);
      console.error(
        `Saved Service Token "${secret.name}" secret to ${outPath} (mode 0600). Store it in 1Password and delete this file promptly.`,
      );
    };
  }

  const result = await reconcileMcpPortal(rawConfig, {
    apiToken,
    dryRun: args['dry-run'],
    tokensAndDnsOnly: args['tokens-and-dns-only'],
    skipSync: args['skip-sync'],
    onServiceTokenCreated,
  });

  // Never print Service Token secrets to stdout.
  console.log(JSON.stringify({ dryRun: result.dryRun, actions: result.actions, summary: result.summary }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
