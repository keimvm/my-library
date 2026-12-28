import { expect } from '@playwright/test';
import type { DocumentSummary } from '../../src/shared/types.js';
import { test } from './fixtures.js';
import {
  ADMIN_ORIGIN, searchField, chooseInRowMenu, chooseScope, documentRow, favoriteMark, scrollListToEnd, unreadMark,
} from './helpers.js';

test('search, viewer return and filters keep a continuous list after a change on another page', async ({ ownerPage: page, isMobile }) => {
  const endpoint = `${ADMIN_ORIGIN}/api/owner/documents`;
  const headers = { 'x-my-library-client': 'console', origin: ADMIN_ORIGIN, 'sec-fetch-site': 'same-origin' };
  const suffix = crypto.randomUUID();
  const project = `0-資料集-${suffix}`;
  const keyword = `巻末${suffix}`;
  const docs: DocumentSummary[] = [];
  for (let i = 0; i < 105; i++) {
    const created = await page.request.post(endpoint, {
      headers, data: {
        project, title: `巻${i}`, tags: i % 2 ? [] : ['目印'], html: `<p>${keyword}</p>`,
      },
    });
    expect(created.status()).toBe(201);
    docs.push((await created.json()).document);
  }
  docs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
  const items = page.locator('.row-wrap');
  const ids = () => items.evaluateAll(rows => rows.map(row => row.getAttribute('data-doc-id')));
  const scrollToEnd = () => scrollListToEnd(page);
  await page.goto(ADMIN_ORIGIN);
  await expect(items).toHaveCount(50);
  await (await searchField(page)).fill(keyword);
  await expect(page.locator('#list-count')).toHaveText('105件');
  await expect(items.first().locator('.snippet mark')).toHaveText(keyword);
  expect(await ids()).toEqual(docs.slice(0, 50).map(doc => doc.id));

  // A stale continuation must cause a restart, even when the change is outside page one.
  const oldest = docs.at(-1)!;
  const saved = await page.request.patch(`${endpoint}/${oldest.id}/state`, { headers, data: { isFavorite: true } });
  expect(saved.ok()).toBe(true);
  const conflict = page.waitForResponse(res => res.url().startsWith(endpoint) && res.url().includes('cursor='));
  await scrollToEnd();
  expect((await conflict).status()).toBe(409);
  await expect(items).toHaveCount(100);
  expect(await ids()).toEqual(docs.slice(0, 100).map(doc => doc.id));

  const target = docs.find((d, index) => index >= 70 && d.tags.length)!;
  const row = documentRow(page, target.id);
  await row.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
  const top = await row.evaluate(el => el.getBoundingClientRect().top);
  await page.goto(target.viewerUrl);
  await page.locator('a.home-btn').click();
  await expect(page.locator('#q')).toHaveValue(keyword);
  await expect(row.locator('a.row')).toHaveAttribute('aria-current', 'true');
  expect(Math.abs(await row.evaluate(el => el.getBoundingClientRect().top) - top)).toBeLessThanOrEqual(2);

  // A failed continuation must leave the loaded rows and the same cursor available for retry.
  await page.route(url => url.pathname === '/api/owner/documents' && url.searchParams.has('cursor'),
    route => route.fulfill({ status: 503, json: { error: '続きを読み込めませんでした' } }), { times: 1 });
  await scrollToEnd();
  const retry = page.getByRole('button', { name: '続きを再読み込み' });
  await expect(retry).toBeVisible();
  expect(await ids()).toEqual(docs.slice(0, 100).map(doc => doc.id));
  await retry.click();
  await expect(items).toHaveCount(docs.length);
  expect(await ids()).toEqual(docs.map(doc => doc.id));
  await expect(favoriteMark(documentRow(page, oldest.id))).toBeVisible();

  await chooseScope(page, '#目印');
  const tagged = docs.filter(doc => doc.tags.length);
  await expect(page.locator('#list-count')).toHaveText(`${tagged.length}件`);
  await expect(items).toHaveCount(50);
  await scrollToEnd();
  await expect(items).toHaveCount(tagged.length);
  expect(await ids()).toEqual(tagged.map(doc => doc.id));

  await page.locator('[data-filter=favorite]').click();
  await expect(documentRow(page, oldest.id)).toBeVisible();
  await expect(row).toHaveCount(0);
  await page.locator('#search-clear').click();
  await expect(page.locator('#q')).toHaveValue('');
  await page.getByRole('button', { name: '絞り込みを解除' }).click();
  await expect(page.getByRole('button', { name: '絞り込みを解除' })).toBeHidden();

  // Returning to page two after marking a document read goes on from its neighbor. Undo must restore its exact slot.
  await page.locator('[data-filter=unread]').click();
  await expect(items).toHaveCount(50);
  await scrollToEnd();
  await expect(items).toHaveCount(100);
  await row.locator('a.row').click();
  await expect(page.locator('#reader-name b')).toHaveText(target.title);
  await page.goto(target.viewerUrl);
  await page.getByRole('button', { name: '既読にして戻る' }).click();
  const next = documentRow(page, docs[docs.indexOf(target) + 1].id);
  await expect(next).toBeInViewport();
  if (isMobile) await expect(next.locator('a.row')).toBeFocused();
  expect(await ids()).toEqual(docs.filter(doc => doc.id !== target.id).slice(0, 100).map(doc => doc.id));
  await page.locator('#toast').getByRole('button', { name: '元に戻す' }).click();
  await expect(unreadMark(row)).toBeVisible();
  expect(await ids()).toEqual(docs.slice(0, 100).map(doc => doc.id));

  // The chosen document stays open, so the list loads on until its row is there.
  await page.locator('[data-filter=all]').click();
  await expect(items).toHaveCount(100);
  await expect(row).toBeInViewport();
  await chooseScope(page, 'プロジェクト別');
  const group = page.locator(`.theme[data-project-name="${project}"]`);
  await expect(group.locator('.tcount')).toHaveText('105件');
  await expect(group.locator('.row-wrap')).toHaveCount(5);
  await group.locator('button.more').click();
  await expect(group.locator('.row-wrap')).toHaveCount(55);
  await group.locator('.timeline-more').scrollIntoViewIfNeeded();
  await expect(group.locator('.row-wrap')).toHaveCount(105);
  await expect(group.locator('.t')).toHaveText(docs.map(doc => doc.title));
  await group.locator('button.more').click();
  await expect(group.locator('.row-wrap')).toHaveCount(5);
});

for (const [scenario, conflicts, toggleDuringRefresh] of [
  ['a stale cursor', 1, false],
  ['a favorite change during a refresh', 1, true],
  ['repeated updates and a manual retry', 3, false],
  ['a second conflict during a keyboard retry', 5, false],
] as const) {
  test(`pagination keeps the focused control and visible rows through ${scenario}`, async ({ ownerPage: page }) => {
    const endpoint = `${ADMIN_ORIGIN}/api/owner/documents`;
    const doc = (i: number) => ({
      id: `doc-${i}`, projectId: 'project1', projectName: '検証', title: `資料 ${i}`,
      format: 'html', viewerUrl: `${ADMIN_ORIGIN}/d/doc-${i}`, updatedAt: '2026-05-01T01:00:00.000Z',
      isUnread: true, isRead: false, isFavorite: false,
    });
    const docs = Array.from({ length: 110 }, (_, i) => doc(210 - i));
    const marked = docs[25];
    const anchor = docs[45];
    const next = docs[50];
    const release = Promise.withResolvers<void>();
    let refreshHeld = false;
    let rejected = 0;
    await page.route(`${endpoint}?view=console&*`, async route => {
      const start = Number(new URL(route.request().url()).searchParams.get('cursor') ?? 0);
      if (toggleDuringRefresh && rejected && !start && !refreshHeld) {
        refreshHeld = true;
        await release.promise;
      }
      if (start && rejected < conflicts) {
        // Remote inserts shift the visible rows. The original first page is still on screen.
        if (!rejected) docs.unshift(...Array.from({ length: 6 }, (_, i) => doc(216 - i)));
        rejected++;
        return route.fulfill({ status: 409, json: { error: '一覧が更新されました' } });
      }
      return route.fulfill({ json: {
        projects: [{ id: 'project1', name: '検証' }], documents: docs.slice(start, start + 50), trash: [],
        days: { '2026-05-01': docs.length }, total: docs.length, unread: docs.filter(d => d.isUnread).length,
        counts: { all: docs.length, unread: docs.filter(d => d.isUnread).length, favorite: 0, trash: 0 },
        nextCursor: start + 50 < docs.length ? String(start + 50) : null,
      } });
    });
    await page.route(`${endpoint}/${marked.id}/state`, route => {
      marked.isRead = true;
      marked.isUnread = false;
      return route.fulfill({ json: { document: marked } });
    });
    await page.route(`${endpoint}/${anchor.id}/state`, route => {
      anchor.isFavorite = true;
      return route.fulfill({ json: { document: anchor } });
    });

    await page.goto(ADMIN_ORIGIN);
    const items = page.locator('.row-wrap');
    await expect(items).toHaveCount(50);
    const read = documentRow(page, marked.id);
    await chooseInRowMenu(read, 'read-toggle');
    await expect(unreadMark(read)).toHaveCount(0);

    const control = documentRow(page, anchor.id).locator('[data-action=menu]');
    const top = await control.evaluate(el => {
      el.focus({ preventScroll: true });
      el.scrollIntoView({ block: 'center', behavior: 'instant' });
      return el.getBoundingClientRect().top;
    });
    if (toggleDuringRefresh) {
      try {
        await expect.poll(() => refreshHeld).toBe(true);
        await chooseInRowMenu(documentRow(page, anchor.id), 'favorite');
        await expect(items).toHaveCount(100);
        await expect(favoriteMark(documentRow(page, anchor.id))).toBeVisible();
      } finally {
        release.resolve();
      }
    }
    if (conflicts > 1) {
      const retry = page.getByRole('button', { name: '続きを再読み込み' });
      await expect(retry).toBeVisible();
      await expect(items).toHaveCount(50);
      await expect(control).toBeFocused();
      await retry.press('Enter');
      if (conflicts === 5) {
        await expect.poll(() => rejected).toBe(5);
        await expect(retry).toBeEnabled();
        await expect(retry).toBeFocused();
        await page.keyboard.press('Enter');
      }
    }
    await expect(items).toHaveCount(100);
    expect(rejected).toBe(conflicts);
    if (conflicts === 1) {
      await expect(control).toBeFocused();
      expect(Math.abs(await control.evaluate(el => el.getBoundingClientRect().top) - top)).toBeLessThanOrEqual(2);
    } else {
      await expect(documentRow(page, next.id).locator('a.row')).toBeFocused();
    }
    await expect(items.locator('.t')).toHaveText(docs.slice(0, 100).map(d => d.title));
    await expect(unreadMark(read)).toHaveCount(0);
  });
}
