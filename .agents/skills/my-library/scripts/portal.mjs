const VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26'];
const INVALID_RESPONSE = 'MCP Portal の応答を確認できませんでした。';

export class PortalError extends Error {}

function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new PortalError(INVALID_RESPONSE);
  }
}

async function readMessage(response, id) {
  const type = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
  if (type !== 'application/json' && type !== 'text/event-stream') {
    await response.body?.cancel();
    throw new PortalError(INVALID_RESPONSE);
  }

  let buffer = '';
  let size = 0;
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    size += chunk.length;
    if (size > 128 * 1024) throw new PortalError(INVALID_RESPONSE);
    buffer += chunk;
    if (type === 'application/json') continue;

    const events = buffer.split(/\r?\n\r?\n|\r\r/);
    buffer = events.pop();
    for (const event of events) {
      const data = event.split(/\r\n|\r|\n/).filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).replace(/^ /, '')).join('\n');
      if (!data.trim()) continue;
      const message = parse(data);
      if (message?.id === id) return message;
    }
  }
  if (type === 'application/json' && buffer.trim()) return parse(buffer);
  throw new Error('応答が途中で終了しました。');
}

async function result(response, id) {
  const message = await readMessage(response, id);
  if (message?.jsonrpc !== '2.0' || message.id !== id || message.error !== undefined ||
      !message.result || typeof message.result !== 'object') {
    throw new PortalError(INVALID_RESPONSE);
  }
  return message.result;
}

async function send({ portalUrl, viewerOrigin, clientId, clientSecret }, body) {
  const headers = new Headers({
    'CF-Access-Client-Id': clientId,
    'CF-Access-Client-Secret': clientSecret,
    'Content-Type': 'application/json',
    Accept: 'application/json, text/event-stream',
  });
  const signal = AbortSignal.timeout(30_000);
  async function post(payload) {
    const response = await fetch(portalUrl, { method: 'POST', headers, body: payload, redirect: 'manual', signal });
    if (response.ok) return response;
    await response.body?.cancel();
    if ([408, 500, 502, 503, 504, 520, 522, 524].includes(response.status)) throw new Error('一時的な通信エラーです。');
    if ([401, 403].includes(response.status)) throw new PortalError('MCP Portal の認証とアクセス権を確認してください。');
    if (response.status === 413) throw new PortalError('送信サイズの上限を超えました。HTML を小さくしてください。');
    if (response.status === 429) throw new PortalError('利用回数の上限に達しました。時間をおいて再試行してください。');
    throw new PortalError(`MCP Portal にリクエストを拒否されました（HTTP ${response.status}）。`);
  }

  const init = await post(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: VERSIONS[0], capabilities: {}, clientInfo: { name: 'my-library', version: '1.0.0' } },
  }));
  const { protocolVersion } = await result(init, 1);
  if (!VERSIONS.includes(protocolVersion)) throw new PortalError(INVALID_RESPONSE);
  headers.set('MCP-Protocol-Version', protocolVersion);
  const session = init.headers.get('Mcp-Session-Id');
  if (session) headers.set('Mcp-Session-Id', session);
  const ack = await post(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  await ack.body?.cancel();

  const reply = await result(await post(body), 2);
  return publication(reply, viewerOrigin);
}

function publication(reply, viewerOrigin) {
  const text = reply.content?.[0];
  if (reply.isError === true) {
    const status = text?.type === 'text' && parse(text.text)?.status;
    if (status === 409) throw new PortalError('登録キーが別の内容で使われています。初回の原本と引数を確認してください。');
    if (status === 429) throw new PortalError('書き込み上限に達しました。時間をおいて再試行してください。');
    throw new PortalError('My Library が登録を拒否しました。入力内容を確認してください。');
  }
  if (reply.isError !== undefined && reply.isError !== false) throw new PortalError(INVALID_RESPONSE);
  const data = reply.structuredContent ?? (text?.type === 'text' && parse(text.text));
  const { document_id, created, url } = data ?? {};
  if (typeof document_id !== 'string' || !/^[A-Za-z0-9_-]{6,64}$/.test(document_id) ||
      typeof created !== 'boolean' || url !== `${viewerOrigin}/d/${document_id}`) {
    throw new PortalError(INVALID_RESPONSE);
  }
  return { document_id, created, url };
}

export async function publish(config, args) {
  const body = JSON.stringify({
    jsonrpc: '2.0', id: 2, method: 'tools/call',
    params: { name: 'my-library_publish_html', arguments: args },
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await send(config, body);
    } catch (error) {
      if (error instanceof PortalError) throw error;
    }
  }
  throw new PortalError('登録結果を確認できませんでした。同じ内容と登録キーで再試行してください。');
}
