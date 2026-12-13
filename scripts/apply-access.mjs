#!/usr/bin/env node
/**
 * Idempotently provisions and reconciles Cloudflare Access policies for My Library
 * via the official Cloudflare API before deploying Workers.
 *
 * Usage:
 *   CLOUDFLARE_API_TOKEN=... node scripts/apply-access.mjs --config config/access.local.json [--dry-run]
 *
 * Security notes:
 * - Never commit secrets or config/access.local.json.
 * - Run this script and verify Access protection BEFORE deploying production Workers.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_API_BASE = 'https://api.cloudflare.com/client/v4';

const stripHost = (value) => value.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');

export function validateAccessConfig(raw) {
  const required = ['accountId', 'teamDomain', 'ownerEmail', 'adminHost', 'viewerHost'];
  for (const field of required) {
    if (typeof raw[field] !== 'string' || !raw[field].trim() || raw[field].includes('REPLACE_')) {
      throw new Error(`Invalid or placeholder value for "${field}" in Access config`);
    }
  }
  if (raw.adminHost.trim().toLowerCase() === raw.viewerHost.trim().toLowerCase()) {
    throw new Error('adminHost and viewerHost must be distinct hostnames for origin isolation');
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw.ownerEmail.trim())) {
    throw new Error('ownerEmail does not look like a single email address');
  }
  const adminHost = stripHost(raw.adminHost);
  const viewerHost = stripHost(raw.viewerHost);
  let mcpHost = null;
  if (raw.mcpHost !== undefined && raw.mcpHost !== null && String(raw.mcpHost).trim() !== '') {
    if (typeof raw.mcpHost !== 'string' || raw.mcpHost.includes('REPLACE_')) {
      throw new Error('Invalid or placeholder value for "mcpHost" in Access config');
    }
    mcpHost = stripHost(raw.mcpHost);
    if (
      mcpHost.toLowerCase() === adminHost.toLowerCase()
      || mcpHost.toLowerCase() === viewerHost.toLowerCase()
    ) {
      throw new Error('mcpHost must be distinct from adminHost and viewerHost for origin isolation');
    }
  }
  const optionalId = (field) => {
    const value = raw[field];
    if (value === undefined || value === null || String(value).trim() === '') return null;
    if (typeof value !== 'string' || value.includes('REPLACE_')) {
      throw new Error(`Invalid or placeholder value for "${field}" in Access config`);
    }
    return value.trim();
  };
  if (raw.otpIdpId !== undefined && raw.otpIdpId !== null && String(raw.otpIdpId).trim() !== '') {
    throw new Error('"otpIdpId" is no longer supported; replace it with "githubIdpId" for GitHub SSO');
  }
  let mcpOAuthAllowedRedirectUris = null;
  if (raw.mcpOAuthAllowedRedirectUris !== undefined && raw.mcpOAuthAllowedRedirectUris !== null) {
    if (
      !Array.isArray(raw.mcpOAuthAllowedRedirectUris)
      || raw.mcpOAuthAllowedRedirectUris.some((uri) => typeof uri !== 'string' || !uri.trim())
    ) {
      throw new Error('"mcpOAuthAllowedRedirectUris" must be an array of non-empty strings');
    }
    mcpOAuthAllowedRedirectUris = raw.mcpOAuthAllowedRedirectUris.map((uri) => uri.trim());
  }
  const mcpOriginPortalServiceTokenId = optionalId('mcpOriginPortalServiceTokenId');
  const rawAllowDirect = raw.mcpAllowDirectOwnerOAuth;
  if (rawAllowDirect !== undefined && rawAllowDirect !== null && typeof rawAllowDirect !== 'boolean') {
    throw new Error('"mcpAllowDirectOwnerOAuth" must be a JSON boolean (true or false), not a string or number');
  }
  const mcpAllowDirectOwnerOAuth = rawAllowDirect ?? true;
  if (mcpAllowDirectOwnerOAuth === false && !mcpOriginPortalServiceTokenId) {
    throw new Error('"mcpAllowDirectOwnerOAuth: false" requires "mcpOriginPortalServiceTokenId" to be configured');
  }
  return {
    accountId: raw.accountId.trim(),
    teamDomain: stripHost(raw.teamDomain),
    ownerEmail: raw.ownerEmail.trim().toLowerCase(),
    adminHost,
    viewerHost,
    mcpHost,
    githubIdpId: optionalId('githubIdpId'),
    mcpOriginPortalServiceTokenId,
    mcpAllowDirectOwnerOAuth,
    mcpOAuthAllowedRedirectUris,
    sessionDuration: (raw.sessionDuration || '336h').trim(),
  };
}

export function createCloudflareClient({ apiToken, apiBase = DEFAULT_API_BASE, fetchImpl = fetch }) {
  return async function cfRequest(method, apiPath, body) {
    const response = await fetchImpl(`${apiBase}${apiPath}`, {
      method,
      headers: {
        authorization: `Bearer ${apiToken}`,
        'content-type': 'application/json',
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok || payload.success === false) {
      const details = Array.isArray(payload.errors)
        ? payload.errors.map((e) => `${e.code ?? ''}:${e.message ?? ''}`).join(', ')
        : response.statusText;
      throw new Error(`Cloudflare API ${method} ${apiPath} failed (${response.status}): ${details}`);
    }
    return payload.result;
  };
}

/**
 * Managed OAuth settings for the MCP app. Dynamic client registration is enabled explicitly so
 * AI clients can connect without a pre-registered client ID. The grant session (refresh token
 * lifetime) follows the Access session duration so clients re-authenticate only when it expires;
 * Access re-evaluates the owner policy on every refresh. Settings already present on the app
 * (e.g. redirect URIs added in the dashboard, access token lifetime) are kept unless the config
 * overrides them.
 */
export function buildMcpOAuthConfiguration(config, existing) {
  const current = existing && typeof existing === 'object' ? existing : {};
  const currentDcr = current.dynamic_client_registration && typeof current.dynamic_client_registration === 'object'
    ? current.dynamic_client_registration
    : {};
  const currentGrant = current.grant && typeof current.grant === 'object' ? current.grant : {};
  return {
    ...current,
    enabled: true,
    dynamic_client_registration: {
      allow_any_on_localhost: true,
      allow_any_on_loopback: true,
      ...currentDcr,
      ...(config.mcpOAuthAllowedRedirectUris ? { allowed_uris: config.mcpOAuthAllowedRedirectUris } : {}),
      enabled: true,
    },
    grant: {
      ...currentGrant,
      session_duration: config.sessionDuration,
    },
  };
}

export function buildOwnerGitHubPolicy(ownerEmail, githubIdpId, precedence = 1) {
  return {
    name: 'Allow Owner Email GitHub Only',
    decision: 'allow',
    precedence,
    include: [{ email: { email: ownerEmail } }],
    exclude: [],
    require: [{ login_method: { id: githubIdpId } }],
  };
}

export function buildServiceAuthPolicy(name, serviceTokenIds, precedence = 2) {
  const uniqueIds = [...new Set(serviceTokenIds.filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim()))];
  if (uniqueIds.length === 0) {
    throw new Error(`Service Auth policy "${name}" requires at least one service token ID`);
  }
  return {
    name,
    decision: 'non_identity',
    precedence,
    include: uniqueIds.map((tokenId) => ({ service_token: { token_id: tokenId } })),
    exclude: [],
    require: [],
  };
}

export function buildDesiredApplications(config, { githubIdpId, existingMcpOAuthConfiguration }) {
  // Every app admits only the owner's email authenticated through the GitHub identity provider.
  const ownerApplication = (role, name, domain, extraApp = {}, policies = [buildOwnerGitHubPolicy(config.ownerEmail, githubIdpId, 1)]) => ({
    role,
    app: {
      name,
      domain,
      type: 'self_hosted',
      session_duration: config.sessionDuration,
      allowed_idps: [githubIdpId],
      auto_redirect_to_identity: true,
      app_launcher_visible: false,
      http_only_cookie_attribute: true,
      same_site_cookie_attribute: 'lax',
      enable_binding_cookie: false,
      ...extraApp,
    },
    policies,
  });

  const buildMcpSpec = () => {
    const allowDirectOAuth = config.mcpAllowDirectOwnerOAuth !== false;
    const originTokenId = config.mcpOriginPortalServiceTokenId;
    const mcpPolicies = [];
    if (allowDirectOAuth) {
      mcpPolicies.push(buildOwnerGitHubPolicy(config.ownerEmail, githubIdpId, 1));
    }
    if (originTokenId) {
      mcpPolicies.push(
        buildServiceAuthPolicy(
          'Allow MCP Portal Origin Service Token',
          [originTokenId],
          allowDirectOAuth ? 2 : 1,
        ),
      );
    }

    const oauthConfig = allowDirectOAuth
      ? buildMcpOAuthConfiguration(config, existingMcpOAuthConfiguration)
      : {
          ...(existingMcpOAuthConfiguration && typeof existingMcpOAuthConfiguration === 'object'
            ? existingMcpOAuthConfiguration
            : {}),
          enabled: false,
        };

    return ownerApplication(
      'mcpOwner',
      'My Library MCP (Owner Managed OAuth)',
      config.mcpHost,
      { oauth_configuration: oauthConfig },
      mcpPolicies,
    );
  };

  return [
    ownerApplication('adminOwner', 'My Library Admin (Owner)', config.adminHost, { app_launcher_visible: true }),
    ownerApplication('viewerOwner', 'My Library Viewer (Owner)', config.viewerHost),
    ...(config.mcpHost ? [buildMcpSpec()] : []),
  ];
}

async function listIdentityProviders(cf, apiPath) {
  try {
    const items = (await cf('GET', apiPath)) ?? [];
    return { listed: true, items };
  } catch {
    // Least-privilege tokens may not be allowed to list identity providers.
    return { listed: false, items: [] };
  }
}

export async function resolveGitHubIdp(cf, base, configuredGithubIdpId, actions) {
  const idpLookup = await listIdentityProviders(cf, `${base}/identity_providers`);
  const idps = idpLookup.items;
  if (configuredGithubIdpId) {
    const listed = idps.find((idp) => idp.id === configuredGithubIdpId);
    if (idpLookup.listed && (!listed || listed.type !== 'github')) {
      throw new Error(`"githubIdpId" (${configuredGithubIdpId}) is not a GitHub identity provider in this account`);
    }
    const githubIdp = listed ?? { id: configuredGithubIdpId, name: 'GitHub (configured githubIdpId)' };
    actions.push({
      resource: 'identity_provider',
      action: listed ? 'keep' : 'keep_configured_unverified',
      id: githubIdp.id,
      name: githubIdp.name,
    });
    return githubIdp;
  }
  const githubIdps = idps.filter((idp) => idp.type === 'github');
  if (githubIdps.length === 1) {
    const githubIdp = githubIdps[0];
    actions.push({ resource: 'identity_provider', action: 'keep', id: githubIdp.id, name: githubIdp.name });
    return githubIdp;
  }
  if (githubIdps.length > 1) {
    throw new Error(
      'Multiple GitHub identity providers found in this Cloudflare account. '
        + 'Set "githubIdpId" in the Access config to select one explicitly.',
    );
  }
  if (!idpLookup.listed) {
    throw new Error(
      'Cannot verify the GitHub identity provider: the API token cannot list identity providers. '
        + 'Set "githubIdpId" in the Access config or use a token with "Access: Organizations, Identity Providers, and Groups Read".',
    );
  }
  throw new Error(
    'No GitHub identity provider found in this Cloudflare account. '
      + 'Add and test GitHub under Zero Trust -> Integrations -> Identity providers before running apply-access.mjs.',
  );
}

/**
 * Reconciles an Access application's policies so the resulting policy set matches `desiredPolicies`
 * exactly without violating Cloudflare's per-app unique precedence constraint (error 12130).
 */
export async function reconcileAppPolicies(cf, base, appId, desiredPolicies, role, actions, { dryRun = false } = {}) {
  if (dryRun) {
    for (const policy of desiredPolicies) {
      actions.push({ resource: 'policy', action: 'reconcile', role, name: policy.name, precedence: policy.precedence });
    }
    return;
  }

  const appPolBase = `${base}/apps/${encodeURIComponent(appId)}/policies`;
  const existingPolicies = (await cf('GET', appPolBase)) ?? [];
  const claimedIds = new Set();
  const assignments = [];

  // Match desired policies to existing ones by name first, then by precedence.
  for (const desired of desiredPolicies) {
    const byName = existingPolicies.find((p) => !claimedIds.has(p.id) && p.name === desired.name);
    if (byName) {
      claimedIds.add(byName.id);
      assignments.push({ desired, existing: byName });
    } else {
      assignments.push({ desired, existing: null });
    }
  }
  for (const item of assignments) {
    if (item.existing) continue;
    const byPrec = existingPolicies.find((p) => !claimedIds.has(p.id) && p.precedence === item.desired.precedence);
    if (byPrec) {
      claimedIds.add(byPrec.id);
      item.existing = byPrec;
    }
  }

  // Delete extras first only when at least one matched policy remains; otherwise create first to avoid zero-policy gap.
  const extras = existingPolicies.filter((p) => !claimedIds.has(p.id));
  const hasMatched = assignments.some((a) => a.existing !== null);
  const occupiedByExtras = new Set(extras.map((p) => p.precedence));

  if (hasMatched) {
    for (const extra of extras) {
      actions.push({ resource: 'policy', action: 'delete_extra', role, id: extra.id, name: extra.name });
      await cf('DELETE', `${appPolBase}/${encodeURIComponent(extra.id)}`);
      occupiedByExtras.delete(extra.precedence);
    }
  }

  // Park every matched policy whose precedence must change at a free high precedence first. Otherwise
  // a swap between matched policies, or a new policy created at a precedence a matched policy still
  // holds (e.g. re-enabling direct OAuth after the cutover), collides with error 12130.
  const tempBase = Math.max(
    100,
    ...existingPolicies.map((p) => Number(p.precedence) || 0),
    ...desiredPolicies.map((p) => Number(p.precedence) || 0),
  ) + 10;
  let tempOffset = 0;
  for (const item of assignments) {
    if (!item.existing || item.existing.precedence === item.desired.precedence) continue;
    const tempPrec = tempBase + tempOffset;
    tempOffset += 1;
    await cf('PUT', `${appPolBase}/${encodeURIComponent(item.existing.id)}`, {
      ...item.desired,
      precedence: tempPrec,
    });
    item.existing = { ...item.existing, precedence: tempPrec };
  }

  // Update matched policies and create new ones.
  for (const item of assignments) {
    if (item.existing) {
      actions.push({ resource: 'policy', action: 'update', role, id: item.existing.id, name: item.desired.name });
      await cf('PUT', `${appPolBase}/${encodeURIComponent(item.existing.id)}`, item.desired);
    } else {
      // If an extra still occupies our target precedence (zero-match transition), delete that blocking extra first.
      if (occupiedByExtras.has(item.desired.precedence)) {
        const blocker = extras.find((p) => p.precedence === item.desired.precedence);
        if (blocker) {
          actions.push({ resource: 'policy', action: 'delete_extra', role, id: blocker.id, name: blocker.name });
          await cf('DELETE', `${appPolBase}/${encodeURIComponent(blocker.id)}`);
          occupiedByExtras.delete(blocker.precedence);
          extras.splice(extras.indexOf(blocker), 1);
        }
      }
      actions.push({ resource: 'policy', action: 'create', role, name: item.desired.name });
      await cf('POST', appPolBase, item.desired);
    }
  }

  // Delete any remaining extras after new policies are in place.
  if (!hasMatched) {
    for (const extra of extras) {
      actions.push({ resource: 'policy', action: 'delete_extra', role, id: extra.id, name: extra.name });
      await cf('DELETE', `${appPolBase}/${encodeURIComponent(extra.id)}`);
    }
  }
}

export async function reconcileAccess(
  rawConfig,
  { apiToken, apiBase = DEFAULT_API_BASE, dryRun = false, fetchImpl = fetch },
) {
  const config = validateAccessConfig(rawConfig);
  const cf = createCloudflareClient({ apiToken, apiBase, fetchImpl });
  const base = `/accounts/${encodeURIComponent(config.accountId)}/access`;
  const actions = [];

  // 0. Load existing Access applications up front (needed to detect existing deployments and to keep
  //    the MCP app's current OAuth settings).
  const existingApps = (await cf('GET', `${base}/apps`)) ?? [];

  // 1. Resolve the GitHub identity provider.
  const githubIdp = await resolveGitHubIdp(cf, base, config.githubIdpId, actions);

  // 2. Reconcile the Access applications and their strict policies.
  const desired = buildDesiredApplications(config, {
    githubIdpId: githubIdp.id,
    existingMcpOAuthConfiguration: existingApps.find((a) => a.domain === config.mcpHost)?.oauth_configuration,
  });

  const resolvedApps = {};

  for (const spec of desired) {
    const match = existingApps.find((a) => a.domain === spec.app.domain);
    let appResult;
    if (!match) {
      actions.push({ resource: 'app', action: 'create', role: spec.role, domain: spec.app.domain });
      appResult = dryRun
        ? { id: `dry-run-app-${spec.role}`, aud: `dry-run-aud-${spec.role}`, domain: spec.app.domain }
        : await cf('POST', `${base}/apps`, spec.app);
    } else {
      actions.push({ resource: 'app', action: 'update', role: spec.role, id: match.id, domain: spec.app.domain });
      appResult = dryRun
        ? match
        : await cf('PUT', `${base}/apps/${encodeURIComponent(match.id)}`, spec.app);
    }

    await reconcileAppPolicies(cf, base, appResult.id, spec.policies, spec.role, actions, { dryRun });

    resolvedApps[spec.role] = {
      id: appResult.id,
      aud: appResult.aud,
      domain: appResult.domain,
    };
  }

  return {
    dryRun,
    actions,
    summary: {
      teamDomain: config.teamDomain,
      ownerEmail: config.ownerEmail,
      githubIdpId: githubIdp.id,
      adminOwnerAud: resolvedApps.adminOwner.aud,
      viewerOwnerAud: resolvedApps.viewerOwner.aud,
      ...(resolvedApps.mcpOwner ? { mcpOwnerAud: resolvedApps.mcpOwner.aud } : {}),
    },
  };
}

function parseArgs(argv) {
  const out = { config: process.env.MY_LIBRARY_ACCESS_CONFIG || 'config/access.local.json', dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--config' && argv[i + 1]) {
      out.config = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--dry-run') {
      out.dryRun = true;
    }
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const apiToken = process.env.CLOUDFLARE_API_TOKEN?.trim();
  if (!apiToken) {
    console.error('CLOUDFLARE_API_TOKEN environment variable is required.');
    process.exit(2);
  }
  const configPath = path.resolve(process.cwd(), args.config);
  const rawConfig = JSON.parse(readFileSync(configPath, 'utf8'));
  const result = await reconcileAccess(rawConfig, {
    apiToken,
    dryRun: args.dryRun,
  });

  console.log(JSON.stringify({ dryRun: result.dryRun, actions: result.actions, summary: result.summary }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
