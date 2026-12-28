import { expect, type Page } from '@playwright/test';
import { desktop, mobile, test } from './fixtures.js';
import { ADMIN_ORIGIN, chooseScope, documentRow, openTrash, readerFrame, unreadMark } from './helpers.js';
import {
  afterDoublePressGuard, chooseInBarMenu, gate, newerButton, onScreen, openRow, openTitle, publishProject, readButton,
  revise, stepBack, stored, toast, whileAway,
} from './reader-helpers.js';

const withBody = (body: string) => (title: string) => `<!doctype html><title>${title}</title>
  <meta name="viewport" content="width=device-width"><h1>${title}</h1>${body}`;
const figure = withBody('<figure data-zoom><svg viewBox="0 0 48 8" width="300" height="60"><rect width="40" height="8"/></svg></figure>');
const linkedFigure = withBody(`<figure data-zoom>
  <svg viewBox="0 0 160 48"><a href="#end"><text x="10" y="24">目次へ</text></a></svg>
  </figure><div style="height:2400px"></div><h2 id="end">目次</h2>`);

test.describe('What a document does in the reading pane', () => {
  test('consent before the first frame loads lets the replacement finish opening', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('早い同意', ['大きい表'], withBody(`
      <table>${'<tr><td>項目</td></tr>'.repeat(500)}</table><p id="status">停止中</p>
      <script>function request() { return fetch('/'); }
      document.getElementById('status').textContent = '動作中';</script>`));
    // Press at insertion, before the first frame can load. This also works on a fast machine with a small table.
    await page.addInitScript(() => {
      if (location.search !== '?embed=1') return;
      const observer = new MutationObserver(() => {
        const button = document.querySelector<HTMLButtonElement>('#enable-scripts');
        if (!button || !document.querySelector('#document-sandbox[srcdoc]')) return;
        observer.disconnect();
        button.click();
      });
      observer.observe(document, { childList: true, subtree: true });
    });
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await expect(readerFrame(page).locator('#status')).toHaveText('動作中');
    await onScreen(page, doc.title);
    await afterDoublePressGuard(page);
    await readButton(page).click();
    await expect.poll(async () => (await stored(page, doc.document_id)).isRead).toBe(true);
  });

  for (const [what, href] of [['a relative link', 'other.html'], ['an empty link', '']]) {
    test(`${what} does not leave a blank page without a word`, async ({ ownerPage: page }) => {
      const { project, docs: [doc] } = await publishProject('相対リンク', ['リンクのある資料'], withBody(`<a href="${href}">別のページ</a>`));
      await page.goto(ADMIN_ORIGIN);
      await chooseScope(page, project);
      await openRow(page, doc.document_id);
      const heading = readerFrame(page).locator('h1');
      await onScreen(page, doc.title);
      await readerFrame(page).getByText('別のページ').click();
      const again = page.locator('#stage').getByRole('button', { name: '資料をもう一度表示' });
      await page.waitForTimeout(1000);
      // Browsers differ in whether the document stays.
      expect(await heading.isVisible() || await again.isVisible()).toBe(true);
      if (await again.isVisible()) await again.click();
      await expect(heading).toBeVisible();
    });
  }

  test('a document that loads itself again stays on screen', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('読み直す資料', ['自分を読み直す'], withBody(`<p>0</p><script>
      document.querySelector('p').textContent = name || '初回';
      document.querySelector('h1').addEventListener('click', () => { name = '二回目'; location.reload(); });</script>`));
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await expect(readerFrame(page).locator('p')).toHaveText('初回');
    await readerFrame(page).locator('h1').click();
    await page.waitForTimeout(1000);
    await expect(page.locator('#stage .notice')).toHaveCount(0);
    await expect(readerFrame(page).locator('h1')).toBeVisible();
  });

  test('a document that takes very long to arrive appears once it is there', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('遅い回線', ['遅れて届く資料']);
    const line = gate();
    await page.route(`${ADMIN_ORIGIN}/d/${doc.document_id}?embed=1`, async (route) => {
      await line.passed;
      await route.continue();
    });
    await page.clock.install();
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    const notice = page.locator('#stage .notice');
    await expect(notice).toContainText('読み込み中');
    await page.clock.runFor(20_000);
    await expect(notice).toContainText('資料がまだ届きません');
    line.open();
    await onScreen(page, doc.title);
    await expect(notice).toHaveCount(0);
  });

  test("going back leaves a document's own page after a figure was enlarged and closed", async ({ ownerPage: page }) => {
    const { docs: [doc] } = await publishProject('単独の図', ['図のある資料'], figure);
    await page.goto(ADMIN_ORIGIN);
    await page.goto(doc.url);
    const frame = page.frameLocator('#document-sandbox');
    await frame.getByRole('button', { name: /画面いっぱい/ }).click();
    await frame.getByRole('button', { name: /閉じる/ }).click();
    await expect(frame.locator('.mbz-over')).toHaveCount(0);
    await page.waitForTimeout(300);
    await stepBack(page);
    await expect(page).toHaveURL(`${ADMIN_ORIGIN}/`);
  });
});

test.describe('On a Mac', () => {
  test.use(desktop);

  for (const added of [false, true]) {
    test(`Back undoes a jump from an enlarged SVG beside the list${added ? ' after the document pushed its own entry' : ''}`, async ({ ownerPage: page }) => {
      const { project, docs: [doc] } = await publishProject('一覧横の拡大図', ['図から移る資料'], linkedFigure);
      await page.goto(ADMIN_ORIGIN);
      await chooseScope(page, project);
      await openRow(page, doc.document_id);
      await onScreen(page, doc.title);
      const frame = readerFrame(page);
      await frame.locator('.mbz-hint').click();
      await expect(frame.locator('.mbz-over')).toBeVisible();
      if (added) await frame.locator('html').evaluate(() => history.pushState({ page: 2 }, ''));
      await frame.locator('.mbz-over a').click();
      await expect(frame.locator('.mbz-over')).toHaveCount(0);
      await expect(frame.locator('#end')).toBeInViewport();
      await stepBack(page);
      await expect(frame.locator('h1')).toBeInViewport();
      await expect(page).toHaveURL(`${ADMIN_ORIGIN}/`);
      expect(await frame.locator('html').evaluate(() => history.state)).toEqual(added ? { page: 2 } : null);
    });
  }

  test('Shift+Tab leaves a document in its place', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('戻るキー', ['後の資料', '目次のある資料'], withBody(`<a href="#end">末尾へ</a>
      <div style="height:4000px"></div><h2 id="end">末尾</h2><a href="#">先頭へ</a>`));
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await onScreen(page, '目次のある資料');
    await page.keyboard.press('Enter');
    const isInDocument = () => page.evaluate(() => document.activeElement?.tagName === 'IFRAME');
    await expect.poll(isInDocument).toBe(true);
    await page.keyboard.press('Space');
    const top = () => readerFrame(page).locator('body').evaluate(() => Math.round(scrollY));
    await expect.poll(top).toBeGreaterThan(300);
    await page.waitForTimeout(400);
    const before = await top();
    await page.keyboard.press('Shift+Tab');
    await expect.poll(isInDocument).toBe(false);
    expect(await top()).toBe(before);
    // The keys of the library work again.
    await page.keyboard.press('j');
    await onScreen(page, '後の資料');
  });

  for (const type of ['mousedown', 'pointerdown']) {
    test(`a control that cancels ${type} can move the focus to a field`, async ({ ownerPage: page }) => {
      const { project, docs: [doc] } = await publishProject('編集', ['後の資料', '先の資料'], withBody(`<input aria-label="欄">
        <div role="button" on${type}="event.preventDefault(); document.querySelector('input').focus()">編集</div>`));
      await page.goto(ADMIN_ORIGIN);
      await chooseScope(page, project);
      await openRow(page, doc.document_id);
      await onScreen(page, doc.title);
      await afterDoublePressGuard(page);
      await readerFrame(page).getByText('編集').click();
      await page.keyboard.type('memo', { delay: 40 });
      await expect(readerFrame(page).locator('input')).toHaveValue('memo');
      await expect(openTitle(page)).toHaveText(doc.title);
      await expect(unreadMark(documentRow(page, doc.document_id))).toHaveCount(1);
    });
  }

  test('a document can be marked as read once it has appeared, not before', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('遅く現れる', ['待たせる資料'], (title) => `<!doctype html><title>${title}</title>
      <script>const start = performance.now(); while (performance.now() - start < 2500);</script><h1>${title}</h1>`);
    // Hold the real frame empty until both presses. A busy document can block WebKit's page
    // thread and Playwright's snapshots in Chrome, leaving no time to observe the empty frame.
    await page.addInitScript((id) => {
      if (location.pathname !== '/d/' + id || location.search !== '?embed=1') return;
      // Observe the real load after the slow script ran, before the shell tells the bar.
      document.addEventListener('load', (event) => {
        const frame = event.target;
        if (frame instanceof HTMLIFrameElement && frame.hasAttribute('srcdoc')) {
          frame.dataset.busyAtLoad = parent.document.getElementById('reader-read')?.getAttribute('aria-busy') ?? '';
        }
      }, true);
      const set = HTMLIFrameElement.prototype.setAttribute;
      HTMLIFrameElement.prototype.setAttribute = function (name, value) {
        if (this.id !== 'document-sandbox' || name !== 'srcdoc') return set.call(this, name, value);
        this.addEventListener('supply-document', () => {
          this.removeAttribute('data-waiting');
          set.call(this, name, value);
        }, { once: true });
        return set.call(this, 'data-waiting', '');
      };
    }, doc.document_id);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    // The empty frame does not hold up the pane.
    await expect(page.locator('#stage iframe.on')).toHaveCount(1);
    const frame = page.frameLocator('#stage iframe.on').locator('#document-sandbox');
    await expect(frame).toBeVisible();
    await expect(frame).toHaveAttribute('data-waiting', '');
    await expect(frame).not.toHaveAttribute('srcdoc', /.*/);
    await expect(page.locator('#reader-read')).toHaveAttribute('aria-busy', 'true');
    await afterDoublePressGuard(page);
    await page.keyboard.press('m');
    await page.locator('#reader-read').click();
    await expect(unreadMark(documentRow(page, doc.document_id))).toHaveCount(1);
    await frame.evaluate((el) => el.dispatchEvent(new Event('supply-document')));
    await expect(frame).toHaveAttribute('data-busy-at-load', 'true');
    await onScreen(page, doc.title);
    await page.keyboard.press('m');
    await expect(unreadMark(documentRow(page, doc.document_id))).toHaveCount(0);
  });

  test('a document that is still on its way cannot be marked as read beside the trash either', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('ゴミ箱の横', ['届かない資料', '先の資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, docs[0].document_id);
    await onScreen(page, docs[0].title);
    const line = gate();
    await page.route(`${ADMIN_ORIGIN}/d/${docs[1].document_id}?embed=1`, async (route) => {
      await line.passed;
      await route.continue();
    });
    // The document fetched ahead does not wait for the line any more.
    await page.reload();
    await onScreen(page, docs[0].title);
    await openRow(page, docs[1].document_id);
    await openTrash(page);
    await expect(openTitle(page)).toHaveText(docs[1].title);
    await afterDoublePressGuard(page);
    const button = page.locator('#reader-read');
    await expect(button).toHaveAttribute('aria-busy', 'true');
    await button.click();
    await expect(button).toHaveAccessibleName(/既読にする/);
    line.open();
    await onScreen(page, docs[1].title);
    await button.click();
    await expect(button).toHaveAccessibleName('既読');
  });

  test('a figure closes behind the next document, also when that one adds to the history', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('図の後の資料', ['履歴を足す資料', '図のある資料'], (title) => title === '図のある資料'
      ? figure(title) : withBody('<script>for (let i = 0; i < 3; i++) setTimeout(() => history.pushState({ i }, ""), i * 100);</script>')(title));
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, docs[0].document_id);
    await onScreen(page, docs[0].title);
    await readerFrame(page).getByRole('button', { name: /画面いっぱい/ }).click();
    await expect(readerFrame(page).locator('.mbz-over')).toHaveCount(1);
    await openRow(page, docs[1].document_id);
    await onScreen(page, docs[1].title);
    await page.waitForTimeout(500);
    await openRow(page, docs[0].document_id);
    await onScreen(page, docs[0].title);
    await expect(readerFrame(page).locator('.mbz-over')).toHaveCount(0);
  });

  test('a document can use names of the browser for its own data', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('同じ名前', ['名前の重なる資料'], withBody(`<button>探す</button><input aria-label="欄"><script>
      const parent = '親', performance = [1, 2], history = [];
      document.querySelector('button').addEventListener('mousedown', (event) => {
        event.preventDefault();
        document.querySelector('input').focus();
      });</script>`));
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await onScreen(page, doc.title);
    await page.locator('#q').click();
    await readerFrame(page).getByRole('button').click();
    await page.keyboard.type('abc');
    await expect(readerFrame(page).locator('input')).toHaveValue('abc');
  });

  test('results that come late do not replace a document the reader went back to', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('遅い検索', ['二番', '一番'], withBody('<input aria-label="欄">'));
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await onScreen(page, doc.title);
    const answer = gate();
    await page.route(/\/api\/owner\/documents\?.*q=/, async (route) => {
      await answer.passed;
      await route.continue();
    });
    await page.locator('#q').fill('二番');
    const field = readerFrame(page).locator('input');
    await field.click();
    await page.keyboard.type('memo');
    answer.open();
    await expect(page.locator('.row-wrap')).toHaveCount(1);
    await page.keyboard.type(' memo', { delay: 60 });
    await expect(field).toHaveValue('memo memo');
    await expect(openTitle(page)).toHaveText(doc.title);
  });
});

test.describe('On an iPhone', () => {
  test.use(mobile);

  const isReading = /reading/;
  async function openOnly(page: Page, html: (title: string) => string) {
    const { project, docs: [doc] } = await publishProject('電話で戻る', ['戻る前の資料'], html);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await onScreen(page, doc.title);
    return readerFrame(page);
  }

  async function enlarge(page: Page) {
    const frame = readerFrame(page);
    await frame.locator('.mbz-hint').click();
    await expect(frame.locator('.mbz-over')).toBeVisible();
    return frame;
  }

  async function backToList(page: Page) {
    await expect(page.locator('body')).toHaveClass(isReading);
    await stepBack(page);
    await expect(page.locator('body')).not.toHaveClass(isReading);
    await expect(page).toHaveURL(`${ADMIN_ORIGIN}/`);
  }

  test('a fragment link in an enlarged SVG goes to the heading without an extra back step', async ({ ownerPage: page }) => {
    const frame = await openOnly(page, linkedFigure);
    await enlarge(page);
    await frame.locator('.mbz-over a').click();
    await expect(frame.locator('.mbz-over')).toHaveCount(0);
    await expect(frame.locator('#end')).toBeInViewport();
    await backToList(page);
  });

  test('replacing the history state of an enlarged figure does not use up the next back step', async ({ ownerPage: page }) => {
    const frame = await openOnly(page, (title) => `${figure(title)}<script>
      document.addEventListener('click', (event) => {
        if (event.target.closest('.mbz-hint')) history.replaceState({ page: 2 }, '');
      });</script>`);
    await enlarge(page);
    expect(await frame.locator('html').evaluate(() => history.state)).toEqual({ page: 2 });
    await frame.locator('.mbz-close').click();
    await expect(frame.locator('.mbz-over')).toHaveCount(0);
    await expect.poll(() => frame.locator('html').evaluate(() => history.state)).toBeNull();
    await backToList(page);
  });

  for (const way of ['button', 'background', 'Escape', 'Back']) {
    test(`closing an enlarged figure with ${way} leaves just one step to the list`, async ({ ownerPage: page }) => {
      const frame = await openOnly(page, figure);
      await enlarge(page);
      if (way === 'button') await frame.locator('.mbz-close').click();
      else if (way === 'background') await frame.locator('.mbz-body').click({ position: { x: 6, y: 8 } });
      else if (way === 'Escape') await page.keyboard.press('Escape');
      else await stepBack(page);
      await expect(frame.locator('.mbz-over')).toHaveCount(0);
      await expect.poll(() => frame.locator('html').evaluate(() => history.state)).toBeNull();
      await backToList(page);
    });
  }

  test('showing the latest version with an enlarged figure leaves just one step to the list', async ({ ownerPage: page }) => {
    const { docs: [doc] } = await publishProject('拡大中の更新', ['更新前の図'], figure);
    await page.goto(ADMIN_ORIGIN);
    await openRow(page, doc.document_id);
    await onScreen(page, doc.title);
    await enlarge(page);
    await whileAway(page, () => revise(doc.document_id, '更新後の図'));
    await newerButton(page).click();
    await onScreen(page, '更新後の図');
    await backToList(page);
  });

  test('trashing a document with an enlarged figure retires both history entries', async ({ ownerPage: page }) => {
    await page.goto(`${ADMIN_ORIGIN}/favicon.ico`);
    const frame = await openOnly(page, figure);
    await enlarge(page);
    // The figure must go back in its own sandbox before the console removes the frame.
    const closed = page.waitForEvent('console', (message) => message.text() === 'figure popped');
    await frame.locator('html').evaluate(() => {
      window.addEventListener('popstate', () => console.log('figure popped'), { once: true });
    });
    await chooseInBarMenu(page, 'delete');
    await expect(toast(page)).toContainText('ゴミ箱に移動しました');
    await closed;
    await expect(page.locator('body')).not.toHaveClass(isReading);
    await expect.poll(() => page.evaluate(() => Boolean(history.state?.reading))).toBe(false);
    await stepBack(page);
    await expect(page).toHaveURL(`${ADMIN_ORIGIN}/favicon.ico`);
  });

  test('a document that never answers the close message can still be replaced', async ({ ownerPage: page }) => {
    const { docs: [doc] } = await publishProject('応答のない資料', ['以前の版']);
    await page.addInitScript(() => {
      if (location.href !== 'about:srcdoc') return;
      window.addEventListener('message', (event) => {
        if (event.data === 'away') event.stopImmediatePropagation();
      }, true);
    });
    await page.goto(ADMIN_ORIGIN);
    await openRow(page, doc.document_id);
    await onScreen(page, doc.title);
    await whileAway(page, () => revise(doc.document_id, '次の版'));
    await newerButton(page).click();
    await onScreen(page, '次の版');
    await backToList(page);
  });

  test('turning upright while the old frame closes still shows the requested latest version', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('更新と回転', ['回転する前の版']);
    const upright = page.viewportSize()!;
    await page.clock.install();
    await page.setViewportSize({ width: upright.height, height: upright.width });
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await onScreen(page, doc.title);
    await readerFrame(page).locator('html').evaluate(() => {
      window.addEventListener('my-library:away', (event) => event.preventDefault(), { once: true });
    });
    await whileAway(page, () => revise(doc.document_id, '縦に戻した後の版'));
    await expect(newerButton(page)).toBeVisible();
    // Hold the close timeout until after the turn, regardless of the speed of the machine.
    await page.clock.pauseAt(new Date(Date.now() + 1000));
    await newerButton(page).click();
    await page.setViewportSize(upright);
    await expect(page.locator('body')).toHaveClass(isReading);
    await page.clock.resume();
    await onScreen(page, '縦に戻した後の版');
    await backToList(page);
  });

  test('going back closes an enlarged figure first, and one that was closed does not count', async ({ ownerPage: page }) => {
    const frame = await openOnly(page, figure);
    for (const close of [() => stepBack(page), () => frame.getByRole('button', { name: /閉じる/ }).click()]) {
      await frame.getByRole('button', { name: /画面いっぱい/ }).click();
      await expect(frame.locator('.mbz-over')).toHaveCount(1);
      await page.waitForTimeout(300);
      await close();
      await expect(frame.locator('.mbz-over')).toHaveCount(0);
      await expect(page.locator('body')).toHaveClass(isReading);
      await page.waitForTimeout(800);
      await expect(page.locator('#stage .notice')).toHaveCount(0);
    }
    await stepBack(page);
    await expect(page.locator('body')).not.toHaveClass(isReading);
  });

  test('a document cannot step out of its page with the mark of an enlarged figure', async ({ ownerPage: page }) => {
    await openOnly(page, withBody(`<script>
      addEventListener('popstate', (event) => event.stopImmediatePropagation(), true);
      const add = () => history.pushState({ mbz: 1 }, '');
      setTimeout(() => { add(); history.back(); add(); setTimeout(() => history.back(), 500); }, 300);</script>`));
    await page.waitForTimeout(1500);
    await expect(page.locator('body')).toHaveClass(isReading);
    await expect(page).toHaveURL(`${ADMIN_ORIGIN}/`);
  });

  test('the enlarged figure of a chosen document stays open on rotation and closes before the reader', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('図と選択', ['自分で選ぶ資料'], figure);
    const upright = page.viewportSize()!;
    await page.setViewportSize({ width: upright.height, height: upright.width });
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await onScreen(page, doc.title);

    const frame = await enlarge(page);
    await page.setViewportSize(upright);
    await expect(page.locator('body')).toHaveClass(isReading);
    await expect(frame.locator('.mbz-over')).toHaveCount(1);
    await stepBack(page);
    await expect(frame.locator('.mbz-over')).toHaveCount(0);
    await expect(frame.locator('h1')).toHaveText(doc.title);
    await backToList(page);
    await expect(documentRow(page, doc.document_id).locator('a.row')).toBeFocused();
  });

  test('only the last turn counts while waiting for the document to close a figure', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('回転を繰り返す', ['選んだ資料'], figure);
    const upright = page.viewportSize()!;
    const sideways = { width: upright.height, height: upright.width };
    await page.clock.install();
    await page.setViewportSize(sideways);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await onScreen(page, doc.title);
    // Hold the close request until all three layout changes have been delivered.
    await readerFrame(page).locator('html').evaluate(() => {
      window.addEventListener('my-library:away', (event) => event.preventDefault(), { once: true });
    });
    await page.evaluate(() => {
      let turns = 0;
      matchMedia('(max-width: 759px)').addEventListener('change', () => {
        document.body.dataset.turns = String(++turns);
      });
    });
    await page.clock.pauseAt(new Date(Date.now() + 1000));
    for (const [index, size] of [upright, sideways, upright].entries()) {
      await page.setViewportSize(size);
      await expect(page.locator('body')).toHaveAttribute('data-turns', String(index + 1));
    }
    await page.clock.runFor(550);
    await page.clock.resume();
    await expect(page.locator('body')).toHaveClass(isReading);
    await onScreen(page, doc.title);
    await backToList(page);
    await expect(documentRow(page, doc.document_id).locator('a.row')).toBeFocused();
  });

  test('returning to the cards after rotation closes an enlarged figure', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('図と回転', ['次の資料', '図のある資料'], figure);
    const upright = page.viewportSize()!;
    await page.setViewportSize({ width: upright.height, height: upright.width });
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, docs[0].document_id);
    await onScreen(page, docs[0].title);
    await readerFrame(page).getByRole('button', { name: /画面いっぱい/ }).click();
    await expect(readerFrame(page).locator('.mbz-over')).toHaveCount(1);
    await page.waitForTimeout(300);
    await page.setViewportSize(upright);
    await expect(page.locator('body')).toHaveClass(isReading);
    await page.locator('#reader-back').click();
    await expect(page.locator('body')).not.toHaveClass(isReading);
    await page.waitForTimeout(500);
    await openRow(page, docs[0].document_id);
    await onScreen(page, docs[0].title);
    await expect(readerFrame(page).locator('.mbz-over')).toHaveCount(0);
    await chooseInBarMenu(page, 'next');
    await onScreen(page, docs[1].title);
    await page.waitForTimeout(500);
    await expect(page.locator('body')).toHaveClass(isReading);
  });

  test('going back returns to the list although a document adds to the history while it loads', async ({ ownerPage: page }) => {
    // The state is the one of an enlarged figure, but there is no figure to close.
    await openOnly(page, withBody(`<script>
      history.replaceState({ mbz: 1 }, '');
      for (let i = 0; i < 3; i++) history.back();
      for (let i = 0; i < 3; i++) history.pushState({ i }, '');</script><button onclick="location.reload()">読み直す</button><p>0</p><script>
      document.querySelector('p').textContent = performance.now() + Math.random();</script>`));
    const mark = readerFrame(page).locator('p');
    const before = await mark.textContent();
    // The document can also start again by itself.
    await readerFrame(page).getByRole('button').click();
    await expect(mark).not.toHaveText(before!);
    await page.waitForTimeout(500);
    await expect(page.locator('body')).toHaveClass(isReading);
    await stepBack(page);
    await expect(page.locator('body')).not.toHaveClass(isReading);
  });

  for (const [what, html] of [
    ['a figure', figure], ['a figure in a document with a history of its own', (title: string) => `${figure(title)}<script>const history = [];</script>`],
  ] as const) test(`${what} left open does not cost a step back in the next document`, async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('開いたままの図', ['次の資料', '図のある資料'], html);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, docs[0].document_id);
    await onScreen(page, docs[0].title);
    await readerFrame(page).getByRole('button', { name: /画面いっぱい/ }).click();
    await expect(readerFrame(page).locator('.mbz-over')).toHaveCount(1);
    await page.waitForTimeout(300);
    await chooseInBarMenu(page, 'next');
    await onScreen(page, docs[1].title);
    await page.waitForTimeout(500);
    await expect(page.locator('body')).toHaveClass(isReading);
    await stepBack(page);
    await expect(page.locator('body')).not.toHaveClass(isReading);
    // The figure is closed when the reader comes back to its document.
    await openRow(page, docs[0].document_id);
    await onScreen(page, docs[0].title);
    await expect(readerFrame(page).locator('.mbz-over')).toHaveCount(0);
  });

  test('going back returns to the list although the contents of a document scroll with a script', async ({ ownerPage: page }) => {
    const frame = await openOnly(page, withBody(`<a href="#end">末尾へ</a><div style="height:3000px"></div><h2 id="end">末尾</h2><script>
      document.querySelector('a').addEventListener('click', (event) => {
        event.preventDefault();
        document.querySelector('h2').scrollIntoView({ behavior: 'smooth' });
        history.pushState(null, '', '#end');
      });</script>`));
    await frame.getByText('末尾へ').click();
    await expect(frame.locator('h2')).toBeInViewport();
    await page.waitForTimeout(300);
    await stepBack(page);
    await expect(page.locator('body')).not.toHaveClass(isReading);
  });
});
