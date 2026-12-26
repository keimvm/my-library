import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { createDocument, patchDocumentState, updateDocument } from '../../src/shared/db.js';
import type { BaseWorkerEnv } from '../../src/shared/worker-env.js';
import { handleMcpWorkerFetch } from '../../src/workers/mcp/index.js';
import { firstSseJson, toolCall } from '../mcp.js';
import { createStorage } from './helpers.js';
import { createAccessJwt } from './jwt.js';

const MCP_URL = 'https://my-library-mcp.example.workers.dev/mcp';

async function createMcpFixture(t: TestContext, options: { subject?: string; env?: Partial<BaseWorkerEnv> } = {}) {
  const { db, r2, d1, bucket } = createStorage(t);
  const env: BaseWorkerEnv = {
    DB: d1,
    DOCUMENTS_BUCKET: bucket,
    AUTH_MODE: 'cloudflare-access',
    OWNER_EMAIL: 'owner@example.com',
    ADMIN_ORIGIN: 'https://my-library-admin.example.workers.dev',
    VIEWER_ORIGIN: 'https://my-library-view.example.workers.dev',
    MCP_ORIGIN: 'https://my-library-mcp.example.workers.dev',
    ACCESS_TEAM_DOMAIN: 'myteam.cloudflareaccess.com',
    MCP_ACCESS_AUD: 'aud-mcp-test-123',
    MCP_ALLOW_DIRECT_OWNER_OAUTH: 'true',
    MAX_MCP_HTML_BYTES: String(256 * 1024),
    MAX_MCP_GET_DOCUMENT_CHARS: '4000',
    ...options.env,
  };
  const ownerJwt = await createAccessJwt('aud-mcp-test-123', Math.floor(Date.now() / 1000), {
    email: 'owner@example.com', sub: options.subject,
  });
  const fetchMcp = (request: Request) =>
    handleMcpWorkerFetch(request, env, undefined, { jwksLoader: async () => ownerJwt.jwks });

  async function rpc(body: Record<string, unknown>, extraHeaders: Record<string, string> = {}) {
    const response = await fetchMcp(new Request(MCP_URL, {
      method: 'POST',
      headers: {
        host: 'my-library-mcp.example.workers.dev',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-03-26',
        'cf-access-jwt-assertion': ownerJwt.token,
        ...extraHeaders,
      },
      body: JSON.stringify(body),
    }));
    const json = await parseMcpResponse(response);
    return { status: response.status, headers: response.headers, json };
  }

  const callTool = async (id: number, name: string, args: Record<string, unknown>) => {
    const res = await rpc(toolCall(id, name, args));
    assert.equal(res.status, 200);
    return res.json.result as {
      isError?: boolean;
      content: Array<{ type: string; text: string }>;
      structuredContent?: Record<string, unknown>;
    };
  };

  return { db, r2, env, ownerJwt, fetchMcp, rpc, callTool };
}

async function parseMcpResponse(response: Response): Promise<Record<string, unknown>> {
  const contentType = response.headers.get('content-type') ?? '';
  const text = await response.text();
  if (contentType.includes('text/event-stream')) {
    const dataLine = firstSseJson(text);
    assert.ok(dataLine, `Expected SSE data line in response: ${text}`);
    return JSON.parse(dataLine) as Record<string, unknown>;
  }
  return JSON.parse(text) as Record<string, unknown>;
}

test('MCP server exposes exact 5 tools with proper annotations and rejects unauthorized or cross-origin requests', async (t) => {
  const { ownerJwt, fetchMcp, rpc } = await createMcpFixture(t, { subject: 'owner-1' });

  // Unauthenticated request rejected with 401 + WWW-Authenticate.
  const unauthRes = await fetchMcp(
    new Request(MCP_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }),
  );
  assert.equal(unauthRes.status, 401);
  assert.match(unauthRes.headers.get('www-authenticate') ?? '', /Bearer/i);

  // Untrusted Origin (including null from sandboxed viewer iframe and localhost in prod) rejected with 403.
  for (const origin of ['null', 'http://localhost:3000']) {
    const badOriginRes = await fetchMcp(
      new Request(MCP_URL, {
        method: 'POST',
        headers: {
          host: 'my-library-mcp.example.workers.dev',
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          origin,
          'cf-access-jwt-assertion': ownerJwt.token,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
      }),
    );
    assert.equal(badOriginRes.status, 403, `Expected 403 for Origin: ${origin}`);
    assert.equal(badOriginRes.headers.get('access-control-allow-origin'), null);
  }

  // Spoofed Host header (DNS rebinding) rejected with 403.
  const badHostRes = await rpc(
    { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    { host: 'evil.example' },
  );
  assert.equal(badHostRes.status, 403);

  // Initialize succeeds over Streamable HTTP.
  const init = await rpc({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    },
  });
  assert.equal(init.status, 200);
  assert.equal(init.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(init.headers.get('cache-control'), 'no-store, max-age=0');
  assert.equal(init.headers.get('content-security-policy'), "default-src 'none'; frame-ancestors 'none'");
  assert.match(init.headers.get('strict-transport-security') ?? '', /max-age=/);
  assert.equal(init.headers.get('access-control-allow-origin'), null);
  const initResult = init.json.result as { serverInfo: { name: string } };
  assert.equal(initResult.serverInfo.name, 'my-library-mcp');

  // List tools returns ONLY the 5 allowed tools with proper readOnlyHint & securitySchemes.
  const list = await rpc({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/list',
    params: {},
  });
  assert.equal(list.status, 200);
  const { tools } = list.json.result as {
    tools: Array<{ name: string; annotations?: Record<string, unknown>; _meta?: Record<string, unknown> }>;
  };
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    ['edit_document', 'get_document', 'publish_html', 'search_documents', 'update_document'],
  );
  const byName = new Map(tools.map((t) => [t.name, t]));
  assert.equal(byName.get('search_documents')?.annotations?.readOnlyHint, true);
  assert.equal(byName.get('get_document')?.annotations?.readOnlyHint, true);
  assert.equal(byName.get('publish_html')?.annotations?.readOnlyHint, false);
  assert.equal(byName.get('publish_html')?.annotations?.destructiveHint, false);
  assert.equal(byName.get('update_document')?.annotations?.readOnlyHint, false);
  assert.equal(byName.get('update_document')?.annotations?.destructiveHint, true);
  assert.equal(byName.get('update_document')?.annotations?.idempotentHint, false);
  assert.equal(byName.get('edit_document')?.annotations?.readOnlyHint, false);
  assert.equal(byName.get('edit_document')?.annotations?.destructiveHint, true);
  assert.equal(byName.get('edit_document')?.annotations?.idempotentHint, false);
  for (const tool of tools) {
    assert.deepEqual(tool._meta?.securitySchemes, [{ type: 'oauth2' }]);
  }

  // Design guide resource is readable.
  const resRead = await rpc({
    jsonrpc: '2.0',
    id: 3,
    method: 'resources/read',
    params: { uri: 'my-library://guides/html-v2-light' },
  });
  assert.equal(resRead.status, 200);
  const contents = (resRead.json.result as { contents: Array<{ text: string }> }).contents;
  assert.match(contents[0].text, /^# My Library HTML Design Guide\n/);
  assert.match(contents[0].text, /connect-src 'none'/);
});

test('MCP tools support publish, idempotency, Japanese search, chunked get, and state-preserving update', async (t) => {
  const { db, r2, env, callTool } = await createMcpFixture(t, { subject: 'owner-1' });

  // 1. publish_html
  const htmlV1 = '<!doctype html><html lang="ja" data-brief="light"><head><title>クラウド移行比較</title></head><body><h1>クラウド移行比較</h1><p>Cloudflare WorkersとR2による月額費用の試算結果です。</p></body></html>';
  const publication = {
    title: 'クラウド移行コスト調査',
    html: htmlV1,
    project: 'インフラ検討',
    summary: 'Workers・R2・D1の無料枠活用による構成案まとめ',
    tags: ['Cloudflare', 'コスト', 'MCP'],
    source: 'chatgpt',
    idempotency_key: 'idem-publish-001',
  };
  const pub1 = await callTool(10, 'publish_html', publication);
  assert.notEqual(pub1.isError, true);
  const pubData = pub1.structuredContent as { document_id: string; title: string; url: string; created_at: string; created: boolean };
  assert.ok(pubData.document_id);
  assert.equal(pubData.title, 'クラウド移行コスト調査');
  assert.equal(pubData.url, `https://my-library-view.example.workers.dev/d/${pubData.document_id}`);
  assert.ok(Date.parse(pubData.created_at) > 0);
  assert.equal(pubData.created, true);

  // Confirm registered as unread in D1 and stored in R2.
  assert.equal(db.count('documents'), 1);
  assert.equal(r2.objects.size, 1);
  assert.equal(db.doc(pubData.document_id)?.read_version_at, null);

  // 2. Idempotent replay returns same document_id without duplicating.
  const pubReplay = await callTool(11, 'publish_html', publication);
  assert.notEqual(pubReplay.isError, true);
  assert.equal(pubReplay.structuredContent?.document_id, pubData.document_id);
  assert.equal(pubReplay.structuredContent?.created, false);
  assert.equal(db.count('documents'), 1);

  // Conflicting payload with same idempotency_key returns explicit conflict error.
  const pubConflict = await callTool(12, 'publish_html', {
    title: '別のタイトル',
    html: htmlV1,
    project: 'インフラ検討',
    idempotency_key: 'idem-publish-001',
  });
  assert.equal(pubConflict.isError, true);
  assert.match(pubConflict.content[0].text, /conflict/);

  // 3. search_documents: Japanese title/summary/body/tag search, NEVER includes full HTML.
  const searchBody = await callTool(13, 'search_documents', {
    query: '月額費用',
    project: 'インフラ検討',
    tags: ['cloudflare', 'コスト'],
    limit: 5,
  });
  assert.notEqual(searchBody.isError, true);
  const foundDocs = (searchBody.structuredContent?.documents as Array<Record<string, unknown>>) ?? [];
  assert.equal(foundDocs.length, 1);
  assert.equal(foundDocs[0].document_id, pubData.document_id);
  assert.equal(foundDocs[0].summary, 'Workers・R2・D1の無料枠活用による構成案まとめ');
  assert.equal(foundDocs[0].url, pubData.url);
  assert.equal('html' in foundDocs[0], false);
  assert.doesNotMatch(searchBody.content[0].text, /<!doctype html>/i);

  // Search by summary keyword (full-width Japanese/ASCII NFKC check too: ＭＣＰ).
  const searchSummary = await callTool(14, 'search_documents', { query: '無料枠 ＭＣＰ' });
  assert.equal((searchSummary.structuredContent?.documents as unknown[]).length, 1);

  // 4. get_document returns metadata + full HTML + viewer URL.
  const got = await callTool(15, 'get_document', { document_id: pubData.document_id });
  assert.notEqual(got.isError, true);
  assert.equal(got.structuredContent?.html, htmlV1);
  assert.equal(got.structuredContent?.url, pubData.url);
  assert.equal(got.structuredContent?.source, 'chatgpt');
  assert.deepEqual(got.structuredContent?.tags, ['Cloudflare', 'コスト', 'MCP']);

  // 5. Simulate user marking read + favorite in Admin Console, then update metadata only via MCP.
  await patchDocumentState(env.DB, env.VIEWER_ORIGIN, pubData.document_id, {
    isRead: true,
    isFavorite: true,
  });

  const metaUpdate = await callTool(16, 'update_document', {
    document_id: pubData.document_id,
    summary: '更新後の概要テキスト',
  });
  assert.notEqual(metaUpdate.isError, true);
  assert.equal(metaUpdate.structuredContent?.url, pubData.url);
  assert.equal(metaUpdate.structuredContent?.title, 'クラウド移行コスト調査');
  assert.equal(metaUpdate.structuredContent?.summary, '更新後の概要テキスト');
  assert.deepEqual(metaUpdate.structuredContent?.tags, ['Cloudflare', 'コスト', 'MCP']);

  // Verify user state (favorite, read!) and source were preserved on metadata-only update!
  const afterMetaGet = await callTool(17, 'get_document', { document_id: pubData.document_id });
  assert.equal(afterMetaGet.structuredContent?.is_favorite, true);
  assert.equal('is_pinned' in (afterMetaGet.structuredContent ?? {}), false);
  assert.equal(afterMetaGet.structuredContent?.is_read, true);
  assert.equal(afterMetaGet.structuredContent?.source, 'chatgpt');
  assert.equal(afterMetaGet.structuredContent?.html, htmlV1);

  // 6. Update HTML only -> keeps same ID/URL/title/summary/tags/favorite, updates HTML & version.
  const largeBody = 'あ'.repeat(5500);
  const htmlV2 = `<!doctype html><html lang="ja"><body><h1>V2</h1><p>${largeBody}</p></body></html>`;
  const htmlUpdate = await callTool(18, 'update_document', {
    document_id: pubData.document_id,
    html: htmlV2,
  });
  assert.notEqual(htmlUpdate.isError, true);
  assert.equal(htmlUpdate.structuredContent?.document_id, pubData.document_id);
  assert.equal(htmlUpdate.structuredContent?.url, pubData.url);
  assert.equal(htmlUpdate.structuredContent?.title, 'クラウド移行コスト調査'); // preserved!
  assert.equal(htmlUpdate.structuredContent?.summary, '更新後の概要テキスト'); // preserved!
  assert.equal(htmlUpdate.structuredContent?.version, 3);
  assert.equal(r2.objects.size, 1); // old R2 key cleaned up!

  // 7. get_document on large document (> 4000 chars configured in test env) returns explicit error + chunk guidance.
  const tooLarge = await callTool(19, 'get_document', { document_id: pubData.document_id });
  assert.equal(tooLarge.isError, true);
  assert.match(tooLarge.content[0].text, /document_too_large/);
  assert.match(tooLarge.content[0].text, /offset/);

  // Chunked retrieval reassembles exact full HTML.
  const chunk1 = await callTool(20, 'get_document', { document_id: pubData.document_id, offset: 0, max_chars: 3000 });
  assert.notEqual(chunk1.isError, true);
  const c1Meta = chunk1.structuredContent?.chunk as { has_more: boolean; next_offset: number | null };
  assert.equal(c1Meta.has_more, true);
  assert.equal(c1Meta.next_offset, 3000);
  const chunk2 = await callTool(21, 'get_document', { document_id: pubData.document_id, offset: 3000, max_chars: 3000 });
  assert.notEqual(chunk2.isError, true);
  const c2Meta = chunk2.structuredContent?.chunk as { has_more: boolean; next_offset?: number };
  assert.equal(c2Meta.has_more, false);
  assert.equal(c2Meta.next_offset, undefined);
  assert.equal(
    String(chunk1.structuredContent?.html) + String(chunk2.structuredContent?.html),
    htmlV2,
  );
  // Favorite state still preserved after HTML update!
  assert.equal(chunk2.structuredContent?.is_favorite, true);

  // 8. edit_document applies targeted diffs atomically without resending the full 5500+ char HTML!
  const badVersionEdit = await callTool(22, 'edit_document', {
    document_id: pubData.document_id,
    expected_version: 2,
    edits: [{ old_str: '<h1>V2</h1>', new_str: '<h1>V3</h1>' }],
  });
  assert.equal(badVersionEdit.isError, true);
  assert.match(badVersionEdit.content[0].text, /conflict/);

  const ambiguousEdit = await callTool(23, 'edit_document', {
    document_id: pubData.document_id,
    expected_version: 3,
    edits: [{ old_str: 'あ', new_str: 'い' }],
  });
  assert.equal(ambiguousEdit.isError, true);
  assert.match(ambiguousEdit.content[0].text, /invalid_input/);

  const diffEdit = await callTool(24, 'edit_document', {
    document_id: pubData.document_id,
    expected_version: 3,
    edits: [
      { old_str: '<h1>V2</h1>', new_str: '<h1>V3 差分改訂</h1>' },
      { old_str: '</p></body>', new_str: ' 差分追記キーワード $&</p></body>' },
    ],
    summary: '差分編集後の概要',
  });
  assert.notEqual(diffEdit.isError, true);
  assert.equal(diffEdit.structuredContent?.document_id, pubData.document_id);
  assert.equal(diffEdit.structuredContent?.url, pubData.url);
  assert.equal(diffEdit.structuredContent?.version, 4);
  assert.equal(diffEdit.structuredContent?.edits_applied, 2);
  assert.equal(diffEdit.structuredContent?.summary, '差分編集後の概要');
  assert.equal(r2.objects.size, 1);

  const searchEdited = await callTool(25, 'search_documents', { query: '差分追記キーワード' });
  assert.equal((searchEdited.structuredContent?.documents as unknown[]).length, 1);

  const afterDiffChunk1 = await callTool(26, 'get_document', {
    document_id: pubData.document_id,
    offset: 0,
    max_chars: 3000,
  });
  const afterDiffChunk2 = await callTool(27, 'get_document', {
    document_id: pubData.document_id,
    offset: 3000,
    max_chars: 3000,
  });
  const reassembled = String(afterDiffChunk1.structuredContent?.html) + String(afterDiffChunk2.structuredContent?.html);
  assert.equal(
    reassembled,
    `<!doctype html><html lang="ja"><body><h1>V3 差分改訂</h1><p>${largeBody} 差分追記キーワード $&</p></body></html>`,
  );
  assert.equal(afterDiffChunk1.structuredContent?.is_favorite, true);
});

test('get_document keeps UTF-16 offsets on character boundaries and returns the complete original', async (t) => {
  const { env, callTool } = await createMcpFixture(t, { env: { MAX_MCP_GET_DOCUMENT_CHARS: '1000' } });
  const parts = ['\ufeff<p>\r\n'.padEnd(999, 'あ'), '𠮷'.padEnd(999, 'い'), '🌍🦊\r\n</p>'];
  const html = parts.join('');
  const { id } = await createDocument(env.DB, env.DOCUMENTS_BUCKET, env.VIEWER_ORIGIN, { title: '分割', project: 'P', html });
  const get = (args: Record<string, unknown>) => callTool(1, 'get_document', { document_id: id, ...args });

  const tooLarge = await get({});
  assert.equal(tooLarge.isError, true);
  const guidance = JSON.parse(tooLarge.content[0].text);
  assert.equal(guidance.error, 'document_too_large');
  assert.equal(guidance.version, 1);
  assert.deepEqual(guidance.chunk_example.arguments, { document_id: id, expected_version: 1, offset: 0, max_chars: 1000 });

  let offset = 0;
  let combined = '';
  for (const part of parts) {
    const result = await get(offset === 0 ? guidance.chunk_example.arguments : { offset, expected_version: 1 });
    assert.notEqual(result.isError, true);
    const data = result.structuredContent;
    assert.ok(data);
    assert.deepEqual(JSON.parse(result.content[0].text), data);
    assert.equal(data.version, 1);
    assert.equal(data.html, part);
    assert.ok(data.html.isWellFormed());
    combined += data.html;
    const chunk = data.chunk as { next_offset?: number };
    assert.deepEqual(chunk, {
      offset, length: part.length, total_length: html.length, has_more: combined.length < html.length,
      ...(combined.length < html.length ? { next_offset: combined.length } : {}),
    });
    offset = chunk.next_offset ?? html.length;
  }
  assert.equal(combined, html);

  // With this start the first surrogate pair fits exactly at the end of the chunk.
  const exactFit = await get({ offset: 1 });
  assert.equal(exactFit.structuredContent?.html, parts[0].slice(1) + '𠮷');
  for (const invalid of [1000, 1999, html.length + 1]) {
    const result = await get({ offset: invalid });
    assert.equal(result.isError, true);
    assert.equal(JSON.parse(result.content[0].text).status, 400);
  }
  const atEnd = await get({ offset: html.length });
  assert.equal(atEnd.structuredContent?.html, '');
  assert.deepEqual(atEnd.structuredContent?.chunk, { offset: html.length, length: 0, total_length: html.length, has_more: false });
});

test('get_document checks the requested version even when R2 retries after a concurrent replacement', async (t) => {
  const { env, r2, callTool } = await createMcpFixture(t);
  const storage = [env.DB, env.DOCUMENTS_BUCKET, env.VIEWER_ORIGIN] as const;
  const { id } = await createDocument(...storage, { title: '更新', project: 'P', html: '<p>' + '旧'.repeat(1500) + '</p>' });
  const first = await callTool(1, 'get_document', { document_id: id, max_chars: 1000 });
  const { version, chunk } = first.structuredContent as { version: number; chunk: { next_offset: number } };
  const next = { document_id: id, offset: chunk.next_offset, expected_version: version };

  // The previous R2 object disappears between the D1 lookup and the R2 read.
  const originalGet = r2.get.bind(r2);
  r2.get = async (key: string) => {
    r2.get = originalGet;
    await updateDocument(...storage, id, { html: '<p>新版</p>' });
    return originalGet(key);
  };
  const before = r2.getCount;
  for (const requestId of [2, 3]) {
    const stale = await callTool(requestId, 'get_document', next);
    assert.equal(stale.isError, true);
    assert.equal(stale.structuredContent, undefined);
    const error = JSON.parse(stale.content[0].text);
    assert.equal(error.error, 'conflict');
    assert.equal(error.status, 409);
    assert.equal(error.html, undefined);
  }
  assert.equal(r2.getCount, before + 1);
  const fresh = await callTool(4, 'get_document', { document_id: id, offset: 0 });
  assert.equal(fresh.structuredContent?.version, 2);
  assert.equal(fresh.structuredContent?.html, '<p>新版</p>');
});

test('MCP rejects invalid inputs, oversized HTML, rate limit violations, and rolls back R2 on D1 failure', async (t) => {
  const rateLimiter = (maximum: number) => {
    let count = 0;
    return { limit: async () => ({ success: ++count <= maximum }) };
  };
  const { db, r2, rpc } = await createMcpFixture(t, {
    env: { MAX_MCP_HTML_BYTES: '2048', MCP_RATE_LIMITER: rateLimiter(5), MCP_WRITE_RATE_LIMITER: rateLimiter(3) },
  });

  // 1. Plain text without HTML tags is rejected.
  const publish = (id: number, title: string, html: string) =>
    rpc(toolCall(id, 'publish_html', { title, project: 'P1', html }));
  const plainRes = await publish(1, 'テスト', 'これはHTMLタグを含まないただのテキストです');
  const plainResult = plainRes.json.result as { isError?: boolean; content: Array<{ text: string }> };
  assert.equal(plainResult.isError, true);
  assert.match(plainResult.content[0].text, /invalid_input/);

  // 2. Oversized HTML (> 2048 bytes) is rejected cleanly with payload_too_large.
  const bigRes = await publish(2, '巨大資料', `<html><body>${'x'.repeat(3000)}</body></html>`);
  const bigResult = bigRes.json.result as { isError?: boolean; content: Array<{ text: string }> };
  assert.equal(bigResult.isError, true);
  assert.match(bigResult.content[0].text, /payload_too_large/);
  assert.equal(r2.objects.size, 0);

  // 3. D1 batch failure rolls back R2 object cleanly.
  db.failNextBatch = true;
  const failRes = await publish(3, 'ロールバック確認', '<html><body>ok</body></html>');
  const failResult = failRes.json.result as { isError?: boolean };
  assert.equal(failResult.isError, true);
  assert.equal(r2.objects.size, 0);
  assert.equal(db.count('documents'), 0);

  // 4. Write rate limit triggers on 4th write call.
  const writeLimitRes = await publish(4, '制限確認', '<html><body>ok</body></html>');
  const writeLimitResult = writeLimitRes.json.result as { isError?: boolean; content: Array<{ text: string }> };
  assert.equal(writeLimitResult.isError, true);
  assert.match(writeLimitResult.content[0].text, /rate_limit_exceeded/);

  // 5. General request rate limit returns HTTP 429 after threshold.
  await rpc({ jsonrpc: '2.0', id: 5, method: 'tools/list', params: {} });
  const rateLimited = await rpc({ jsonrpc: '2.0', id: 6, method: 'tools/list', params: {} });
  assert.equal(rateLimited.status, 429);
  assert.equal(rateLimited.headers.get('retry-after'), '60');
});

test('2025-era MCP clients can publish HTML above the SDK default 4 MiB body limit, and bodies above 6 MiB are rejected', async (t) => {
  const { db, ownerJwt, fetchMcp, rpc } = await createMcpFixture(t, {
    env: { MAX_MCP_HTML_BYTES: String(5 * 1024 * 1024) },
  });

  const html = `<p>${'a'.repeat(4.5 * 1024 * 1024)}</p>`;
  const res = await rpc(toolCall(1, 'publish_html', { title: 'Large', project: 'P1', html }));
  assert.equal(res.status, 200);
  const result = res.json.result as { isError?: boolean; structuredContent?: { document_id: string } };
  assert.notEqual(result.isError, true);
  assert.ok(result.structuredContent?.document_id);
  assert.equal(db.count('documents'), 1);

  // Chunked body (no Content-Length) above MAX_MCP_REQUEST_BODY_BYTES is still rejected.
  const oversized = new TextEncoder().encode(JSON.stringify({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'publish_html', arguments: { title: 'Too large', project: 'P1', html: `<p>${'a'.repeat(6.5 * 1024 * 1024)}</p>` } },
  }));
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(oversized);
      controller.close();
    },
  });
  const tooLarge = await fetchMcp(
    new Request(MCP_URL, {
      method: 'POST',
      headers: {
        host: 'my-library-mcp.example.workers.dev',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': '2025-03-26',
        'cf-access-jwt-assertion': ownerJwt.token,
      },
      body: stream,
      duplex: 'half',
    } as RequestInit),
  );
  assert.equal(tooLarge.status, 413);
  assert.equal(db.count('documents'), 1);
});

test('MCP accepts Unicode-escaped Japanese HTML within the original file size limit', async (t) => {
  const { ownerJwt, fetchMcp, r2 } = await createMcpFixture(t, { env: { MAX_MCP_HTML_BYTES: '5242880' } });
  const html = '<p>' + 'あ'.repeat(1_400_000) + '</p>';
  const body = JSON.stringify(toolCall(1, 'publish_html', { title: 'Title', project: 'P', html })).replaceAll('あ', '\\u3042');
  const response = await fetchMcp(new Request(MCP_URL, {
    method: 'POST',
    headers: {
      host: 'my-library-mcp.example.workers.dev',
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-03-26',
      'cf-access-jwt-assertion': ownerJwt.token,
    },
    body,
  }));
  assert.equal(response.status, 200);
  await response.text();
  assert.equal(r2.objects.size, 1);
  assert.ok([...r2.objects.values()][0] === html);
});
