import type { BrowserContext, Page } from '@playwright/test';
import { escapeHtmlText } from '../../src/shared/html.js';
import { firstSseJson, toolCall } from '../mcp.js';
import { workerOrigins } from './origins.js';

const { ADMIN_ORIGIN, VIEWER_ORIGIN, MCP_ORIGIN } = workerOrigins();
export { ADMIN_ORIGIN, VIEWER_ORIGIN };
export const MCP_ENDPOINT = `${MCP_ORIGIN}/mcp`;
export const LOCAL_OWNER_TOKEN = 'local-dev-owner-session-token';
export const TEST_SERVICE_ID = 'local-dev-ingest-client-id';
export const TEST_SERVICE_SECRET = 'local-dev-ingest-client-secret';
export const LOCAL_MCP_TOKEN = 'local-dev-mcp-bearer-token';

export function sampleDocumentHtml(title: string, body: string): string {
  const safeTitle = escapeHtmlText(title);
  return `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${safeTitle}</title>
  <style>
    body { margin: 0; padding: 64px 16px 16px; font-family: system-ui, sans-serif; }
    h1 { overflow-wrap: anywhere; }
    figure { margin: 16px 0; }
    svg { display: block; max-width: 100%; height: auto; }
  </style>
</head>
<body>
  <h1>${safeTitle}</h1>
  <p class="lead">${escapeHtmlText(body)}</p>
  <figure>
    <svg width="480" height="64" viewBox="0 0 480 64" role="img" aria-label="横棒グラフ">
      <rect x="0" y="8" width="160" height="16" fill="#5c87b2" />
      <rect x="0" y="40" width="400" height="16" fill="#194c7d" />
    </svg>
    <figcaption>比較の例</figcaption>
  </figure>
</body>
</html>`;
}

export async function loginOwnerContext(context: BrowserContext): Promise<void> {
  for (const [name, origin] of [['Admin', ADMIN_ORIGIN], ['Viewer', VIEWER_ORIGIN]]) {
    const response = await context.request.post(`${origin}/__local_dev/login`, {
      data: { token: LOCAL_OWNER_TOKEN },
    });
    if (!response.ok()) throw new Error(`${name} local login failed: ${response.status()}`);
  }
}

export function documentRow(page: Page, id: string) {
  return page.locator(`.row-wrap[data-doc-id="${id}"]`);
}

export async function mcpPost(
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(MCP_ENDPOINT, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-03-26',
      authorization: `Bearer ${LOCAL_MCP_TOKEN}`,
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const contentType = res.headers.get('content-type') ?? '';
  let json: Record<string, unknown> = {};
  if (contentType.includes('text/event-stream')) {
    const line = firstSseJson(text);
    if (line) json = JSON.parse(line) as Record<string, unknown>;
  } else if (text.trim().startsWith('{')) {
    json = JSON.parse(text) as Record<string, unknown>;
  }
  return { status: res.status, json };
}

export async function writeDocument(name: 'publish_html' | 'update_document', args: Record<string, string>) {
  const { status, json } = await mcpPost(toolCall(1, name, args));
  const result = json.result as { isError?: boolean; content?: { text?: string }[]; structuredContent?: {
    document_id: string; title: string; url: string; project: string; version: number;
  } } | undefined;
  if (status !== 200 || result?.isError || !result?.structuredContent) {
    const detail = result?.content?.[0]?.text ?? JSON.stringify(json.error ?? '');
    throw new Error(`MCP ${name} failed (HTTP ${status}): ${detail}`);
  }
  return result.structuredContent;
}
