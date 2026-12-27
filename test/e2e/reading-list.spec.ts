import { expect } from '@playwright/test';
import { mobile, test } from './fixtures.js';
import { ADMIN_ORIGIN, chooseInRowMenu, documentRow, leaveReader, unreadMark, writeDocument } from './helpers.js';

test("returning from a document's own page keeps the search and the position of its row", async ({ ownerPage: page, isMobile }) => {
  const project = `再開-${Date.now()}`;
  const docs = [];
  for (let i = 0; i < 16; i++) {
    docs.push(await writeDocument('publish_html', {
      project, title: `読書ノート ${i}`, summary: '次に読みたい資料', html: '<p>本文</p>',
    }));
  }
  await page.goto(ADMIN_ORIGIN);
  await page.keyboard.press('/');
  await page.locator('#q').fill(project);
  await expect(page.locator('.row-wrap')).toHaveCount(docs.length);
  const doc = docs[7];
  const row = documentRow(page, doc.document_id);
  await row.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
  const top = await row.evaluate(el => el.getBoundingClientRect().top);
  expect(await page.locator('#scroll').evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await page.goto(doc.url);
  await page.locator('a.home-btn').click();
  await page.waitForURL(`${ADMIN_ORIGIN}/`);
  await expect(page.locator('#q')).toHaveValue(project);
  await expect(row.locator('a.row')).toHaveAttribute('aria-current', 'true');
  if (isMobile) await expect(row.locator('a.row')).toBeFocused();
  await expect(unreadMark(row)).toBeVisible();
  expect(Math.abs(await row.evaluate(el => el.getBoundingClientRect().top) - top)).toBeLessThanOrEqual(2);

  // The read document leaves the unread tab. The reader goes on from the place it had.
  await page.locator('#q').press('Escape');
  await page.locator('[data-filter="unread"]').click();
  await row.locator('a.row').click();
  await expect(page.locator('#reader-name b')).toHaveText(doc.title);
  await page.goto(doc.url);
  await page.getByRole('button', { name: '既読にして戻る' }).click();
  await page.waitForURL(`${ADMIN_ORIGIN}/`);
  await expect(row).toHaveCount(0);
  const next = documentRow(page, docs[6].document_id).locator('a.row');
  await expect(next).toBeInViewport();
  if (isMobile) {
    await expect(next).toBeFocused();
  } else {
    await expect(page.locator('#reader-name b')).toHaveText(doc.title);
    await page.keyboard.press('j');
    await expect(next).toHaveAttribute('aria-current', 'true');
  }
  const undone = page.waitForResponse(`${ADMIN_ORIGIN}/api/owner/documents/${doc.document_id}/state`);
  await page.locator('#toast').getByRole('button', { name: '元に戻す' }).click();
  expect((await undone).ok()).toBe(true);
  await expect(unreadMark(row)).toBeVisible();
  await page.reload();
  await expect(row).toBeVisible();
  await expect(page.locator('#toast')).toBeHidden();
});

test('returning after an edit keeps the new version unread and offers no undo for it', async ({ ownerPage: page }) => {
  const doc = await writeDocument('publish_html', { project: '読書', title: '初版', html: '<p>旧版</p>' });
  await page.goto(ADMIN_ORIGIN);
  const row = documentRow(page, doc.document_id);
  await expect(row).toBeVisible();
  await page.goto(doc.url);
  await writeDocument('update_document', { document_id: doc.document_id, title: '改訂版', html: '<p>新版</p>' });
  await page.getByRole('button', { name: '既読にして戻る' }).click();
  await page.waitForURL(`${ADMIN_ORIGIN}/`);
  await expect(row.locator('.t')).toHaveText('改訂版');
  await expect(unreadMark(row)).toBeVisible();
  await expect(page.locator('#toast')).toContainText('最新版は未読');
  await expect(page.locator('#toast').getByRole('button', { name: '元に戻す' })).toHaveCount(0);
});

test('on a phone a right swipe reveals the read action without opening the document or changing state', async ({ ownerPage: page }) => {
  await page.setViewportSize(mobile.viewport);
  const doc = await writeDocument('publish_html', { project: '読書', title: '横に払う', html: '<p>本文</p>' });
  await page.goto(ADMIN_ORIGIN);
  const row = documentRow(page, doc.document_id);
  const swipeRead = row.locator('[data-action="swipe-read"]');
  const swipe = async (distance: number) => {
    const box = await row.locator('.t').boundingBox();
    const x = box!.x + 24;
    const y = box!.y + box!.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + distance, y, { steps: 6 });
    await page.mouse.up();
  };
  await expect(row).toBeVisible();
  await swipe(24);
  await expect(swipeRead).toBeHidden();
  await swipe(100);
  await expect(swipeRead).toBeVisible();
  await expect(unreadMark(row)).toBeVisible();
  await expect(page.locator('body')).not.toHaveClass(/reading/);
  await swipeRead.click();
  await expect(unreadMark(row)).toHaveCount(0);
  await page.locator('#toast').getByRole('button', { name: '元に戻す' }).click();
  await expect(unreadMark(row)).toBeVisible();
  await chooseInRowMenu(row, 'read-toggle');
  await expect(unreadMark(row)).toHaveCount(0);
});

test('a pending favorite follows both clicks and a failed save can be retried', async ({ ownerPage: page, isMobile }) => {
  const doc = await writeDocument('publish_html', { project: '読書', title: '星の往復', html: '<p>本文</p>' });
  const url = `${ADMIN_ORIGIN}/api/owner/documents/${doc.document_id}/state`;
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  await page.route(url, async route => {
    started.resolve();
    await release.promise;
    await route.continue();
  }, { times: 1 });
  await page.goto(ADMIN_ORIGIN);
  const row = documentRow(page, doc.document_id);
  const star = page.locator('#reader-star');
  await row.locator('a.row').click();
  let removed;
  try {
    await star.click();
    await started.promise;
    await expect(star).toHaveAttribute('aria-pressed', 'true');
    await star.click();
    await expect(star).toHaveAttribute('aria-pressed', 'false');
    removed = page.waitForResponse(res => res.url() === url && res.request().postDataJSON().isFavorite === false);
  } finally {
    release.resolve();
  }
  expect((await removed).ok()).toBe(true);
  await page.reload();
  await expect(star).toHaveAttribute('aria-pressed', 'false');

  await page.route(url, route => route.fulfill({ status: 503, json: { error: '保存できませんでした' } }), { times: 1 });
  await star.click();
  const retry = page.locator('#toast').getByRole('button', { name: '再試行' });
  await expect(retry).toBeVisible();
  await expect(star).toHaveAttribute('aria-pressed', 'false');
  const saved = page.waitForResponse(url);
  await retry.click();
  expect((await saved).ok()).toBe(true);
  await page.reload();
  await expect(star).toHaveAttribute('aria-pressed', 'true');

  if (isMobile) await leaveReader(page);
  await page.locator('[data-filter="favorite"]').click();
  await expect(page.locator('[data-filter="favorite"]')).toHaveAttribute('aria-pressed', 'true');
  await row.locator('a.row').click();
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  await page.route(url, async route => {
    await (route.request().postDataJSON().isFavorite ? second : first).promise;
    await route.continue();
  });
  const savingAgain = page.waitForRequest(req => req.url() === url && req.postDataJSON().isFavorite);
  const savedAgain = page.waitForResponse(res => res.url() === url && res.request().postDataJSON().isFavorite);
  try {
    await star.click();
    await star.click();
    first.resolve();
    await savingAgain;
    await expect(star).toHaveAttribute('aria-pressed', 'true', { timeout: 1500 });
  } finally {
    first.resolve();
    second.resolve();
  }
  expect((await savedAgain).ok()).toBe(true);
  await expect(star).toHaveAttribute('aria-pressed', 'true');
  await expect(row).toHaveCount(1);
});

test('the document menu identifies its target and keeps focus until dismissed', async ({ ownerPage: page }) => {
  const title = 'この資料の操作';
  const doc = await writeDocument('publish_html', { project: '読書', title, html: '<p>本文</p>' });
  await page.goto(ADMIN_ORIGIN);
  const trigger = documentRow(page, doc.document_id).locator('[data-action="menu"]');
  await trigger.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#row-menu')).toContainText(title);
  await expect(page.locator('#menu-read-toggle')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(page.locator('#menu-favorite')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.locator('#menu-open-tab')).toBeFocused();
  await page.keyboard.press('End');
  await page.keyboard.press('Tab');
  await expect(page.locator('#menu-read-toggle')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(page.locator('#menu-delete')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await page.locator('#upload-open').click();
  const dialog = page.getByRole('dialog');
  await page.keyboard.press('/');
  await expect(page.locator('#upload-dropzone')).toBeFocused();
  await expect(page.locator('#q')).toHaveValue('');
  for (let i = 0; i < 10; i++) {
    await page.keyboard.press('Tab');
    await expect(dialog.locator(':focus')).toHaveCount(1);
  }
  await page.keyboard.press('Escape');
  await expect(page.locator('#upload-open')).toBeFocused();
});

test('pending searches describe their scope and remove stale links', async ({ ownerPage: page }) => {
  const keyword = `足あと${Date.now()}`;
  const doc = await writeDocument('publish_html', { project: '読書', title: '散歩', html: `<p>${keyword}</p>` });
  await page.goto(ADMIN_ORIGIN);
  const row = documentRow(page, doc.document_id);
  await page.locator('[data-filter="unread"]').click();
  await expect(row).toBeVisible();
  const unreadCount = page.locator('[data-filter="unread"] .n');
  const initialCount = Number(await unreadCount.textContent());
  const release = Promise.withResolvers<void>();
  await page.route('**/api/owner/documents?view=console&q=*', async route => {
    await release.promise;
    await route.continue();
  });
  try {
    await page.locator('#q').fill(keyword);
    await expect(page.getByText(/検索中/).first()).toBeVisible();
    await expect(row.locator('a.row')).toBeHidden();
  } finally {
    release.resolve();
  }
  await expect(row.locator('.snippet mark')).toHaveText(keyword);
  // The search looks through every document, not only the unread ones.
  await expect(page.locator('[data-filter="all"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(unreadCount).toHaveText('1');
  await chooseInRowMenu(row, 'read-toggle');
  await expect(unreadMark(row)).toHaveCount(0);
  await expect(unreadCount).toHaveText('0');
  await expect(page.locator('#list-count')).toHaveText('1件');
  await page.locator('#search-clear').click();
  await expect(page.locator('[data-filter="unread"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(unreadCount).toHaveText(String(initialCount - 1));
  await expect(row).toHaveCount(0);
});
