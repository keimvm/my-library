import { expect, type Page } from '@playwright/test';
import { samplePdf } from '../pdf.js';
import { desktop, mobile, test } from './fixtures.js';
import {
  ADMIN_ORIGIN, chooseInRowMenu, chooseScope, documentRow, leaveReader, openTrash, sampleDocumentHtml, unreadMark, writeDocument,
} from './helpers.js';
import {
  addPdf, afterDoublePressGuard, chooseInBarMenu, gate, onScreen, openRow, openTitle, ownerHeaders, patchState, publishProject, readButton,
  replacePdf, returnToPage, revise, slowDown, stepBack, stored, toast, trashElsewhere, whileAway,
} from './reader-helpers.js';

const ownerApi = `${ADMIN_ORIGIN}/api/owner/**`;
const isRead = async (page: Page, id: string) => (await stored(page, id)).isRead;
const isTrashed = async (page: Page, id: string) => Boolean((await stored(page, id)).deletedAt);
const undoKey = (page: Page) => page.keyboard.press('ControlOrMeta+z');

async function moveFromBar(page: Page, name: string) {
  await chooseInBarMenu(page, 'move');
  await page.locator('#move-project-new').fill(name);
  await page.locator('#move-submit').click();
  await expect(page.locator('#reader-name span')).toHaveText(name);
}

/** Two presses at the same spot, further apart than a double click. */
async function pressTwice(page: Page, selector: string) {
  const box = (await page.locator(selector).boundingBox())!;
  for (const pause of [250, 800]) {
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForTimeout(pause);
  }
}

test.describe('Changes and their undo', () => {
  test('a document replaced here and then elsewhere is offered, not marked as read', async ({ ownerPage: page }) => {
    const title = `二度の差し替え-${crypto.randomUUID().slice(0, 8)}`;
    const pdf = await addPdf(page, title, title);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, title);
    await openRow(page, pdf.id);
    await chooseInBarMenu(page, 'replace');
    await page.locator('#upload-file-input').setInputFiles({ name: 'v2.pdf', mimeType: 'application/pdf', buffer: samplePdf(2) });
    await page.locator('#upload-submit').click();
    await expect(toast(page)).toContainText('差し替えました（v2）');
    await whileAway(page, () => replacePdf(page, pdf.id, 2));
    await expect(page.getByRole('button', { name: '更新されました。最新版を開く' })).toBeVisible();
    await afterDoublePressGuard(page);
    await readButton(page).click();
    await expect(toast(page)).toContainText('既読にしませんでした');
    await expect(unreadMark(documentRow(page, pdf.id))).toHaveCount(1);
  });

  test('taking back "unread" also works after the title was changed elsewhere', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('改題', ['読み終えた資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    const row = documentRow(page, doc.document_id);
    await openRow(page, doc.document_id);
    await onScreen(page, doc.title);
    const marked = page.waitForResponse(patchState);
    await chooseInBarMenu(page, 'read-toggle');
    await expect(unreadMark(row)).toHaveCount(0);
    // The dot disappears optimistically. Finish saving before the other device changes the title.
    expect(await (await marked).json()).toMatchObject({ document: { id: doc.document_id, isRead: true } });
    await whileAway(page, () => writeDocument('update_document', { document_id: doc.document_id, title: '新しい題名' }));
    await expect(openTitle(page)).toHaveText('新しい題名');
    await chooseInBarMenu(page, 'read-toggle');
    await expect(unreadMark(row)).toHaveCount(1);
    await toast(page).getByRole('button', { name: '元に戻す' }).click();
    await expect(unreadMark(row)).toHaveCount(0);
    await expect.poll(() => isRead(page, doc.document_id)).toBe(true);
  });

  test('a double press on restore in the bar does not mark the document as read', async ({ ownerPage: page }) => {
    const { docs: [doc] } = await publishProject('二度押し', ['戻す資料']);
    await trashElsewhere(page, doc.document_id);
    await page.goto(ADMIN_ORIGIN);
    await openTrash(page);
    await openRow(page, doc.document_id);
    await onScreen(page, doc.title);
    await afterDoublePressGuard(page);
    await pressTwice(page, '#reader-restore');
    expect(await stored(page, doc.document_id)).toMatchObject({ deletedAt: null, isRead: false });
  });

  test('a double press on a row in the trash restores one document', async ({ ownerPage: page }) => {
    const { docs } = await publishProject('二つのごみ', ['二つ目', '一つ目']);
    for (const doc of [...docs].reverse()) await trashElsewhere(page, doc.document_id);
    await page.goto(ADMIN_ORIGIN);
    await openTrash(page);
    const button = `.row-wrap[data-doc-id="${docs[0].document_id}"] .restore`;
    await expect(page.locator(button)).toBeVisible();
    await pressTwice(page, button);
    expect(await isTrashed(page, docs[0].document_id)).toBe(false);
    expect(await isTrashed(page, docs[1].document_id)).toBe(true);
  });
});

test.describe('On a Mac', () => {
  test.use(desktop);

  test('rapid undo waits for the trash and restore before moving, marking and unstarring', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('連続取り消し', ['隣の資料', '整理する資料']);
    const id = doc.document_id;
    await page.goto(ADMIN_ORIGIN);
    await openRow(page, doc.document_id);
    await onScreen(page, doc.title);
    await page.keyboard.press('s');
    await chooseInBarMenu(page, 'read-toggle');
    await expect.poll(() => stored(page, id)).toMatchObject({ isRead: true, isFavorite: true });
    await moveFromBar(page, `移動先-${project}`);

    const path = `${ADMIN_ORIGIN}/api/owner/documents/${id}/`;
    const [moved, reply, restore] = [gate(), gate(), gate()];
    const sent: string[] = [];
    await page.route(`${path}*`, async (route) => {
      const request = route.request();
      const kind = request.url().slice(path.length);
      sent.push(kind === 'state' ? Object.keys(request.postDataJSON())[0] : kind);
      if (kind === 'trash') {
        const response = await route.fetch();
        moved.open();
        await reply.passed;
        return route.fulfill({ response });
      }
      if (kind === 'restore') await restore.passed;
      await route.continue();
    });
    await chooseInBarMenu(page, 'delete');
    await moved.passed;
    await undoKey(page);
    await undoKey(page);
    reply.open();
    await expect.poll(() => sent).toContain('restore');
    await undoKey(page);
    await undoKey(page);
    restore.open();
    await expect.poll(() => sent.length).toBe(5);
    expect(sent).toEqual(['trash', 'restore', 'move', 'isRead', 'isFavorite']);
    await expect.poll(() => stored(page, id)).toMatchObject({
      deletedAt: null, projectName: project, isRead: false, isFavorite: false,
    });
    await expect(page.locator('#reader-name span')).toHaveText(project);
    await expect(page.locator('#reader-star')).toHaveAttribute('aria-pressed', 'false');
  });

  test('rapid undo never offers a failed intermediate project after reaching the original one', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('移動一', ['戻す資料']);
    await page.goto(ADMIN_ORIGIN);
    await openRow(page, doc.document_id);
    await onScreen(page, doc.title);
    await page.keyboard.press('s');
    await expect.poll(async () => (await stored(page, doc.document_id)).isFavorite).toBe(true);
    for (const name of ['二', '三']) await moveFromBar(page, `${name}-${project}`);
    const [attempt, refuse] = [gate(), gate()];
    const move = `${ADMIN_ORIGIN}/api/owner/documents/${doc.document_id}/move`;
    await page.route(move, async (route) => {
      attempt.open();
      await refuse.passed;
      await route.fulfill({ status: 503, json: { error: '混み合っています' } });
    }, { times: 1 });
    await undoKey(page);
    await attempt.passed;
    await undoKey(page);
    refuse.open();
    await expect(page.locator('#reader-name span')).toHaveText(project);
    await expect(toast(page)).toContainText(`「${project}」に戻しました`);
    await expect(toast(page).getByRole('button', { name: '再試行' })).toHaveCount(0);
    await undoKey(page);
    await expect.poll(() => stored(page, doc.document_id)).toMatchObject({ projectName: project, isFavorite: false });
  });

  test('rapid undo keeps the earlier step available when restoring fails', async ({ ownerPage: page }) => {
    const { docs: [doc] } = await publishProject('復元の再試行', ['隣の資料', 'お気に入りの資料']);
    const id = doc.document_id;
    await page.goto(ADMIN_ORIGIN);
    await openRow(page, doc.document_id);
    await onScreen(page, doc.title);
    await page.keyboard.press('s');
    await chooseInBarMenu(page, 'delete');
    await expect(toast(page)).toContainText('ゴミ箱に移動しました');
    const [attempt, refuse] = [gate(), gate()];
    await page.route(`${ADMIN_ORIGIN}/api/owner/documents/*/restore`, async (route) => {
      attempt.open();
      await refuse.passed;
      await route.fulfill({ status: 503, json: { error: '混み合っています' } });
    }, { times: 1 });
    await toast(page).getByRole('button', { name: '元に戻す' }).click();
    await attempt.passed;
    await undoKey(page);
    refuse.open();
    await expect(toast(page)).toContainText('元に戻せませんでした');
    await toast(page).getByRole('button', { name: '再試行' }).click();
    await expect(toast(page)).toContainText('元に戻しました');
    expect(await stored(page, id)).toMatchObject({ isFavorite: true, deletedAt: null });
    await undoKey(page);
    await expect.poll(async () => (await stored(page, id)).isFavorite).toBe(false);
  });

  test('both pending undo marks are shown immediately and sent when the page goes away', async ({ ownerPage: page }) => {
    const { docs: [doc] } = await publishProject('終了時の取り消し', ['閉じる前の資料']);
    const id = doc.document_id;
    await page.goto(ADMIN_ORIGIN);
    await openRow(page, doc.document_id);
    await onScreen(page, doc.title);
    await page.keyboard.press('s');
    await chooseInBarMenu(page, 'read-toggle');
    await expect.poll(() => stored(page, id)).toMatchObject({ isRead: true, isFavorite: true });
    const [started, release] = [gate(), gate()];
    await page.route(patchState, async (route) => {
      started.open();
      await release.passed;
      await route.abort();
    }, { times: 1 });
    await undoKey(page);
    await started.passed;
    await undoKey(page);
    try {
      await expect(page.locator('#reader-star')).toHaveAttribute('aria-pressed', 'false');
      await expect(unreadMark(documentRow(page, id))).toHaveCount(1);
      await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));
      await expect.poll(() => stored(page, id)).toMatchObject({ isRead: false, isFavorite: false });
    } finally {
      release.open();
    }
  });

  test('trash waits for an undo queued behind a move without waiting for its own undo', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('移動を戻してから削除', ['片付ける資料']);
    const id = doc.document_id;
    await page.goto(ADMIN_ORIGIN);
    await openRow(page, doc.document_id);
    await onScreen(page, doc.title);
    await page.keyboard.press('s');
    await expect.poll(async () => (await stored(page, id)).isFavorite).toBe(true);
    await moveFromBar(page, `移動先-${project}`);
    const [started, release] = [gate(), gate()];
    const path = `${ADMIN_ORIGIN}/api/owner/documents/${id}/`;
    const sent: string[] = [];
    await page.route(`${path}*`, async (route) => {
      const kind = route.request().url().slice(path.length);
      sent.push(kind);
      if (kind === 'move') {
        started.open();
        await release.passed;
      }
      await route.continue();
    });
    await undoKey(page);
    await started.passed;
    await undoKey(page);
    await chooseInBarMenu(page, 'delete');
    await undoKey(page);
    release.open();
    await expect.poll(() => sent).toContain('restore');
    await expect.poll(() => stored(page, id)).toMatchObject({ deletedAt: null, projectName: project, isFavorite: false });
    expect(sent).toEqual(['move', 'state', 'trash', 'restore']);
  });

  for (const status of [503, 409]) {
    test(`a failed move undo explains that trash was cancelled after a ${status} response`, async ({ ownerPage: page }) => {
      const { project, docs: [doc] } = await publishProject('削除を中止', ['移動した資料']);
      await page.goto(ADMIN_ORIGIN);
      await openRow(page, doc.document_id);
      await onScreen(page, doc.title);
      await moveFromBar(page, `移動先-${project}`);
      const [started, refuse] = [gate(), gate()];
      await page.route(`${ADMIN_ORIGIN}/api/owner/documents/${doc.document_id}/move`, async (route) => {
        started.open();
        await refuse.passed;
        await route.fulfill({ status, json: { error: status === 503 ? '混み合っています' : '資料が更新されました' } });
      }, { times: 1 });
      await undoKey(page);
      await started.passed;
      await chooseInBarMenu(page, 'delete');
      refuse.open();
      await expect(toast(page)).toContainText(`「${project}」に戻せませんでした`);
      await expect(toast(page)).toContainText('ゴミ箱には移動していません');
      const retry = toast(page).getByRole('button', { name: '再試行' });
      if (status === 409) {
        await expect(retry).toHaveCount(0);
        expect(await stored(page, doc.document_id)).toMatchObject({ deletedAt: null, projectName: `移動先-${project}` });
        return;
      }
      await retry.click();
      await expect(page.locator('#reader-name span')).toHaveText(project);
      expect(await stored(page, doc.document_id)).toMatchObject({ deletedAt: null, projectName: project });
    });
  }

  test('a queued undo of reading does not pull the reader back after moving on', async ({ ownerPage: page }) => {
    const { project, docs: [doc, next] } = await publishProject('先に進む', ['次に読みたい資料', '読み終えた資料']);
    await page.goto(ADMIN_ORIGIN);
    await openRow(page, doc.document_id);
    await onScreen(page, doc.title);
    await afterDoublePressGuard(page);
    await page.keyboard.press('m');
    await onScreen(page, next.title);
    await expect.poll(() => isRead(page, doc.document_id)).toBe(true);
    await page.keyboard.press('k');
    await onScreen(page, doc.title);
    await moveFromBar(page, `移動先-${project}`);
    const [started, release] = [gate(), gate()];
    await page.route(`${ADMIN_ORIGIN}/api/owner/documents/${doc.document_id}/move`, async (route) => {
      started.open();
      await release.passed;
      await route.continue();
    });
    await undoKey(page);
    await started.passed;
    await undoKey(page);
    await page.keyboard.press('j');
    await onScreen(page, next.title);
    release.open();
    await expect.poll(() => isRead(page, doc.document_id)).toBe(false);
    await expect(openTitle(page)).toHaveText(next.title);
    await expect(documentRow(page, next.document_id)).toHaveClass(/now/);
  });

  test('an offered retry still works after twenty newer changes have filled the undo history', async ({ ownerPage: page }) => {
    const { docs: [doc, next] } = await publishProject('取り消しの上限', ['新しい操作', '再試行する資料']);
    const id = doc.document_id;
    await page.goto(ADMIN_ORIGIN);
    await openRow(page, doc.document_id);
    await onScreen(page, doc.title);
    await page.keyboard.press('s');
    await expect.poll(async () => (await stored(page, id)).isFavorite).toBe(true);
    const [started, refuse] = [gate(), gate()];
    await page.route(`${ADMIN_ORIGIN}/api/owner/documents/${id}/state`, async (route) => {
      started.open();
      await refuse.passed;
      await route.fulfill({ status: 503, json: { error: '混み合っています' } });
    }, { times: 1 });
    await undoKey(page);
    await started.passed;
    await page.keyboard.press('j');
    await onScreen(page, next.title);
    for (let i = 0; i < 20; i++) await page.keyboard.press('s');
    refuse.open();
    await toast(page).getByRole('button', { name: '再試行' }).click();
    await expect.poll(async () => (await stored(page, id)).isFavorite).toBe(false);
    await undoKey(page);
    await expect.poll(async () => (await stored(page, next.document_id)).isFavorite).toBe(true);
  });

  test('choosing trash again while moving sends only one request and keeps the undo notice', async ({ ownerPage: page }) => {
    const { docs: [doc] } = await publishProject('重複する削除', ['捨てる資料']);
    await page.goto(ADMIN_ORIGIN);
    await openRow(page, doc.document_id);
    await onScreen(page, doc.title);
    const [attempt, move] = [gate(), gate()];
    let sent = 0;
    await page.route(`${ADMIN_ORIGIN}/api/owner/documents/*/trash`, async (route) => {
      sent++;
      attempt.open();
      await move.passed;
      await route.continue();
    });
    await chooseInBarMenu(page, 'delete');
    await attempt.passed;
    await chooseInBarMenu(page, 'delete');
    move.open();
    await expect(toast(page)).toContainText('ゴミ箱に移動しました');
    expect(sent).toBe(1);
    await toast(page).getByRole('button', { name: '元に戻す' }).click();
    await expect.poll(() => isTrashed(page, doc.document_id)).toBe(false);
  });

  test('a failed undo in the unread tab shows the saved read mark in the bar', async ({ ownerPage: page }) => {
    const { project, docs: [doc, next] } = await publishProject('戻せない既読', ['次の資料', '読む資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await page.locator('[data-filter="unread"]').click();
    await openRow(page, doc.document_id);
    await onScreen(page, doc.title);
    await page.keyboard.press('m');
    await onScreen(page, next.title);
    await expect(documentRow(page, doc.document_id)).toHaveCount(0);
    await page.route(patchState, (route) => route.fulfill({ status: 503, json: { error: '混み合っています' } }), { times: 1 });
    await undoKey(page);
    await expect(toast(page)).toContainText('既読状態を保存できませんでした');
    await expect(openTitle(page)).toHaveText(doc.title);
    expect(await isRead(page, doc.document_id)).toBe(true);
    await expect(readButton(page)).toHaveText('既読');
    await toast(page).getByRole('button', { name: '再試行' }).click();
    await expect(documentRow(page, doc.document_id)).toHaveClass(/now/);
    await expect(readButton(page)).toHaveText('既読にして次へ');
    expect(await isRead(page, doc.document_id)).toBe(false);
  });

  test('undo takes back the last step, also before it was saved', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('保存の前', ['二つ目', '一つ目']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, docs[0].document_id);
    await onScreen(page, docs[0].title);
    await page.keyboard.press('m');
    await onScreen(page, docs[1].title);
    await expect.poll(() => isRead(page, docs[0].document_id)).toBe(true);
    await afterDoublePressGuard(page);
    // First the last unread document of the project, then one on its way to the trash.
    await slowDown(page, ownerApi, 700);
    await page.keyboard.press('m');
    await expect(unreadMark(documentRow(page, docs[1].document_id))).toHaveCount(0);
    await undoKey(page);
    await expect(unreadMark(documentRow(page, docs[1].document_id))).toHaveCount(1);
    await expect(toast(page)).toContainText('元に戻しました');
    await chooseInBarMenu(page, 'delete');
    await page.waitForTimeout(300);
    await undoKey(page);
    await expect(toast(page)).toContainText(`「${docs[1].title}」を元に戻しました`);
    expect(await stored(page, docs[1].document_id)).toMatchObject({ deletedAt: null, isRead: false });
    expect(await isRead(page, docs[0].document_id)).toBe(true);
  });

  test('an undo that was not saved can be tried again', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('取り消しの失敗', ['三つ目', '二つ目', '一つ目']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, docs[0].document_id);
    for (const doc of docs.slice(0, 2)) {
      await onScreen(page, doc.title);
      await afterDoublePressGuard(page);
      await page.keyboard.press('m');
    }
    await expect.poll(() => isRead(page, docs[1].document_id)).toBe(true);
    await page.route(patchState, (route) => route.fulfill({ status: 503, json: { error: '混み合っています' } }));
    await undoKey(page);
    await expect(toast(page)).toContainText('保存できませんでした');
    await page.unroute(patchState);
    await undoKey(page);
    await expect.poll(() => isRead(page, docs[1].document_id)).toBe(false);
    expect(await isRead(page, docs[0].document_id)).toBe(true);
  });

  test('every read mark that was not saved is named and tried again', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('同時の失敗', ['三つ目', '二つ目', '一つ目']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, docs[0].document_id);
    await onScreen(page, docs[0].title);
    // The connection is gone for a while: whatever is on its way fails at the same time.
    let fail = () => {};
    const failed = new Promise<void>((resolve) => { fail = resolve; });
    await page.route(patchState, async (route) => {
      await failed;
      await route.abort('internetdisconnected').catch(() => {});
    });
    await page.keyboard.press('m');
    await onScreen(page, docs[1].title);
    await afterDoublePressGuard(page);
    await page.keyboard.press('m');
    await onScreen(page, docs[2].title);
    fail();
    await expect(toast(page)).toContainText('一つ目');
    await expect(toast(page)).toContainText('二つ目');
    for (const doc of docs.slice(0, 2)) await expect(unreadMark(documentRow(page, doc.document_id))).toHaveCount(1);
    await page.unroute(patchState);
    await toast(page).getByRole('button').click();
    for (const doc of docs.slice(0, 2)) await expect.poll(() => isRead(page, doc.document_id)).toBe(true);
  });

  test('a search typed while a document goes to the trash is not thrown away', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('捨てて探す', ['残る資料', '捨てる資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, docs[0].document_id);
    await onScreen(page, docs[0].title);
    await slowDown(page, ownerApi, 400);
    await chooseInBarMenu(page, 'delete');
    await page.waitForTimeout(500);
    await page.keyboard.press('/');
    await page.keyboard.type('残る資料', { delay: 130 });
    await expect(toast(page)).toContainText('ゴミ箱に移動しました');
    await expect(page.locator('#tiles')).toHaveAttribute('aria-busy', 'false');
    await expect(page.locator('#q')).toHaveValue('残る資料');
    await expect(page.locator('#scope-open span')).toHaveText(project);
    await expect(openTitle(page)).toHaveText(docs[1].title);
  });

  test('a document changed while this window stayed in sight can still be replaced and removed', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('並べた窓', ['直された資料', '間の資料', '手前の資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, docs[0].document_id);
    await onScreen(page, docs[0].title);
    // The list hears nothing of this until the document itself arrives. The next one was fetched already.
    await revise(docs[2].document_id, '直した後の題名');
    await openRow(page, docs[2].document_id);
    await onScreen(page, '直した後の題名');
    await expect(openTitle(page)).toHaveText('直した後の題名');
    await chooseInBarMenu(page, 'replace');
    await page.locator('#upload-file-input').setInputFiles({
      name: 'v3.html', mimeType: 'text/html', buffer: Buffer.from(sampleDocumentHtml('手元の版', '手元で直した本文')),
    });
    await page.locator('#upload-submit').click();
    await expect(toast(page)).toContainText('差し替えました（v3）');
    await chooseInBarMenu(page, 'delete');
    await expect(toast(page)).toContainText('ゴミ箱に移動しました');
  });

  test('a replacement or removal begun for one version does not turn to the next', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('版の取り違え', ['隣の資料', '確かめた版']);
    const id = doc.document_id;
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await onScreen(page, doc.title);
    const saving = gate();
    await page.route(patchState, async (route) => {
      await saving.passed;
      await route.continue();
    });
    // The answer to the favorite brings the version that another device has saved meanwhile.
    await page.keyboard.press('s');
    await chooseInBarMenu(page, 'replace');
    await page.locator('#upload-file-input').setInputFiles({
      name: 'v2.html', mimeType: 'text/html', buffer: Buffer.from(sampleDocumentHtml('手元の版', '手元で直した本文')),
    });
    await revise(id, '別の端末で直した版');
    saving.open();
    await expect(documentRow(page, id).locator('.t')).toHaveText(doc.title);
    await expect(page.locator('.newer')).toHaveCount(1);
    for (let i = 0; i < 2; i++) {
      await page.locator('#upload-submit').click();
      await expect(page.locator('#upload-modal-error')).not.toBeEmpty();
      await expect(page.locator('#upload-submit')).toBeEnabled();
    }
    expect(await stored(page, id)).toMatchObject({ title: '別の端末で直した版', version: 2 });
    await page.locator('#upload-cancel').click();

    await page.unroute(patchState);
    await slowDown(page, patchState, 700);
    await page.keyboard.press('s');
    await chooseInBarMenu(page, 'delete');
    await revise(id, 'もう一度直した版');
    await expect(toast(page)).toContainText('更新されています');
    expect(await stored(page, id)).toMatchObject({ version: 3, deletedAt: null });
  });

  test('a removal that could not be taken back stays the next thing to undo', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('戻せない削除', ['残る資料', '捨てる資料', '読んだ資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, docs[0].document_id);
    await onScreen(page, docs[0].title);
    await page.keyboard.press('m');
    await onScreen(page, docs[1].title);
    await expect.poll(() => isRead(page, docs[0].document_id)).toBe(true);
    await chooseInBarMenu(page, 'delete');
    await expect(toast(page)).toContainText('ゴミ箱に移動しました');
    const restore = `${ADMIN_ORIGIN}/api/owner/documents/*/restore`;
    await page.route(restore, (route) => route.fulfill({ status: 503, json: { error: '混み合っています' } }));
    await undoKey(page);
    await expect(toast(page)).toContainText('元に戻せませんでした（混み合っています）');
    // Neither the notice nor the key goes on to the document that was read before.
    await toast(page).getByRole('button', { name: '再試行' }).click();
    await expect(toast(page)).toBeVisible();
    await expect(toast(page)).toContainText('元に戻せませんでした（混み合っています）');
    await page.unroute(restore);
    await undoKey(page);
    await expect(toast(page)).toContainText(`「${docs[1].title}」を元に戻しました`);
    expect(await isTrashed(page, docs[1].document_id)).toBe(false);
    expect(await isRead(page, docs[0].document_id)).toBe(true);
    await undoKey(page);
    await expect.poll(() => isRead(page, docs[0].document_id)).toBe(false);
  });

  test('changes keep their order when taking them back fails late', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('遅れた失敗', ['三つ目', '二つ目', '一つ目']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, docs[0].document_id);
    for (const doc of docs.slice(0, 2)) {
      await onScreen(page, doc.title);
      await afterDoublePressGuard(page);
      await page.keyboard.press('m');
    }
    await expect.poll(() => isRead(page, docs[1].document_id)).toBe(true);
    const [first, second] = [gate(), gate()];
    await page.route(patchState, async (route) => {
      await (route.request().url().includes(docs[0].document_id) ? first : second).passed;
      await route.fulfill({ status: 503, json: { error: '混み合っています' } });
    });
    for (const doc of [docs[1], docs[0]]) {
      await undoKey(page);
      await expect(openTitle(page)).toHaveText(doc.title);
    }
    // The later change is refused first.
    second.open();
    await expect(toast(page)).toContainText(`「${docs[1].title}」の既読状態を保存できませんでした`);
    first.open();
    await expect(toast(page)).toContainText(docs[0].title);
    await page.unroute(patchState);
    await undoKey(page);
    await expect.poll(() => isRead(page, docs[1].document_id)).toBe(false);
    expect(await isRead(page, docs[0].document_id)).toBe(true);
  });

  test('a change that was not saved is not lost under the next notice', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('続く失敗', ['三つ目', '二つ目', '一つ目']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, docs[0].document_id);
    await page.route(patchState, (route) => route.fulfill({ status: 503, json: { error: '混み合っています' } }));
    await onScreen(page, docs[0].title);
    await page.keyboard.press('m');
    await expect(toast(page)).toContainText('保存できませんでした');
    // The next step announces itself in the same place.
    await onScreen(page, docs[1].title);
    await afterDoublePressGuard(page);
    await page.keyboard.press('m');
    for (const doc of docs.slice(0, 2)) await expect(toast(page)).toContainText(doc.title);
    await expect(toast(page)).toContainText('の状態を保存できませんでした');
    // One of the two goes through now, and its own notice does not hide the other.
    await page.unroute(patchState);
    await page.route(patchState, async (route) => {
      if (!route.request().url().includes(docs[0].document_id)) return route.continue();
      await route.fulfill({ status: 503, json: { error: '混み合っています' } });
    });
    await toast(page).getByRole('button', { name: '再試行' }).click();
    await expect.poll(() => isRead(page, docs[1].document_id)).toBe(true);
    await expect(toast(page)).toContainText(`「${docs[0].title}」の既読状態を保存できませんでした`);
    await expect(toast(page)).not.toContainText(docs[1].title);
    await page.unroute(patchState);
    // Another notice covers it, and it comes back afterwards.
    await chooseInRowMenu(documentRow(page, docs[2].document_id), 'favorite');
    await expect(toast(page)).toContainText('お気に入りに入れました');
    // A notice under the pointer stays.
    await page.mouse.move(700, 20);
    await expect(toast(page)).toContainText(`「${docs[0].title}」の既読状態を保存できませんでした`, { timeout: 12_000 });
    await toast(page).getByRole('button', { name: '再試行' }).click();
    await expect.poll(() => isRead(page, docs[0].document_id)).toBe(true);
  });

  test('a change tried again counts from then on, and taking it back is sent once', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('再試行の順番', ['三つ目', '二つ目', '一つ目']);
    const [first, second] = docs;
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, docs[0].document_id);
    await onScreen(page, first.title);
    const refuse = () => page.route(patchState, (route) => route.fulfill({ status: 503, json: { error: '混み合っています' } }));
    const sent: string[] = [];
    const hold = async () => {
      const line = gate();
      await page.unroute(patchState);
      await page.route(patchState, async (route) => {
        sent.push(`${docs.findIndex((doc) => route.request().url().includes(doc.document_id))} ${route.request().postData()}`);
        await line.passed;
        await route.continue();
      });
      return line;
    };
    const favorite = async (id: string) => (await stored(page, id)).isFavorite;

    // The read mark is saved late, after the reader has gone on to a favorite.
    await refuse();
    await page.keyboard.press('m');
    await expect(toast(page)).toContainText('保存できませんでした');
    let line = await hold();
    await toast(page).getByRole('button', { name: '再試行' }).click();
    await expect(openTitle(page)).toHaveText(second.title);
    await page.keyboard.press('s');
    line.open();
    await expect.poll(() => favorite(second.document_id)).toBe(true);
    await expect(toast(page)).toContainText('お気に入りに入れました');
    await undoKey(page);
    await expect.poll(() => favorite(second.document_id)).toBe(false);
    expect(await isRead(page, first.document_id)).toBe(true);

    // The way back from a favorite fails and is tried again. The next ⌘Z means the step before.
    await page.keyboard.press('s');
    await expect.poll(() => favorite(second.document_id)).toBe(true);
    await page.unroute(patchState);
    await refuse();
    await undoKey(page);
    await expect(toast(page)).toContainText('お気に入りを保存できず');
    line = await hold();
    sent.length = 0;
    await toast(page).getByRole('button', { name: '再試行' }).click();
    await undoKey(page);
    line.open();
    await expect.poll(() => isRead(page, first.document_id)).toBe(false);
    expect(await favorite(second.document_id)).toBe(false);
    expect(sent.sort()).toEqual(['0 {"isRead":false}', '1 {"isFavorite":false}']);
  });

  test('a menu does what it says although a change was saved while it was open', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('開いたままのメニュー', ['隣の資料', '印の資料']);
    const id = doc.document_id;
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await onScreen(page, doc.title);
    const line = gate();
    await page.route(patchState, async (route) => {
      await line.passed;
      await route.continue();
    });
    await page.keyboard.press('s');
    await page.locator('#reader-menu').click();
    await expect(page.locator('#menu-favorite')).toHaveText('お気に入りから外す');
    const saved = page.waitForResponse(patchState);
    line.open();
    await saved;
    await page.waitForTimeout(300);
    await page.locator('#menu-favorite').click();
    await expect(toast(page)).toContainText('お気に入りから外しました');
    await expect.poll(async () => (await stored(page, id)).isFavorite).toBe(false);
  });

  test('marking the last unread document again settles the notice about the first try', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('最後の一件', ['一件だけの資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await onScreen(page, doc.title);
    await page.route(patchState, (route) => route.fulfill({ status: 503, json: { error: '混み合っています' } }));
    await page.keyboard.press('m');
    await expect(toast(page)).toContainText('保存できませんでした');
    await page.unroute(patchState);
    await afterDoublePressGuard(page);
    await page.keyboard.press('m');
    await expect(toast(page)).toContainText('未読はすべて読みました');
    expect(await isRead(page, doc.document_id)).toBe(true);
  });

  test('a notice about unsaved changes comes back once the one above it was answered', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('重なる通知', ['三つ目', '二つ目', '一つ目']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, docs[0].document_id);
    await page.route(patchState, (route) => route.fulfill({ status: 503, json: { error: '混み合っています' } }));
    await onScreen(page, docs[0].title);
    await page.keyboard.press('m');
    await expect(toast(page)).toContainText('保存できませんでした');
    await chooseInRowMenu(documentRow(page, docs[2].document_id), 'delete');
    await expect(toast(page)).toContainText('ゴミ箱に移動しました');
    const { version, trashGeneration } = await stored(page, docs[2].document_id);
    await page.request.post(`${ADMIN_ORIGIN}/api/owner/documents/${docs[2].document_id}/restore`, {
      headers: ownerHeaders, data: { expectedVersion: version, expectedTrashGeneration: trashGeneration },
    });
    await undoKey(page);
    await toast(page).getByRole('button', { name: '再読み込み' }).click();
    await expect(toast(page)).toContainText(`「${docs[0].title}」の既読状態を保存できませんでした`);
  });

  test('a document stays when one of its changes was not saved, also after the notice was closed', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('閉じた通知', ['隣の資料', '捨てる資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await onScreen(page, doc.title);
    const [refusal, line] = [gate(), gate()];
    await page.route(patchState, async (route) => {
      const isStar = route.request().postData()!.includes('isFavorite');
      await (isStar ? refusal : line).passed;
      await (isStar ? route.fulfill({ status: 503, json: { error: '混み合っています' } }) : route.continue());
    });
    await page.keyboard.press('s');
    await chooseInBarMenu(page, 'read-toggle');
    await chooseInBarMenu(page, 'delete');
    refusal.open();
    await expect(toast(page)).toContainText('お気に入りを保存できず');
    // Leave the reader and the project, then close the notice.
    await page.keyboard.press('Escape');
    await expect(page.locator('#pane')).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(page.locator('#scope-line')).toBeHidden();
    await page.keyboard.press('Escape');
    await expect(toast(page)).toBeHidden();
    line.open();
    await expect(toast(page)).toContainText(`「${doc.title}」の状態を保存できなかったため、ゴミ箱には移動していません`);
    expect(await stored(page, doc.document_id)).toMatchObject({ deletedAt: null, isRead: true, isFavorite: false });
  });

  test('a document stays when its read mark could not be saved before it was thrown away', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('捨てる前の既読', ['隣の資料', '捨てる資料']);
    const id = docs[0].document_id;
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, docs[0].document_id);
    await onScreen(page, docs[0].title);
    await page.route(patchState, async (route) => {
      await new Promise((resolve) => { setTimeout(resolve, 600); });
      await route.fulfill({ status: 503, json: { error: '混み合っています' } });
    });
    await chooseInBarMenu(page, 'read-toggle');
    await chooseInBarMenu(page, 'delete');
    await expect(toast(page)).toContainText('既読状態を保存できませんでした（混み合っています）。ゴミ箱には移動していません');
    expect(await stored(page, id)).toMatchObject({ deletedAt: null, isRead: false });
    await expect(unreadMark(documentRow(page, id))).toHaveCount(1);
    await page.unroute(patchState);
    await toast(page).getByRole('button', { name: '再試行' }).click();
    await expect.poll(() => isRead(page, id)).toBe(true);
    await chooseInBarMenu(page, 'delete');
    await expect(toast(page)).toContainText('ゴミ箱に移動しました');
  });
});

test.describe('On an iPhone', () => {
  test.use(mobile);

  test('marking the last unread document again goes back to the list', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('もう一度既読', ['一件だけの資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await onScreen(page, doc.title);
    await page.route(patchState, (route) => route.fulfill({ status: 503, json: { error: '混み合っています' } }));
    await afterDoublePressGuard(page);
    await readButton(page).click();
    await expect(toast(page)).toContainText('保存できませんでした');
    await page.unroute(patchState);
    await readButton(page).click();
    await expect(page.locator('body')).not.toHaveClass(/reading/);
    expect(await isRead(page, doc.document_id)).toBe(true);
  });

  test('going forward after an update does not bring back the old version', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('進む', ['初版の題名']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await onScreen(page, '初版の題名');
    await stepBack(page);
    await expect(page.locator('body')).not.toHaveClass(/reading/);
    await whileAway(page, () => revise(doc.document_id, '改訂版の題名'));
    await expect(documentRow(page, doc.document_id).locator('.t')).toHaveText('改訂版の題名');
    const line = gate();
    await page.route(`${ADMIN_ORIGIN}/d/${doc.document_id}?embed=1`, async (route) => {
      await line.passed;
      await route.continue();
    });
    await page.evaluate(() => history.forward());
    await expect(page.locator('body')).toHaveClass(/reading/);
    await expect(readButton(page)).toHaveAttribute('aria-busy', 'true');
    line.open();
    await onScreen(page, '改訂版の題名');
  });

  test('a document updated after going back to the list opens in its latest version', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('一覧に戻った後', ['初版の題名']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await onScreen(page, '初版の題名');
    await leaveReader(page);
    await whileAway(page, () => revise(doc.document_id, '改訂版の題名'));
    await expect(documentRow(page, doc.document_id).locator('.t')).toHaveText('改訂版の題名');
    await openRow(page, doc.document_id);
    await onScreen(page, '改訂版の題名');
  });

  test('the last document can be taken back although another one was opened while it was saved', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('最後の既読', ['最後の資料', '先の資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, docs[0].document_id);
    await onScreen(page, docs[0].title);
    await afterDoublePressGuard(page);
    await readButton(page).click();
    await onScreen(page, docs[1].title);
    await expect.poll(() => isRead(page, docs[0].document_id)).toBe(true);
    await afterDoublePressGuard(page);
    await slowDown(page, patchState, 1500);
    await expect(readButton(page)).toHaveText('既読にして戻る');
    await readButton(page).click();
    await page.waitForTimeout(300);
    await leaveReader(page);
    await openRow(page, docs[0].document_id);
    await expect(toast(page)).toContainText(docs[1].title);
    await toast(page).getByRole('button', { name: '元に戻す' }).click();
    await expect.poll(() => isRead(page, docs[1].document_id)).toBe(false);
    expect(await isRead(page, docs[0].document_id)).toBe(true);
  });

  test('"previous" does not open a document that another device moved to the trash', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('消えた前の資料', ['二つ目', '一つ目']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, docs[0].document_id);
    await onScreen(page, docs[0].title);
    await chooseInBarMenu(page, 'next');
    await onScreen(page, docs[1].title);
    await trashElsewhere(page, docs[0].document_id);
    await returnToPage(page);
    await expect(documentRow(page, docs[0].document_id)).toHaveCount(0);
    await page.locator('#reader-menu').click();
    const previous = page.locator('#menu-prev');
    if (await previous.isEnabled()) await previous.click();
    await page.waitForTimeout(600);
    await expect(openTitle(page)).not.toHaveText(docs[0].title);
  });
});
