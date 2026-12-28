/** What the tests of the reading pane share. */
import { expect, type BrowserContext, type Page } from '@playwright/test';
import { samplePdf } from '../pdf.js';
import {
  ADMIN_ORIGIN, documentRow, pressMenuItem, readerFrame, sampleDocumentHtml, writeDocument, type RowMenuItem,
} from './helpers.js';

export const ownerHeaders = { 'x-my-library-client': 'console', origin: ADMIN_ORIGIN, 'sec-fetch-site': 'same-origin' };
export const patchState = `${ADMIN_ORIGIN}/api/owner/documents/*/state`;
export const openTitle = (page: Page) => page.locator('#reader-name b');
export const readButton = (page: Page) => page.locator('#reader-read');
export const toast = (page: Page) => page.locator('#toast');
/** The bar ignores a second press right after a new document appeared under the pointer. */
export const afterDoublePressGuard = (page: Page) => page.waitForTimeout(450);

/** Publishes documents of one new project. The last one is the newest and comes first in the list. */
export async function publishProject(name: string, titles: string[], html = (title: string) => sampleDocumentHtml(title, `${title}の本文`)) {
  const project = `${name}-${crypto.randomUUID().slice(0, 8)}`;
  const docs = [];
  for (const title of titles) docs.push(await writeDocument('publish_html', { project, title, html: html(title) }));
  return { project, docs: docs.reverse() };
}

export const openRow = (page: Page, id: string) => documentRow(page, id).locator('a.row').click();
/** The console asks for changes whenever its page comes back into view. */
export const returnToPage = (page: Page) => page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
export const newerButton = (page: Page) => page.getByRole('button', { name: '更新されました。最新版を表示' });
export const inputDocument = (script = '') => `<!doctype html><title>入力</title><h1>入力</h1><input aria-label="欄">${script}`;

/** Saves past the open page, as another device would. */
export async function savePdf(page: Page, revision: number, method: 'POST' | 'PUT', path: string, metadata: Record<string, unknown>) {
  const body = samplePdf(revision);
  const response = await page.request.fetch(`${ADMIN_ORIGIN}/api/owner/documents${path}`, {
    method,
    data: body,
    headers: {
      ...ownerHeaders, 'content-type': 'application/pdf',
      'x-my-library-metadata': encodeURIComponent(JSON.stringify({ ...metadata, sizeBytes: body.length })),
    },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()).document;
}
export async function trashElsewhere(page: Page, id: string) {
  const response = await page.request.post(`${ADMIN_ORIGIN}/api/owner/documents/${id}/trash`, {
    headers: ownerHeaders, data: { expectedVersion: 1 },
  });
  expect(response.ok(), await response.text()).toBe(true);
}
/** Leaves the page for another tab, or comes back to it. */
export const setVisible = (page: Page, visible: boolean) => page.evaluate((state) => {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  document.dispatchEvent(new Event('visibilitychange'));
}, visible ? 'visible' : 'hidden');
/** A request that is held until the test lets it go. */
export function gate() {
  let open = () => {};
  const passed = new Promise<void>((resolve) => { open = resolve; });
  return { open: () => open(), passed };
}
/** One step back can also be one within the document, which `page.goBack()` would wait for in vain. */
export const stepBack = (page: Page) => page.evaluate(() => history.back());
export const linkedDocument = (title: string) => `<!doctype html><title>${title}</title><meta name="viewport" content="width=device-width">
  <h1>${title}</h1><a href="#end">末尾へ</a> <a href="https://example.com/">外へ</a><div style="height:3000px"></div><h2 id="end">末尾</h2>`;
export const addPdf = (page: Page, title: string, project: string) => savePdf(page, 1, 'POST', '', {
  title, project, idempotencyKey: `console:${crypto.randomUUID()}`,
});
/** Where a browser opens a PDF: on the host of the console, not of the viewer. */
export const pdfUrl = (id: string) => `${ADMIN_ORIGIN}/d/${id}`;
/** The test browsers have no PDF viewer and would download the file instead of showing a page. */
export const stubPdf = (context: BrowserContext, id: string) => context.route(pdfUrl(id),
  (route) => route.fulfill({ body: '<title>pdf</title>', contentType: 'text/html' }));

/** Leaves the page, changes something elsewhere and comes back once the list knows. */
export async function whileAway(page: Page, change: () => Promise<unknown>) {
  await setVisible(page, false);
  await change();
  const listed = page.waitForResponse((response) => response.url().startsWith(`${ADMIN_ORIGIN}/api/owner/documents?`));
  await setVisible(page, true);
  await listed;
}
/** One document as the server holds it, wherever it is. */
export async function stored(page: Page, id: string) {
  let found;
  // The server refuses a list that changes while it is read.
  await expect(async () => {
    const response = await page.request.get(
      `${ADMIN_ORIGIN}/api/owner/documents?view=console&filter=trash&limit=1&returnId=${id}`, { headers: ownerHeaders });
    expect(response.ok(), await response.text()).toBe(true);
    found = (await response.json()).returnDocument;
  }).toPass({ timeout: 5000 });
  return found as unknown as {
    title: string; version: number; trashGeneration: number; isRead: boolean; isFavorite: boolean; deletedAt: string | null;
  };
}
/** Each of these requests takes this long, as on a slow line. */
export const slowDown = (page: Page, url: string, ms: number) => page.route(url, async (route) => {
  await new Promise((resolve) => { setTimeout(resolve, ms); });
  await route.continue().catch(() => {});
});
/** The document is there. Only then can it be marked as read. */
export async function onScreen(page: Page, title: string) {
  await expect(readerFrame(page).locator('h1')).toHaveText(title);
  await expect(readButton(page)).toHaveAttribute('aria-busy', 'false');
  // On a phone the document slides in. A press on the way would miss what it aims at.
  await expect(page.locator('#pane')).toHaveCSS('transform', 'none');
}
export const revise = (id: string, title: string) => writeDocument('update_document', {
  document_id: id, title, html: sampleDocumentHtml(title, '改訂した本文'),
});
export const replacePdf = (page: Page, id: string, expectedVersion: number) => savePdf(
  page, expectedVersion + 1, 'PUT', `/${id}/content`, { expectedVersion });
export async function chooseInBarMenu(page: Page, item: RowMenuItem | 'prev' | 'next') {
  await page.locator('#reader-menu').click();
  await pressMenuItem(page.locator(`#menu-${item}`));
}
