import { expect, type Locator, type Page } from '@playwright/test';
import { desktop, mobile, test } from './fixtures.js';
import {
  ADMIN_ORIGIN, searchField, chooseInRowMenu, chooseScope, documentRow, leaveReader, openTrash, readerFrame, sampleDocumentHtml, scrollListToEnd, writeDocument,
} from './helpers.js';
import {
  addPdf, afterDoublePressGuard, chooseInBarMenu, gate, onScreen, openRow, openTitle, ownerHeaders, publishProject, readButton,
  returnToPage, setVisible, slowDown, toast, trashElsewhere,
} from './reader-helpers.js';

const listRequests = `${ADMIN_ORIGIN}/api/owner/documents?*`;
const rowTop = (row: Locator) => row.evaluate((el) => el.getBoundingClientRect().top);
const listed = (page: Page) => expect(page.locator('#tiles')).toHaveAttribute('aria-busy', 'false');
interface Doc { id: string; title: string }

/** Through the console's API: MCP limits how many documents can be written in a minute. The newest comes first. */
async function publishMany(page: Page, name: string, count: number, project = `${name}-${crypto.randomUUID().slice(0, 8)}`) {
  const docs: Doc[] = [];
  for (let i = 0; i < count; i++) {
    // A bare number can also match the random suffix of the project name.
    const title = `${name} 第${String(i).padStart(2, '0')}`;
    const response = await page.request.post(`${ADMIN_ORIGIN}/api/owner/documents`, {
      headers: ownerHeaders, data: { project, title, html: sampleDocumentHtml(title, `${title}の本文`) },
    });
    expect(response.status(), await response.text()).toBe(201);
    docs.unshift((await response.json()).document);
  }
  return { project, docs };
}

/** Opens a document that lies beyond the first page of the list. */
async function openDeep(page: Page, isMobile: boolean, { id, title }: Doc) {
  const row = documentRow(page, id);
  while (!await row.count()) {
    await scrollListToEnd(page);
    await page.waitForTimeout(100);
  }
  await row.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await row.locator('a.row').click();
  await onScreen(page, title);
  if (isMobile) await leaveReader(page);
  return row;
}

/** Hold one request across a change of view. The new view should cancel it. */
async function holdList(page: Page, match: string | ((url: URL) => boolean) = listRequests) {
  const [requested, release] = [gate(), gate()];
  await page.route(match, async (route) => {
    requested.open();
    await release.passed;
    await route.abort();
  }, { times: 1 });
  return { requested: requested.passed, release: release.open };
}

async function checkSelection(page: Page, inGrid: boolean, chosen: Doc, next: Doc) {
  await listed(page);
  const row = documentRow(page, chosen.id);
  await expect(row).toHaveClass(/now/);
  await expect(row).toBeInViewport({ ratio: .95 });
  if (inGrid) {
    await expect(page.locator('#pane')).toBeHidden();
    await openRow(page, chosen.id);
  }
  await expect(page.locator('#pane')).toBeVisible();
  await onScreen(page, chosen.title);
  await page.keyboard.press('j');
  await onScreen(page, next.title);
}

test.describe('The place in the list', () => {
  for (const from of ['search', 'project', 'trash'] as const) {
    test(`leaving ${from} before the restored list arrives keeps the chosen row`, async ({ ownerPage: page, isMobile }) => {
      const { project, docs } = await publishMany(page, '復元中の選択', 21);
      await page.goto(ADMIN_ORIGIN);
      await openDeep(page, isMobile, docs[0]);
      if (from === 'project') await chooseScope(page, project);
      else await (await searchField(page)).fill(project);
      await listed(page);
      await openDeep(page, isMobile, docs[17]);
      const list = await holdList(page);
      await page.reload();
      await list.requested;
      if (from === 'trash') {
        await openTrash(page);
        await page.locator('#trash-close').click();
      } else {
        if (from === 'search') await page.locator('#search-clear').click();
        else await page.getByRole('button', { name: '絞り込みを解除' }).click();
      }
      list.release();
      await checkSelection(page, true, docs[17], docs[18]);
    });
  }

  test('ending a search after the restored list fails keeps the chosen row', async ({ ownerPage: page, isMobile }) => {
    const { project, docs } = await publishMany(page, '復元失敗の選択', 20);
    await page.goto(ADMIN_ORIGIN);
    await openDeep(page, isMobile, docs[0]);
    await (await searchField(page)).fill(project);
    await listed(page);
    await openDeep(page, isMobile, docs[17]);
    await page.route(listRequests, (route) => route.abort(), { times: 1 });
    await page.reload();
    await expect(page.locator('#tiles').getByRole('button', { name: '再読み込み' })).toBeVisible();
    await page.locator('#search-clear').click();
    await checkSelection(page, true, docs[17], docs[18]);
  });

  test('a search started in the trash keeps its choice on a second visit to the trash', async ({ ownerPage: page, isMobile }) => {
    const { project, docs } = await publishMany(page, 'ゴミ箱からの検索', 21);
    await page.goto(ADMIN_ORIGIN);
    await openDeep(page, isMobile, docs[0]);
    await openTrash(page);
    await listed(page);
    await (await searchField(page)).fill(project);
    await listed(page);
    await openDeep(page, isMobile, docs[17]);
    await openTrash(page);
    await listed(page);
    await page.locator('#trash-close').click();
    await checkSelection(page, isMobile, docs[17], docs[18]);
  });

  test('a second tab shows its selection and heading before the list arrives', async ({ ownerPage: page }) => {
    await page.goto(ADMIN_ORIGIN);
    await listed(page);
    const list = await holdList(page, (url) => url.searchParams.get('filter') === 'unread');
    const second = await holdList(page, (url) => url.searchParams.get('filter') === 'favorite');
    await page.locator('[data-filter="unread"]').click();
    await list.requested;
    const favorite = page.locator('[data-filter="favorite"]');
    await favorite.click();
    await second.requested;
    try {
      await expect(favorite).toHaveAttribute('aria-pressed', 'true');
      await expect(page.locator('#list-title')).toHaveText('お気に入り');
      await expect(page.locator('#tiles')).toHaveAttribute('aria-busy', 'true');
    } finally {
      list.release();
      second.release();
    }
  });

  test('a second search and reload while seeking a later page still reach the chosen row', async ({ ownerPage: page, isMobile }) => {
    const { project, docs } = await publishMany(page, '再検索の途中', 57);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await (await searchField(page)).fill(docs[54].title);
    await expect(page.locator('.row-wrap')).toHaveCount(1);
    await openDeep(page, isMobile, docs[54]);
    const further = await holdList(page, (url) => url.searchParams.has('cursor'));
    await (await searchField(page)).fill('');
    await further.requested;
    await (await searchField(page)).fill(docs[1].title);
    further.release();
    await expect(page.locator('.row-wrap')).toHaveCount(1);
    const again = await holdList(page, (url) => url.searchParams.has('cursor'));
    await page.locator('#search-clear').click();
    await again.requested;
    // Reload can cancel the second request just before the browser asks the page to save its place.
    await page.reload();
    again.release();
    await expect(page.locator('#q')).toHaveValue('');
    await checkSelection(page, isMobile, docs[54], docs[55]);
  });

  test('failed and interrupted requests for the list do not lose it', async ({ ownerPage: page, isMobile }) => {
    const { project, docs } = await publishMany(page, '途切れる回線', 56);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    const row = await openDeep(page, isMobile, docs[52]);
    const isStillThere = async () => {
      await listed(page);
      await expect(row).toBeInViewport();
      if (!isMobile) await expect(openTitle(page)).toHaveText(docs[52].title);
    };
    // The check on return fails, and the reader tries again.
    await page.route(listRequests, (route) => route.abort());
    await returnToPage(page);
    const retry = page.getByRole('button', { name: '再読み込み' });
    await expect(retry).toBeVisible();
    await page.unroute(listRequests);
    await retry.click();
    await isStillThere();
    // A page left before its list has arrived hands the place on to the next one.
    let requests = 0;
    await page.route(listRequests, () => { requests++; });
    await page.reload();
    await expect.poll(() => requests).toBeGreaterThan(0);
    await page.unroute(listRequests);
    await page.reload();
    await isStillThere();
  });

  test('a search narrowed to a project leads back to the place before both', async ({ ownerPage: page, isMobile }) => {
    const { project, docs } = await publishMany(page, '絞った検索', 20);
    await page.goto(ADMIN_ORIGIN);
    const row = await openDeep(page, isMobile, docs[16]);
    await (await searchField(page)).fill('絞った検索');
    await listed(page);
    await chooseScope(page, project);
    await page.locator('#search-clear').click();
    await listed(page);
    await expect(page.locator('#scope-open span')).toHaveText(project);
    await page.getByRole('button', { name: '絞り込みを解除' }).click();
    await listed(page);
    if (!isMobile) await expect(openTitle(page)).toHaveText(docs[16].title);
    await expect(row).toBeInViewport();
  });

  test('going back from unread to all keeps the chosen document', async ({ ownerPage: page, isMobile }) => {
    const { project, docs } = await publishMany(page, '未読から', 24);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await page.locator('[data-filter="unread"]').click();
    await listed(page);
    const row = await openDeep(page, isMobile, docs[20]);
    await page.locator('[data-filter="all"]').click();
    await listed(page);
    await expect(openTitle(page)).toHaveText(docs[20].title);
    await expect(row).toBeInViewport();
  });

  test('moving the only hit of a search to the trash goes back to the place before it', async ({ ownerPage: page, isMobile }) => {
    const { project, docs } = await publishMany(page, 'ただ一つ', 24);
    const word = `用済み${crypto.randomUUID().slice(0, 8)}`;
    await writeDocument('publish_html', { project, title: word, html: `<p>${word}</p>` });
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    const row = await openDeep(page, isMobile, docs[20]);
    await (await searchField(page)).fill(word);
    await expect(page.locator('.row-wrap')).toHaveCount(1);
    await chooseInRowMenu(page.locator('.row-wrap'), 'delete');
    await expect(toast(page)).toContainText('ゴミ箱に移動しました');
    // The search stays active until the reader ends it.
    await page.locator('#search-clear').click();
    await listed(page);
    await expect(row).toBeInViewport();
    await expect(page.locator('#scope-open span')).toHaveText(project);
    if (!isMobile) await expect(openTitle(page)).toHaveText(docs[20].title);
  });

  test('a document restored in the trash is in view once the trash is closed', async ({ ownerPage: page, isMobile }) => {
    const { project, docs: [, ...docs] } = await publishMany(page, '戻した資料', 24);
    const doc = docs[18];
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await chooseInRowMenu(documentRow(page, doc.id), 'delete');
    await expect(toast(page)).toContainText('ゴミ箱に移動しました');
    await page.locator('#scroll').evaluate((el) => el.scrollTo(0, 0));
    await openTrash(page);
    await openRow(page, doc.id);
    await onScreen(page, doc.title);
    await page.locator('#reader-restore').click();
    await expect(toast(page)).toContainText('元に戻しました');
    if (isMobile) await leaveReader(page);
    await page.locator('#trash-close').click();
    await listed(page);
    await expect(documentRow(page, doc.id)).toBeInViewport();
    await expect(openTitle(page)).toHaveText(doc.title);
  });

  test('a reload while a search ends goes on with its return', async ({ ownerPage: page, isMobile }) => {
    const { project, docs } = await publishMany(page, '戻る途中', 60);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    const row = await openDeep(page, isMobile, docs[52]);
    const top = await rowTop(row);
    // After a removal the list from before cannot be shown again, so the end of the search has to ask for it.
    const field = await searchField(page);
    if (isMobile) expect(Math.abs(await rowTop(row) - top)).toBeLessThanOrEqual(2);
    await field.fill('戻る途中 第5');
    await expect(documentRow(page, docs[52].id)).toHaveCount(0);
    await listed(page);
    if (!isMobile) await expect(openTitle(page)).toHaveText(docs[52].title);
    await chooseInRowMenu(documentRow(page, docs[3].id), 'delete');
    await expect(toast(page)).toContainText('ゴミ箱に移動しました');
    const answer = gate();
    await page.route(listRequests, async (route) => {
      await answer.passed;
      await route.continue().catch(() => {});
    });
    await (await searchField(page)).fill('');
    await expect(page.locator('#tiles')).toHaveAttribute('aria-busy', 'true');
    await page.waitForTimeout(300);
    await page.unroute(listRequests);
    await page.reload();
    answer.open();
    await listed(page);
    await expect(row).toBeInViewport();
    expect(Math.abs(await rowTop(row) - top)).toBeLessThan(80);
    if (!isMobile) await expect(openTitle(page)).toHaveText(docs[52].title);
  });

  test('a reload while a search ends still leads to the row of the chosen document', async ({ ownerPage: page, isMobile }) => {
    const { project, docs } = await publishMany(page, '選んで戻る', 60);
    const oldest = docs.at(-1)!;
    const row = documentRow(page, oldest.id);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    if (!isMobile) {
      await openRow(page, docs[0].id);
      await onScreen(page, docs[0].title);
    }
    await (await searchField(page)).fill(oldest.title);
    await expect(page.locator('.row-wrap')).toHaveCount(1);
    await openRow(page, oldest.id);
    await onScreen(page, oldest.title);
    if (isMobile) await leaveReader(page);
    await page.reload();
    await expect(page.locator('#q')).toHaveValue(oldest.title);
    await expect(page.locator('.row-wrap')).toHaveCount(1);
    const answer = gate();
    await page.route(listRequests, async (route) => {
      await answer.passed;
      await route.continue().catch(() => {});
    });
    await (await searchField(page)).fill('');
    await expect(page.locator('#tiles')).toHaveAttribute('aria-busy', 'true');
    await page.waitForTimeout(300);
    await page.unroute(listRequests);
    await page.reload();
    answer.open();
    await expect(row).toBeInViewport();
    await expect(row).toHaveClass(/now/);
  });

  test('a document found by a search is still there after a reload in the trash', async ({ ownerPage: page, isMobile }) => {
    const { project, docs } = await publishProject('ゴミ箱での読み直し', ['探した資料', '前の資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    if (!isMobile) {
      await openRow(page, docs[0].document_id);
      await onScreen(page, docs[0].title);
    }
    await (await searchField(page)).fill('探した資料');
    await expect(page.locator('.row-wrap')).toHaveCount(1);
    await openRow(page, docs[1].document_id);
    await onScreen(page, docs[1].title);
    if (isMobile) await leaveReader(page);
    await openTrash(page);
    await page.reload();
    await expect(page.locator('#trash-close')).toBeVisible();
    await listed(page);
    await page.route(listRequests, (route) => route.fulfill({ status: 503, json: { error: '混み合っています' } }), { times: 1 });
    await page.locator('#trash-close').click();
    await page.locator('#tiles').getByRole('button', { name: '再読み込み' }).click();
    await expect(documentRow(page, docs[1].document_id)).toBeVisible();
    await expect(documentRow(page, docs[1].document_id)).toHaveClass(/now/);
    if (!isMobile) await expect(openTitle(page)).toHaveText(docs[1].title);
  });

  test('a page that could not be loaded does not send the reader back up', async ({ ownerPage: page, isMobile }) => {
    const { project, docs } = await publishMany(page, '届かない続き', 52);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await page.route((url) => url.searchParams.has('cursor'), (route) => route.abort());
    // Unread documents remain above, but the next one lies below.
    await openRow(page, docs[49].id);
    await onScreen(page, docs[49].title);
    await afterDoublePressGuard(page);
    await readButton(page).click();
    await expect(documentRow(page, docs[49].id)).not.toHaveClass(/is-unread/);
    await page.waitForTimeout(600);
    await expect(openTitle(page)).toHaveText(docs[49].title);
    if (isMobile) await expect(page.locator('body')).toHaveClass(/reading/);
  });
});

test.describe('On a Mac', () => {
  test.use(desktop);

  test('a document that was removed does not come back when a search or the trash ends', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('消えた資料', ['隣の資料', '探した二つ目', '探した一つ目', '前の資料']);
    const [before, first, second, neighbor] = docs;
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, before.document_id);
    await onScreen(page, before.title);
    await (await searchField(page)).fill('探した');
    await expect(documentRow(page, first.document_id)).toBeVisible();
    await expect(openTitle(page)).toHaveText(before.title);
    await openRow(page, second.document_id);
    await onScreen(page, second.title);
    await openTrash(page);
    await chooseInBarMenu(page, 'delete');
    await expect(toast(page)).toContainText(`「${second.title}」をゴミ箱に移動しました`);
    await page.locator('#trash-close').click();
    await expect(openTitle(page)).toHaveText(before.title);
    await page.waitForTimeout(500);
    await expect(toast(page)).not.toContainText('別の端末');

    // The removal here makes the list ask again, and meanwhile the document from before is gone, too.
    await (await searchField(page)).fill('探した');
    await expect(documentRow(page, first.document_id)).toBeVisible();
    await expect(openTitle(page)).toHaveText(before.title);
    await (await searchField(page)).fill('資料');
    await expect(documentRow(page, neighbor.document_id)).toBeVisible();
    await chooseInRowMenu(documentRow(page, neighbor.document_id), 'delete');
    await expect(toast(page)).toContainText(`「${neighbor.title}」をゴミ箱に移動しました`);
    await trashElsewhere(page, before.document_id);
    await (await searchField(page)).fill('');
    await expect(documentRow(page, first.document_id)).toBeVisible();
    await expect(openTitle(page)).toHaveText(first.title);
  });

  test('leaving the full view shows the list where it was', async ({ ownerPage: page }) => {
    const { project, docs } = await publishMany(page, '全画面', 24);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    const row = await openDeep(page, false, docs[20]);
    const top = await rowTop(row);
    await page.keyboard.press('f');
    await expect(page.locator('#list')).toBeHidden();
    await page.keyboard.press('f');
    await expect(page.locator('#list')).toBeVisible();
    await expect(row).toBeInViewport();
    await expect.poll(async () => Math.abs(await rowTop(row) - top)).toBeLessThanOrEqual(2);
  });
});

test.describe('On an iPhone', () => {
  test.use(mobile);

  test('retrying the list after reading ahead reveals the row left behind the document', async ({ ownerPage: page }) => {
    const { project, docs } = await publishMany(page, '読み進めて再試行', 24);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, docs[0].id);
    for (let i = 0; i < 20; i++) await page.keyboard.press('j');
    await onScreen(page, docs[20].title);
    await page.route(listRequests, (route) => route.abort(), { times: 1 });
    await returnToPage(page);
    const retry = page.locator('#tiles .empty button');
    await expect(retry).toHaveText('再読み込み');
    await leaveReader(page);
    await retry.click();
    await checkSelection(page, true, docs[20], docs[21]);
  });

  test('choosing a tab during phone restoration retires the reading history entry', async ({ ownerPage: page }) => {
    const { docs } = await publishMany(page, '復元を中止', 3);
    await page.goto(`${ADMIN_ORIGIN}/favicon.ico`);
    await page.goto(ADMIN_ORIGIN);
    await openRow(page, docs[1].id);
    await onScreen(page, docs[1].title);
    const list = await holdList(page);
    await page.reload();
    await list.requested;
    await page.locator('[data-filter="unread"]').click();
    list.release();
    await listed(page);
    await expect.poll(() => page.evaluate(() => Boolean(history.state?.reading))).toBe(false);
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(documentRow(page, docs[0].id)).toBeVisible();
    await expect(page.locator('#stage iframe')).toHaveCount(0);
    await page.setViewportSize(mobile.viewport);
    await expect(page.locator('#list')).toHaveJSProperty('inert', false);
    await expect(page.locator('body')).not.toHaveClass(/reading/);
    await page.goBack();
    await expect(page).toHaveURL(`${ADMIN_ORIGIN}/favicon.ico`);
  });

  for (const extra of ['figure', 'contents link']) {
    test(`leaving during a reload retires the reading step underneath a ${extra}`, async ({ ownerPage: page }) => {
      const { docs: [doc] } = await publishProject('履歴のある資料', ['読み直す資料'], (title) =>
        `<!doctype html><title>${title}</title><h1>${title}</h1>` + (extra === 'figure'
          ? '<figure data-zoom><svg viewBox="0 0 100 12"><rect width="90" height="10"/></svg></figure>'
          : '<script>function connect(){ return fetch("/"); }</script><a href="#end">末尾へ</a><div style="height:2000px"></div><h2 id="end">末尾</h2>'));
      await page.goto(`${ADMIN_ORIGIN}/favicon.ico`);
      await page.goto(ADMIN_ORIGIN);
      await openRow(page, doc.document_id);
      await onScreen(page, doc.title);
      await expect(page.locator('#reader-bar')).toBeInViewport({ ratio: 1 });
      const frame = readerFrame(page);
      if (extra === 'figure') {
        await frame.locator('.mbz-hint').click();
        await expect(frame.locator('.mbz-over')).toBeVisible();
      } else {
        await frame.locator('a').click();
        await expect(frame.locator('#end')).toBeInViewport();
      }
      const list = await holdList(page);
      await page.reload();
      await list.requested;
      await page.locator('[data-filter="unread"]').click();
      list.release();
      await listed(page);
      await expect.poll(() => page.evaluate(() => Boolean(history.state?.reading))).toBe(false);
      await expect(page).toHaveURL(`${ADMIN_ORIGIN}/`);
      await page.goBack();
      await expect(page).toHaveURL(`${ADMIN_ORIGIN}/favicon.ico`);
    });
  }

  for (const turn of ['portrait', 'sideways']) {
    test(`going back during phone restoration cancels the return to the reader after a ${turn} reload`, async ({ ownerPage: page }) => {
      const { docs } = await publishMany(page, '復元中に戻る', 3);
      await page.goto(ADMIN_ORIGIN);
      await openRow(page, docs[1].id);
      await onScreen(page, docs[1].title);
      if (turn === 'sideways') {
        await page.setViewportSize({ width: 844, height: 390 });
        await expect(page.locator('#list')).toHaveJSProperty('inert', true);
      }
      const [requested, reply] = [gate(), gate()];
      await page.route(listRequests, async (route) => {
        requested.open();
        await reply.passed;
        await route.continue();
      }, { times: 1 });
      await page.reload();
      await requested.passed;
      await page.goBack();
      if (turn === 'sideways') await page.setViewportSize(mobile.viewport);
      reply.open();
      await listed(page);
      await expect(documentRow(page, docs[1].id)).toHaveClass(/now/);
      await expect(page.locator('body')).not.toHaveClass(/reading/);
      await expect(page.locator('#list')).toHaveJSProperty('inert', false);
    });
  }

  test('going back while the next unread document is looked for stays in the list', async ({ ownerPage: page }) => {
    const { project, docs } = await publishMany(page, '遠い未読', 52);
    for (const { id } of docs.slice(1, 51)) {
      const response = await page.request.patch(`${ADMIN_ORIGIN}/api/owner/documents/${id}/state`, {
        headers: ownerHeaders, data: { isRead: true, readUpdatedAt: new Date(Date.now() + 60_000).toISOString() },
      });
      expect(response.ok(), await response.text()).toBe(true);
    }
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, docs[0].id);
    await onScreen(page, docs[0].title);
    await afterDoublePressGuard(page);
    await slowDown(page, listRequests, 400);
    await readButton(page).click();
    await page.waitForTimeout(500);
    await page.locator('#reader-back').click();
    await expect(page.locator('body')).not.toHaveClass(/reading/);
    await page.waitForTimeout(2000);
    await expect(page.locator('body')).not.toHaveClass(/reading/);
  });

  test('a document looked at in the trash does not stay beside the ordinary list', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('捨てた資料', ['捨てる', '残す']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await chooseInRowMenu(documentRow(page, docs[1].document_id), 'delete');
    await expect(toast(page)).toContainText('ゴミ箱に移動しました');
    await openTrash(page);
    await openRow(page, docs[1].document_id);
    await onScreen(page, '捨てる');
    await leaveReader(page);
    await page.locator('#trash-close').click();
    await expect(documentRow(page, docs[0].document_id)).toBeVisible();
    await page.setViewportSize({ width: 844, height: 390 });
    await expect(page.locator('#reader-bar')).toBeHidden();
    await openRow(page, docs[0].document_id);
    await onScreen(page, '残す');
  });

  test('pulling to refresh works although the list was drawn again under the finger', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('引く', ['一', '二', '三']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await setVisible(page, false);
    await writeDocument('publish_html', { project, title: '新しい資料', html: '<p>x</p>' });
    // A touch stays with its first target, also after that left the page.
    const target = await documentRow(page, docs[1].document_id).locator('.t').elementHandle();
    const touch = (type: string, y: number) => target!.evaluate((el, [type, y]) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'touches', { value: type === 'touchend' ? [] : [{ clientX: 120, clientY: y }] });
      el.dispatchEvent(event);
    }, [type, y] as const);
    await touch('touchstart', 200);
    for (const y of [230, 260]) await touch('touchmove', y);
    const mark = page.locator('#mybriefs-pull-to-refresh');
    await expect(mark).toHaveAttribute('data-active', '');
    await setVisible(page, true);
    await expect(page.locator('.row-wrap')).toHaveCount(4);
    for (const y of [340, 440]) await touch('touchmove', y);
    const reloaded = page.waitForEvent('load');
    await touch('touchend', 440);
    await reloaded;
  });

  test('a second finger ends pulling to refresh', async ({ ownerPage: page }) => {
    await page.goto(ADMIN_ORIGIN);
    await listed(page);
    const touch = (type: string, ys: number[]) => page.locator('#tiles').evaluate((el, [type, ys]) => {
      const event = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'touches', { value: ys.map((clientY) => ({ clientX: 120, clientY })) });
      el.dispatchEvent(event);
    }, [type, ys] as const);
    const mark = page.locator('#mybriefs-pull-to-refresh');
    await touch('touchstart', [200]);
    await touch('touchmove', [260]);
    await expect(mark).toHaveAttribute('data-active', '');
    await touch('touchstart', [260, 300]);
    await expect(mark).not.toHaveAttribute('data-active');
    await touch('touchmove', [400, 440]);
    await touch('touchend', [400]);
    await touch('touchend', []);
    await expect(mark).not.toHaveAttribute('data-active');
  });

  for (const [width, height] of [[844, 300], [667, 300]]) {
    test(`the button that opens a PDF is whole at ${width}x${height}`, async ({ ownerPage: page }) => {
      const title = `低い画面-${crypto.randomUUID().slice(0, 8)}`;
      const pdf = await addPdf(page, title, title);
      await page.setViewportSize({ width, height });
      await page.goto(ADMIN_ORIGIN);
      await chooseScope(page, title);
      await openRow(page, pdf.id);
      await expect(page.getByRole('link', { name: 'PDF を開く' })).toBeInViewport({ ratio: 1 });
    });
  }
});
