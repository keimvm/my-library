#!/usr/bin/env node
/**
 * Verifies production privacy and access controls for My Library:
 * 1. Unauthenticated requests to admin console, owner API, and viewer direct URL are blocked
 *    (redirected to Cloudflare Access login or denied 401/403).
 * 2. Optional (--check-r2): confirms the R2 bucket has neither public r2.dev access nor any custom
 *    domain attached, via Cloudflare API.
 *
 * Usage:
 *   node scripts/check-production.mjs \
 *     --admin https://library.example.com \
 *     --viewer https://my-library-view.<subd>.workers.dev \
 *     [--sample-doc-id <id>] [--check-r2 --account-id <id> --bucket my-library-documents]
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) {
      opts[key] = true;
    } else {
      opts[key] = next;
      i += 1;
    }
  }
  return opts;
}

export function isBlockedByAccessOrAuth(response) {
  if (response.status === 401 || response.status === 403) return true;
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get('location') ?? '';
    const loginUrl = URL.parse(location);
    return loginUrl?.protocol === 'https:' && loginUrl.hostname.endsWith('.cloudflareaccess.com');
  }
  return false;
}

async function runCheck(name, fn) {
  try {
    const detail = await fn();
    console.log(`PASS  ${name}${detail ? ` (${detail})` : ''}`);
    return true;
  } catch (error) {
    console.error(`FAIL  ${name}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const admin = String(opts.admin ?? process.env.MY_LIBRARY_API_URL ?? '').replace(/\/+$/, '');
  const viewer = String(opts.viewer ?? process.env.MY_LIBRARY_VIEWER_URL ?? '').replace(/\/+$/, '');
  const mcp = String(opts.mcp ?? process.env.MY_LIBRARY_MCP_URL ?? '').replace(/\/+$/, '');
  const portal = String(opts.portal ?? process.env.MY_LIBRARY_PORTAL_URL ?? '').replace(/\/+$/, '');
  const skipMcpOAuthDiscovery = Boolean(opts['skip-mcp-oauth-discovery']);
  const docId = String(opts['sample-doc-id'] ?? 'nonexistent123456');

  if (!admin || !viewer) {
    console.error(
      'Usage: check-production.mjs --admin <url> --viewer <url> [--mcp <url>] [--portal <url>] [--skip-mcp-oauth-discovery] [--sample-doc-id <id>]',
    );
    process.exit(2);
  }

  const results = [];

  const docPath = `/d/${encodeURIComponent(docId)}`;
  const unauthenticatedChecks = [
    ['Unauthenticated GET admin console blocked', `${admin}/`],
    ['Unauthenticated GET /api/owner/documents blocked', `${admin}/api/owner/documents`, {
      headers: { 'x-my-library-client': 'console' },
    }],
    ['Unauthenticated GET admin PWA document route blocked', `${admin}${docPath}`],
    ['Unauthenticated POST admin PWA mark-read route blocked', `${admin}${docPath}/read`, { method: 'POST' }],
    ['Unauthenticated GET viewer direct URL blocked', `${viewer}${docPath}`],
  ];
  for (const [name, url, init = {}] of unauthenticatedChecks) {
    results.push(await runCheck(name, async () => {
      const res = await fetch(url, { ...init, redirect: 'manual' });
      if (!isBlockedByAccessOrAuth(res)) throw new Error(`unexpected status ${res.status}`);
      return `status=${res.status}`;
    }));
  }

  const mcpEndpoint = mcp ? (mcp.endsWith('/mcp') ? mcp : `${mcp}/mcp`) : '';
  const portalEndpoint = portal ? (portal.endsWith('/mcp') ? portal : `${portal}/mcp`) : '';

  async function verifyMcpEndpoint(label, endpoint, { checkOAuthDiscovery = true } = {}) {
    const origin = new URL(endpoint).origin;
    let discoveredResourceMetaUrl = `${origin}/.well-known/oauth-protected-resource`;

    results.push(await runCheck(`Unauthenticated POST ${label} blocked`, async () => {
      const res = await fetch(endpoint, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      if (!isBlockedByAccessOrAuth(res)) throw new Error(`unexpected status ${res.status}`);
      const wwwAuth = res.headers.get('www-authenticate') ?? '';
      const metaMatch = wwwAuth.match(/resource_metadata="([^"]+)"/i);
      if (metaMatch?.[1]) {
        discoveredResourceMetaUrl = metaMatch[1];
      }
      return `status=${res.status}${metaMatch ? ' (WWW-Authenticate resource_metadata present)' : ''}`;
    }));

    results.push(await runCheck(`Spoofed Cf-Access-Jwt-Assertion rejected on ${label}`, async () => {
      const res = await fetch(endpoint, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'cf-access-jwt-assertion': 'eyJhbGciOiJSUzI1NiJ9.eyJlbWFpbCI6ImF0dGFja2VyQGV4YW1wbGUuY29tIn0.invalidsig',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      if (!isBlockedByAccessOrAuth(res)) throw new Error(`unexpected status ${res.status}`);
      return `status=${res.status}`;
    }));

    results.push(await runCheck(`Invalid Service Token rejected on ${label}`, async () => {
      const res = await fetch(endpoint, {
        method: 'POST',
        redirect: 'manual',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'cf-access-client-id': 'invalid-token-id.access',
          'cf-access-client-secret': 'invalid-token-secret',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      });
      if (!isBlockedByAccessOrAuth(res)) throw new Error(`unexpected status ${res.status}`);
      return `status=${res.status}`;
    }));

    if (checkOAuthDiscovery) {
      results.push(await runCheck(`${label} Managed OAuth discovery metadata available with DCR (RFC 9728 / RFC 8414 / RFC 7591)`, async () => {
        const prRes = await fetch(discoveredResourceMetaUrl, { redirect: 'manual' });
        if (prRes.status !== 200) {
          throw new Error(`protected-resource metadata returned ${prRes.status} at ${discoveredResourceMetaUrl}`);
        }
        const prMeta = await prRes.json();
        const authServers = Array.isArray(prMeta?.authorization_servers) ? prMeta.authorization_servers : [];
        if (authServers.length === 0) {
          throw new Error('authorization_servers missing from protected-resource metadata');
        }
        const asBase = String(authServers[0]).replace(/\/+$/, '');
        const asRes = await fetch(`${asBase}/.well-known/oauth-authorization-server`, { redirect: 'manual' });
        if (asRes.status !== 200) {
          throw new Error(`oauth-authorization-server returned ${asRes.status} at ${asBase}`);
        }
        const asMeta = await asRes.json();
        const pkce = Array.isArray(asMeta?.code_challenge_methods_supported) ? asMeta.code_challenge_methods_supported : [];
        if (!asMeta?.authorization_endpoint || !asMeta?.token_endpoint || !pkce.includes('S256')) {
          throw new Error('authorization server metadata missing authorization_endpoint, token_endpoint, or PKCE S256');
        }
        // AI clients register themselves via DCR; without it they would need a manually entered client ID.
        if (!asMeta?.registration_endpoint) {
          throw new Error('authorization server metadata missing registration_endpoint (dynamic client registration disabled)');
        }
        return `as=${asBase}, pkce=S256, dcr=true`;
      }));
    }
  }

  if (mcpEndpoint) {
    await verifyMcpEndpoint('MCP endpoint', mcpEndpoint, { checkOAuthDiscovery: !skipMcpOAuthDiscovery });
  }
  if (portalEndpoint) {
    await verifyMcpEndpoint('MCP Portal endpoint', portalEndpoint, { checkOAuthDiscovery: true });
  }

  if (opts['check-r2']) {
    const apiToken = process.env.CLOUDFLARE_API_TOKEN?.trim();
    const accountId = String(opts['account-id'] ?? process.env.CLOUDFLARE_ACCOUNT_ID ?? '').trim();
    const bucket = String(opts.bucket ?? 'my-library-documents').trim();
    if (!apiToken || !accountId) {
      throw new Error('--check-r2 requires CLOUDFLARE_API_TOKEN and --account-id');
    }
    const r2Api = async (suffix) => {
      const res = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/r2/buckets/${encodeURIComponent(bucket)}${suffix}`,
        { headers: { authorization: `Bearer ${apiToken}` } },
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.success === false) throw new Error(`Cloudflare API returned ${res.status}`);
      return data.result;
    };
    results.push(await runCheck(`R2 bucket "${bucket}" has public r2.dev disabled`, async () => {
      const managed = await r2Api('/domains/managed');
      if (managed?.enabled !== false) throw new Error('R2 managed public r2.dev domain is ENABLED!');
      return 'r2.dev enabled=false';
    }));
    results.push(await runCheck(`R2 bucket "${bucket}" has no custom domains`, async () => {
      const custom = await r2Api('/domains/custom');
      const domains = Array.isArray(custom?.domains) ? custom.domains : null;
      if (!domains) throw new Error('unexpected Cloudflare API response for custom domains');
      if (domains.length > 0) {
        throw new Error(`custom domains attached: ${domains.map((d) => d.domain).join(', ')}`);
      }
      return 'custom domains=0';
    }));
  } else {
    console.log('SKIP  R2 public access checks (--check-r2 omitted)');
  }

  if (results.some((ok) => !ok)) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
