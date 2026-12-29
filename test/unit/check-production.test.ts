import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { verifyMcpEndpoint } from '../../scripts/check-production.mjs';

const ENDPOINT = 'https://mcp.invalid/mcp';
const METADATA_URL = 'https://mcp.invalid/.well-known/oauth-protected-resource/mcp';

/** Replaces the global fetch, so that no request can leave the test. */
function mockEndpoint(t: TestContext, respondToPost: (index: number) => Response) {
  const posts: Array<{ url: string; init: RequestInit }> = [];
  const gets: string[] = [];
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    if (init.method === 'POST') {
      posts.push({ url: input, init });
      return respondToPost(posts.length - 1);
    }
    gets.push(input);
    if (input.includes('oauth-protected-resource')) return Response.json({ authorization_servers: ['https://auth.invalid/'] });
    return Response.json({
      authorization_endpoint: 'https://auth.invalid/authorize',
      token_endpoint: 'https://auth.invalid/token',
      registration_endpoint: 'https://auth.invalid/register',
      code_challenge_methods_supported: ['S256'],
    });
  });
  return { posts, gets };
}

test('the MCP check sends no credential, a spoofed JWT and an invalid Service Token as three separate requests', async (t) => {
  const { posts, gets } = mockEndpoint(t, (index) => new Response(null, {
    status: 401,
    headers: { 'www-authenticate': `Bearer resource_metadata="${index === 0 ? METADATA_URL : 'https://other.invalid/'}"` },
  }));
  assert.deepEqual(await verifyMcpEndpoint('MCP endpoint', 'https://mcp.invalid'), [true, true, true, true]);

  const credentials = posts.map(({ url, init }) => {
    const { 'content-type': contentType, accept, ...rest } = Object.fromEntries(new Headers(init.headers));
    assert.deepEqual(
      [url, init.redirect, contentType, accept, JSON.parse(String(init.body)).method],
      [ENDPOINT, 'manual', 'application/json', 'application/json, text/event-stream', 'tools/list'],
    );
    assert.ok(Object.values(rest).every(Boolean));
    return Object.keys(rest);
  });
  assert.deepEqual(credentials, [[], ['cf-access-jwt-assertion'], ['cf-access-client-id', 'cf-access-client-secret']]);
  // Discovery follows the URL from the unauthenticated response instead of the default location.
  assert.deepEqual(gets, [METADATA_URL, 'https://auth.invalid/.well-known/oauth-authorization-server']);
});

test('each of the three MCP rejections passes or fails on its own', async (t) => {
  const accessLogin = Response.redirect('https://team.cloudflareaccess.com/cdn-cgi/access/login', 302);
  const elsewhere = Response.redirect('https://cloudflareaccess.com.attacker.invalid/', 302);
  for (const [answers, expected] of [
    [[200, 401, 403], [false, true, true]],
    [[401, 200, 403], [true, false, true]],
    [[401, 403, 200], [true, true, false]],
    [[accessLogin, elsewhere, 'offline'], [true, false, false]],
  ] as const) {
    const { posts, gets } = mockEndpoint(t, (index) => {
      const answer = answers[index];
      if (answer === 'offline') throw new TypeError('fetch failed');
      return typeof answer === 'number' ? new Response(null, { status: answer }) : answer;
    });
    assert.deepEqual(await verifyMcpEndpoint('MCP endpoint', ENDPOINT, { checkOAuthDiscovery: false }), expected);
    assert.deepEqual(posts.map((post) => post.url), [ENDPOINT, ENDPOINT, ENDPOINT]);
    assert.deepEqual(gets, []);
    t.mock.restoreAll();
  }
});
