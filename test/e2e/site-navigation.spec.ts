import { expect, type Page } from '@playwright/test';
import { test, desktop, mobile } from './fixtures.js';
import { ADMIN_ORIGIN, documentRow, leaveReader, readerFrame, searchField, writeDocument } from './helpers.js';

// The admin Worker tests cover script delivery. Here a host supplies just the public interface,
// independently of any particular site menu, routing configuration or shared cookie domain.
function installSite({ origin, compact }: { origin: string; compact: boolean }) {
  if (window !== window.top || location.origin !== origin || location.pathname !== '/') return;
  function connect() {
    const system = matchMedia('(prefers-color-scheme: dark)');
    const site = {
      version: 1,
      theme: 'auto',
      get resolvedTheme() { return this.theme === 'auto' ? (system.matches ? 'dark' : 'light') : this.theme; },
      setTheme(theme: string) {
        this.theme = theme;
        window.dispatchEvent(new Event('site-theme-change'));
      },
    };
    Object.assign(window, { siteShell: site });
    system.addEventListener('change', () => window.dispatchEvent(new Event('site-theme-change')));
    const root = document.documentElement;
    root.toggleAttribute('data-site-navigation', true);
    root.toggleAttribute('data-site-compact', compact);
    if (!compact) root.style.setProperty('--site-rail-width', '60px');
    window.dispatchEvent(new Event('site-navigation-ready'));
  }
  if (document.readyState === 'loading') document.addEventListener('readystatechange', connect, { once: true });
  else connect();
}

async function connectSite(page: Page, compact: boolean) {
  await page.addInitScript(installSite, { origin: ADMIN_ORIGIN, compact });
}

test('the shared preference wins over viewer links, follows automatic changes and preserves live documents', async ({ newOwnerContext, isMobile }) => {
  const project = `サイト配色-${Date.now()}`;
  const publish = (title: string) => writeDocument('publish_html', {
    project, title,
    html: `<style>html{background:#faf9f5} @media(prefers-color-scheme:dark){html{background:#141413}}
      body{height:3000px}</style><label>メモ<input></label><p>${title}</p>`,
  });
  const next = await publish('次の資料');
  const first = await publish('作業中の資料');
  const context = await newOwnerContext({ ...(isMobile ? mobile : desktop), colorScheme: 'dark' });
  const page = await context.newPage();
  await connectSite(page, isMobile);
  await page.goto(`${ADMIN_ORIGIN}/?theme=light`);
  const root = page.locator('html');
  const automatic = page.locator('#theme-auto');
  await expect(page).toHaveURL(`${ADMIN_ORIGIN}/`);
  await expect(root).toHaveCSS('background-color', 'rgb(17, 17, 17)');
  await expect(root).toHaveCSS('padding-left', isMobile ? '0px' : '60px');
  await expect(automatic).toHaveAttribute('aria-checked', 'true');
  await documentRow(page, first.document_id).locator('a.row').click();
  const frame = readerFrame(page);
  await expect(frame.locator('html')).toHaveCSS('background-color', 'rgb(20, 20, 19)');
  await frame.getByLabel('メモ').fill('編集中');
  await frame.locator('html').evaluate(() => window.scrollTo(0, 530));
  const position = () => frame.locator('html').evaluate(() => window.scrollY);
  await expect.poll(position).toBe(530);
  const ahead = page.locator(`#stage iframe[src="/d/${next.document_id}?embed=1&theme=dark"]`);
  await expect(ahead).toBeAttached();
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(root).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expect(ahead).toHaveCount(0);
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', isMobile ? '#141413' : 'rgb(255, 255, 255)');
  await expect(frame.getByLabel('メモ')).toHaveValue('編集中');
  expect(await position()).toBe(530);
  await expect(frame.locator('html')).toHaveCSS('background-color', 'rgb(20, 20, 19)');

  await leaveReader(page);
  const input = await searchField(page);
  await input.fill(project);
  await page.locator('#brand').click();
  await expect(page.locator('#theme-note')).toBeVisible();
  await page.locator('#theme-toggle').click();
  await expect(automatic).toHaveAttribute('aria-checked', 'false');
  await expect(root).toHaveCSS('background-color', 'rgb(17, 17, 17)');
  await automatic.click();
  await expect(root).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await page.keyboard.press('Escape');
  await expect(input).toHaveValue(project);
  await documentRow(page, next.document_id).locator('a.row').click();
  await expect(frame.locator('p')).toHaveText(next.title);
  await expect(frame.locator('html')).toHaveCSS('background-color', 'rgb(250, 249, 245)');
  await leaveReader(page);
  await documentRow(page, first.document_id).locator('a.row').click();
  await expect(frame.getByLabel('メモ')).toHaveValue('編集中');
  expect(await position()).toBe(530);
});

test('a late site connection updates the open settings menu and preserves the work already in progress', async ({ newOwnerContext, isMobile }) => {
  const title = `遅れて接続-${Date.now()}`;
  const doc = await writeDocument('publish_html', {
    project: 'サイト配色', title, html: '<label>入力欄<input></label>',
  });
  const context = await newOwnerContext({ ...(isMobile ? mobile : desktop), colorScheme: 'dark' });
  const page = await context.newPage();
  await page.goto(`${ADMIN_ORIGIN}/?theme=light`);
  const input = await searchField(page);
  await input.fill(title);
  await documentRow(page, doc.document_id).locator('a.row').click();
  await readerFrame(page).getByLabel('入力欄').fill('途中の内容');
  if (isMobile) await leaveReader(page);
  await page.locator('#brand').click();
  const automatic = page.locator('#theme-auto');
  await expect(automatic).toBeHidden();
  await expect(page.locator('html')).toHaveAttribute('data-library-theme', 'light');
  await page.evaluate(installSite, { origin: ADMIN_ORIGIN, compact: isMobile });
  await expect(page.locator('#app-menu')).toBeInViewport({ ratio: 1 });
  await expect(automatic).toBeVisible();
  await expect(automatic).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('html')).toHaveAttribute('data-library-theme', 'dark');
  const chrome = page.locator('meta[name="theme-color"]');
  await expect(chrome).toHaveCount(1);
  await expect(chrome).toHaveAttribute('content', 'rgb(17, 17, 17)');
  await page.locator('#theme-toggle').click();
  await expect(automatic).toHaveAttribute('aria-checked', 'false');
  await expect(page.locator('html')).toHaveAttribute('data-library-theme', 'light');
  await expect(chrome).toHaveAttribute('content', 'rgb(255, 255, 255)');
  await page.keyboard.press('Escape');
  await expect(input).toHaveValue(title);
  if (isMobile) await documentRow(page, doc.document_id).locator('a.row').click();
  await expect(readerFrame(page).getByLabel('入力欄')).toHaveValue('途中の内容');
});

test('the compact site button leaves room for local controls and ignores a second tap on back', async ({ newOwnerContext }) => {
  const doc = await writeDocument('publish_html', {
    project: 'サイト移動', title: `切り替え-${Date.now()}`, html: '<p>本文</p>',
  });
  const page = await (await newOwnerContext(mobile)).newPage();
  await page.goto(ADMIN_ORIGIN);
  await expect(page.locator('[data-site-switch]')).toBeHidden();
  await expect(page.locator('#theme-auto')).toHaveAttribute('hidden', '');
  await connectSite(page, true);
  await page.reload();
  const button = page.getByRole('button', { name: 'サイトを切り替える' });
  await expect(button).toHaveAttribute('aria-controls', 'site-menu');
  await expect(button).toHaveAttribute('aria-haspopup', 'dialog');
  await expect(button).toBeInViewport({ ratio: 1 });
  const before = await page.locator('#brand').boundingBox();
  await page.locator('html').evaluate(root => root.toggleAttribute('data-site-menu-open', true));
  await expect(page.locator('#scroll')).toHaveCSS('overflow-y', 'hidden');
  expect(await page.locator('#brand').boundingBox()).toEqual(before);
  // The host manages the site's Tab key and history independently of the console's dialogs.
  const menu = await page.evaluate(() => {
    const dialog = document.createElement('dialog');
    dialog.id = 'site-menu';
    const item = document.createElement('button');
    dialog.appendChild(item);
    document.body.appendChild(dialog);
    dialog.showModal();
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    item.dispatchEvent(tab);
    window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    const result = { open: dialog.open, tabHandled: tab.defaultPrevented };
    dialog.close();
    dialog.remove();
    return result;
  });
  expect(menu).toEqual({ open: true, tabHandled: false });
  await page.locator('html').evaluate(root => root.toggleAttribute('data-site-menu-open', false));
  await expect(page.locator('#scroll')).toHaveCSS('overflow-y', 'auto');
  await page.locator('#upload-open').click({ trial: true });
  await documentRow(page, doc.document_id).locator('a.row').click();
  await expect(readerFrame(page).locator('p')).toHaveText('本文');
  const prevented = await page.evaluate(() => {
    const tap = () => new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1, clientX: 34, clientY: 30 });
    document.querySelector('#reader-back')!.dispatchEvent(tap());
    const second = tap();
    document.querySelector('[data-site-switch]')!.dispatchEvent(second);
    return second.defaultPrevented;
  });
  expect(prevented).toBe(true);
  await expect(page.locator('body')).not.toHaveClass(/reading/);
  await expect(page.locator('#reader-bar')).toBeHidden();
  await page.waitForTimeout(450);
  await searchField(page);
  await button.click({ trial: true });
  await page.locator('#q').click({ trial: true });
  await page.locator('#brand').click();
  await expect(page.locator('#theme-auto')).toBeVisible();
});
