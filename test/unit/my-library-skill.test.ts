import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { publish } from '../../.agents/skills/my-library/scripts/portal.mjs';
import { handleMcpWorkerFetch } from '../../src/workers/mcp/index.js';
import { createLocalWorker } from './local-worker.js';

const script = fileURLToPath(new URL('../../.agents/skills/my-library/scripts/publish.mjs', import.meta.url));
const requestId = 'e842aab4-16b5-447a-93c2-a0704cbed964';
const portalUrl = 'https://portal.example.com/mcp';
const viewerOrigin = 'https://viewer.example.com';
const config = { portalUrl, viewerOrigin, clientId: 'client-id', clientSecret: 'private-secret' };

function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'my-library-skill-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const settings = join(home, '.config/my-library/skills');
  mkdirSync(settings, { recursive: true });
  for (const client of ['codex', 'claude-code']) {
    writeFileSync(join(settings, client + '.json'), JSON.stringify({
      portalUrl, viewerOrigin, clientId: 'op://vault/' + client + '/id', clientSecret: 'op://vault/' + client + '/secret',
    }));
  }
  writeFileSync(join(home, 'op'), `#!/bin/sh
[ "$1 $2 $3" = "inject --strict --in-file" ] || exit 1
echo 'private-stderr' >&2
[ -z "$FAIL_OP" ] || exit 1
/usr/bin/sed 's|op://vault/||g' "$4"
`, { mode: 0o700 });
  const preload = join(home, 'portal.mjs');
  writeFileSync(preload, `
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    globalThis.fetch = async (url, options) => {
      const { id, method, params } = JSON.parse(options.body);
      const headers = new Headers(options.headers);
      const client = process.env.CLIENT;
      assert.equal(url, '${portalUrl}');
      assert.equal(options.redirect, 'manual');
      assert.equal(headers.get('CF-Access-Client-Id'), client + '/id');
      assert.equal(headers.get('CF-Access-Client-Secret'), client + '/secret');
      const rpc = result => Response.json({ jsonrpc: '2.0', id, result }, { headers: { 'Mcp-Session-Id': 'sid' } });
      if (method === 'initialize') return rpc({ protocolVersion: '2025-06-18' });
      assert.equal(headers.get('Mcp-Session-Id'), 'sid');
      assert.equal(headers.get('MCP-Protocol-Version'), '2025-06-18');
      if (method === 'notifications/initialized') return new Response(null, { status: 202 });
      assert.equal(method, 'tools/call');
      assert.equal(params.name, 'my-library_publish_html');
      assert.deepEqual(params.arguments, {
        source: client, project: '調査', title: '資料 A', summary: '概要', tags: ['日本語', 'test'],
        html: readFileSync('資料 A.html', 'utf8'), idempotency_key: '${requestId}',
      });
      const output = { document_id: 'ABC123', created: true, url: '${viewerOrigin}/d/ABC123', extra: 'private' };
      if (process.env.BAD_URL) output.url += '?signature=private';
      return rpc({ content: [{type:'text', text: JSON.stringify(output)}] });
    };
  `);
  return (client: string, html: string | Buffer, env = {}) => {
    writeFileSync(join(home, '資料 A.html'), html);
    return spawnSync(process.execPath, ['--import', preload, script, '--client', client, '--file', '資料 A.html',
      '--project', '調査', '--summary', '概要', '--tag', '日本語', '--tag', 'test', '--request-id', requestId], {
      cwd: home, env: { HOME: home, PATH: home, CLIENT: client, ...env }, encoding: 'utf8',
    });
  };
}

test('the installed skill sends exact bytes with the selected client and returns only the receipt', t => {
  const run = setup(t);
  const small = '\uFEFF<p>非公開</p>\r\n';
  const large = small + '"'.repeat(5 * 1024 * 1024 - Buffer.byteLength(small));
  for (const [client, html] of [['codex', small], ['claude-code', large]]) {
    const result = run(client, html);
    assert.equal(result.stderr, '');
    assert.equal(result.status, 0);
    assert.deepEqual(JSON.parse(result.stdout), { document_id: 'ABC123', created: true, url: viewerOrigin + '/d/ABC123' });
  }
});

test('bad inputs, failed op and signed URLs never expose file, subprocess or response data', t => {
  const run = setup(t);
  const html = '<p>private</p>';
  for (const result of [
    run('codex', Buffer.from([60, 112, 62, 255])),
    run('codex', html + 'あ'.repeat(1_800_000)),
    run('codex', html, { FAIL_OP: '1' }),
    run('claude-code', html, { BAD_URL: '1' }),
    run('unknown', html),
  ]) {
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    assert.ok(result.stderr.trim());
    assert.doesNotMatch(result.stderr, /private|secret|op:\/\/|https:|<p>|at .*\.mjs/);
  }
});

test('a lost reply after the Worker commits replays the original call and creates just one document', async t => {
  const { db, r2, env } = createLocalWorker(t);
  env.VIEWER_ORIGIN = viewerOrigin;
  env.LOCAL_DEV_MCP_TOKEN = 'test';
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const rpc = JSON.parse(String(init.body));
    if (rpc.method === 'tools/call') {
      calls.push(String(init.body));
      assert.equal(rpc.params.name, 'my-library_publish_html');
      rpc.params.name = 'publish_html';
    }
    const headers = new Headers(init.headers);
    headers.delete('CF-Access-Client-Id');
    headers.delete('CF-Access-Client-Secret');
    headers.set('host', 'localhost');
    headers.set('authorization', 'Bearer test');
    const reply = await handleMcpWorkerFetch(new Request('http://localhost/mcp', {
      method: 'POST', headers, body: JSON.stringify(rpc),
    }), env);
    if (rpc.method === 'tools/call' && calls.length === 1) {
      await reply.text();
      throw new TypeError('lost private response');
    }
    return reply;
  });
  const args = { html: '<p>保存済み</p>', title: '資料', project: '調査', idempotency_key: requestId };
  const receipt = await publish(config, args);
  assert.equal(calls.length, 2);
  assert.equal(calls[0], calls[1]);
  assert.equal(receipt.created, false);
  assert.equal(receipt.url, viewerOrigin + '/d/' + receipt.document_id);
  assert.equal(db.count('documents'), 1);
  assert.deepEqual([...r2.objects.values()], [args.html]);
  await assert.rejects(publish(config, { ...args, project: '別の調査' }), /登録キー/);
  assert.equal(calls.length, 3);
  assert.equal(db.count('documents'), 1);
});

test('redirects and access errors stop before sending HTML and never echo the response', async t => {
  const destinations: string[] = [];
  const args = { html: '<p>private</p>', project: '調査', title: '資料', idempotency_key: requestId };
  for (const status of [307, 403]) {
    const fetch = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
      destinations.push(url);
      assert.equal(init.redirect, 'manual');
      assert.equal(JSON.parse(String(init.body)).method, 'initialize');
      return new Response('private-secret', { status, headers: { location: 'https://other.example.com/?signed=private' } });
    });
    await assert.rejects(publish(config, args), (error: Error) => {
      assert.doesNotMatch(error.message, /private|https:/);
      return true;
    });
    fetch.mock.restore();
  }
  assert.deepEqual(destinations, [portalUrl, portalUrl]);
});

test('an interrupted upload before delivery stops after one retry without leaking the transport error', async t => {
  const attempts: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const { id, method } = JSON.parse(String(init.body));
    if (method === 'initialize') {
      return Response.json({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-11-25' } });
    }
    if (method === 'notifications/initialized') return new Response(null, { status: 202 });
    attempts.push(String(init.body));
    throw new TypeError('private transport error');
  });
  const args = { html: '<p>private</p>', project: '調査', title: '資料', idempotency_key: requestId };
  await assert.rejects(publish(config, args), (error: Error) => {
    assert.match(error.message, /同じ内容と登録キー/);
    assert.doesNotMatch(error.message, /private/);
    return true;
  });
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0], attempts[1]);
});
