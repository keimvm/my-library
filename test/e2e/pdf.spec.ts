import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect } from '@playwright/test';
import { test } from './fixtures.js';
import {
  ADMIN_ORIGIN, VIEWER_ORIGIN, chooseInRowMenu, documentRow, favoriteMark, leaveReader, mcpPost, openTrash, pressMenuItem, unreadMark,
} from './helpers.js';
import { toolCall } from '../mcp.js';
import { samplePdf } from '../pdf.js';

test('upload, manage, replace and download a private PDF without exposing it as HTML', async ({ ownerPage: page, request, browserName, isMobile }) => {
  const endpoint = `${ADMIN_ORIGIN}/api/owner/documents`;
  const title = `報告書-${crypto.randomUUID()}`;
  const pdf = samplePdf();
  const input = page.locator('#upload-file-input');
  const submit = page.locator('#upload-submit');
  await page.goto(ADMIN_ORIGIN);
  if (browserName === 'chromium') {
    await page.evaluate(({ name, bytes }) => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File([new Uint8Array(bytes)], name, { type: 'application/pdf' }));
      window.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
    }, { name: title + '.pdf', bytes: [...pdf] });
  } else {
    await page.locator('#upload-open').click();
    await expect(input).toHaveAttribute('accept', /\.pdf/);
    await input.setInputFiles({ name: title + '.pdf', mimeType: 'application/pdf', buffer: pdf });
  }
  await expect(page.locator('#upload-title-input')).toHaveValue(title);
  const select = page.locator('#upload-project-select');
  if (await select.isVisible()) await select.selectOption({ label: '＋ 新しいプロジェクト' });
  await page.locator('#upload-project-new').fill('報告');
  await page.locator('#upload-optional-fields summary').click();
  await page.locator('#upload-summary-input').fill('売上の集計');
  await page.locator('#upload-tags-input').fill('月次, 集計');
  const saved = page.waitForResponse(res => res.url() === endpoint && res.request().method() === 'POST');
  await submit.click();
  const response = await saved;
  expect(response.status()).toBe(201);
  expect(response.request().headers()['content-type']).toBe('application/pdf');
  const { document: { id, viewerUrl } } = await response.json();
  const row = documentRow(page, id);
  const menu = row.locator('[data-action=menu]');
  await expect(row.locator('.sheet b')).toHaveText('PDF');
  await expect(row.locator('a.row')).toHaveAttribute('href', viewerUrl);
  for (const origin of [ADMIN_ORIGIN, VIEWER_ORIGIN]) {
    for (const suffix of ['', '/download']) {
      const url = `${origin}/d/${id}${suffix}`;
      expect((await request.get(url)).status()).toBe(401);
      expect((await request.head(url)).status()).toBe(401);
      const result = await page.request.get(url);
      expect(result.headers()['content-type']).toBe('application/pdf');
      expect(result.headers()['content-disposition']).toMatch(suffix ? /^attachment;/ : /^inline;/);
      expect(result.headers()['cache-control']).toContain('no-store');
      expect(result.headers()['x-content-type-options']).toBe('nosniff');
      expect(result.headers()['accept-ranges']).toBe('bytes');
      expect(await result.body()).toEqual(pdf);

      const options = { headers: { Range: 'bytes=10-13' } };
      expect((await request.get(url, options)).status()).toBe(401);
      const head = await page.request.head(url, options);
      expect(head.status()).toBe(200);
      expect(head.headers()['content-length']).toBe(String(pdf.length));
      expect(head.headers()['content-range']).toBeUndefined();
      const part = await page.request.get(url, options);
      expect(part.status()).toBe(206);
      for (const name of ['accept-ranges', 'cache-control', 'content-disposition', 'content-security-policy', 'content-type', 'etag']) {
        expect(part.headers()[name]).toBe(result.headers()[name]);
      }
      expect(part.headers()['content-range']).toBe(`bytes 10-13/${pdf.length}`);
      expect(part.headers()['content-length']).toBe('4');
      expect(await part.body()).toEqual(pdf.subarray(10, 14));
    }
  }
  const outside = await page.request.get(viewerUrl, { headers: { Range: `bytes=${pdf.length}-` } });
  expect(outside.status()).toBe(416);
  expect(outside.headers()['content-range']).toBe(`bytes */${pdf.length}`);
  expect(await outside.body()).toHaveLength(0);
  const search = await mcpPost(toolCall(1, 'search_documents', { query: title }));
  expect(search.json.result).toMatchObject({ structuredContent: { documents: [] } });
  for (const [tool, changes] of [
    ['get_document', {}], ['update_document', { html: '<p>HTML</p>' }],
    ['edit_document', { expected_version: 1, edits: [{ old_str: 'revision', new_str: 'v' }] }],
  ] as const) {
    const { json } = await mcpPost(toolCall(2, tool, { document_id: id, ...changes }));
    expect(json.result).toMatchObject({ isError: true });
  }

  await page.addInitScript(() => Object.defineProperty(Navigator.prototype, 'standalone', { get: () => true }));
  await page.reload();
  await expect(row.locator('a.row')).toHaveAttribute('href', viewerUrl);
  // On a phone the new document covers the list, also after a reload.
  if (isMobile) await leaveReader(page);
  await expect(unreadMark(row)).toBeVisible();
  await chooseInRowMenu(row, 'favorite');
  await menu.press('Enter');
  await expect(page.locator('#menu-read-toggle')).toBeVisible();
  await expect(page.locator('#menu-ask-ai')).toBeHidden();
  await pressMenuItem(page.locator('#menu-read-toggle'));
  await expect(unreadMark(row)).toHaveCount(0);
  await chooseInRowMenu(row, 'move');
  await page.locator('#move-project-new').fill('保管先');
  await page.locator('#move-submit').click();
  await expect(row.locator('.proj')).toHaveText('保管先');

  await menu.press('Enter');
  await pressMenuItem(page.getByRole('menuitem', { name: 'PDFを差し替え…' }));
  await input.setInputFiles({ name: 'wrong.html', mimeType: 'text/html', buffer: Buffer.from('<p>Wrong</p>') });
  await expect(submit).toBeDisabled();
  const replacement = samplePdf(2);
  await input.setInputFiles({ name: 'new.pdf', mimeType: 'application/pdf', buffer: replacement });
  await submit.click();
  await expect(page.locator('#upload-modal-backdrop')).toBeHidden();
  if (isMobile) await leaveReader(page);
  await expect(unreadMark(row)).toBeVisible();
  await expect(favoriteMark(row)).toBeVisible();
  await expect(row.locator('a.row')).toHaveAttribute('href', viewerUrl);
  expect(await (await page.request.get(viewerUrl)).body()).toEqual(replacement);
  await menu.press('Enter');
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    pressMenuItem(page.getByRole('menuitem', { name: 'PDFをダウンロード' })),
  ]);
  expect(download.suggestedFilename()).toBe(title + '.pdf');
  expect(readFileSync(await download.path())).toEqual(replacement);
  await chooseInRowMenu(row, 'delete');
  await expect(row).toHaveCount(0);
  await openTrash(page);
  await expect(row.locator('.sheet b')).toHaveText('PDF');
  expect((await page.request.get(viewerUrl + '/download')).status()).toBe(404);
  expect((await page.request.get(viewerUrl + '/download', { headers: { Range: 'bytes=0-9' } })).status()).toBe(404);
  expect(await (await page.request.get(viewerUrl)).body()).toEqual(replacement);
  await row.locator('[data-action=restore]').click();
  await expect(row).toHaveCount(0);
  await page.locator('#trash-close').click();
  await expect(row.locator('a.row')).toHaveAttribute('href', viewerUrl);
  expect(await (await page.request.get(viewerUrl + '/download')).body()).toEqual(replacement);
});

test('the upload form sends exactly 50 MiB of PDF bytes and rejects one extra byte', async ({ ownerPage: page }) => {
  const limit = 50 * 1024 * 1024;
  const pdf = samplePdf();
  const index = pdf.indexOf('startxref');
  const title = `large-${crypto.randomUUID()}`;
  await page.goto(ADMIN_ORIGIN);
  await page.locator('#upload-open').click();
  const select = page.locator('#upload-project-select');
  if (await select.isVisible()) await select.selectOption({ label: '＋ 新しいプロジェクト' });
  await page.locator('#upload-project-new').fill('サイズ検証');
  const pick = (size: number) => page.locator('#upload-file-input').evaluate((input: HTMLInputElement, args) => {
    const bytes = new Uint8Array(args.pdf);
    const padding = new Uint8Array(args.size - bytes.length).fill(32);
    const files = new DataTransfer();
    files.items.add(new File([
      bytes.subarray(0, args.index), padding, bytes.subarray(args.index),
    ], args.title + '.pdf', { type: 'application/pdf' }));
    input.files = files.files;
    input.dispatchEvent(new Event('change'));
  }, { size, pdf: [...pdf], index, title });
  await pick(limit + 1);
  await expect(page.locator('#upload-modal-error')).toContainText('50');
  await expect(page.locator('#upload-submit')).toBeDisabled();
  await pick(limit);
  const saved = page.waitForResponse(res => res.url() === ADMIN_ORIGIN + '/api/owner/documents' && res.request().method() === 'POST');
  await page.locator('#upload-submit').click();
  expect((await saved).status()).toBe(201);
  const row = page.locator('.row-wrap').filter({ hasText: title });
  const id = await row.getAttribute('data-doc-id');
  const tail = await page.request.get(`${VIEWER_ORIGIN}/d/${id}`, { headers: { Range: 'bytes=-16' } });
  expect(tail.status()).toBe(206);
  expect(tail.headers()['content-range']).toBe(`bytes ${limit - 16}-${limit - 1}/${limit}`);
  expect(tail.headers()['content-length']).toBe('16');
  expect(await tail.body()).toEqual(pdf.subarray(-16));
  const restored = await page.evaluate(async id => {
    const response = await fetch(`/d/${id}/download`);
    const bytes = await response.arrayBuffer();
    return { size: bytes.byteLength, digest: [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))] };
  }, id);
  const expected = createHash('sha256').update(pdf.subarray(0, index))
    .update(Buffer.alloc(limit - pdf.length, 32)).update(pdf.subarray(index)).digest();
  expect(restored).toEqual({ size: limit, digest: [...expected] });
});
