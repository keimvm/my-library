import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, type Locator } from '@playwright/test';
import { test, desktop, mobile } from './fixtures.js';
import {
  ADMIN_ORIGIN, VIEWER_ORIGIN, leaveReader, pressMenuItem, readerFrame, writeDocument,
} from './helpers.js';

function background(locator: Locator) {
  return locator.evaluate((el) => getComputedStyle(el).backgroundColor);
}

test.describe('Console and viewer appearance', () => {
  test('the first control in an unstyled document stays clear of the home button', async ({ ownerPage: page }) => {
    const doc = await writeDocument('publish_html', {
      project: '閲覧操作',
      title: `本文の先頭-${Date.now()}`,
      html: `<button onclick="this.textContent='完了'">開始</button>`,
    });
    await page.goto(doc.url);
    const frame = page.frameLocator('#document-sandbox');
    const start = frame.getByRole('button', { name: '開始' });
    // Wait for the sandbox's first layout or Chrome can deliver the click to the iframe itself.
    await expect(start).toBeInViewport({ ratio: 1 });
    await start.click();
    await expect(frame.getByRole('button', { name: '完了' })).toBeVisible();
  });

  test('a zoomed figure can be closed without activating the floating viewer controls', async ({ ownerPage: page, isMobile }) => {
    const doc = await writeDocument('publish_html', {
      project: '閲覧操作',
      title: `図の拡大-${Date.now()}`,
      html: `<figure data-zoom>
        <svg viewBox="0 0 200 80" aria-label="棒グラフ"><rect width="180" height="40"/></svg>
      </figure>`,
    });
    await page.goto(doc.url);
    const frame = page.frameLocator('#document-sandbox');
    const zoom = frame.getByRole('button', { name: /画面いっぱいに表示/ });
    await expect(zoom).toBeInViewport({ ratio: 1 });
    if (!isMobile) {
      // Chrome can paint the cross-process frame before it starts receiving pointer events.
      await expect.poll(async () => {
        await zoom.hover();
        return zoom.evaluate((button) => button.matches(':hover'));
      }).toBe(true);
    }
    await zoom.click();
    const dialog = frame.getByRole('dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: /閉じる/ }).click();
    await expect(dialog).toHaveCount(0);
    await expect(frame.getByRole('figure')).toBeInViewport();
  });

  test('console and viewer load the current My Library icons without CSP errors', async ({ newOwnerContext }) => {
    const unique = Date.now().toString(36);
    const doc = await writeDocument('publish_html', {
      project: `アイコン検証-${unique}`,
      title: `アイコン検証-${unique}`,
      html: '<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>アイコン検証</title></head><body><p>本文</p></body></html>',
    });

    const context = await newOwnerContext();

    // The icon links change when the file contents change, and both origins serve those bytes.
    const iconExpectations = [
      { path: '/icons/favicon-32.png', type: 'image/png', rel: 'icon' },
      { path: '/favicon.ico', type: 'image/x-icon', rel: 'icon' },
      { path: '/icons/apple-touch-icon.png', type: 'image/png', rel: 'apple-touch-icon' },
    ].map((icon) => {
      const bytes = readFileSync(new URL(`../../web${icon.path}`, import.meta.url));
      const version = createHash('sha256').update(bytes).digest('hex').slice(0, 12);
      return { ...icon, href: `${icon.path}?v=${version}`, bytes };
    });
    for (const { href, type, bytes } of iconExpectations) {
      const [viewerRes, viewerHead, adminRes] = await Promise.all([
        context.request.get(`${VIEWER_ORIGIN}${href}`),
        context.request.head(`${VIEWER_ORIGIN}${href}`),
        context.request.get(`${ADMIN_ORIGIN}${href}`),
      ]);
      expect(viewerRes.status()).toBe(200);
      expect(viewerHead.status()).toBe(200);
      expect(adminRes.status()).toBe(200);
      expect(viewerRes.headers()['content-type']).toBe(type);
      expect(await viewerRes.body()).toEqual(bytes);
      expect(await adminRes.body()).toEqual(bytes);
    }

    const page = await context.newPage();
    const expectIconLinks = async () => {
      for (const { href, rel } of iconExpectations) {
        await expect(page.locator(`link[rel="${rel}"][href="${href}"]`)).toHaveCount(1);
      }
    };
    await page.goto(ADMIN_ORIGIN);
    await expectIconLinks();

    const cspViolations: string[] = [];
    await page.addInitScript(() => {
      document.addEventListener('securitypolicyviolation', (event) => {
        (window as unknown as { __cspViolations?: string[] }).__cspViolations ??= [];
        (window as unknown as { __cspViolations: string[] }).__cspViolations.push(
          `${event.violatedDirective}:${event.blockedURI}`,
        );
      });
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error' && /Content Security Policy|favicon/i.test(msg.text())) {
        cspViolations.push(msg.text());
      }
    });

    const iconRequests: Array<{ url: string; status: number }> = [];
    page.on('response', (res) => {
      if (res.url().startsWith(VIEWER_ORIGIN) && /\/(favicon\.ico|icons\/)/.test(res.url())) {
        iconRequests.push({ url: res.url(), status: res.status() });
      }
    });

    await page.goto(doc.url, { waitUntil: 'networkidle' });
    await expectIconLinks();
    const favicon = page.locator(`link[rel="icon"][href="${iconExpectations[0].href}"]`);
    await expect(favicon).toHaveAttribute('type', 'image/png');
    await expect(page.locator(`link[rel="icon"][href="${iconExpectations[1].href}"]`)).toHaveAttribute('sizes', 'any');

    // Explicitly verify the viewer shell's CSP allows loading the favicon as an image.
    const iconLoaded = await favicon.evaluate(
      (link: HTMLLinkElement) => new Promise<boolean>((resolve) => {
        const img = new Image();
        img.onload = () => resolve(img.naturalWidth === 32 && img.naturalHeight === 32);
        img.onerror = () => resolve(false);
        img.src = link.href;
      }),
    );
    expect(iconLoaded).toBe(true);
    for (const req of iconRequests) {
      expect(req.status).toBe(200);
    }
    const domViolations = await page.evaluate(
      () => (window as unknown as { __cspViolations?: string[] }).__cspViolations ?? [],
    );
    expect([...cspViolations, ...domViolations]).toEqual([]);

    // Viewer 404 page keeps the same icon links too.
    const notFoundRes = await page.goto(`${VIEWER_ORIGIN}/d/doesnotexist999`);
    expect(notFoundRes?.status()).toBe(404);
    await expectIconLinks();
    expect(await background(page.locator('body'))).toBe('rgb(234, 234, 232)');
    await page.goto(`${VIEWER_ORIGIN}/d/doesnotexist999?theme=dark`);
    expect(await background(page.locator('body'))).toBe('rgb(35, 35, 34)');
    await expect(page.getByRole('link', { name: 'My Library 資料一覧へ戻る' })).toBeInViewport();
  });

  test('applies the selected dark mode to the console, viewer shell, and dark-aware mobile tables', async ({ newOwnerContext }) => {
    const unique = Date.now().toString(36);
    const longCell = 'ダークモードを選んだときに暗い配色へ切り替わることを確認するための長い説明文のセルです。';
    const table = `<table><thead><tr><th>項目</th><th>説明</th><th>補足</th></tr></thead><tbody>
      <tr><td style="white-space:nowrap">一行目の項目</td><td style="white-space:nowrap">${longCell}</td><td style="white-space:nowrap">${longCell}</td></tr>
      <tr><td style="white-space:nowrap">二行目の項目</td><td style="white-space:nowrap">${longCell}</td><td style="white-space:nowrap">${longCell}</td></tr>
    </tbody></table>`;
    // A page with its own dark palette (like the OIDC federation brief) and a light-only page.
    const darkAware = await writeDocument('publish_html', {
      project: `ダークモード-${unique}`,
      title: `ダーク対応資料-${unique}`,
      html: `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>ダーク対応資料</title>
<style>:root{--bg:#faf9f5;--ink:#141413}@media (prefers-color-scheme:dark){:root{--bg:#141413;--ink:#faf9f5}}
html{background:var(--bg);color-scheme:light dark}body{margin:0;padding:80px 16px;background:var(--bg);color:var(--ink)}</style>
</head><body><h1>ダーク対応資料</h1>${table}</body></html>`,
    });
    const lightOnly = await writeDocument('publish_html', {
      project: `ダークモード-${unique}`,
      title: `明るい資料-${unique}`,
      html: `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>明るい資料</title>
<style>html{background:#f1fafc;color-scheme:light}body{margin:0;padding:80px 16px;color:#0d1b24}</style>
</head><body><h1>明るい資料</h1>${table}</body></html>`,
    });

    const context = await newOwnerContext({
      ...mobile, colorScheme: 'light',
    });
    const page = await context.newPage();

    // Console: the dark site theme paints the page and the browser chrome.
    await page.goto(`${ADMIN_ORIGIN}/?theme=dark`);
    await expect(page.locator('.row-wrap').filter({ hasText: darkAware.title })).toBeVisible();
    expect(await background(page.locator('html'))).toBe('rgb(17, 17, 17)');
    expect(await background(page.locator('#mybriefs-pull-to-refresh'))).toBe('rgb(17, 17, 17)');
    // The page's own colors come first; the script then keeps the browser chrome in step with what is on screen.
    expect(await (await context.request.get(`${ADMIN_ORIGIN}/?theme=dark`)).text())
      .toContain('<meta name="theme-color" content="#111111"');
    const chrome = () => page.locator('meta[name="theme-color"]').evaluateAll((metas) => metas
      .filter((meta) => matchMedia(meta.getAttribute('media') ?? '').matches).map((meta) => meta.getAttribute('content')));
    await expect.poll(chrome).toEqual(['rgb(17, 17, 17)']);

    // Viewer: the shell turns dark and the document's own dark palette applies inside the frame.
    await page.goto(`${darkAware.url}?theme=dark`);
    expect(await background(page.locator('body'))).toBe('rgb(20, 20, 19)');
    await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#141413');
    const darkFrame = page.frameLocator('#document-sandbox');
    expect(await background(darkFrame.locator('body'))).toBe('rgb(20, 20, 19)');
    // Folded cards use the dark panel so the page's light text stays readable.
    const darkCard = darkFrame.locator('table[data-mb-view="card"] > tbody > tr').first();
    await expect(darkCard).toBeVisible();
    expect(await background(darkCard)).toBe('rgb(21, 29, 35)');

    // A light-only document stays light, and so do its folded cards.
    await page.goto(lightOnly.url);
    const lightFrame = page.frameLocator('#document-sandbox');
    const lightCard = lightFrame.locator('table[data-mb-view="card"] > tbody > tr').first();
    await expect(lightCard).toBeVisible();
    expect(await background(lightCard)).toBe('rgb(255, 255, 255)');
    expect(await lightFrame.locator('body').evaluate((el) => getComputedStyle(el).color)).toBe('rgb(13, 27, 36)');
  });

  test('switches between light and dark and carries the mode between console and viewer', async ({ newOwnerContext, isMobile }) => {
    const unique = Date.now().toString(36);
    const doc = await writeDocument('publish_html', {
      project: `表示切替-${unique}`,
      title: `表示切替資料-${unique} (prefers-color-scheme: dark)`,
      html: `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>表示切替資料</title>
<style>:root{--bg:#faf9f5}@media (prefers-color-scheme:dark){:root{--bg:#141413}}
html{background:var(--bg);color-scheme:light dark}</style></head>
<body><p>本文では <code>@media (prefers-color-scheme: dark)</code> の書き方を説明します。</p></body></html>`,
    });

    // With no saved setting, the console defaults to light even on a dark device.
    const context = await newOwnerContext({ ...(isMobile ? mobile : desktop), colorScheme: 'dark' });
    let page = await context.newPage();
    let toggle = page.locator('#theme-toggle');

    await page.goto(ADMIN_ORIGIN);
    const row = page.locator('.row-wrap').filter({ hasText: doc.title });
    await expect(row).toBeVisible();
    await page.locator('#brand').click();
    await expect(toggle).toHaveText('ダーク表示にする');
    expect(await background(page.locator('html'))).toBe('rgb(255, 255, 255)');
    await page.emulateMedia({ colorScheme: 'light' });
    await pressMenuItem(toggle);
    await expect(toggle).toHaveText('ライト表示にする');
    expect(await background(page.locator('html'))).toBe('rgb(17, 17, 17)');

    // Beside the list the document follows the mode as well.
    await row.locator('a.row').click();
    expect(await background(readerFrame(page).locator('html'))).toBe('rgb(20, 20, 19)');
    if (isMobile) await leaveReader(page);

    // Opening it on its own carries the mode to the viewer origin, which keeps it and cleans the URL.
    await row.locator('[data-action="menu"]').press('Enter');
    const [tab] = await Promise.all([context.waitForEvent('page'), pressMenuItem(page.locator('#menu-open-tab'))]);
    await page.close();
    page = tab;
    toggle = page.locator('#theme-toggle');
    await page.waitForURL(doc.url);
    await expect(toggle).toHaveAttribute('aria-label', /表示: ダーク/);
    expect(await background(page.locator('body'))).toBe('rgb(20, 20, 19)');
    const frame = page.frameLocator('#document-sandbox');
    expect(await background(frame.locator('html'))).toBe('rgb(20, 20, 19)');
    // Titles and prose that mention the media query are shown as written.
    await expect(page).toHaveTitle(`${doc.title}｜My Library`);
    await expect(frame.locator('code')).toHaveText('@media (prefers-color-scheme: dark)');
    await page.reload();
    expect(await background(page.locator('body'))).toBe('rgb(20, 20, 19)');

    // Back to light from the viewer on a dark device; the console follows when returning home.
    await page.emulateMedia({ colorScheme: 'dark' });
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-label', /表示: ライト/);
    expect(await background(page.locator('body'))).toBe('rgb(250, 249, 245)');
    await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute('content', '#faf9f5');
    expect(await background(frame.locator('html'))).toBe('rgb(250, 249, 245)');
    await page.locator('.home-btn').click();
    await page.waitForURL(`${ADMIN_ORIGIN}/`);
    await expect(toggle).toHaveText('ダーク表示にする');
    expect(await background(page.locator('html'))).toBe('rgb(255, 255, 255)');
  });
});
