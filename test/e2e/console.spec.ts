import { expect, type Locator } from '@playwright/test';
import { test } from './fixtures.js';
import { ADMIN_ORIGIN, VIEWER_ORIGIN, documentRow, sampleDocumentHtml, writeDocument } from './helpers.js';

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
      'createDocumentPages', 'renderCards', 'createJstDates', 'setupSearch', 'setupRowMenu',
      'setupUploads', 'setupProjectMoves', 'setupTrash', 'setupSwipes',
    ].filter(name => Object.hasOwn(window, name)));
    expect(exposed).toEqual([]);
    expect(errors).toEqual([]);
  });

  test('persists the selected filter chip across reloads and viewer returns while keeping search across all docs', async ({ ownerPage: page }) => {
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

    // Open a document and mark it read -> returning to the console keeps "未読" selected and hides the read doc.
    await readRow.locator('a.row').click();
    await page.waitForURL(docRead.url);
    await page.getByRole('button', { name: '既読にして戻る' }).click();
    await page.waitForURL(`${ADMIN_ORIGIN}/`);
    await expect(page.locator('.chip[data-filter="unread"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(readRow).toHaveCount(0);
    await expect(unreadRow).toBeVisible();

    // Searching still finds read documents even while "未読" is active; closing search restores "未読".
    await page.locator('#search-toggle').click();
    await page.locator('#q').fill(readTitle);
    await expect(readRow).toHaveCount(1);
    await page.locator('#search-clear').click();
    await page.locator('#search-toggle').click();
    await expect(page.locator('#search-toggle')).toHaveAttribute('aria-expanded', 'false');
    await expect(page.locator('.chip[data-filter="unread"]')).toHaveAttribute('aria-pressed', 'true');
    await expect(readRow).toHaveCount(0);

    // Temporarily focusing a project shows both read and unread docs, and returning restores "未読".
    await unreadRow.getByRole('button', { name: project, exact: true }).click();
    await expect(page.locator('#filter-note .focus-back')).toHaveText('‹ 未読');
    await expect(readRow).toHaveCount(1);
    await page.locator('#filter-note .focus-back').click();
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
        projects, trash: [], groups, days, total: rows.length, nextCursor: null,
        documents: rows.map((doc) => ({
          ...doc, projectName: projects.find((p) => p.id === doc.projectId)!.name,
          viewerUrl: `${VIEWER_ORIGIN}/d/${doc.id}`, isUnread: true, isFavorite: doc.id !== 'early',
        })),
      } });
    });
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

  test('scrolling continues a period in place and returning from a project restores the row', async ({ ownerPage: page }) => {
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
        total: documents.length, days: { '2026-12-13': 53, '2026-12-12': 51 },
        nextCursor: start + 50 < documents.length ? String(start + 50) : null,
      } });
    });
    await page.goto(ADMIN_ORIGIN);
    const rows = page.locator('.row-wrap');
    const headings = page.locator('.dhead');
    await expect(rows).toHaveCount(50);
    await expect(headings).toHaveText(['今日53件']);
    expect(pageStarts).toEqual([0]);
    const first = await rows.first().elementHandle();
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await expect(rows).toHaveCount(100);
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
    await expect(page.locator('.row .t')).toHaveText(documents.map((doc) => doc.title));
    await expect(headings).toHaveText(['今日53件', '昨日51件']);
    expect(pageStarts).toEqual([0, 50, 100]);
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

  test('list rows expand to show the full summary and tags and highlight search excerpts', async ({ ownerPage: page }) => {
    const keyword = `照合手順${Date.now().toString(36)}`;
    const summary = '対象範囲と設計上の注意点を整理します。'.repeat(6) + keyword;
    const created = await page.request.post(`${ADMIN_ORIGIN}/api/owner/documents`, {
      headers: { 'x-my-library-client': 'console', origin: ADMIN_ORIGIN, 'sec-fetch-site': 'same-origin' },
      data: { project: '記事一覧', title: '設計メモ', summary, tags: ['設計', '検証'], html: '<p>検証の流れ</p>' },
    });
    expect(created.status()).toBe(201);
    const { document: doc } = await created.json();
    await page.goto(`${ADMIN_ORIGIN}/`);
    const row = documentRow(page, doc.id);
    const preview = row.locator('.doc-summary');
    const expand = row.locator('[data-action="expand"]');
    await expect(expand).toHaveAttribute('aria-expanded', 'false');
    await expect(preview).toBeHidden();
    await expect(row.getByRole('button', { name: '#検証' })).toBeHidden();
    await expand.click();
    await expect(expand).toHaveAttribute('aria-expanded', 'true');
    await expect(preview).toBeVisible();
    await expect(preview).toHaveText(summary);
    await expect(row.getByRole('button', { name: '#検証' })).toBeVisible();
    await expect.poll(() => preview.evaluate((el) => el.clientHeight / parseFloat(getComputedStyle(el).lineHeight))).toBeGreaterThan(1);
    expect(await preview.evaluate((el) => el.scrollHeight <= el.clientHeight && el.scrollWidth <= el.clientWidth)).toBe(true);

    await page.locator('#search-toggle').click();
    await page.locator('#q').fill(keyword);
    await expect(row.locator('.snippet mark')).toHaveText(keyword);
    await expect(row.locator('.snippet mark')).toBeVisible();
    await expect(preview).toBeHidden();
    await page.locator('#search-clear').click();
    await expect(expand).toHaveAttribute('aria-expanded', 'false');
    await expect(preview).toBeHidden();
    await expect(row.locator('.snippet')).toHaveCount(0);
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
    await page.getByRole('button', { name: 'プロジェクト別', exact: true }).click();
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
        await documentRow(page, id).locator('[data-action="menu"]').click();
        await page.locator('#menu-move').click();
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
      await expect(documentRow(page, docB.document_id).locator('.proj-badge')).toHaveText('移動先B');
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
    const openMenu = async (row: Locator, item: string) => {
      await row.locator('button[data-action="menu"]').click();
      await page.locator(`#menu-${item}`).click();
    };
    await page.goto(`${ADMIN_ORIGIN}/`);
    await expect(rowA).toBeVisible();

    // A project picked from search results narrows the results to that project.
    await page.locator('#search-toggle').click();
    await page.locator('#q').fill(keyword);
    await expect(rowC).toHaveCount(0);
    await expect(rowB).toBeVisible();
    await rowA.getByRole('button', { name: projectA, exact: true }).click();
    await expect(rowA).toBeVisible();
    await expect(rowB).toHaveCount(0);
    await expect(page.locator('#filter-note')).toContainText(projectA);
    await page.locator('.focus-back').click();
    await expect(page.locator('#q')).toHaveValue(keyword);
    await expect(rowB).toBeVisible();
    await rowB.getByRole('button', { name: projectB, exact: true }).click();
    await expect(rowC).toHaveCount(0);
    await page.locator('#q').press('Escape');
    await expect(rowC).toBeVisible();
    await expect(rowA).toHaveCount(0);
    await expect(page.locator('#filter-note')).toContainText(projectB);
    await page.locator('#brand').click();
    await expect(rowB).toBeVisible();

    // Marking read from a list that predates a revision leaves the revision unread.
    const revisedTitle = `A 改訂-${suffix}`;
    await writeDocument('update_document', {
      document_id: docA.document_id, title: revisedTitle, html: sampleDocumentHtml(revisedTitle, '改訂本文'),
    });
    await openMenu(rowA, 'read-toggle');
    await expect(page.locator('#toast')).toContainText('既読にしませんでした');
    await expect(rowA.locator('.t')).toHaveText(revisedTitle);
    await expect(rowA.getByRole('img', { name: '未読' })).toBeVisible();

    // Choosing another file disables submit until it is read, and reopening drops a pending read.
    await openMenu(rowB, 'replace');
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
    await openMenu(rowC, 'replace');
    await page.evaluate(() => (window as unknown as { finishRead: () => void }).finishRead());
    await expect(page.locator('#upload-file-meta')).toBeHidden();
    await expect(page.locator('#upload-submit')).toBeDisabled();
    await page.locator('#upload-cancel').click();

    // Closing the permanent-delete modal while the request runs still removes the deleted row.
    await openMenu(rowC, 'delete');
    await page.locator('.chip[data-filter="trash"]').click();
    await expect(rowC).toBeVisible();
    const deleteHeld = Promise.withResolvers<void>();
    await page.route(`${ADMIN_ORIGIN}/api/owner/documents/${docC.document_id}`, async (route) => {
      const response = await route.fetch();
      await deleteHeld.promise;
      await route.fulfill({ response });
    });
    await openMenu(rowC, 'purge');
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
