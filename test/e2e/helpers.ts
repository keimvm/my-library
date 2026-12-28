import { expect, type BrowserContext, type Locator, type Page } from '@playwright/test';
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

/** Rows carry a mark only while a document is unread or a favorite. */
export const unreadMark = (row: Locator) => row.getByRole('img', { name: '未読', exact: true });
export const favoriteMark = (row: Locator) => row.getByRole('img', { name: 'お気に入り', exact: true });

export type RowMenuItem = 'read-toggle' | 'favorite' | 'info' | 'move' | 'replace' | 'download' | 'ask-ai' | 'delete' | 'restore' | 'purge';

/**
 * Opens a row's menu from the keyboard, which works at every screen size. The pointer ways to open it
 * (right click, a long press and the bar) have their own tests in reader.spec.ts.
 */
export async function chooseInRowMenu(row: Locator, item: RowMenuItem) {
  await row.locator('[data-action="menu"]').press('Enter');
  await pressMenuItem(row.page().locator(`#menu-${item}`));
}

/** `press` alone would send the key even while the menu is still closed. */
export async function pressMenuItem(item: Locator) {
  await expect(item).toBeVisible();
  await item.press('Enter');
}

/**
 * Picks a project, a `#tag` or an order from the filter menu beside the tabs, and waits for its list.
 * Until the list arrives there is no next document, so J and K do nothing.
 */
export async function chooseScope(page: Page, name: string) {
  await page.locator('#scope-open').click();
  await pressMenuItem(page.locator('#choice-menu .menu-item').filter({ has: page.getByText(name, { exact: true }) }));
  await expect(page.locator('#tiles')).toHaveAttribute('aria-busy', 'false');
}

/** Open the trash from the settings menu. */
export async function openTrash(page: Page) {
  await page.locator('#brand').click();
  await pressMenuItem(page.locator('#menu-trash'));
}

/** The search field. On a phone a button at the foot of the page brings it. */
export async function searchField(page: Page) {
  const open = page.locator('#find-open');
  if (!await page.locator('#q').isVisible()) await open.click();
  return page.locator('#q');
}

/** The document shown beside the list (or over it in a narrow window), inside its own sandbox. */
export const readerFrame = (page: Page) => page.frameLocator('#stage iframe.on').frameLocator('#document-sandbox');

/** Back to the cards. The tabs ignore presses for 0.4 s, so a double tap on "back" cannot hit one. */
export async function leaveReader(page: Page) {
  await page.locator('#reader-back').click();
  await expect(page.locator('body')).not.toHaveClass(/reading/);
  await page.waitForTimeout(450);
}

export function scrollListToEnd(page: Page) {
  return page.locator('#scroll').evaluate((el) => el.scrollTo(0, el.scrollHeight));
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
