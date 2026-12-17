import { readFileSync } from 'node:fs';
import { expect } from '@playwright/test';
import { test, desktop, mobile } from './fixtures.js';
import { ADMIN_ORIGIN, VIEWER_ORIGIN, documentRow, sampleDocumentHtml, writeDocument } from './helpers.js';

test.describe('Document lifecycle and downloads', () => {
  test('permanent deletion succeeds when D1 also removes search chunks and tags', async ({ ownerPage: page }) => {
    const headers = { 'x-my-library-client': 'console', origin: ADMIN_ORIGIN, 'sec-fetch-site': 'same-origin' };
    const endpoint = `${ADMIN_ORIGIN}/api/owner/documents`;
    const created = await page.request.post(endpoint, {
      headers, data: { project: '保管', title: '長文', tags: ['確認'], html: '<p>' + '文'.repeat(405_000) + '巻末</p>' },
    });
    expect(created.status()).toBe(201);
    const { id, viewerUrl } = (await created.json()).document;
    const path = `${endpoint}/${id}`;
    const trashed = await page.request.post(`${path}/trash`, { headers, data: {} });
    expect(trashed.status()).toBe(200);
    const { title, version, trashGeneration } = (await trashed.json()).document;
    const removed = await page.request.delete(path, {
      headers, data: { confirmTitle: title, expectedVersion: version, expectedTrashGeneration: trashGeneration },
    });
    expect(removed.status()).toBe(200);
    expect((await removed.json()).deletedId).toBe(id);
    expect((await page.request.get(viewerUrl)).status()).toBe(404);
  });

  test('downloads the original HTML from the console row menu without marking it read', async ({ ownerPage: page, context, request }) => {
    const title = "確認 / メモ (案's).HTML";
    const html = '\uFEFF' + sampleDocumentHtml(title, 'ダウンロードする本文');
    const doc = await writeDocument('publish_html', { project: 'HTML保存の検証', title, html });
    const documentPath = `/d/${doc.document_id}`;

    for (const origin of [VIEWER_ORIGIN, ADMIN_ORIGIN]) {
      const downloadUrl = `${origin}${documentPath}/download`;
      expect((await request.get(downloadUrl)).status()).toBe(401);

      const head = await context.request.head(downloadUrl);
      expect(head.status()).toBe(200);
      expect(head.headers()['content-type']).toBe('application/octet-stream');
      expect(head.headers()['content-disposition']).toMatch(/^attachment;/);
      expect(head.headers()['cache-control']).toContain('no-store');

      await page.goto(origin + documentPath);
      await expect(page.getByRole('button', { name: '既読にして戻る' })).toBeVisible();
      await expect(page.getByRole('link', { name: 'HTMLをダウンロード' })).toHaveCount(0);
    }

    await page.goto(`${ADMIN_ORIGIN}/`);
    const row = documentRow(page, doc.document_id);
    await row.getByRole('button', { name: `${title}の操作メニュー` }).click();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByRole('menuitem', { name: 'HTMLをダウンロード' }).click(),
    ]);
    expect(download.url()).toBe(`${ADMIN_ORIGIN}${documentPath}/download`);
    expect(download.suggestedFilename()).toBe("確認 _ メモ (案's).html");
    expect(readFileSync(await download.path())).toEqual(Buffer.from(html));
    await expect(page).toHaveURL(`${ADMIN_ORIGIN}/`);
    await expect(page.getByRole('menu', { name: '資料の操作' })).toBeHidden();
    await page.reload();
    await expect(row.getByRole('img', { name: '未読' })).toBeVisible();
  });

  test('full lifecycle across two synced device contexts (Mac + iPhone)', async ({ newOwnerContext }) => {
    const uniqueSuffix = Date.now().toString(36);
    const projectA = `クラウド移行-${uniqueSuffix}`;
    const projectB = `運用改善-${uniqueSuffix}`;
    const titleV1 = `初期設計メモ — クラウド移行の対象範囲と切り替え手順-${uniqueSuffix}`;
    const titleV2 = `改訂設計メモ-${uniqueSuffix}`;
    const bodyOnlyKeyword = `独自検索キーワード${uniqueSuffix}`;

    const html1 = sampleDocumentHtml(titleV1, `この資料の本文には ${bodyOnlyKeyword} が含まれています。`);
    const htmlExtra = sampleDocumentHtml(`別登録資料-${uniqueSuffix}`, '別の資料として独立登録される確認用です。');

    const reg1 = await writeDocument('publish_html', { project: projectA, title: titleV1, html: html1 });
    const reg2 = await writeDocument('publish_html', { project: projectA, title: `別登録資料-${uniqueSuffix}`, html: htmlExtra });
    expect(reg1.document_id).not.toBe(reg2.document_id);
    expect(reg1.url).not.toBe(reg2.url);
    expect(reg1.project).toBe(projectA);

    const macCtx = await newOwnerContext(desktop);
    const iphoneCtx = await newOwnerContext(mobile);

    const macPage = await macCtx.newPage();
    const iphonePage = await iphoneCtx.newPage();

    const macDocument = documentRow(macPage, reg1.document_id);
    const iphoneDocument = documentRow(iphonePage, reg1.document_id);
    const trashRow = macPage.locator(`#trash-section .row-wrap[data-doc-id="${reg1.document_id}"]`);
    const macRow = macDocument.first();
    const iphoneRow = iphoneDocument.first();

    await test.step('Open the library on both devices and check the unread document', async () => {
      const manifestRes = await iphoneCtx.request.get(`${ADMIN_ORIGIN}/app.webmanifest`);
      expect(manifestRes.status()).toBe(200);
      const manifest = await manifestRes.json();
      expect(manifest.name).toBe('My Library');
      expect(manifest.display).toBe('standalone');
      expect(manifest.theme_color).toBe('#f1f5fb');
      expect(manifest.background_color).toBe('#f1f5fb');

      await macPage.goto(`${ADMIN_ORIGIN}/`);
      await iphonePage.goto(`${ADMIN_ORIGIN}/`);
      await expect(macPage.getByRole('button', { name: '一覧を更新' })).toHaveCount(0);
      await expect(iphonePage.getByRole('button', { name: '一覧を更新' })).toHaveCount(0);

      const mobileOverflow = await iphonePage.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(mobileOverflow).toBeLessThanOrEqual(1);

      await expect(macRow).toBeVisible();
      await expect(macRow.locator('.dot.on')).toBeVisible();

      await expect(iphoneRow).toBeVisible();
      await expect(iphoneRow.locator('.dot.on')).toBeVisible();

      for (const row of [macRow, iphoneRow]) {
        await expect(row.getByRole('button', { name: projectA, exact: true })).toBeVisible();
        const title = row.locator('.t');
        await expect(title).toHaveText(titleV1);
        const clipped = await title.evaluate((el) => el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight);
        expect(clipped).toBe(false);
      }
    });

    await test.step('Sync a favorite from Mac to iPhone', async () => {
      await expect(macRow.locator('button[data-action="pin"]')).toHaveCount(0);
      await expect(macPage.locator('.chip[data-filter="pinned"]')).toHaveCount(0);
      await macRow.locator('button[data-action="favorite"]').click();
      await expect(macRow.locator('button[data-action="favorite"]')).toHaveAttribute('aria-pressed', 'true');

      await iphonePage.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
      await expect(
        iphoneDocument.locator('button[data-action="favorite"]'),
      ).toHaveAttribute('aria-pressed', 'true');
    });

    await test.step('Keep the document unread until the iPhone reader marks it read', async () => {
      await iphonePage.goto(reg1.url);
      const frame = iphonePage.frameLocator('#document-sandbox');
      await expect(frame.locator('h1')).toHaveText(titleV1);
      await expect(iphonePage.locator('a.home-btn')).toHaveAttribute('href', `${ADMIN_ORIGIN}/#from=${reg1.document_id}`);

      await macPage.reload();
      await expect(macDocument.locator('.dot.on').first()).toBeVisible();

      const readButton = iphonePage.getByRole('button', { name: '既読にして戻る' });
      await expect(readButton).toBeInViewport();
      await readButton.click();
      await iphonePage.waitForURL(`${ADMIN_ORIGIN}/`);
      await expect(
        iphoneDocument.locator('.dot.read').first(),
      ).toHaveAttribute('aria-label', '既読');

      await macPage.reload();
      await expect(macDocument.locator('.dot.on')).toHaveCount(0);
      await expect(macDocument.locator('.dot.read').first()).toBeVisible();

      await iphonePage.goto(reg1.url);
      await expect(iphonePage.getByRole('img', { name: '既読済み' })).toBeVisible();
      await expect(iphonePage.getByRole('button', { name: '既読にして戻る' })).toHaveCount(0);
      await iphonePage.getByRole('link', { name: '既読・戻る' }).click();
      await iphonePage.waitForURL(`${ADMIN_ORIGIN}/`);
      await expect(iphoneDocument.locator('.dot.read')).toBeVisible();
    });

    await test.step('Search by body on Mac and by title on iPhone', async () => {
      await macPage.locator('#search-toggle').click();
      await macPage.locator('#q').fill(bodyOnlyKeyword);
      await expect(macDocument).toHaveCount(1);
      await expect(macDocument.locator('.snippet')).toContainText(bodyOnlyKeyword);
      await expect(documentRow(macPage, reg2.document_id)).toHaveCount(0);
      await macPage.locator('#search-clear').click();
      await macPage.locator('#search-toggle').click();

      await iphonePage.goto(`${ADMIN_ORIGIN}/`);
      await iphonePage.locator('#search-toggle').click();
      await iphonePage.locator('#q').fill(titleV1);
      await expect(iphoneDocument).toHaveCount(1);
      await iphonePage.locator('#search-clear').click();
      await iphonePage.locator('#search-toggle').click();
    });

    await test.step('Replace the HTML at the same URL and reset the read state', async () => {
      const htmlV2 = sampleDocumentHtml(titleV2, 'これは改訂版V2の本文です。');
      const updated = await writeDocument('update_document', { document_id: reg1.document_id, title: titleV2, html: htmlV2 });
      expect(updated.document_id).toBe(reg1.document_id);
      expect(updated.url).toBe(reg1.url);
      expect(updated.version).toBe(2);

      await macPage.reload();
      await expect(macDocument).toContainText(titleV2);
      await expect(macDocument.locator('.dot.on')).toBeVisible();
      await macDocument.locator('a.row').click();
      await macPage.waitForURL(reg1.url);
      await expect(macPage.frameLocator('#document-sandbox').locator('h1')).toHaveText(titleV2);
      await expect(macPage.frameLocator('#document-sandbox').locator('.lead')).toContainText('改訂版V2');
    });

    await test.step('Move to a different project without changing the URL', async () => {
      await macPage.goto(`${ADMIN_ORIGIN}/`);
      await expect(macDocument.locator('.proj-badge')).toHaveText(projectA);
      await macDocument.locator('button[data-action="menu"]').click();
      await macPage.locator('#menu-move').click();
      await macPage.locator('#move-project-new').fill(projectB);
      await macPage.locator('#move-submit').click();

      await expect(macDocument.locator('.proj-badge')).toHaveText(projectB);
      await expect(macDocument.getByRole('button', { name: projectA, exact: true })).toHaveCount(0);
      const movedViewRes = await macCtx.request.get(reg1.url);
      expect(movedViewRes.status()).toBe(200);
    });

    await test.step('Undo a move to trash, then verify the trashed preview', async () => {
      const rowB = macDocument.filter({ hasText: projectB });
      await rowB.locator('button[data-action="menu"]').click();
      await expect(macPage.locator('#menu-delete')).toHaveText('ゴミ箱に移動');
      await macPage.locator('#menu-delete').click();
      await expect(macPage.locator(`#tiles .row-wrap[data-doc-id="${reg1.document_id}"]`)).toHaveCount(0);
      await expect(macPage.locator('#toast')).toContainText('ゴミ箱に移動しました');
      await macPage.locator('#toast .toast-action').click();
      await expect(rowB).toBeVisible();

      await rowB.locator('button[data-action="menu"]').click();
      await macPage.locator('#menu-delete').click();
      await expect(macPage.locator(`#tiles .row-wrap[data-doc-id="${reg1.document_id}"]`)).toHaveCount(0);
      await macPage.locator('.chip[data-filter="trash"]').click();
      await expect(trashRow).toBeVisible();
      await expect(macPage.locator('.trash-note')).toContainText('削除から30日後');
      await expect(trashRow.locator('.purge-in')).toHaveText(/あと(30|29)日で完全削除/);
      await expect(trashRow.locator('button[data-action="restore"]')).toBeVisible();

      await macPage.locator('#search-toggle').click();
      await macPage.locator('#q').fill(titleV2);
      await expect(macPage.locator('.empty')).toBeVisible();
      await macPage.locator('#q').press('Escape');

      const trashedRes = await macCtx.request.get(reg1.url);
      expect(trashedRes.status()).toBe(200);
      const trashedHtml = await trashedRes.text();
      expect(trashedHtml).toContain('改訂版V2');
      expect(trashedHtml).toContain('class="trash-ctl"');
      expect(trashedHtml).not.toContain('id="ask-ai"');
      expect(trashedHtml).not.toContain('class="read-form"');
      expect((await macCtx.request.get(`${ADMIN_ORIGIN}/d/${reg1.document_id}/download`)).status()).toBe(404);
    });

    await test.step('Reject an old confirmation after another device restores and trashes the same version', async () => {
      await trashRow.locator('button[data-action="menu"]').click();
      await macPage.locator('#menu-purge').click();
      await macPage.locator('#delete-confirm-input').fill(titleV2);

      const path = `${ADMIN_ORIGIN}/api/owner/documents/${reg1.document_id}`;
      const headers = { 'x-my-library-client': 'console', origin: ADMIN_ORIGIN, 'sec-fetch-site': 'same-origin' };
      for (const action of ['restore', 'trash']) {
        const response = await iphoneCtx.request.post(`${path}/${action}`, { headers, data: {} });
        expect(response.status()).toBe(200);
      }

      const deletion = macPage.waitForResponse((res) => res.url() === path && res.request().method() === 'DELETE');
      await macPage.locator('#delete-submit').click();
      expect((await deletion).status()).toBe(409);
      await expect(macPage.locator('#delete-modal-error')).not.toBeEmpty();
      expect((await macCtx.request.get(reg1.url)).status()).toBe(200);
      await macPage.reload();
      await expect(trashRow).toBeVisible();
    });

    await test.step('Require the current title before permanent deletion', async () => {
      await trashRow.locator('button[data-action="menu"]').click();
      await expect(macPage.locator('#menu-delete')).toBeHidden();
      await expect(macPage.locator('#menu-download')).toBeHidden();
      await macPage.locator('#menu-purge').click();
      await expect(macPage.locator('#delete-target-title')).toHaveText(titleV2);
      await expect(macPage.locator('#delete-submit')).toBeDisabled();
      await macPage.locator('#delete-confirm-input').fill('誤ったタイトル');
      await expect(macPage.locator('#delete-submit')).toBeDisabled();
      await macPage.locator('#delete-confirm-input').fill(titleV2);
      await expect(macPage.locator('#delete-submit')).toBeEnabled();
      await macPage.locator('#delete-submit').click();
      await expect(macDocument).toHaveCount(0);

      const deletedRes = await macCtx.request.get(reg1.url);
      expect(deletedRes.status()).toBe(404);
      expect(await deletedRes.text()).not.toContain('改訂版V2');

      await macPage.locator('.chip[data-filter="all"]').click();
    });
  });
});
