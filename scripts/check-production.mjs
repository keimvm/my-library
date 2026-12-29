#!/usr/bin/env node
/**
 * Verifies production privacy and access controls for My Library:
 * 1. Unauthenticated requests to admin console, owner API, and viewer direct URL are blocked
 *    (redirected to Cloudflare Access login or denied 401/403).
 * 2. Optional (--check-r2): confirms the R2 bucket has neither public r2.dev access nor any custom
 *    domain attached, via Cloudflare API.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseStrictArgs } from './cli-args.mjs';

const USAGE = `使い方: node scripts/check-production.mjs --admin <url> --viewer <url> [オプション]
  --admin <url>               管理画面（環境変数 MY_LIBRARY_API_URL でも指定可）
  --viewer <url>              Viewer（環境変数 MY_LIBRARY_VIEWER_URL でも指定可）
  --mcp <url>                 MCP Worker（環境変数 MY_LIBRARY_MCP_URL でも指定可）
  --portal <url>              MCP Portal（環境変数 MY_LIBRARY_PORTAL_URL でも指定可）
  --skip-mcp-oauth-discovery  MCP Worker の OAuth メタデータを確認しない
  --sample-doc-id <id>        拒否の確認に使う資料 ID
  --check-r2                  R2 の非公開性も確認する（環境変数 CLOUDFLARE_API_TOKEN と --account-id が必要）
  --account-id <id>           Cloudflare のアカウント（環境変数 CLOUDFLARE_ACCOUNT_ID でも指定可）
  --bucket <name>             R2 バケットの名前（既定は my-library-documents）
npm から実行するときは npm run verify:prod -- --admin <url> ... のように -- を挟みます。`;

export function parseCliArgs(argv = process.argv.slice(2), env = process.env) {
  // An empty variable counts as unset; an empty option is rejected.
  const fromEnv = (name) => env[name]?.trim() || undefined;
  return parseStrictArgs(argv, {
    admin: { type: 'string', default: fromEnv('MY_LIBRARY_API_URL') },
    viewer: { type: 'string', default: fromEnv('MY_LIBRARY_VIEWER_URL') },
    mcp: { type: 'string', default: fromEnv('MY_LIBRARY_MCP_URL') },
    portal: { type: 'string', default: fromEnv('MY_LIBRARY_PORTAL_URL') },
    'skip-mcp-oauth-discovery': { type: 'boolean', default: false },
    'sample-doc-id': { type: 'string', default: 'nonexistent123456' },
    'check-r2': { type: 'boolean', default: false },
    'account-id': { type: 'string', default: fromEnv('CLOUDFLARE_ACCOUNT_ID') },
    bucket: { type: 'string', default: 'my-library-documents' },
  }, USAGE, env);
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

export async function verifyMcpEndpoint(label, url, { checkOAuthDiscovery = true } = {}) {
  const results = [];
  const endpoint = url.endsWith('/mcp') ? url : `${url}/mcp`;
  const origin = new URL(endpoint).origin;
  let discoveredResourceMetaUrl = `${origin}/.well-known/oauth-protected-resource`;

  async function postExpectingBlock(credentials = {}) {
    const res = await fetch(endpoint, {
      method: 'POST',
      redirect: 'manual',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...credentials,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    if (!isBlockedByAccessOrAuth(res)) throw new Error(`unexpected status ${res.status}`);
    return res;
  }

  results.push(await runCheck(`Unauthenticated POST ${label} blocked`, async () => {
    const res = await postExpectingBlock();
    const wwwAuth = res.headers.get('www-authenticate') ?? '';
    const metaMatch = wwwAuth.match(/resource_metadata="([^"]+)"/i);
    if (metaMatch?.[1]) {
      discoveredResourceMetaUrl = metaMatch[1];
    }
    return `status=${res.status}${metaMatch ? ' (WWW-Authenticate resource_metadata present)' : ''}`;
  }));

  results.push(await runCheck(`Spoofed Cf-Access-Jwt-Assertion rejected on ${label}`, async () => {
    const res = await postExpectingBlock({
      'cf-access-jwt-assertion': 'eyJhbGciOiJSUzI1NiJ9.eyJlbWFpbCI6ImF0dGFja2VyQGV4YW1wbGUuY29tIn0.invalidsig',
    });
    return `status=${res.status}`;
  }));

  results.push(await runCheck(`Invalid Service Token rejected on ${label}`, async () => {
    const res = await postExpectingBlock({
      'cf-access-client-id': 'invalid-token-id.access',
      'cf-access-client-secret': 'invalid-token-secret',
    });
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
  return results;
}

async function main() {
  const args = parseCliArgs();
  if (args.help) return console.log(USAGE);
  const [admin, viewer, mcp, portal] = [args.admin, args.viewer, args.mcp, args.portal]
    .map((url) => url?.trim().replace(/\/+$/, ''));

  if (!admin || !viewer) {
    console.error(`--admin と --viewer の両方を指定してください。\n${USAGE}`);
    process.exit(2);
  }

  const results = [];

  const docPath = `/d/${encodeURIComponent(args['sample-doc-id'])}`;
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

  if (mcp) {
    results.push(...await verifyMcpEndpoint('MCP endpoint', mcp, {
      checkOAuthDiscovery: !args['skip-mcp-oauth-discovery'],
    }));
  } else {
    console.log('SKIP  MCP endpoint checks (--mcp omitted)');
  }
  if (portal) {
    results.push(...await verifyMcpEndpoint('MCP Portal endpoint', portal));
  } else {
    console.log('SKIP  MCP Portal endpoint checks (--portal omitted)');
  }

  if (args['check-r2']) {
    const apiToken = process.env.CLOUDFLARE_API_TOKEN?.trim();
    const accountId = args['account-id']?.trim();
    const bucket = args.bucket.trim();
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
