import { expect, type Locator } from '@playwright/test';
import { desktop, mobile, test } from './fixtures.js';
import {
  ADMIN_ORIGIN, chooseInRowMenu, chooseScope, documentRow, favoriteMark, leaveReader, openTrash, readerFrame, searchField, unreadMark,
} from './helpers.js';
import { gate, onScreen, openRow, ownerHeaders, patchState, publishProject, stored, toast, trashElsewhere } from './reader-helpers.js';

test('the grid starts without a reader and loads the fonts only through the authenticated console', async ({ ownerPage: page, request }) => {
  const { docs: [doc] } = await publishProject('カード', ['最初の一枚']);
  const opened: string[] = [];
  page.on('request', req => { if (req.url().includes('?embed=1')) opened.push(req.url()); });
  await page.goto(ADMIN_ORIGIN);
  await expect(documentRow(page, doc.document_id)).toBeVisible();
  await expect(page.locator('#pane')).toHaveJSProperty('inert', true);
  await expect(page.locator('#flock')).toBeVisible();
  const fonts = await page.locator('link[as=font]').evaluateAll(links => links.map(link => (link as HTMLLinkElement).href));
  expect(fonts).toHaveLength(3);
  for (const url of fonts) {
    expect(new URL(url).origin).toBe(ADMIN_ORIGIN);
    expect((await request.get(url)).status()).toBe(401);
    const response = await page.request.get(url);
    expect(response.status()).toBe(200);
    expect(response.headers()['content-type']).toBe('font/woff2');
    expect(response.headers()['cache-control']).toContain('private');
    expect((await response.body()).subarray(0, 4).toString()).toBe('wOF2');
  }
  const motion = page.locator('#menu-motion');
  await page.locator('#brand').click();
  await expect(motion).toHaveAttribute('aria-checked', 'true');
  await motion.click();
  await expect(motion).toHaveAttribute('aria-checked', 'false');
  await page.reload();
  await page.locator('#brand').click();
  await expect(motion).toHaveAttribute('aria-checked', 'false');
  expect(opened).toEqual([]);
});

test('a response arriving after Back stays dormant until its card is opened again', async ({ ownerPage: page }) => {
  const { docs: [doc] } = await publishProject('後から到着', ['届いた資料']);
  const url = ADMIN_ORIGIN + '/d/' + doc.document_id + '?embed=1';
  const [started, reply] = [gate(), gate()];
  await page.route(url, async route => {
    started.open();
    await reply.passed;
    await route.continue();
  });
  await page.goto(ADMIN_ORIGIN);
  await openRow(page, doc.document_id);
  await started.passed;
  await leaveReader(page);
  reply.open();
  const shell = page.frameLocator('#stage iframe').first();
  await expect(shell.locator('template')).toBeAttached();
  await expect(shell.locator('#document-sandbox')).toHaveCount(0);
  await openRow(page, doc.document_id);
  await onScreen(page, doc.title);
});

test('undoing a change while leaving search keeps the saved unread count at zero', async ({ ownerPage: page }) => {
  const { project, docs: [doc] } = await publishProject('件数の復元', ['読み終えた資料']);
  const id = doc.document_id;
  const row = documentRow(page, id);
  const count = page.locator('[data-filter=unread] .n');
  await page.goto(ADMIN_ORIGIN);
  await chooseScope(page, project);
  const saved = page.waitForResponse(patchState);
  await chooseInRowMenu(row, 'read-toggle');
  await saved;
  await expect(count).toHaveText('0');
  await (await searchField(page)).fill(doc.title);
  await expect(row.locator('.t mark')).toBeVisible();
  const changed = page.waitForResponse(patchState);
  await chooseInRowMenu(row, 'read-toggle');
  await changed;
  await expect(count).toHaveText('1');
  const reply = gate();
  await page.route(patchState, async route => {
    await reply.passed;
    await route.continue();
  });
  try {
    await toast(page).getByRole('button', { name: '元に戻す' }).click();
    await page.locator('#search-clear').click();
    await expect(row.locator('.t mark')).toHaveCount(0);
    await expect(count).toHaveText('0');
    await expect(unreadMark(row)).toHaveCount(0);
  } finally {
    reply.open();
  }
  await expect.poll(async () => (await stored(page, id)).isRead).toBe(true);
});

test.describe('Grid keyboard and reading column', () => {
  test.use(desktop);

  for (const [filter, key] of [['unread', 'm'], ['favorite', 's']]) {
    test('a double press leaves the next card intact in ' + filter, async ({ ownerPage: page }) => {
      const { project, docs } = await publishProject('隣の資料', ['二枚目', '一枚目']);
      if (filter === 'favorite') {
        for (const doc of docs) {
          const response = await page.request.patch(ADMIN_ORIGIN + '/api/owner/documents/' + doc.document_id + '/state',
            { headers: ownerHeaders, data: { isFavorite: true } });
          expect(response.ok()).toBe(true);
        }
      }
      await page.clock.install();
      await page.goto(ADMIN_ORIGIN);
      await chooseScope(page, project);
      await page.locator('[data-filter=' + filter + ']').click();
      const [first, second] = docs.map(doc => documentRow(page, doc.document_id));
      await expect(first).toBeVisible();
      await page.clock.pauseAt(new Date(Date.now() + 1000));
      await first.locator('a.row').focus();
      await page.keyboard.press(key);
      await expect(first).toHaveCount(0);
      await expect(second.locator('a.row')).toBeFocused();
      await page.clock.runFor(110);
      await page.keyboard.press(key);
      await expect(filter === 'favorite' ? favoriteMark(second) : unreadMark(second)).toBeVisible();
      await page.clock.runFor(450);
      await page.clock.resume();
      await page.keyboard.press(key);
      await expect(second).toHaveCount(0);
    });
  }

  test('a closed menu lets the first arrow key reach the grid', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('メニューを閉じた直後', ['先頭の資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    // WebKit can deliver a key to the menu item before moving focus out of the closed dialog.
    await page.locator('#choice-menu .menu-item').first().dispatchEvent('keydown', {
      key: 'ArrowDown', bubbles: true, cancelable: true,
    });
    await expect(documentRow(page, doc.document_id).locator('a.row')).toBeFocused();
  });

  test('upload and move select the current project even when another project is newer', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('選択中', ['移動する資料']);
    await publishProject('別のプロジェクト', ['新しい資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await page.locator('#upload-open').click();
    await expect(page.locator('#upload-project-select')).toHaveValue(project);
    await page.locator('#upload-cancel').click();
    await chooseInRowMenu(documentRow(page, doc.document_id), 'move');
    await expect(page.locator('#move-project-select option:checked')).toHaveText(project);
  });

  test('arrow keys move across the grid and a focused search hit owns its shortcuts', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('選択の行き先', ['四番', '三番', '二番', '一番']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    const [first, second, , fourth] = docs.map(doc => documentRow(page, doc.document_id));
    await page.keyboard.press('ArrowDown');
    await expect(first.locator('a.row')).toBeFocused();
    await page.keyboard.press('ArrowRight');
    await expect(second.locator('a.row')).toBeFocused();
    await page.keyboard.press('ArrowLeft');
    await page.keyboard.press('ArrowDown');
    await expect(fourth.locator('a.row')).toBeFocused();
    await page.keyboard.press('ArrowUp');
    await expect(first.locator('a.row')).toBeFocused();
    await page.keyboard.press('Enter');
    await onScreen(page, docs[0].title);
    await page.locator('#q').fill('二番');
    await expect(page.locator('.row-wrap')).toHaveCount(1);
    await page.locator('#q').press('Enter');
    await expect(second.locator('a.row')).toBeFocused();
    await page.keyboard.press('s');
    await expect(favoriteMark(second)).toBeVisible();
    await page.keyboard.press('m');
    await expect(unreadMark(second)).toHaveCount(0);
    await expect(readerFrame(page).locator('h1')).toHaveText(docs[0].title);
    await expect.poll(() => stored(page, docs[1].document_id)).toMatchObject({ isFavorite: true, isRead: true });
    expect(await stored(page, docs[0].document_id)).toMatchObject({ isFavorite: false, isRead: false });
  });

  test('closing a trash preview restores the open reader and its history step', async ({ ownerPage: page }) => {
    const { docs: [doc, removed] } = await publishProject('プレビュー', ['捨てた資料', '読みかけ']);
    await trashElsewhere(page, removed.document_id);
    await page.goto(ADMIN_ORIGIN);
    await openRow(page, doc.document_id);
    await onScreen(page, doc.title);
    await openTrash(page);
    await openRow(page, removed.document_id);
    await onScreen(page, removed.title);
    await page.locator('#trash-close').click();
    await onScreen(page, doc.title);
    await expect(page.locator('#pane')).toBeVisible();
    await page.goBack();
    await expect(page.locator('#pane')).toBeHidden();
    await expect(documentRow(page, doc.document_id).locator('a.row')).toBeFocused();
  });
});

test.describe('Card motion', () => {
  test.use(desktop);

  /** What is drawn of a card once it has come to rest, measured from the box that the list measures. */
  const drawn = (row: Locator) => row.evaluate(async (el) => {
    await Promise.all(el.getAnimations({ subtree: true }).map(animation => animation.finished));
    const box = el.getBoundingClientRect();
    const frame = getComputedStyle(el, '::after');
    return {
      top: box.top,
      link: el.querySelector('a.row')!.getBoundingClientRect().top - box.top - 1,
      button: el.querySelector('.row-more')!.getBoundingClientRect().bottom - box.bottom + 12,
      frame: parseFloat(frame.translate.split(' ')[1] ?? '0'),
      shadow: frame.boxShadow,
    };
  });

  test('a card rises under the pointer and sinks when pressed, while its box stays', async ({ ownerPage: page, isMobile }) => {
    const { docs: [doc] } = await publishProject('浮き沈み', ['少し浮くカード']);
    await page.goto(ADMIN_ORIGIN);
    const row = documentRow(page, doc.document_id);
    await expect(row).toBeVisible();
    const rest = await drawn(row);
    expect(rest).toMatchObject({ link: 0, button: 0, frame: 0 });
    expect(rest.shadow).not.toBe('none');
    await row.locator('.t').hover();
    const raised = await drawn(row);
    // A touch screen has nothing to hover with.
    if (isMobile) expect(raised).toEqual(rest);
    else {
      expect(raised).toMatchObject({ top: rest.top, link: -2, button: -2, frame: -2 });
      expect(raised.shadow).not.toBe(rest.shadow);
      // Pressing the menu button is not pressing the card.
      await row.locator('.row-more').hover();
      await page.mouse.down();
      expect(await drawn(row)).toEqual(raised);
      await page.mouse.move(2, 2);
      await page.mouse.up();
      expect(await drawn(row)).toEqual(rest);
      await row.locator('.t').hover();
    }
    await page.mouse.down();
    expect(await drawn(row)).toEqual({ top: rest.top, link: 1, button: 1, frame: 1, shadow: 'none' });
    await page.mouse.move(2, 2);
    await page.mouse.up();
    expect(await drawn(row)).toEqual(rest);

    await page.emulateMedia({ reducedMotion: 'reduce' });
    await row.locator('.t').hover();
    await page.mouse.down();
    expect(await drawn(row)).toMatchObject({ top: rest.top, link: 0, button: 0, frame: 0 });
    await page.mouse.move(2, 2);
    await page.mouse.up();
  });

  test('a card opens from its very edges although it moves away from the pointer', async ({ ownerPage: page, isMobile }) => {
    test.skip(isMobile, 'needs a pointer that hovers');
    const { docs: [doc] } = await publishProject('カードの端', ['端を押すカード']);
    await page.goto(ADMIN_ORIGIN);
    const row = documentRow(page, doc.document_id);
    const { x, y, width, height } = (await row.boundingBox())!;
    const button = (await row.locator('.row-more').boundingBox())!;
    const points = [
      // On the frame of the raised card, above where it rests.
      [x + width / 2, y - 1.5],
      [x + width / 2, y + .5],
      [x + width / 2, y + height - .5],
      // Just below the raised menu button, which sinks to this place while the card is pressed.
      [button.x + button.width / 2, button.y + button.height - .5],
    ];
    for (const [left, top] of points) {
      await page.mouse.move(x + width / 2, y + height / 2);
      // After a document closes, only a move within one part of a card tells that the pointer is in use.
      await page.mouse.move(left - 2, top);
      await page.mouse.move(left, top);
      expect((await drawn(row)).link).toBe(-2);
      await page.mouse.down();
      expect((await drawn(row)).link).toBe(1);
      await page.mouse.up();
      await onScreen(page, doc.title);
      await leaveReader(page);
      await expect(page.locator('body')).not.toHaveClass(/reading/);
    }
  });
});

test.describe('Phone cards', () => {
  test.use(mobile);

  test('a card casts its shadow at rest and stays within its sides while it is swiped', async ({ ownerPage: page }) => {
    const { docs: [doc] } = await publishProject('横に払う', ['はみ出さないカード']);
    await page.goto(ADMIN_ORIGIN);
    const row = documentRow(page, doc.document_id);
    await expect(row).toBeVisible();
    const { x, y, width, height } = (await row.boundingBox())!;
    const middle = y + height / 2;
    // The clip is the only thing that could cut the shadow, or keep the moved link inside.
    const clip = () => row.evaluate(el => getComputedStyle(el).clipPath);
    const isRowAt = (left: number) => row.evaluate((el, [left, top]) => el.contains(document.elementFromPoint(left, top)), [left, middle]);
    expect(await clip()).toBe('inset(-24px)');
    await page.mouse.move(x + 24, middle);
    await page.mouse.down();
    await page.mouse.move(x + 124, middle, { steps: 6 });
    expect((await row.locator('a.row').boundingBox())!.x).toBeGreaterThan(x + 90);
    expect(await isRowAt(x + width - 4)).toBe(true);
    expect(await isRowAt(x + width + 4)).toBe(false);
    await page.mouse.up();
    await expect(row.locator('[data-action="swipe-read"]')).toBeVisible();
    // The clip of the drag outlasts it by a moment.
    await row.evaluate(async el => { await Promise.all(el.getAnimations({ subtree: true }).map(animation => animation.finished)); });
    expect(await isRowAt(x + width + 4)).toBe(false);
    await page.mouse.click(4, 4);
    await expect.poll(clip).toBe('inset(-24px)');
  });

  test('erasing the last search character keeps the keyboard and returning keeps the card intact', async ({ ownerPage: page }) => {
    const { docs: [doc] } = await publishProject('入力中', ['見出しを保つ']);
    await page.goto(ADMIN_ORIGIN);
    const input = await searchField(page);
    await input.fill('見');
    await input.press('Backspace');
    await expect(input).toBeFocused();
    await expect(input).toBeVisible();
    await page.locator('#search-clear').tap();
    await expect(input).toBeHidden();
    await page.locator('#find-open').tap();
    await input.fill(doc.title);
    const row = documentRow(page, doc.document_id);
    await expect(row.locator('.t mark')).toBeVisible();
    const height = (await row.boundingBox())!.height;
    await openRow(page, doc.document_id);
    await onScreen(page, doc.title);
    await page.locator('#reader-back').tap();
    await expect(row).toHaveClass(/back/);
    await expect(row.locator('.t')).toBeVisible();
    expect((await row.boundingBox())!.height).toBe(height);
  });
});
