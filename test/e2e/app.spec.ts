import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test } from '@playwright/test';
import {
  ADMIN_ORIGIN,
  VIEWER_ORIGIN,
  loginOwnerContext,
  sampleDocumentHtml,
  writeDocument,
} from './helpers.js';

test.describe('Core Library Flows (Register, Update, Search, Sync, Move, Delete, PWA)', () => {
  test('downloads the original HTML from the console row menu without marking it read', async ({ page, context, request }) => {
    const title = "確認 / メモ (案's).HTML";
    const html = '\uFEFF' + sampleDocumentHtml(title, 'ダウンロードする本文');
    const doc = await writeDocument('publish_html', { project: 'HTML保存の検証', title, html });
    const documentPath = `/d/${doc.document_id}`;
    await loginOwnerContext(context);

    for (const origin of [VIEWER_ORIGIN, ADMIN_ORIGIN]) {
      const downloadUrl = `${origin}${documentPath}/download`;
      expect((await request.get(downloadUrl)).status()).toBe(401);

      const head = await context.request.head(downloadUrl);
      expect(head.status()).toBe(200);
      expect(head.headers()['content-type']).toBe('application/octet-stream');
      expect(head.headers()['content-disposition']).toMatch(/^attachment;/);
      expect(head.headers()['cache-control']).toContain('no-store');

      await page.goto(origin + documentPath);
      await expect(page.getByRole('button', { name: '既読にする' })).toBeVisible();
      await expect(page.getByRole('link', { name: 'HTMLをダウンロード' })).toHaveCount(0);
    }

    await page.goto(`${ADMIN_ORIGIN}/`);
    const row = page.locator(`.row-wrap[data-doc-id="${doc.document_id}"]`);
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

  test('full lifecycle across two synced device contexts (Mac + iPhone)', async ({ browser }) => {
    const uniqueSuffix = Date.now().toString(36);
    const projectA = `クラウド移行-${uniqueSuffix}`;
    const projectB = `運用改善-${uniqueSuffix}`;
    const titleV1 = `初期設計メモ — クラウド移行の対象範囲と切り替え手順-${uniqueSuffix}`;
    const titleV2 = `改訂設計メモ-${uniqueSuffix}`;
    const bodyOnlyKeyword = `独自検索キーワード${uniqueSuffix}`;

    // 1. Register two separate documents via MCP -> each gets a distinct ID & URL.
    const html1 = sampleDocumentHtml(titleV1, `この資料の本文には ${bodyOnlyKeyword} が含まれています。`);
    const htmlExtra = sampleDocumentHtml(`別登録資料-${uniqueSuffix}`, '別の資料として独立登録される確認用です。');

    const reg1 = await writeDocument('publish_html', { project: projectA, title: titleV1, html: html1 });
    const reg2 = await writeDocument('publish_html', { project: projectA, title: `別登録資料-${uniqueSuffix}`, html: htmlExtra });
    expect(reg1.document_id).not.toBe(reg2.document_id);
    expect(reg1.url).not.toBe(reg2.url);
    expect(reg1.project).toBe(projectA);

    // 2. Open two separate browser contexts simulating Mac (Desktop) and iPhone (Mobile).
    const macCtx = await browser.newContext({ viewport: { width: 1280, height: 820 } });
    const iphoneCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    await loginOwnerContext(macCtx);
    await loginOwnerContext(iphoneCtx);

    const macPage = await macCtx.newPage();
    const iphonePage = await iphoneCtx.newPage();

    // Check PWA webmanifest is accessible when authenticated and uses light theme colors.
    const manifestRes = await iphoneCtx.request.get(`${ADMIN_ORIGIN}/app.webmanifest`);
    expect(manifestRes.status()).toBe(200);
    const manifest = await manifestRes.json();
    expect(manifest.name).toBe('My Library');
    expect(manifest.display).toBe('standalone');
    expect(manifest.theme_color).toBe('#faf9f5');

    // Load console on both devices.
    await macPage.goto(`${ADMIN_ORIGIN}/`);
    await iphonePage.goto(`${ADMIN_ORIGIN}/`);
    await expect(macPage.getByRole('button', { name: '一覧を更新' })).toHaveCount(0);
    await expect(iphonePage.getByRole('button', { name: '一覧を更新' })).toHaveCount(0);

    // Verify no horizontal overflow on mobile viewport.
    const mobileOverflow = await iphonePage.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth,
    );
    expect(mobileOverflow).toBeLessThanOrEqual(1);

    // Both devices see the unread document and its project on the timeline.
    const macRow = macPage.locator(`.row-wrap[data-doc-id="${reg1.document_id}"]`).first();
    await expect(macRow).toBeVisible();
    await expect(macRow.locator('.dot.on')).toBeVisible();

    const iphoneRow = iphonePage.locator(`.row-wrap[data-doc-id="${reg1.document_id}"]`).first();
    await expect(iphoneRow).toBeVisible();
    await expect(iphoneRow.locator('.dot.on')).toBeVisible();

    // A typical Japanese title should fit in full, including when it wraps below the desktop width.
    for (const row of [macRow, iphoneRow]) {
      await expect(row.getByRole('button', { name: projectA, exact: true })).toBeVisible();
      const title = row.locator('.t');
      await expect(title).toHaveText(titleV1);
      const clipped = await title.evaluate((el) => el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight);
      expect(clipped).toBe(false);
    }

    // 3. Favorite on Mac -> verify synced on iPhone! (Pinning was removed from the console.)
    await expect(macRow.locator('button[data-action="pin"]')).toHaveCount(0);
    await expect(macPage.locator('.chip[data-filter="pinned"]')).toHaveCount(0);
    await macRow.locator('button[data-action="favorite"]').click();
    await expect(macRow.locator('button[data-action="favorite"]')).toHaveAttribute('aria-pressed', 'true');

    // Simulate returning to the open console so it fetches the changes from Mac.
    await iphonePage.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await expect(
      iphonePage.locator(`.row-wrap[data-doc-id="${reg1.document_id}"] button[data-action="favorite"]`),
    ).toHaveAttribute('aria-pressed', 'true');

    // 4. Open document directly via viewer URL on iPhone -> read state syncs back to Mac!
    await iphonePage.goto(reg1.url);
    const frame = iphonePage.frameLocator('#document-sandbox');
    await expect(frame.locator('h1')).toHaveText(titleV1);
    // Home button returns cleanly to console.
    await expect(iphonePage.locator('a.home-btn')).toHaveAttribute('href', `${ADMIN_ORIGIN}/`);

    // Opening alone keeps the document unread.
    await macPage.reload();
    await expect(macPage.locator(`.row-wrap[data-doc-id="${reg1.document_id}"] .dot.on`).first()).toBeVisible();

    // The read button at the top right marks it read and returns to the console.
    const readButton = iphonePage.getByRole('button', { name: '既読にする' });
    await expect(readButton).toBeInViewport();
    await readButton.click();
    await iphonePage.waitForURL(`${ADMIN_ORIGIN}/`);
    await expect(
      iphonePage.locator(`.row-wrap[data-doc-id="${reg1.document_id}"] .dot.read`).first(),
    ).toHaveAttribute('aria-label', '既読');

    await macPage.reload();
    await expect(macPage.locator(`.row-wrap[data-doc-id="${reg1.document_id}"] .dot.on`)).toHaveCount(0);
    await expect(macPage.locator(`.row-wrap[data-doc-id="${reg1.document_id}"] .dot.read`).first()).toBeVisible();

    // Reopening a read document shows the read state instead of the button.
    await iphonePage.goto(reg1.url);
    await expect(iphonePage.getByRole('img', { name: '既読済み' })).toBeVisible();
    await expect(iphonePage.getByRole('button', { name: '既読にする' })).toHaveCount(0);

    // 5. Search by title AND search by body-only keyword on Mac & iPhone.
    await macPage.locator('#search-toggle').click();
    await macPage.locator('#q').fill(bodyOnlyKeyword);
    await expect(macPage.locator(`.row-wrap[data-doc-id="${reg1.document_id}"]`)).toHaveCount(1);
    await expect(macPage.locator(`.row-wrap[data-doc-id="${reg1.document_id}"] .snippet`)).toContainText(bodyOnlyKeyword);
    await expect(macPage.locator(`.row-wrap[data-doc-id="${reg2.document_id}"]`)).toHaveCount(0);
    await macPage.locator('#search-clear').click();
    await macPage.locator('#search-toggle').click();

    await iphonePage.goto(`${ADMIN_ORIGIN}/`);
    await iphonePage.locator('#search-toggle').click();
    await iphonePage.locator('#q').fill(titleV1);
    await expect(iphonePage.locator(`.row-wrap[data-doc-id="${reg1.document_id}"]`)).toHaveCount(1);
    await iphonePage.locator('#search-clear').click();
    await iphonePage.locator('#search-toggle').click();

    // 6. Explicit update via MCP using the document ID -> same URL serves new content & returns to unread!
    const htmlV2 = sampleDocumentHtml(titleV2, 'これは改訂版V2の本文です。');
    const updated = await writeDocument('update_document', { document_id: reg1.document_id, title: titleV2, html: htmlV2 });
    expect(updated.document_id).toBe(reg1.document_id);
    expect(updated.url).toBe(reg1.url);
    expect(updated.version).toBe(2);

    // Opening from the list opens the latest version!
    await macPage.reload();
    const updatedRow = macPage.locator(`.row-wrap[data-doc-id="${reg1.document_id}"]`);
    await expect(updatedRow).toContainText(titleV2);
    await expect(updatedRow.locator('.dot.on')).toBeVisible(); // updated doc is unread again
    await updatedRow.locator('a.row').click();
    await macPage.waitForURL(reg1.url);
    await expect(macPage.frameLocator('#document-sandbox').locator('h1')).toHaveText(titleV2);
    await expect(macPage.frameLocator('#document-sandbox').locator('.lead')).toContainText('改訂版V2');

    // 7. Move document to another project -> URL stays identical and appears under destination project.
    await macPage.goto(`${ADMIN_ORIGIN}/`);
    await expect(updatedRow.locator('.proj-badge')).toHaveText(projectA);
    await updatedRow.locator('button[data-action="menu"]').click();
    await macPage.locator('#menu-move').click();
    await macPage.locator('#move-project-new').fill(projectB);
    await macPage.locator('#move-submit').click();

    await expect(updatedRow.locator('.proj-badge')).toHaveText(projectB);
    await expect(updatedRow.getByRole('button', { name: projectA, exact: true })).toHaveCount(0);
    // Same URL still loads after move.
    const movedViewRes = await macCtx.request.get(reg1.url);
    expect(movedViewRes.status()).toBe(200);

    // 8. Delete moves the document to the trash in one tap; the toast offers undo.
    const rowB = updatedRow.filter({ hasText: projectB });
    await rowB.locator('button[data-action="menu"]').click();
    await expect(macPage.locator('#menu-delete')).toHaveText('ゴミ箱に移動');
    await macPage.locator('#menu-delete').click();
    await expect(macPage.locator(`#tiles .row-wrap[data-doc-id="${reg1.document_id}"]`)).toHaveCount(0);
    await expect(macPage.locator('#toast')).toContainText('ゴミ箱に移動しました');
    await macPage.locator('#toast .toast-action').click();
    await expect(rowB).toBeVisible();

    // Trash it again and open the trash view: the row offers restore and a purge countdown.
    await rowB.locator('button[data-action="menu"]').click();
    await macPage.locator('#menu-delete').click();
    await expect(macPage.locator(`#tiles .row-wrap[data-doc-id="${reg1.document_id}"]`)).toHaveCount(0);
    await macPage.locator('.chip[data-filter="trash"]').click();
    const trashRow = macPage.locator(`#trash-section .row-wrap[data-doc-id="${reg1.document_id}"]`);
    await expect(trashRow).toBeVisible();
    await expect(trashRow.locator('.purge-in')).toHaveText(/あと(30|29)日で完全削除/);
    await expect(trashRow.locator('button[data-action="restore"]')).toBeVisible();

    // Search no longer finds the trashed doc.
    await macPage.locator('#search-toggle').click();
    await macPage.locator('#q').fill(titleV2);
    await expect(macPage.locator('.empty')).toBeVisible();
    await macPage.locator('#q').press('Escape');

    // The viewer URL still previews the trashed doc, without a read button.
    const trashedRes = await macCtx.request.get(reg1.url);
    expect(trashedRes.status()).toBe(200);
    const trashedHtml = await trashedRes.text();
    expect(trashedHtml).toContain('改訂版V2');
    expect(trashedHtml).toContain('class="trash-ctl"');
    // MCP cannot read trashed documents, so there is no question control.
    expect(trashedHtml).not.toContain('id="ask-ai"');
    expect(trashedHtml).not.toContain('class="read-form"');
    expect((await macCtx.request.get(`${ADMIN_ORIGIN}/d/${reg1.document_id}/download`)).status()).toBe(404);

    // 9. Permanent deletion from the trash keeps the title confirmation.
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
    await expect(macPage.locator(`.row-wrap[data-doc-id="${reg1.document_id}"]`)).toHaveCount(0);

    // Direct viewer URL now returns 404 and does not serve old body.
    const deletedRes = await macCtx.request.get(reg1.url);
    expect(deletedRes.status()).toBe(404);
    expect(await deletedRes.text()).not.toContain('改訂版V2');

    // Reset the remembered filter for later tests.
    await macPage.locator('.chip[data-filter="all"]').click();

    await macCtx.close();
    await iphoneCtx.close();
  });

  test('persists the selected filter chip across reloads and viewer returns while keeping search across all docs', async ({
    browser,
  }) => {
    const uniqueSuffix = Date.now().toString(36);
    const project = `フィルター記憶-${uniqueSuffix}`;
    const readTitle = `既読対象資料-${uniqueSuffix}`;
    const unreadTitle = `未読維持資料-${uniqueSuffix}`;

    const docRead = await writeDocument('publish_html', {
      project,
      title: readTitle,
      html: sampleDocumentHtml(readTitle, `既読側本文-${uniqueSuffix}`),
    });
    const docUnread = await writeDocument('publish_html', {
      project,
      title: unreadTitle,
      html: sampleDocumentHtml(unreadTitle, `未読側本文-${uniqueSuffix}`),
    });

    const context = await browser.newContext();
    await loginOwnerContext(context);
    const page = await context.newPage();

    await page.goto(`${ADMIN_ORIGIN}/`);
    await expect(page.locator(`.row-wrap[data-doc-id="${docRead.document_id}"]`)).toBeVisible();
    await expect(page.locator(`.row-wrap[data-doc-id="${docUnread.document_id}"]`)).toBeVisible();

    // Select the "未読" chip -> selection survives reload.
    await page.locator('.chip[data-filter="unread"]').click();
    await expect(page.locator('.chip[data-filter="unread"]')).toHaveAttribute('aria-pressed', 'true');
    await page.reload();
    await expect(page.locator('.chip[data-filter="unread"]')).toHaveAttribute('aria-pressed', 'true');

    // Open a document and mark it read -> returning to the console keeps "未読" selected and hides the read doc.
    await page.locator(`.row-wrap[data-doc-id="${docRead.document_id}"] a.row`).click();
    await page.waitForURL(docRead.url);
    await page.getByRole('button', { name: '既読にする' }).click();
    await page.waitForURL(`${ADMIN_ORIGIN}/`);
    await expect(page.locator('.chip[data-filter="unread"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator(`.row-wrap[data-doc-id="${docRead.document_id}"]`)).toHaveCount(0);
    await expect(page.locator(`.row-wrap[data-doc-id="${docUnread.document_id}"]`)).toBeVisible();

    // Searching still finds read documents even while "未読" is active; closing search restores "未読".
    await page.locator('#search-toggle').click();
    await page.locator('#q').fill(readTitle);
    await expect(page.locator(`.row-wrap[data-doc-id="${docRead.document_id}"]`)).toHaveCount(1);
    await page.locator('#search-clear').click();
    await page.locator('#search-toggle').click();
    await expect(page.locator('#search-toggle')).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('.chip[data-filter="unread"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator(`.row-wrap[data-doc-id="${docRead.document_id}"]`)).toHaveCount(0);

    // Temporarily focusing a project shows both read and unread docs, and returning restores "未読".
    await page.locator(`.row-wrap[data-doc-id="${docUnread.document_id}"]`).getByRole('button', { name: project, exact: true }).click();
    await expect(page.locator('#filter-note .focus-back')).toHaveText('‹ 未読');
    await expect(page.locator(`.row-wrap[data-doc-id="${docRead.document_id}"]`)).toHaveCount(1);
    await page.locator('#filter-note .focus-back').click();
    await expect(page.locator('.chip[data-filter="unread"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator(`.row-wrap[data-doc-id="${docRead.document_id}"]`)).toHaveCount(0);

    // Switching back to "すべて" persists across reloads.
    await page.locator('.chip[data-filter="all"]').click();
    await expect(page.locator('.chip[data-filter="all"]')).toHaveAttribute('aria-pressed', 'true');
    await page.reload();
    await expect(page.locator('.chip[data-filter="all"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator(`.row-wrap[data-doc-id="${docRead.document_id}"]`)).toBeVisible();

    await context.close();
  });

  test('new project activity only moves the updated document in the home timeline', async ({ page, context }) => {
    await loginOwnerContext(context);
    await page.clock.setFixedTime(new Date('2026-12-13T14:00:00+09:00'));
    const projects = [{ id: 'b', name: 'B計画' }, { id: 'a', name: 'A計画' }];
    const documents = [
      { id: 'middle', projectId: 'a', title: '別の計画', updatedAt: '2026-12-13T11:00:00+09:00' },
      { id: 'early', projectId: 'b', title: '朝の資料', updatedAt: '2026-12-13T00:00:00+09:00' },
      { id: 'old', projectId: 'b', title: '前日の資料', updatedAt: '2026-12-12T23:59:00+09:00' },
    ];
    await page.route(`${ADMIN_ORIGIN}/api/owner/documents?view=console`, (route) => route.fulfill({
      json: {
        projects, trash: [],
        documents: documents.map((doc) => ({
          ...doc, projectName: projects.find((p) => p.id === doc.projectId)!.name,
          viewerUrl: `${VIEWER_ORIGIN}/d/${doc.id}`, isUnread: true, isFavorite: doc.id !== 'early',
        })),
      },
    }));
    await page.goto(ADMIN_ORIGIN);
    const titles = page.locator('.row .t');
    await expect(titles).toHaveText(['別の計画', '朝の資料', '前日の資料']);
    documents.unshift({ id: 'latest', projectId: 'b', title: '新しい資料', updatedAt: '2026-12-13T13:00:00+09:00' });
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    const order = ['新しい資料', '別の計画', '朝の資料', '前日の資料'];
    await expect(titles).toHaveText(order);
    const periods = page.locator('.dgroup');
    await expect(periods.locator('.dhead')).toHaveText(['今日3件', '昨日1件']);
    await expect(periods.first().locator('.t')).toHaveText(order.slice(0, 3));
    await expect(periods.last().locator('.t')).toHaveText(['前日の資料']);

    const timeline = page.getByRole('button', { name: '更新順', exact: true });
    const grouped = page.getByRole('button', { name: 'プロジェクト別', exact: true });
    await expect(timeline).toHaveAttribute('aria-pressed', 'true');
    await page.locator('.row-wrap').first().getByRole('button', { name: 'B計画' }).click();
    await expect(titles).toHaveText(['新しい資料', '朝の資料', '前日の資料']);
    await expect(grouped).toBeHidden();
    await page.locator('.focus-back').click();
    await expect(titles).toHaveText(order);

    await page.locator('[data-filter="favorite"]').click();
    await expect(titles).toHaveText(['新しい資料', '別の計画', '前日の資料']);
    await grouped.click();
    await expect(grouped).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('.tname-btn')).toHaveText(['A計画', 'B計画']);
    await expect(page.locator('.theme[data-project-name="B計画"] .t')).toHaveText(['新しい資料', '前日の資料']);
    await expect(page.getByRole('heading', { name: /今日|昨日/ })).toHaveCount(0);
    await page.locator('.tname-btn', { hasText: 'B計画' }).click();
    await expect(titles).toHaveText(['新しい資料', '朝の資料', '前日の資料']);
    await page.keyboard.press('Escape');
    await expect(grouped).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[data-filter="favorite"]')).toHaveAttribute('aria-pressed', 'true');
    await timeline.click();
    await expect(titles).toHaveText(['新しい資料', '別の計画', '前日の資料']);
    await page.locator('[data-filter="trash"]').click();
    await expect(grouped).toBeHidden();
  });

  test('scrolling continues a period in place and returning from a project restores the row', async ({ page, context }) => {
    await loginOwnerContext(context);
    await page.clock.setFixedTime(new Date('2026-12-13T14:00:00+09:00'));
    const projectName = 'とても長いプロジェクト名'.repeat(9);
    const documents = Array.from({ length: 104 }, (_, i) => ({
      id: `doc-${i}`, projectId: 'a', projectName, title: `資料 ${i}`, viewerUrl: `${VIEWER_ORIGIN}/d/doc-${i}`,
      updatedAt: i < 53 ? '2026-12-13T12:00:00+09:00' : '2026-12-12T12:00:00+09:00',
    }));
    await page.route(`${ADMIN_ORIGIN}/api/owner/documents?view=console`, (route) => route.fulfill({
      json: { projects: [{ id: 'a', name: projectName }], documents, trash: [] },
    }));
    await page.goto(ADMIN_ORIGIN);
    const rows = page.locator('.row-wrap');
    const headings = page.locator('.dhead');
    await expect(rows).toHaveCount(50);
    await expect(headings).toHaveText(['今日53件']);
    const first = await rows.first().elementHandle();
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await expect(rows).toHaveCount(100);
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await expect(page.locator('.row .t')).toHaveText(documents.map((doc) => doc.title));
    await expect(headings).toHaveText(['今日53件', '昨日51件']);
    await expect(page.locator('.timeline-more')).toHaveCount(0);
    expect(await first.evaluate((el) => el.isConnected)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);

    const project = rows.nth(95).getByRole('button', { name: projectName, exact: true });
    await project.scrollIntoViewIfNeeded();
    const position = await page.evaluate(() => scrollY);
    expect(position).toBeGreaterThan(0);
    await project.click();
    await expect(page.getByRole('heading', { name: projectName })).toBeVisible();
    await page.locator('.focus-back').click();
    await expect(project).toBeFocused();
    expect(Math.abs(await page.evaluate(() => scrollY) - position)).toBeLessThanOrEqual(1);
  });

  test('list rows keep long summaries to one line and show the matching excerpt during search', async ({ page, context }) => {
    const keyword = `照合手順${Date.now().toString(36)}`;
    const summary = '対象範囲と設計上の注意点を整理します。'.repeat(6) + keyword;
    const doc = await writeDocument('publish_html', {
      project: '記事一覧', title: '設計メモ', summary, html: '<p>検証の流れ</p>',
    });
    await loginOwnerContext(context);
    await page.goto(`${ADMIN_ORIGIN}/`);
    const row = page.locator(`.row-wrap[data-doc-id="${doc.document_id}"]`);
    const preview = row.locator('.doc-summary');
    await expect(preview).toHaveText(summary);
    await expect(preview).toHaveAttribute('title', summary);
    const lines = await preview.evaluate((el) => el.clientHeight / parseFloat(getComputedStyle(el).lineHeight));
    expect(lines).toBeCloseTo(1, 1);

    await page.locator('#search-toggle').click();
    await page.locator('#q').fill(keyword);
    await expect(row.locator('.snippet')).toContainText(keyword);
    await expect(preview).toBeHidden();
    await page.locator('#search-clear').click();
    await expect(preview).toBeVisible();
    await expect(row.locator('.snippet')).toHaveCount(0);
  });

  test('state changes, expansion and unchanged refreshes keep the other rows intact', async ({ page, context }) => {
    await loginOwnerContext(context);
    const project = `一覧更新-${Date.now().toString(36)}`;
    for (let i = 0; i < 6; i++) {
      const res = await context.request.post(`${ADMIN_ORIGIN}/api/owner/documents`, {
        headers: { 'x-my-library-client': 'console', origin: ADMIN_ORIGIN, 'sec-fetch-site': 'same-origin' },
        data: { project, title: `資料 ${i}`, html: '<p>本文</p>' },
      });
      expect(res.status()).toBe(201);
    }
    await page.goto(`${ADMIN_ORIGIN}/`);
    await expect(page.locator('.row-wrap').filter({ hasText: project })).toHaveCount(6);
    await page.getByRole('button', { name: 'プロジェクト別', exact: true }).click();
    const group = page.locator(`.theme[data-project-name="${project}"]`);
    const rows = group.locator('.row-wrap');
    await expect(rows).toHaveCount(5);
    const first = await rows.first().elementHandle();
    // WebKit reports a revalidation as 200 to Playwright's network observer.
    // Check the actual fetch response the console receives on both engines.
    const status = await page.evaluate(async () => {
      const original = window.fetch;
      let request: Promise<Response> | undefined;
      window.fetch = (...args) => (request = original(...args));
      try {
        document.dispatchEvent(new Event('visibilitychange'));
        return (await request)?.status;
      } finally {
        window.fetch = original;
      }
    });
    expect(status).toBe(304);
    const more = group.locator('button.more');
    await more.click();
    await expect(rows).toHaveCount(6);
    const last = rows.nth(5);
    const star = last.locator('.star');
    await star.click();
    await expect(star).toHaveAttribute('aria-pressed', 'true');
    await last.locator('.row-more').click();
    await page.locator('#menu-read-toggle').click();
    await expect(last.getByRole('img', { name: '既読' })).toBeVisible();
    await more.click();
    await expect(rows).toHaveCount(5);
    await more.click();
    await expect(star).toHaveAttribute('aria-pressed', 'true');
    await expect(last.getByRole('img', { name: '既読' })).toBeVisible();
    expect(await first.evaluate((el) => el.isConnected)).toBe(true);
    await page.locator('[data-filter="favorite"]').click();
    await expect(rows).toHaveCount(1);
    await rows.first().locator('.star').click();
    await expect(rows).toHaveCount(0);
  });

  test('console actions stay consistent with changes made while they run', async ({ browser }) => {
    const suffix = Date.now().toString(36);
    const projectA = `競合A-${suffix}`;
    const projectB = `競合B-${suffix}`;
    const keyword = `競合検索語${suffix}`;
    const docA = await writeDocument('publish_html', {
      project: projectA, title: `A ${keyword}`, html: sampleDocumentHtml(`A ${keyword}`, 'A本文'),
    });
    const docB = await writeDocument('publish_html', {
      project: projectB, title: `B ${keyword}`, html: sampleDocumentHtml(`B ${keyword}`, 'B本文'),
    });
    const docC = await writeDocument('publish_html', {
      project: projectB, title: `C-${suffix}`, html: sampleDocumentHtml(`C-${suffix}`, 'C本文'),
    });

    const context = await browser.newContext();
    await loginOwnerContext(context);
    const page = await context.newPage();
    const row = (id: string) => page.locator(`.row-wrap[data-doc-id="${id}"]`);
    const openMenu = async (id: string, item: string) => {
      await row(id).locator('button[data-action="menu"]').click();
      await page.locator(`#menu-${item}`).click();
    };
    await page.goto(`${ADMIN_ORIGIN}/`);
    await expect(row(docA.document_id)).toBeVisible();

    // A project picked from search results narrows the results to that project.
    await page.locator('#search-toggle').click();
    await page.locator('#q').fill(keyword);
    await expect(row(docC.document_id)).toHaveCount(0);
    await expect(row(docB.document_id)).toBeVisible();
    await row(docA.document_id).getByRole('button', { name: projectA, exact: true }).click();
    await expect(row(docA.document_id)).toBeVisible();
    await expect(row(docB.document_id)).toHaveCount(0);
    await expect(page.locator('#filter-note')).toContainText(projectA);
    await page.locator('.focus-back').click();
    await expect(page.locator('#q')).toHaveValue(keyword);
    await expect(row(docB.document_id)).toBeVisible();
    await row(docB.document_id).getByRole('button', { name: projectB, exact: true }).click();
    await expect(row(docC.document_id)).toHaveCount(0);
    await page.locator('#q').press('Escape');
    await expect(row(docC.document_id)).toBeVisible();
    await expect(row(docA.document_id)).toHaveCount(0);
    await expect(page.locator('#filter-note')).toContainText(projectB);
    await page.locator('#brand').click();
    await expect(row(docB.document_id)).toBeVisible();

    // Marking read from a list that predates a revision leaves the revision unread.
    const revisedTitle = `A 改訂-${suffix}`;
    await writeDocument('update_document', {
      document_id: docA.document_id, title: revisedTitle, html: sampleDocumentHtml(revisedTitle, '改訂本文'),
    });
    await openMenu(docA.document_id, 'read-toggle');
    await expect(page.locator('#toast')).toContainText('既読にしませんでした');
    await expect(row(docA.document_id).locator('.t')).toHaveText(revisedTitle);
    await expect(row(docA.document_id).getByRole('img', { name: '未読' })).toBeVisible();

    // Choosing another file disables submit until it is read, and reopening drops a pending read.
    await openMenu(docB.document_id, 'replace');
    const chooseFile = (name: string) => page.locator('#upload-file-input').setInputFiles({
      name: `${name}.html`, mimeType: 'text/html', buffer: Buffer.from(`<p>${name}</p>`),
    });
    await chooseFile('first');
    await expect(page.locator('#upload-submit')).toBeEnabled();
    await page.evaluate(() => {
      const read = File.prototype.arrayBuffer;
      File.prototype.arrayBuffer = function deferredRead(this: File) {
        return new Promise<void>((resolve) => {
          (window as unknown as { finishRead: () => void }).finishRead = resolve;
        }).then(() => read.call(this));
      };
    });
    await chooseFile('second');
    await expect(page.locator('#upload-submit')).toBeDisabled();
    await page.locator('#upload-cancel').click();
    await openMenu(docC.document_id, 'replace');
    await page.evaluate(() => (window as unknown as { finishRead: () => void }).finishRead());
    await expect(page.locator('#upload-file-meta')).toBeHidden();
    await expect(page.locator('#upload-submit')).toBeDisabled();
    await page.locator('#upload-cancel').click();

    // Closing the permanent-delete modal while the request runs still removes the deleted row.
    await openMenu(docC.document_id, 'delete');
    await page.locator('.chip[data-filter="trash"]').click();
    await expect(row(docC.document_id)).toBeVisible();
    let releaseDelete = () => {};
    const deleteHeld = new Promise<void>((resolve) => { releaseDelete = resolve; });
    await page.route(`${ADMIN_ORIGIN}/api/owner/documents/${docC.document_id}`, async (route) => {
      const response = await route.fetch();
      await deleteHeld;
      await route.fulfill({ response });
    });
    await openMenu(docC.document_id, 'purge');
    await page.locator('#delete-confirm-input').fill(`C-${suffix}`);
    const deleted = page.waitForResponse((res) => res.request().method() === 'DELETE');
    await page.locator('#delete-submit').click();
    await page.locator('#delete-cancel').click();
    releaseDelete();
    await deleted;
    await expect(page.locator('#toast')).toContainText('完全に削除しました');
    await expect(row(docC.document_id)).toHaveCount(0);

    await context.close();
  });

  test('uploads a new HTML file and replaces an existing document body from the Admin Console', async ({
    browser,
  }) => {
    const suffix = Date.now().toString(36);
    const project = `直接アップロード-${suffix}`;
    const titleV1 = `ローカルHTML初版-${suffix}`;
    const titleV2 = `ローカルHTML改訂-${suffix}`;
    const htmlV1 = sampleDocumentHtml(titleV1, `管理画面から直接アップロードした本文-${suffix}`);
    const htmlV2 = sampleDocumentHtml(titleV2, `管理画面から差し替えた改訂本文-${suffix}`);

    const context = await browser.newContext({ viewport: { width: 1280, height: 820 } });
    await loginOwnerContext(context);
    const page = await context.newPage();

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
    await expect(row.locator('.proj-badge')).toHaveText(project);
    await expect(row.locator('.t')).toHaveText(titleV1);
    await expect(row.locator('.doc-summary')).toHaveText('管理画面からのアップロード確認');
    await expect(row.locator('.tag-btn', { hasText: '#直接登録' })).toBeVisible();
    await expect(row.locator('.dot.on')).toBeVisible();

    const docId = await row.getAttribute('data-doc-id');
    expect(docId).toBeTruthy();
    const viewerHref = await row.locator('a.row').getAttribute('href');
    expect(viewerHref).toBeTruthy();

    // Favorite, and mark read via Viewer before replacing.
    await row.locator('button[data-action="favorite"]').click();
    await expect(row.locator('button[data-action="favorite"]')).toHaveAttribute('aria-pressed', 'true');

    await page.goto(viewerHref!);
    await expect(page.frameLocator('#document-sandbox').locator('h1')).toHaveText(titleV1);
    await page.getByRole('button', { name: '既読にする' }).click();
    await page.waitForURL(`${ADMIN_ORIGIN}/`);
    await expect(page.locator(`.row-wrap[data-doc-id="${docId}"] .dot.read`).first()).toBeVisible();

    // Replace existing HTML via row menu -> URL and favorite stay intact and doc becomes unread again.
    await expect(row).toHaveAttribute('data-doc-id', docId!);
    await row.locator('button[data-action="menu"]').click();
    await page.locator('#menu-replace').click();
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
    const replacedRow = page.locator(`.row-wrap[data-doc-id="${docId}"]`);
    await expect(replacedRow).toBeVisible();
    await expect(replacedRow.locator('.t')).toHaveText(titleV2);
    await expect(replacedRow.locator('.dot.on')).toBeVisible();
    await expect(replacedRow.locator('button[data-action="favorite"]')).toHaveAttribute('aria-pressed', 'true');
    expect(await replacedRow.locator('a.row').getAttribute('href')).toBe(viewerHref);

    await page.goto(viewerHref!);
    const frame = page.frameLocator('#document-sandbox');
    await expect(frame.locator('h1')).toHaveText(titleV2);
    await expect(frame.locator('.lead')).toContainText(`管理画面から差し替えた改訂本文-${suffix}`);

    await context.close();
  });

  test('upload retries, out-of-order state responses, and list failures leave the console consistent', async ({
    browser,
  }) => {
    const suffix = Date.now().toString(36);
    const project = `再送確認-${suffix}`;
    const keyword = `復帰確認${suffix}`;
    const searched = await writeDocument('publish_html', {
      project, title: `検索対象 ${keyword}`, html: sampleDocumentHtml(`検索対象 ${keyword}`, '本文'),
    });

    const context = await browser.newContext({ viewport: { width: 1280, height: 820 } });
    await loginOwnerContext(context);
    const page = await context.newPage();
    const row = (id: string) => page.locator(`.row-wrap[data-doc-id="${id}"]`);
    await page.goto(`${ADMIN_ORIGIN}/`);
    await expect(row(searched.document_id)).toBeVisible();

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
    await page.route(`${ADMIN_ORIGIN}/api/owner/documents`, async (route) => {
      if (route.request().method() !== 'POST' || !dropResponse) return route.continue();
      dropResponse = false;
      await route.fetch();
      await route.abort('connectionreset');
    });
    await page.locator('#upload-submit').click();
    await expect(page.locator('#upload-modal-error')).not.toBeEmpty();
    await page.locator('#upload-submit').click();
    await expect(page.locator('#upload-modal-backdrop')).toBeHidden();
    const uploaded = page.locator(`.row-wrap:has(.t:text-is("${title}"))`);
    await expect(uploaded).toHaveCount(1);
    const uploadedId = await uploaded.getAttribute('data-doc-id');
    expect(uploadedId).toBeTruthy();

    // A slow favorite response can't overwrite the read state applied after it.
    let releaseFavorite = () => {};
    const favoriteHeld = new Promise<void>((resolve) => { releaseFavorite = resolve; });
    await page.route(`${ADMIN_ORIGIN}/api/owner/documents/${uploadedId}/state`, async (route) => {
      if (!('isFavorite' in route.request().postDataJSON())) return route.continue();
      const response = await route.fetch();
      await favoriteHeld;
      await route.fulfill({ response });
    });
    const stateDone = (key: string) => page.waitForResponse((res) => res.url().endsWith(`/${uploadedId}/state`)
      && key in (res.request().postDataJSON() ?? {}));
    const bothDone = Promise.all([stateDone('isFavorite'), stateDone('isRead')]);
    await row(uploadedId!).locator('button[data-action="favorite"]').click();
    await row(uploadedId!).locator('button[data-action="menu"]').click();
    await page.locator('#menu-read-toggle').click();
    // Give a read sent alongside the held favorite time to land first, as on a slow network.
    await page.waitForTimeout(300);
    releaseFavorite();
    await bothDone;
    // Let the last response's handler run before checking that nothing reverted the row.
    await page.waitForTimeout(300);
    await expect(row(uploadedId!).locator('.dot.read')).toBeVisible();
    await expect(row(uploadedId!).locator('button[data-action="favorite"]')).toHaveAttribute('aria-pressed', 'true');

    // When the list fails to load after a search closes, the search results aren't shown as the full list.
    await page.locator('#search-toggle').click();
    await page.locator('#q').fill(keyword);
    await expect(row(uploadedId!)).toHaveCount(0);
    await expect(row(searched.document_id)).toBeVisible();
    let failList = true;
    await page.route(`${ADMIN_ORIGIN}/api/owner/documents?view=console`, (route) => (failList
      ? route.fulfill({ status: 503, json: { error: '一覧の通信エラー' } })
      : route.continue()));
    await page.locator('#search-toggle').click();
    await expect(page.locator('#tiles')).toContainText('一覧の通信エラー');
    await expect(row(searched.document_id)).toHaveCount(0);
    await expect(page.locator('#chips .chip')).toHaveCount(0);
    await page.locator('#brand').click();
    await expect(row(searched.document_id)).toHaveCount(0);
    failList = false;
    await page.getByRole('button', { name: '再読み込み' }).click();
    await expect(row(uploadedId!)).toBeVisible();
    await expect(row(searched.document_id)).toBeVisible();
    await expect(page.locator('#chips .chip')).toHaveCount(4);

    await context.close();
  });

  test('selects an AI service to ask about a document from the viewer and the console row menu', async ({ browser }) => {
    const unique = Date.now().toString(36);
    const project = `質問検証-${unique}`;
    const title = `ChatGPT質問検証 & "引用"-${unique}`;
    const doc = await writeDocument('publish_html', {
      project,
      title,
      html: `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>質問</title></head><body><p>本文</p></body></html>`,
    });
    const metadata = [
      `タイトル: ${title}`,
      `プロジェクト: ${project}`,
      `URL: ${doc.url}`,
      '',
      '質問: ',
    ].join('\n');

    const context = await browser.newContext();
    await loginOwnerContext(context);
    // Record clipboard writes: the pages deny clipboard-read via Permissions-Policy, so the copy
    // cannot be read back.
    await context.addInitScript(() => {
      const copied: string[] = [];
      Object.defineProperty(window, '__copied', { value: copied });
      if (navigator.clipboard) {
        navigator.clipboard.writeText = async (text: string) => { copied.push(text); };
      }
    });
    const services = [
      { name: 'ChatGPT', url: 'https://chatgpt.com/' },
      { name: 'Gemini', url: 'https://gemini.google.com/app' },
      { name: 'Claude', url: 'https://claude.ai/new' },
    ];
    for (const { url } of services) {
      await context.route(new URL(url).origin + '/**', route => route.fulfill({
        contentType: 'text/html', body: '<!doctype html><title>Chat stub</title>',
      }));
    }

    const page = await context.newPage();
    const dialog = page.getByRole('dialog', { name: '質問先を選択' });
    const rowMenu = page.locator(`.row-wrap[data-doc-id="${doc.document_id}"] button[data-action="menu"]`);
    for (const origin of ['viewer', 'admin']) {
      await page.goto(origin === 'viewer' ? doc.url : ADMIN_ORIGIN);
      for (const service of services) {
        if (origin === 'viewer') {
          await page.getByRole('button', { name: 'この資料についてAIに質問する' }).click();
        } else {
          await rowMenu.click();
          await page.getByRole('menuitem', { name: 'AIに質問する…' }).click();
        }
        await expect(dialog).toBeVisible();
        const [chatPage] = await Promise.all([
          context.waitForEvent('page'),
          dialog.getByRole('button', { name: service.name, exact: true }).click(),
        ]);
        await chatPage.waitForURL(url => url.origin === new URL(service.url).origin);
        const chatUrl = new URL(chatPage.url());
        const prompt = await page.evaluate(() => (window as unknown as { __copied: string[] }).__copied.at(-1));
        expect(prompt).toContain(`get_document ツール（document_id: "${doc.document_id}"）`);
        expect(prompt).toContain(metadata);
        if (service.name === 'ChatGPT') {
          expect(prompt).toMatch(/^@my-library-mcp /);
          expect(chatUrl.searchParams.get('prompt')).toBe(prompt);
        } else if (service.name === 'Claude') {
          expect(chatUrl.pathname).toBe('/new');
          expect(chatUrl.searchParams.get('q')).toBe(prompt);
        } else {
          expect(chatUrl.href).toBe(service.url);
        }
        await chatPage.close();
        await expect(dialog).toHaveCount(0);
      }
    }
    await page.goto(doc.url);
    const ask = page.getByRole('button', { name: 'この資料についてAIに質問する' });
    await ask.click();
    await dialog.getByRole('button', { name: '閉じる' }).click();
    await expect(dialog).toHaveCount(0);
    expect(context.pages()).toHaveLength(1);

    await page.evaluate(() => {
      navigator.clipboard.writeText = async () => { throw new Error('Clipboard unavailable'); };
    });
    await ask.click();
    const [gemini] = await Promise.all([
      context.waitForEvent('page'),
      dialog.getByRole('button', { name: 'Gemini' }).click(),
    ]);
    await gemini.close();
    await expect(page.getByRole('textbox', { name: '質問文' })).toHaveValue(new RegExp(doc.document_id));

    await context.close();
  });

  test('console and viewer load the current My Library icons without CSP errors', async ({ browser }) => {
    const unique = Date.now().toString(36);
    const doc = await writeDocument('publish_html', {
      project: `アイコン検証-${unique}`,
      title: `アイコン検証-${unique}`,
      html: '<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>アイコン検証</title></head><body><p>本文</p></body></html>',
    });

    const context = await browser.newContext();
    await loginOwnerContext(context);

    // The icon links change when the file contents change, and both origins serve those bytes.
    const iconExpectations = [
      { path: '/icons/favicon-32.png', type: 'image/png', rel: 'icon' },
      { path: '/favicon.ico', type: 'image/x-icon', rel: 'icon' },
      { path: '/icons/apple-touch-icon.png', type: 'image/png', rel: 'apple-touch-icon' },
    ].map((icon) => {
      const bytes = readFileSync(new URL(`../../web${icon.path}`, import.meta.url));
      const version = createHash('sha256').update(bytes).digest('hex').slice(0, 12);
      return { ...icon, href: `${icon.path}?v=${version}`, bytes };
    });
    for (const { href, type, bytes } of iconExpectations) {
      const [viewerRes, viewerHead, adminRes] = await Promise.all([
        context.request.get(`${VIEWER_ORIGIN}${href}`),
        context.request.head(`${VIEWER_ORIGIN}${href}`),
        context.request.get(`${ADMIN_ORIGIN}${href}`),
      ]);
      expect(viewerRes.status()).toBe(200);
      expect(viewerHead.status()).toBe(200);
      expect(adminRes.status()).toBe(200);
      expect(viewerRes.headers()['content-type']).toBe(type);
      expect(await viewerRes.body()).toEqual(bytes);
      expect(await adminRes.body()).toEqual(bytes);
    }

    const page = await context.newPage();
    const expectIconLinks = async () => {
      for (const { href, rel } of iconExpectations) {
        await expect(page.locator(`link[rel="${rel}"][href="${href}"]`)).toHaveCount(1);
      }
    };
    await page.goto(ADMIN_ORIGIN);
    await expectIconLinks();

    const cspViolations: string[] = [];
    await page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', (event) => {
        (window as unknown as { __cspViolations?: string[] }).__cspViolations ??= [];
        (window as unknown as { __cspViolations: string[] }).__cspViolations.push(
          `${event.violatedDirective}:${event.blockedURI}`,
        );
      });
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error' && /Content Security Policy|favicon/i.test(msg.text())) {
        cspViolations.push(msg.text());
      }
    });

    const iconRequests: Array<{ url: string; status: number }> = [];
    page.on('response', (res) => {
      if (res.url().startsWith(VIEWER_ORIGIN) && /\/(favicon\.ico|icons\/)/.test(res.url())) {
        iconRequests.push({ url: res.url(), status: res.status() });
      }
    });

    await page.goto(doc.url, { waitUntil: 'networkidle' });
    await expectIconLinks();
    const favicon = page.locator(`link[rel="icon"][href="${iconExpectations[0].href}"]`);
    await expect(favicon).toHaveAttribute('type', 'image/png');
    await expect(page.locator(`link[rel="icon"][href="${iconExpectations[1].href}"]`)).toHaveAttribute('sizes', 'any');

    // Explicitly verify the viewer shell's CSP allows loading the favicon as an image.
    const iconLoaded = await favicon.evaluate(
      (link: HTMLLinkElement) => new Promise<boolean>((resolve) => {
        const img = new Image();
        img.onload = () => resolve(img.naturalWidth === 32 && img.naturalHeight === 32);
        img.onerror = () => resolve(false);
        img.src = link.href;
      }),
    );
    expect(iconLoaded).toBe(true);
    for (const req of iconRequests) {
      expect(req.status).toBe(200);
    }
    const domViolations = await page.evaluate(
      () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
    );
    expect([...cspViolations, ...domViolations]).toEqual([]);

    // Viewer 404 page keeps the same icon links too.
    const notFoundRes = await page.goto(`${VIEWER_ORIGIN}/d/doesnotexist999`);
    expect(notFoundRes?.status()).toBe(404);
    await expectIconLinks();

    await context.close();
  });

  test('applies the selected dark mode to the console, viewer shell, and dark-aware mobile tables', async ({ browser }) => {
    const unique = Date.now().toString(36);
    const longCell = 'ダークモードを選んだときに暗い配色へ切り替わることを確認するための長い説明文のセルです。';
    const table = `<table><thead><tr><th>項目</th><th>説明</th><th>補足</th></tr></thead><tbody>
      <tr><td style="white-space:nowrap">一行目の項目</td><td style="white-space:nowrap">${longCell}</td><td style="white-space:nowrap">${longCell}</td></tr>
      <tr><td style="white-space:nowrap">二行目の項目</td><td style="white-space:nowrap">${longCell}</td><td style="white-space:nowrap">${longCell}</td></tr>
    </tbody></table>`;
    // A page with its own dark palette (like the OIDC federation brief) and a light-only page.
    const darkAware = await writeDocument('publish_html', {
      project: `ダークモード-${unique}`,
      title: `ダーク対応資料-${unique}`,
      html: `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>ダーク対応資料</title>
<style>:root{--bg:#faf9f5;--ink:#141413}@media (prefers-color-scheme:dark){:root{--bg:#141413;--ink:#faf9f5}}
html{background:var(--bg);color-scheme:light dark}body{margin:0;padding:80px 16px;background:var(--bg);color:var(--ink)}</style>
</head><body><h1>ダーク対応資料</h1>${table}</body></html>`,
    });
    const lightOnly = await writeDocument('publish_html', {
      project: `ダークモード-${unique}`,
      title: `明るい資料-${unique}`,
      html: `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>明るい資料</title>
<style>html{background:#f1fafc;color-scheme:light}body{margin:0;padding:80px 16px;color:#0d1b24}</style>
</head><body><h1>明るい資料</h1>${table}</body></html>`,
    });

    const context = await browser.newContext({
      colorScheme: 'light', viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true,
    });
    await loginOwnerContext(context);
    const page = await context.newPage();
    const background = (locator: ReturnType<typeof page.locator>) =>
      locator.evaluate((el) => getComputedStyle(el).backgroundColor);

    // Console: the dark site theme paints the page and the browser chrome.
    await page.goto(`${ADMIN_ORIGIN}/?theme=dark`);
    await expect(page.locator('.row-wrap').filter({ hasText: darkAware.title })).toBeVisible();
    expect(await background(page.locator('html'))).toBe('rgb(20, 20, 19)');
    const darkChrome = page.locator('meta[name="theme-color"][content="#141413"]');
    expect(await darkChrome.evaluate((meta) => matchMedia(meta.getAttribute('media') ?? '').matches)).toBe(true);

    // Viewer: the shell turns dark and the document's own dark palette applies inside the frame.
    await page.goto(`${darkAware.url}?theme=dark`);
    expect(await background(page.locator('body'))).toBe('rgb(20, 20, 19)');
    const darkFrame = page.frameLocator('#document-sandbox');
    expect(await background(darkFrame.locator('body'))).toBe('rgb(20, 20, 19)');
    // Folded cards use the dark panel so the page's light text stays readable.
    const darkCard = darkFrame.locator('table[data-mb-view="card"] > tbody > tr').first();
    await expect(darkCard).toBeVisible();
    expect(await background(darkCard)).toBe('rgb(21, 29, 35)');

    // A light-only document stays light, and so do its folded cards.
    await page.goto(lightOnly.url);
    const lightFrame = page.frameLocator('#document-sandbox');
    const lightCard = lightFrame.locator('table[data-mb-view="card"] > tbody > tr').first();
    await expect(lightCard).toBeVisible();
    expect(await background(lightCard)).toBe('rgb(255, 255, 255)');
    expect(await lightFrame.locator('body').evaluate((el) => getComputedStyle(el).color)).toBe('rgb(13, 27, 36)');

    await context.close();
  });

  test('switches between light and dark and carries the mode between console and viewer', async ({ browser }) => {
    const unique = Date.now().toString(36);
    const doc = await writeDocument('publish_html', {
      project: `表示切替-${unique}`,
      title: `表示切替資料-${unique} (prefers-color-scheme: dark)`,
      html: `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>表示切替資料</title>
<style>:root{--bg:#faf9f5}@media (prefers-color-scheme:dark){:root{--bg:#141413}}
html{background:var(--bg);color-scheme:light dark}</style></head>
<body><p>本文では <code>@media (prefers-color-scheme: dark)</code> の書き方を説明します。</p></body></html>`,
    });

    // With no saved setting, the console defaults to light even on a dark device.
    const context = await browser.newContext({ colorScheme: 'dark' });
    await loginOwnerContext(context);
    const page = await context.newPage();
    const background = (locator: ReturnType<typeof page.locator>) =>
      locator.evaluate((el) => getComputedStyle(el).backgroundColor);
    const toggle = page.locator('#theme-toggle');

    await page.goto(ADMIN_ORIGIN);
    const row = page.locator('.row-wrap').filter({ hasText: doc.title });
    await expect(row).toBeVisible();
    await expect(toggle).toHaveAttribute('aria-label', /表示: ライト/);
    expect(await background(page.locator('html'))).toBe('rgb(250, 249, 245)');
    await page.emulateMedia({ colorScheme: 'light' });
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-label', /表示: ダーク/);
    expect(await background(page.locator('html'))).toBe('rgb(20, 20, 19)');

    // Opening a document carries the mode to the viewer origin, which keeps it and cleans the URL.
    await row.locator('a.row').click();
    await page.waitForURL(doc.url);
    await expect(toggle).toHaveAttribute('aria-label', /表示: ダーク/);
    expect(await background(page.locator('body'))).toBe('rgb(20, 20, 19)');
    const frame = page.frameLocator('#document-sandbox');
    expect(await background(frame.locator('html'))).toBe('rgb(20, 20, 19)');
    // Titles and prose that mention the media query are shown as written.
    await expect(page).toHaveTitle(`${doc.title}｜My Library`);
    await expect(frame.locator('code')).toHaveText('@media (prefers-color-scheme: dark)');
    await page.reload();
    expect(await background(page.locator('body'))).toBe('rgb(20, 20, 19)');

    // Back to light from the viewer on a dark device; the console follows when returning home.
    await page.emulateMedia({ colorScheme: 'dark' });
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-label', /表示: ライト/);
    expect(await background(page.locator('body'))).toBe('rgb(250, 249, 245)');
    expect(await background(frame.locator('html'))).toBe('rgb(250, 249, 245)');
    await page.locator('.home-btn').click();
    await page.waitForURL(`${ADMIN_ORIGIN}/`);
    await expect(toggle).toHaveAttribute('aria-label', /表示: ライト/);
    expect(await background(page.locator('html'))).toBe('rgb(250, 249, 245)');

    await context.close();
  });
});
