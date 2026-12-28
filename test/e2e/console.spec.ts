import { expect, type Locator } from '@playwright/test';
import { test } from './fixtures.js';
import {
  ADMIN_ORIGIN, searchField, VIEWER_ORIGIN, chooseInRowMenu, chooseScope, documentRow, favoriteMark, openTrash, sampleDocumentHtml,
  scrollListToEnd, unreadMark, writeDocument,
} from './helpers.js';

test.describe('Console timeline, search and state changes', () => {
  test('console features load from the authenticated script and stay out of the global scope', async ({ ownerPage: page, request }) => {
    const script = `${ADMIN_ORIGIN}/console.js`;
    expect((await request.get(script)).status()).toBe(401);
    const loaded = page.waitForResponse(script);
    const errors: Error[] = [];
    page.on('pageerror', error => errors.push(error));
    await page.goto(ADMIN_ORIGIN);
    expect((await loaded).status()).toBe(200);
    await expect(page.locator('#list-count')).toHaveText(/\d+件/);
    await page.locator('#upload-open').click();
    await expect(page.locator('#upload-modal-backdrop')).toBeVisible();
    const exposed = await page.evaluate(() => [
      'createDocumentPages', 'renderCards', 'createRows', 'createJstDates', 'createHighlighter', 'setupMenus', 'setupRowMenu',
      'setupUploads', 'setupProjectMoves', 'setupTrash', 'setupSwipes',
    ].filter(name => Object.hasOwn(window, name)));
    expect(exposed).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('persists the selected tab across reloads and viewer returns while searching every document', async ({ ownerPage: page }) => {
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

    await page.goto(`${ADMIN_ORIGIN}/`);
    const readRow = documentRow(page, docRead.document_id);
    const unreadRow = documentRow(page, docUnread.document_id);
    await expect(readRow).toBeVisible();
    await expect(unreadRow).toBeVisible();

    // Select the "未読" chip -> selection survives reload.
    await page.locator('.chip[data-filter="unread"]').click();
    await expect(page.locator('.chip[data-filter="unread"]')).toHaveAttribute('aria-pressed', 'true');
    await page.reload();
    await expect(page.locator('.chip[data-filter="unread"]')).toHaveAttribute('aria-pressed', 'true');

    // Mark a document read on its own page -> returning to the console keeps "未読" selected and hides the read doc.
    await page.goto(docRead.url);
    await page.getByRole('button', { name: '既読にして戻る' }).click();
    await page.waitForURL(`${ADMIN_ORIGIN}/`);
    await expect(page.locator('.chip[data-filter="unread"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(readRow).toHaveCount(0);
    await expect(unreadRow).toBeVisible();

    // Searching still finds read documents even while "未読" is active; clearing the search restores "未読".
    await (await searchField(page)).fill(readTitle);
    await expect(readRow).toHaveCount(1);
    await page.locator('#search-clear').click();
    await expect(page.locator('#q')).toHaveValue('');
    await expect(page.locator('.chip[data-filter="unread"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(readRow).toHaveCount(0);

    // A project narrows the tab. "すべて" inside it shows the read document too, and leaving it restores "未読".
    await chooseScope(page, project);
    await expect(page.locator('#scope-open span')).toHaveText(project);
    await expect(page.locator('.row-wrap')).toHaveCount(1);
    await expect(unreadRow).toBeVisible();
    await page.locator('.chip[data-filter="all"]').click();
    await expect(readRow).toBeVisible();
    await expect(page.locator('.row-wrap')).toHaveCount(2);
    await page.locator('.chip[data-filter="unread"]').click();
    await expect(readRow).toHaveCount(0);
    await page.getByRole('button', { name: '絞り込みを解除' }).click();
    await expect(page.getByRole('button', { name: '絞り込みを解除' })).toBeHidden();
    await expect(page.locator('.chip[data-filter="unread"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(readRow).toHaveCount(0);

    // Switching back to "すべて" persists across reloads.
    await page.locator('.chip[data-filter="all"]').click();
    await expect(page.locator('.chip[data-filter="all"]')).toHaveAttribute('aria-pressed', 'true');
    await page.reload();
    await expect(page.locator('.chip[data-filter="all"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(readRow).toBeVisible();
  });

  test('new project activity only moves the updated document in the home timeline', async ({ ownerPage: page }) => {
    await page.clock.setFixedTime(new Date('2026-12-13T14:00:00+09:00'));
    const projects = [{ id: 'b', name: 'B計画' }, { id: 'a', name: 'A計画' }];
    const documents = [
      { id: 'middle', projectId: 'a', title: '別の計画', updatedAt: '2026-12-13T11:00:00+09:00' },
      { id: 'early', projectId: 'b', title: '朝の資料', updatedAt: '2026-12-13T00:00:00+09:00' },
      { id: 'old', projectId: 'b', title: '前日の資料', updatedAt: '2026-12-12T23:59:00+09:00' },
    ];
    await page.route(`${ADMIN_ORIGIN}/api/owner/documents?view=console&*`, (route) => {
      const params = new URL(route.request().url()).searchParams;
      const filter = params.get('filter');
      const project = params.get('projectId');
      const rows = documents.filter((doc) => (!project || doc.projectId === project)
        && filter !== 'trash' && (filter !== 'favorite' || doc.id !== 'early'));
      const days: Record<string, number> = {};
      for (const { updatedAt } of rows) {
        const day = updatedAt.slice(0, 10);
        days[day] = (days[day] ?? 0) + 1;
      }
      const groups = params.has('group') ? ['a', 'b'].map((projectId) => ({
        projectId, count: rows.filter((doc) => doc.projectId === projectId).length, nextCursor: null,
      })) : undefined;
      return route.fulfill({ json: {
        projects, trash: [], groups, days, total: rows.length, unread: rows.length, nextCursor: null,
        counts: { all: documents.length, unread: documents.length, favorite: documents.length - 1, trash: 0 },
        documents: rows.map((doc) => ({
          ...doc, projectName: projects.find((p) => p.id === doc.projectId)!.name,
          viewerUrl: `${VIEWER_ORIGIN}/d/${doc.id}`, isUnread: true, isFavorite: doc.id !== 'early',
        })),
      } });
    });
    await page.route(`${ADMIN_ORIGIN}/api/owner/scopes`, (route) => route.fulfill({ json: {
      projects: projects.map((project) => ({
        ...project, documentCount: documents.filter((doc) => doc.projectId === project.id).length,
      })),
      tags: [],
    } }));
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

    await chooseScope(page, 'B計画');
    await expect(titles).toHaveText(['新しい資料', '朝の資料', '前日の資料']);
    await page.getByRole('button', { name: '絞り込みを解除' }).click();
    await expect(titles).toHaveText(order);

    await page.locator('[data-filter="favorite"]').click();
    await expect(titles).toHaveText(['新しい資料', '別の計画', '前日の資料']);
    await chooseScope(page, 'プロジェクト別');
    await expect(page.locator('#scope-open span')).toHaveText('プロジェクト別');
    await expect(page.locator('.th').first()).toBeVisible();
    await expect(page.locator('.th')).toHaveText(['A計画1件', 'B計画2件']);
    await expect(page.locator('.theme[data-project-name="B計画"] .t')).toHaveText(['新しい資料', '前日の資料']);
    await expect(page.getByRole('heading', { name: /今日|昨日/ })).toHaveCount(0);
    await chooseScope(page, 'B計画');
    await expect(titles).toHaveText(['新しい資料', '前日の資料']);
    await page.keyboard.press('Escape');
    await expect(page.locator('.th').first()).toBeVisible();
    await expect(page.locator('.th')).toHaveText(['A計画1件', 'B計画2件']);
    await expect(page.locator('[data-filter="favorite"]')).toHaveAttribute('aria-pressed', 'true');
    await chooseScope(page, '更新順');
    await expect(titles).toHaveText(['新しい資料', '別の計画', '前日の資料']);
    await openTrash(page);
    await expect(page.locator('#scope')).toBeHidden();
  });

  test('scrolling continues a period in place and returning from a project restores the position', async ({ ownerPage: page }) => {
    await page.clock.setFixedTime(new Date('2026-12-13T14:00:00+09:00'));
    const projectName = 'とても長いプロジェクト名'.repeat(9);
    const documents = Array.from({ length: 104 }, (_, i) => ({
      id: `doc-${i}`, projectId: 'a', projectName, title: `資料 ${i}`, viewerUrl: `${VIEWER_ORIGIN}/d/doc-${i}`,
      updatedAt: i < 53 ? '2026-12-13T12:00:00+09:00' : '2026-12-12T12:00:00+09:00',
    }));
    const pageStarts: number[] = [];
    await page.route(`${ADMIN_ORIGIN}/api/owner/documents?view=console&*`, (route) => {
      const params = new URL(route.request().url()).searchParams;
      const start = Number(params.get('cursor') ?? 0);
      pageStarts.push(start);
      return route.fulfill({ json: {
        projects: [{ id: 'a', name: projectName }], documents: documents.slice(start, start + 50), trash: [],
        total: documents.length, unread: 0, days: { '2026-12-13': 53, '2026-12-12': 51 },
        counts: { all: documents.length, unread: 0, favorite: 0, trash: 0 },
        nextCursor: start + 50 < documents.length ? String(start + 50) : null,
      } });
    });
    await page.route(`${ADMIN_ORIGIN}/api/owner/scopes`, (route) => route.fulfill({ json: {
      projects: [{ id: 'a', name: projectName, documentCount: documents.length }], tags: [],
    } }));
    await page.goto(ADMIN_ORIGIN);
    const rows = page.locator('.row-wrap');
    const headings = page.locator('.dhead');
    await expect(rows).toHaveCount(50);
    await expect(headings).toHaveText(['今日53件']);
    expect(pageStarts).toEqual([0]);
    const first = await rows.first().elementHandle();
    await scrollListToEnd(page);
    await expect(rows).toHaveCount(100);
    await scrollListToEnd(page);
    await expect(page.locator('.row .t')).toHaveText(documents.map((doc) => doc.title));
    await expect(headings).toHaveText(['今日53件', '昨日51件']);
    expect(pageStarts).toEqual([0, 50, 100]);
    await expect(page.locator('.timeline-more')).toHaveCount(0);
    expect(await first.evaluate((el) => el.isConnected)).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);

    const row = rows.nth(95);
    await expect(row.locator('.proj')).toHaveText(projectName);
    await row.scrollIntoViewIfNeeded();
    const top = () => page.locator('#scroll').evaluate((el) => el.scrollTop);
    const position = await top();
    expect(position).toBeGreaterThan(0);
    await chooseScope(page, projectName);
    await expect(page.getByRole('heading', { name: projectName })).toBeVisible();
    await expect.poll(top).toBe(await page.locator('#band').evaluate(el => innerWidth < 760 ? 0 : el.getBoundingClientRect().height));
    await page.getByRole('button', { name: '絞り込みを解除' }).press('Enter');
    await expect(page.locator('#scope-open')).toBeFocused();
    await expect(page.getByRole('heading', { name: 'すべての資料' })).toBeVisible();
    await expect(row).toBeInViewport();
    expect(Math.abs(await top() - position)).toBeLessThanOrEqual(1);
  });

  test('search shows a highlighted excerpt and the matching tag, and the filter menu lists shared tags', async ({ ownerPage: page }) => {
    const suffix = Date.now().toString(36);
    const keyword = `照合手順${suffix}`;
    const tag = `検証${suffix}`;
    const summary = '対象範囲と設計上の注意点を整理します。'.repeat(6) + keyword;
    const publish = async (data: Record<string, unknown>) => {
      const created = await page.request.post(`${ADMIN_ORIGIN}/api/owner/documents`, {
        headers: { 'x-my-library-client': 'console', origin: ADMIN_ORIGIN, 'sec-fetch-site': 'same-origin' },
        data: { project: '記事一覧', html: '<p>検証の流れ</p>', ...data },
      });
      expect(created.status()).toBe(201);
      return (await created.json()).document;
    };
    const crowded = documentRow(page, (await publish({
      title: '別の設計メモ', tags: [tag], project: '名前の長いプロジェクトの、窓口で聞いた話と集めた資料をまとめる場所',
    })).id);
    const doc = await publish({ title: '設計メモ', summary, tags: ['設計', tag] });
    await page.goto(`${ADMIN_ORIGIN}/`);
    const row = documentRow(page, doc.id);
    const excerpt = row.locator('.snippet mark');
    await expect(row).toBeVisible();
    await expect(row.locator('.snippet, .tag')).toHaveCount(0);

    await (await searchField(page)).fill(keyword);
    await expect(excerpt).toHaveText(keyword);
    await expect(excerpt).toBeVisible();
    await expect(excerpt).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
    // The match is inside the two lines a row has room for, not cut off below them.
    expect(await excerpt.evaluate((mark) => mark.getBoundingClientRect().bottom
      <= mark.closest('.snippet')!.getBoundingClientRect().bottom + 1)).toBe(true);
    await (await searchField(page)).fill(tag);
    await expect(row.locator('.tag')).toHaveText(`#${tag}`);
    await expect(row.locator('.tag mark')).toHaveText(tag);
    // A long project name makes way for the tag, which tells why the document is here.
    await expect(crowded.locator('.tag')).toHaveText(`#${tag}`);
    // Losing a fraction of a pixel is enough for an ellipsis, so each is compared with an uncut copy.
    expect(await Promise.all(['.proj', '.tag'].map((part) => crowded.locator(part).evaluate((el) => {
      const whole = el.parentElement!.appendChild(el.cloneNode(true) as HTMLElement);
      whole.style.cssText = 'position: absolute; width: max-content;';
      const isCut = el.getBoundingClientRect().width < whole.getBoundingClientRect().width;
      whole.remove();
      return isCut;
    })))).toEqual([true, false]);
    await page.locator('#search-clear').click();
    await expect(row).toBeVisible();
    await expect(row.locator('.snippet, .tag')).toHaveCount(0);

    await chooseScope(page, `#${tag}`);
    await expect(page.locator('.row-wrap')).toHaveCount(2);
    await expect(row).toBeVisible();
    await expect(page.locator('#scope-open span')).toHaveText(`#${tag}`);
  });

  test('cards have a project above the title, a two-line summary and a footer', async ({ ownerPage: page }) => {
    const project = `一覧の形-${Date.now().toString(36)}`;
    const summary = '対象の範囲と、設計で先に決めておくことを整理します。'.repeat(8);
    const publish = async (title: string, data: Record<string, unknown> = {}) => {
      const response = await page.request.post(`${ADMIN_ORIGIN}/api/owner/documents`, {
        headers: { 'x-my-library-client': 'console', origin: ADMIN_ORIGIN, 'sec-fetch-site': 'same-origin' },
        data: { project, title, html: '<p>本文</p>', ...data },
      });
      expect(response.status()).toBe(201);
      return documentRow(page, (await response.json()).document.id);
    };
    const bare = await publish('概要のない資料');
    const longest = await publish('三行に折り返す題名です。'.repeat(5), { summary });
    const long = await publish('二行に折り返す題名です。'.repeat(3), { summary });
    const short = await publish('短い題名', { summary, tags: ['分類'] });
    await page.goto(ADMIN_ORIGIN);
    await expect(short).toBeVisible();
    const box = async (part: Locator) => {
      const { x, y, width, height } = (await part.boundingBox())!;
      return { left: x, right: x + width, top: y, bottom: y + height, middle: y + height / 2, height };
    };

    // The project heads the card. Its time sits below the summary.
    const [name, time, title, gist] = await Promise.all(['.proj', 'time', '.t', '.gist'].map((part) => box(short.locator(part))));
    await expect(short.locator('.proj')).toHaveText(project);
    expect(time.top).toBeGreaterThan(gist.bottom);
    expect(time.left).toBe(title.left);
    expect(title.top).toBeGreaterThanOrEqual(name.bottom);
    expect(gist.top).toBeGreaterThanOrEqual(title.bottom);
    expect(gist.left).toBe(title.left);
    // The title comes first in the accessible name, then the state and the project.
    await expect(short.locator('a.row')).toHaveAccessibleName(new RegExp(`^短い題名\\s*未読\\s*${project}\\s*対象の範囲と`));
    const cards = await Promise.all([short, long, longest].map(box));
    if (page.viewportSize()!.width >= 1180) {
      expect(cards[0].right).toBeLessThan(cards[1].left);
      expect(cards[1].right).toBeLessThan(cards[2].left);
      expect(cards.map(card => card.height)).toEqual(Array(3).fill(cards[0].height));
    } else {
      expect(cards[1].top).toBeGreaterThan(cards[0].bottom);
      expect((await box(bare)).height).toBeLessThan(cards[0].height);
    }
    for (const card of [short, long, longest]) {
      await expect(card.locator('.gist')).toBeVisible();
      await expect(card.locator('.gist')).toHaveCSS('-webkit-line-clamp', '2');
      expect((await box(card.locator('time'))).top).toBeGreaterThan((await box(card.locator('.gist'))).bottom);
    }
    await expect(bare.locator('.gist')).toHaveCount(0);
    await expect(short.locator('.gist')).toHaveText(/…$/);

    // A change in the title's weight must leave the summary readable.
    await page.addInitScript(() => {
      const wide = new CSSStyleSheet();
      wide.replaceSync('.is-unread .t { letter-spacing: 1em; }');
      document.adoptedStyleSheets = [wide];
    });
    const letters = await short.locator('.t')
      .evaluate((el) => Math.floor(el.clientWidth / parseFloat(getComputedStyle(el).fontSize)) - 1);
    const full = await publish('文'.repeat(letters), { summary });
    await page.reload();
    const lines = () => full.evaluate((row) => ['.t', '.gist'].map((part) => {
      const el = row.querySelector(part)!;
      return Math.round(el.clientHeight / parseFloat(getComputedStyle(el).lineHeight));
    }));
    await expect.poll(lines).toEqual([2, 2]);
    await chooseInRowMenu(full, 'read-toggle');
    await expect.poll(lines).toEqual([1, 2]);

    // Inside its project a row shows the tags instead of the name. Without any it keeps the name, and its shape.
    await chooseScope(page, project);
    await expect(short.locator('.proj')).toHaveText('#分類');
    await expect(bare.locator('.proj')).toHaveText(project);
    expect((await box(bare.locator('time'))).top).toBeGreaterThan((await box(bare.locator('.t'))).bottom);
  });

  test('state changes, expansion and unchanged refreshes keep the other rows intact', async ({ ownerPage: page, context }) => {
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
    await chooseScope(page, 'プロジェクト別');
    const group = page.locator(`.theme[data-project-name="${project}"]`);
    // Earlier tests may already fill one or more pages of projects.
    await expect.poll(async () => {
      const found = await group.count();
      if (!found) await page.evaluate(() => document.querySelector('#tiles > .timeline-more')?.scrollIntoView());
      return found;
    }).toBe(1);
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
    await chooseInRowMenu(last, 'favorite');
    await expect(favoriteMark(last)).toBeVisible();
    await chooseInRowMenu(last, 'read-toggle');
    await expect(unreadMark(last)).toHaveCount(0);
    await more.click();
    await expect(rows).toHaveCount(5);
    await more.click();
    await expect(favoriteMark(last)).toBeVisible();
    await expect(unreadMark(last)).toHaveCount(0);
    expect(await first.evaluate((el) => el.isConnected)).toBe(true);
    await page.locator('[data-filter="favorite"]').click();
    await expect(rows).toHaveCount(1);
    await chooseInRowMenu(rows.first(), 'favorite');
    await expect(rows).toHaveCount(0);
  });

  for (const { succeeds, alreadyFailed } of [
    { succeeds: true, alreadyFailed: false }, { succeeds: false, alreadyFailed: false },
    { succeeds: true, alreadyFailed: true }, { succeeds: false, alreadyFailed: true },
  ]) {
    const outcome = succeeds ? 'success' : 'failure';
    const state = alreadyFailed ? 'error' : 'pending state';
    test(`a delayed move ${outcome} leaves another move dialog's ${state} intact`, async ({ ownerPage: page }) => {
      const project = `移動元-${crypto.randomUUID()}`;
      const publish = (title: string) => writeDocument('publish_html', { project, title, html: '<p>本文</p>' });
      const docA = await publish('資料A');
      const docB = await publish('資料B');
      const moveUrl = (id: string) => `${ADMIN_ORIGIN}/api/owner/documents/${id}/move`;
      const dialog = page.locator('#move-modal-backdrop');
      const input = dialog.locator('#move-project-new');
      const submit = dialog.locator('#move-submit');
      const error = dialog.locator('#move-modal-error');
      const startMove = async (id: string, destination: string) => {
        await chooseInRowMenu(documentRow(page, id), 'move');
        await input.fill(destination);
        const request = page.waitForRequest(moveUrl(id));
        await submit.click();
        await request;
      };
      const releaseA = Promise.withResolvers<void>();
      const releaseB = Promise.withResolvers<void>();
      await page.route(moveUrl(docA.document_id), async (route) => {
        await releaseA.promise;
        if (succeeds) return route.continue();
        await route.fulfill({ status: 409, json: { error: '資料Aの競合' } });
      });
      await page.route(moveUrl(docB.document_id), async (route) => {
        await releaseB.promise;
        await route.fulfill({ status: 409, json: { error: '資料Bの競合' } });
      }, { times: 1 });

      await page.goto(ADMIN_ORIGIN);
      try {
        await startMove(docA.document_id, '移動先A');
        await dialog.locator('#move-cancel').click();
        await startMove(docB.document_id, '移動先B');
        await expect(submit).toBeDisabled();
        if (alreadyFailed) {
          releaseB.resolve();
          await expect(error).toHaveText('資料Bの競合');
          await expect(submit).toBeEnabled();
        }
        releaseA.resolve();
        await expect(page.locator('#toast')).toContainText(succeeds ? '「移動先A」へ移動しました' : '資料Aの競合');
        await expect(dialog).toBeVisible();
        await expect(dialog.locator('#move-modal-desc')).toContainText('資料B');
        await expect(input).toHaveValue('移動先B');
        if (alreadyFailed) {
          await expect(submit).toBeEnabled();
          await expect(error).toHaveText('資料Bの競合');
        } else {
          await expect(submit).toBeDisabled();
          await expect(error).toBeEmpty();
        }
      } finally {
        releaseA.resolve();
        releaseB.resolve();
      }
      await expect(error).toHaveText('資料Bの競合');
      await expect(submit).toBeEnabled();
      await submit.click();
      await expect(dialog).toBeHidden();
      await expect(documentRow(page, docB.document_id).locator('.proj')).toHaveText('移動先B');
    });
  }

  test('console actions stay consistent with changes made while they run', async ({ ownerPage: page }) => {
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

    const rowA = documentRow(page, docA.document_id);
    const rowB = documentRow(page, docB.document_id);
    const rowC = documentRow(page, docC.document_id);
    await page.goto(`${ADMIN_ORIGIN}/`);
    await expect(rowA).toBeVisible();

    // A project picked during a search narrows the results to that project.
    const scope = page.locator('#scope-open span');
    await (await searchField(page)).fill(keyword);
    await expect(rowC).toHaveCount(0);
    await expect(rowB).toBeVisible();
    await chooseScope(page, projectA);
    await expect(rowB).toHaveCount(0);
    await expect(rowA).toBeVisible();
    await expect(scope).toHaveText(projectA);
    await page.getByRole('button', { name: '絞り込みを解除' }).click();
    await expect(page.locator('#q')).toHaveValue(keyword);
    await expect(rowB).toBeVisible();

    // Inside a project, a search stays there and ending it shows the project again.
    await page.locator('#q').press('Escape');
    await chooseScope(page, projectB);
    await expect(rowC).toBeVisible();
    await (await searchField(page)).fill(keyword);
    await expect(rowC).toHaveCount(0);
    await expect(rowB).toBeVisible();
    await expect(rowA).toHaveCount(0);
    await page.locator('#q').press('Escape');
    await expect(rowC).toBeVisible();
    await expect(rowA).toHaveCount(0);
    await expect(scope).toHaveText(projectB);
    await page.getByRole('button', { name: '絞り込みを解除' }).click();
    await expect(rowA).toBeVisible();

    // Marking read from a list that predates a revision leaves the revision unread.
    const revisedTitle = `A 改訂-${suffix}`;
    await writeDocument('update_document', {
      document_id: docA.document_id, title: revisedTitle, html: sampleDocumentHtml(revisedTitle, '改訂本文'),
    });
    await chooseInRowMenu(rowA, 'read-toggle');
    await expect(page.locator('#toast')).toContainText('既読にしませんでした');
    await expect(rowA.locator('.t')).toHaveText(revisedTitle);
    await expect(unreadMark(rowA)).toBeVisible();

    // Choosing another file disables submit until it is read, and reopening drops a pending read.
    await chooseInRowMenu(rowB, 'replace');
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
    await chooseInRowMenu(rowC, 'replace');
    await page.evaluate(() => (window as unknown as { finishRead: () => void }).finishRead());
    await expect(page.locator('#upload-file-meta')).toBeHidden();
    await expect(page.locator('#upload-submit')).toBeDisabled();
    await page.locator('#upload-cancel').click();

    // Closing the permanent-delete modal while the request runs still removes the deleted row.
    await chooseInRowMenu(rowC, 'delete');
    await openTrash(page);
    await expect(rowC).toBeVisible();
    const deleteHeld = Promise.withResolvers<void>();
    await page.route(`${ADMIN_ORIGIN}/api/owner/documents/${docC.document_id}`, async (route) => {
      const response = await route.fetch();
      await deleteHeld.promise;
      await route.fulfill({ response });
    });
    await chooseInRowMenu(rowC, 'purge');
    await page.locator('#delete-confirm-input').fill(`C-${suffix}`);
    const deleted = page.waitForResponse((res) => res.request().method() === 'DELETE');
    await page.locator('#delete-submit').click();
    await page.locator('#delete-cancel').click();
    deleteHeld.resolve();
    await deleted;
    await expect(page.locator('#toast')).toContainText('完全に削除しました');
    await expect(rowC).toHaveCount(0);
  });
});
