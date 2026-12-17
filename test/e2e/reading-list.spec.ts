import { expect } from '@playwright/test';
import { test } from './fixtures.js';
import { ADMIN_ORIGIN, documentRow, writeDocument } from './helpers.js';

test('returning from a document keeps the search and the position of the opened row', async ({ ownerPage: page }) => {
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
  expect(await page.evaluate(() => scrollY)).toBeGreaterThan(0);
  await row.locator('a.row').click();
  await page.waitForURL(doc.url);
  await page.locator('a.home-btn').click();
  await page.waitForURL(`${ADMIN_ORIGIN}/`);
  await expect(page.locator('#q')).toHaveValue(project);
  await expect(row.locator('a.row')).toBeFocused();
  await expect(row.getByRole('img', { name: '未読' })).toBeVisible();
  expect(Math.abs(await row.evaluate(el => el.getBoundingClientRect().top) - top)).toBeLessThanOrEqual(2);

  await page.locator('#q').press('Escape');
  await page.locator('[data-filter="unread"]').click();
  await row.locator('a.row').click();
  await page.getByRole('button', { name: '既読にして戻る' }).click();
  await page.waitForURL(`${ADMIN_ORIGIN}/`);
  await expect(row).toHaveCount(0);
  const next = documentRow(page, docs[6].document_id).locator('a.row');
  await expect(next).toBeFocused();
  await expect(next).toBeInViewport();
  const undone = page.waitForResponse(`${ADMIN_ORIGIN}/api/owner/documents/${doc.document_id}/state`);
  await page.locator('#toast').getByRole('button', { name: '元に戻す' }).click();
  expect((await undone).ok()).toBe(true);
  await expect(row.getByRole('img', { name: '未読' })).toBeVisible();
  await page.reload();
  await expect(row).toBeVisible();
  await expect(page.locator('#toast')).toBeHidden();
});

test('returning after an edit keeps the new version unread and offers no undo for it', async ({ ownerPage: page }) => {
  const doc = await writeDocument('publish_html', { project: '読書', title: '初版', html: '<p>旧版</p>' });
  await page.goto(ADMIN_ORIGIN);
  const row = documentRow(page, doc.document_id);
  await row.locator('a.row').click();
  await page.waitForURL(doc.url);
  await writeDocument('update_document', { document_id: doc.document_id, title: '改訂版', html: '<p>新版</p>' });
  await page.getByRole('button', { name: '既読にして戻る' }).click();
  await page.waitForURL(`${ADMIN_ORIGIN}/`);
  await expect(row.locator('.t')).toHaveText('改訂版');
  await expect(row.getByRole('img', { name: '未読' })).toBeVisible();
  await expect(page.locator('#toast')).toContainText('最新版は未読');
  await expect(page.locator('#toast').getByRole('button', { name: '元に戻す' })).toHaveCount(0);
});

test('a right swipe reveals the read action without opening the document or changing state', async ({ ownerPage: page }) => {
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
  await expect(row.getByRole('img', { name: '未読' })).toBeVisible();
  await swipeRead.click();
  await expect(row.getByRole('img', { name: '既読' })).toBeVisible();
  await page.locator('#toast').getByRole('button', { name: '元に戻す' }).click();
  await expect(row.getByRole('img', { name: '未読' })).toBeVisible();
  await row.locator('[data-action="read"]').click();
  await expect(row.getByRole('img', { name: '既読' })).toBeVisible();
});

test('a pending favorite follows both clicks and a failed save can be retried', async ({ ownerPage: page }) => {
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
  const star = documentRow(page, doc.document_id).locator('[data-action="favorite"]');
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

  await page.locator('[data-filter="favorite"]').click();
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  await page.route(url, async route => {
    await (route.request().postDataJSON().isFavorite ? second : first).promise;
    await route.continue();
  });
  const savingAgain = page.waitForRequest(req => req.url() === url && req.postDataJSON().isFavorite);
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
  await expect(star).toHaveAttribute('aria-busy', 'false');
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
  await expect(page.locator('#menu-move')).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(page.locator('#menu-replace')).toBeFocused();
  await page.keyboard.press('End');
  await page.keyboard.press('Tab');
  await expect(page.locator('#menu-dismiss')).toBeFocused();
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
  await expect(page.getByText(/すべての資料.*から/).first()).toBeVisible();
  await row.locator('[data-action="read"]').click();
  await expect(row.getByRole('img', { name: '既読' })).toBeVisible();
  await expect(unreadCount).toBeHidden();
  await expect(page.locator('#list-count')).toHaveText('1件');
  await page.locator('#search-clear').click();
  await expect(page.locator('[data-filter="unread"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(unreadCount).toHaveText(String(initialCount - 1));
  await expect(row).toHaveCount(0);
});
