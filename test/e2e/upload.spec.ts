import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { test, desktop } from './fixtures.js';
import {
  ADMIN_ORIGIN, chooseInRowMenu, documentRow, favoriteMark, readerFrame, sampleDocumentHtml, unreadMark, writeDocument,
} from './helpers.js';

test.describe('HTML upload and replacement', () => {
  test.use(desktop);

  for (const startsWithBom of [true, false]) {
    test(`preserves HTML bytes when ${startsWithBom ? 'removing' : 'adding'} a UTF-8 BOM on replacement`, async ({ ownerPage: page }) => {
      const title = `原本確認-${crypto.randomUUID()}`;
      const original = Buffer.from(`${startsWithBom ? '\uFEFF' : ''}<!doctype html>\r\n<title>${title}</title>\r\n<p>初版</p>\r\n`);
      const revised = Buffer.from(`${startsWithBom ? '' : '\uFEFF'}<!doctype html>\n<title>${title}</title>\r<p>改訂版𠮷</p>\n`);
      const file = page.locator('#upload-file-input');
      const submit = page.locator('#upload-submit');
      const selectHtml = (buffer: Buffer) => file.setInputFiles({ name: 'original.html', mimeType: 'text/html', buffer });

      await page.goto(ADMIN_ORIGIN);
      await page.locator('#upload-open').click();
      await selectHtml(original);
      await expect(page.locator('#upload-title-input')).toHaveValue(title);
      const project = page.locator('#upload-project-select');
      if (await project.isVisible()) await project.selectOption({ label: '＋ 新しいプロジェクト' });
      await page.locator('#upload-project-new').fill(title);
      const endpoint = `${ADMIN_ORIGIN}/api/owner/documents`;
      const created = page.waitForResponse(res => res.url() === endpoint && res.request().method() === 'POST');
      await submit.click();
      const createResponse = await created;
      expect(createResponse.status()).toBe(201);
      const { document: doc } = await createResponse.json();
      const download = async () => {
        const response = await page.request.get(`${ADMIN_ORIGIN}/d/${doc.id}/download`);
        expect(response.status()).toBe(200);
        return response.body();
      };
      expect(doc.sizeBytes).toBe(original.length);
      expect(await download()).toEqual(original);

      await chooseInRowMenu(documentRow(page, doc.id), 'replace');
      await selectHtml(Buffer.concat([Buffer.from('\uFEFF<p>'), Buffer.from([0xff]), Buffer.from('</p>')]));
      await expect(page.locator('#upload-modal-error')).toContainText('UTF-8');
      await expect(submit).toBeDisabled();
      await selectHtml(revised);
      const replaced = page.waitForResponse(`${endpoint}/${doc.id}/content`);
      await submit.click();
      const replaceResponse = await replaced;
      expect(replaceResponse.status()).toBe(200);
      expect((await replaceResponse.json()).document.sizeBytes).toBe(revised.length);
      expect(await download()).toEqual(revised);
    });
  }

  test('the console and Admin API accept exactly 5 MiB and reject one byte more', async ({ ownerPage: page }) => {
    const limit = 5 * 1024 * 1024;
    const buffer = Buffer.alloc(limit + 1, ' ');
    buffer.write('<p>本文</p>');
    const url = `${ADMIN_ORIGIN}/api/owner/documents`;
    const project = `容量確認-${Date.now().toString(36)}`;
    await page.goto(`${ADMIN_ORIGIN}/`);
    await page.locator('#upload-open').click();
    await expect(page.locator('.dropzone-sub')).toContainText('5MB');
    const file = page.locator('#upload-file-input');
    await file.setInputFiles({ name: 'over.html', mimeType: 'text/html', buffer });
    await expect(page.locator('#upload-modal-error')).toContainText('5MB');
    await expect(page.locator('#upload-submit')).toBeDisabled();
    const rejected = await page.request.post(url, {
      headers: { 'x-my-library-client': 'console', origin: ADMIN_ORIGIN, 'sec-fetch-site': 'same-origin' },
      data: { project, title: '超過', html: buffer.toString() },
    });
    expect(rejected.status()).toBe(413);

    await file.setInputFiles({ name: 'limit.html', mimeType: 'text/html', buffer: buffer.subarray(0, limit) });
    await expect(page.locator('#upload-file-meta')).toHaveText('limit.html');
    await expect(page.locator('#upload-modal-error')).toBeEmpty();
    const select = page.locator('#upload-project-select');
    if (await select.isVisible()) await select.selectOption({ label: '＋ 新しいプロジェクト' });
    await page.locator('#upload-project-new').fill(project);
    const saved = page.waitForResponse((res) => res.url() === url && res.request().method() === 'POST');
    await page.locator('#upload-submit').click();
    const response = await saved;
    expect(response.status()).toBe(201);
    expect((await response.json()).document.sizeBytes).toBe(limit);
  });

  test('uploads a new HTML file and replaces an existing document body from the Admin Console', async ({ ownerPage: page }) => {
    const suffix = Date.now().toString(36);
    const project = `直接アップロード-${suffix}`;
    const titleV1 = `ローカルHTML初版-${suffix}`;
    const titleV2 = `ローカルHTML改訂-${suffix}`;
    const htmlV1 = sampleDocumentHtml(titleV1, `管理画面から直接アップロードした本文-${suffix}`);
    const htmlV2 = sampleDocumentHtml(titleV2, `管理画面から差し替えた改訂本文-${suffix}`);

    await page.goto(`${ADMIN_ORIGIN}/`);
    await page.locator('#upload-open').click();
    await expect(page.locator('#upload-modal-backdrop')).toBeVisible();
    await expect(page.locator('#upload-submit')).toBeDisabled();

    // Attach HTML file -> title auto-populates from <title>.
    await page.locator('#upload-file-input').setInputFiles({
      name: 'report-v1.html',
      mimeType: 'text/html',
      buffer: Buffer.from(htmlV1, 'utf8'),
    });
    await expect(page.locator('#upload-title-input')).toHaveValue(titleV1);
    await expect(page.locator('#upload-file-meta')).toContainText('report-v1.html');

    const projectSelect = page.locator('#upload-project-select');
    if (await projectSelect.isVisible()) {
      await projectSelect.selectOption({ label: '＋ 新しいプロジェクト' });
    }
    await page.locator('#upload-project-new').fill(project);
    await page.locator('#upload-optional-fields summary').click();
    await page.locator('#upload-summary-input').fill('管理画面からのアップロード確認');
    await page.locator('#upload-tags-input').fill('直接登録, テスト');
    await expect(page.locator('#upload-submit')).toBeEnabled();
    await page.locator('#upload-submit').click();

    await expect(page.locator('#upload-modal-backdrop')).toBeHidden();
    const row = page.locator('.row-wrap').filter({ hasText: project });
    await expect(row).toBeVisible();
    await expect(row.locator('.proj')).toHaveText(project);
    await expect(row.locator('.t')).toHaveText(titleV1);
    await expect(unreadMark(row)).toBeVisible();
    // The new document opens beside the list, and its summary and tags can be searched.
    await expect(readerFrame(page).locator('h1')).toHaveText(titleV1);
    await page.locator('#q').fill('管理画面からのアップロード確認');
    await expect(row.locator('.snippet')).toContainText('管理画面からのアップロード確認');
    await page.locator('#q').fill('直接登録');
    await expect(row.locator('.tag')).toHaveText('#直接登録');
    await page.locator('#search-clear').click();
    await expect(row.locator('.tag')).toHaveCount(0);

    const docId = await row.getAttribute('data-doc-id');
    assert.ok(docId, 'Uploaded document must have a data-doc-id');
    const viewerHref = await row.locator('a.row').getAttribute('href');
    assert.ok(viewerHref, 'Uploaded document must have a viewer URL');

    // Favorite, and mark read via Viewer before replacing.
    await chooseInRowMenu(row, 'favorite');
    await expect(favoriteMark(row)).toBeVisible();

    await page.goto(viewerHref);
    await expect(page.frameLocator('#document-sandbox').locator('h1')).toHaveText(titleV1);
    await page.getByRole('button', { name: '既読にして戻る' }).click();
    await page.waitForURL(`${ADMIN_ORIGIN}/`);
    await expect(documentRow(page, docId)).toBeVisible();
    await expect(unreadMark(documentRow(page, docId))).toHaveCount(0);

    // Replace existing HTML via row menu -> URL and favorite stay intact and doc becomes unread again.
    await expect(row).toHaveAttribute('data-doc-id', docId);
    await chooseInRowMenu(row, 'replace');
    await expect(page.locator('#upload-modal-title')).toHaveText('HTMLファイルを差し替え');
    await expect(page.locator('#upload-title-input')).toHaveValue(titleV1);

    await page.locator('#upload-file-input').setInputFiles({
      name: 'report-v2.html',
      mimeType: 'text/html',
      buffer: Buffer.from(htmlV2, 'utf8'),
    });
    await page.locator('#upload-title-input').fill(titleV2);
    await page.locator('#upload-submit').click();

    await expect(page.locator('#upload-modal-backdrop')).toBeHidden();
    const replacedRow = documentRow(page, docId);
    await expect(replacedRow).toBeVisible();
    await expect(replacedRow.locator('.t')).toHaveText(titleV2);
    await expect(unreadMark(replacedRow)).toBeVisible();
    await expect(favoriteMark(replacedRow)).toBeVisible();
    expect(await replacedRow.locator('a.row').getAttribute('href')).toBe(viewerHref);
    await expect(readerFrame(page).locator('h1')).toHaveText(titleV2);

    await page.goto(viewerHref);
    const frame = page.frameLocator('#document-sandbox');
    await expect(frame.locator('h1')).toHaveText(titleV2);
    await expect(frame.locator('.lead')).toContainText(`管理画面から差し替えた改訂本文-${suffix}`);
  });

  test('upload retries, out-of-order state responses, and list failures leave the console consistent', async ({ ownerPage: page }) => {
    const suffix = Date.now().toString(36);
    const project = `再送確認-${suffix}`;
    const keyword = `復帰確認${suffix}`;
    const searched = await writeDocument('publish_html', {
      project, title: `検索対象 ${keyword}`, html: sampleDocumentHtml(`検索対象 ${keyword}`, '本文'),
    });

    const searchedRow = documentRow(page, searched.document_id);
    await page.goto(`${ADMIN_ORIGIN}/`);
    await expect(searchedRow).toBeVisible();

    // A file that is not UTF-8 is rejected instead of being saved garbled.
    await page.locator('#upload-open').click();
    await page.locator('#upload-file-input').setInputFiles({
      name: 'sjis.html',
      mimeType: 'text/html',
      // "<title>日本語</title>" encoded as Shift_JIS.
      buffer: Buffer.concat([
        Buffer.from('<!doctype html><meta charset="Shift_JIS"><title>'),
        Buffer.from([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea]),
        Buffer.from('</title><p>x</p>'),
      ]),
    });
    await expect(page.locator('#upload-modal-error')).toContainText('UTF-8');
    await expect(page.locator('#upload-submit')).toBeDisabled();

    // Retrying after the first response was lost returns the document registered by the first try.
    const title = `再送資料-${suffix}`;
    await page.locator('#upload-file-input').setInputFiles({
      name: 'retry.html', mimeType: 'text/html', buffer: Buffer.from(sampleDocumentHtml(title, '再送本文'), 'utf8'),
    });
    await expect(page.locator('#upload-title-input')).toHaveValue(title);
    await page.locator('#upload-project-select').selectOption({ label: project });
    let dropResponse = true;
    const uploadHeld = Promise.withResolvers<void>();
    await page.route(`${ADMIN_ORIGIN}/api/owner/documents`, async (route) => {
      if (route.request().method() !== 'POST' || !dropResponse) return route.continue();
      dropResponse = false;
      await route.fetch();
      await uploadHeld.promise;
      await route.abort('connectionreset');
    });
    await page.locator('#upload-submit').click();
    try {
      await expect(page.locator('#upload-cancel')).toBeDisabled();
      await expect(page.locator('#upload-submit')).toBeDisabled();
      await expect(page.locator('#upload-file-input')).toBeDisabled();
      await expect(page.locator('#upload-title-input')).toBeDisabled();
      await page.locator('#upload-dropzone').evaluate((zone) => {
        const dataTransfer = new DataTransfer();
        dataTransfer.items.add(new File([], 'empty.html'));
        zone.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true }));
      });
      await page.keyboard.press('Escape');
      await expect(page.locator('#upload-file-meta')).toHaveText('retry.html');
      await expect(page.locator('#upload-modal-backdrop')).toBeVisible();
    } finally {
      uploadHeld.resolve();
    }
    await expect(page.locator('#upload-modal-error')).not.toBeEmpty();
    await expect(page.locator('#upload-cancel')).toBeEnabled();
    await expect(page.locator('#upload-file-input')).toBeEnabled();
    await expect(page.locator('#upload-title-input')).toBeEditable();
    await page.locator('#upload-submit').click();
    await expect(page.locator('#upload-modal-backdrop')).toBeHidden();
    const uploaded = page.locator(`.row-wrap:has(.t:text-is("${title}"))`);
    await expect(uploaded).toHaveCount(1);
    const uploadedId = await uploaded.getAttribute('data-doc-id');
    assert.ok(uploadedId, 'Uploaded document must have a data-doc-id');

    const uploadedRow = documentRow(page, uploadedId);

    // A slow favorite response can't overwrite the read state applied after it.
    const favoriteHeld = Promise.withResolvers<void>();
    await page.route(`${ADMIN_ORIGIN}/api/owner/documents/${uploadedId}/state`, async (route) => {
      if (!('isFavorite' in route.request().postDataJSON())) return route.continue();
      const response = await route.fetch();
      await favoriteHeld.promise;
      await route.fulfill({ response });
    });
    const stateDone = (key: string) => page.waitForResponse((res) => res.url().endsWith(`/${uploadedId}/state`)
      && key in (res.request().postDataJSON() ?? {}));
    const bothDone = Promise.all([stateDone('isFavorite'), stateDone('isRead')]);
    await chooseInRowMenu(uploadedRow, 'favorite');
    await chooseInRowMenu(uploadedRow, 'read-toggle');
    // Give a read sent alongside the held favorite time to land first, as on a slow network.
    await page.waitForTimeout(300);
    favoriteHeld.resolve();
    await bothDone;
    // Let the last response's handler run before checking that nothing reverted the row.
    await page.waitForTimeout(300);
    await expect(unreadMark(uploadedRow)).toHaveCount(0);
    await expect(favoriteMark(uploadedRow)).toBeVisible();

    // When the list fails to load after a search closes, the search results aren't shown as the full list.
    await page.locator('#q').fill(keyword);
    await expect(uploadedRow).toHaveCount(0);
    await expect(searchedRow).toBeVisible();
    let failList = true;
    const isPlainList = (url: URL) => url.pathname === '/api/owner/documents'
      && url.searchParams.get('filter') === 'all' && !url.searchParams.has('q');
    await page.route(isPlainList, (route) => (failList
      ? route.fulfill({ status: 503, json: { error: '一覧の通信エラー' } })
      : route.continue()));
    await page.locator('#search-clear').click();
    await expect(page.locator('#tiles')).toContainText('一覧の通信エラー');
    await expect(searchedRow).toHaveCount(0);
    await expect(page.locator('#chips .n:visible')).toHaveCount(0);
    await page.locator('[data-filter="all"]').click();
    await expect(searchedRow).toHaveCount(0);
    failList = false;
    await page.getByRole('button', { name: '再読み込み' }).click();
    await expect(uploadedRow).toBeVisible();
    await expect(searchedRow).toBeVisible();
    await expect(page.locator('#chips .n:visible')).toHaveCount(2);
  });
});
