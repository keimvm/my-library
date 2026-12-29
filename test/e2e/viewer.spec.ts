import { expect } from '@playwright/test';
import { test } from './fixtures.js';
import { ADMIN_ORIGIN, VIEWER_ORIGIN, documentRow, readerFrame, unreadMark, writeDocument } from './helpers.js';

test.describe('Viewer navigation, reading and home screen', () => {
  test('article table-of-contents links jump to target sections in interactive documents', async ({ ownerPage: page }) => {
    const unique = Date.now().toString(36);
    const html = `<!doctype html>
<html lang="ja" data-brief="light">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>目次遷移テスト-${unique}</title>
<style>
  body { margin: 0; font-family: sans-serif; }
  .wrap { max-width: 800px; margin: 0 auto; padding: 80px 20px 20px; }
  .toc a { display: inline-block; padding: 6px 0; }
  section { padding: 48px 0; min-height: 1400px; }
</style>
<script>document.documentElement.dataset.ready = '1';</script>
</head>
<body>
<div class="wrap">
  <nav class="toc" aria-label="目次">
    <h2>目次</h2>
    <ol>
      <li><a href="#s1"><span class="num">01</span>第1節</a></li>
      <li><a href="#s2"><span class="num">02</span>第2節</a></li>
      <li><a href="#まとめ"><span class="num">03</span>まとめ</a></li>
    </ol>
  </nav>
  <section id="s1"><h2>第1節</h2><p>本文1</p></section>
  <section id="s2"><h2>第2節</h2><p>本文2</p><a id="back-to-top" href="#">先頭へ</a></section>
  <section id="まとめ"><h2>まとめ</h2><p>本文3</p></section>
</div>
</body>
</html>`;

    const doc = await writeDocument('publish_html', {
      project: `目次検証-${unique}`,
      title: `目次遷移テスト-${unique}`,
      html,
    });

    await page.goto(doc.url);

    const frame = page.frameLocator('#document-sandbox');
    const expectSectionInView = async (id: string) => {
      await expect.poll(async () => frame.locator(`[id="${id}"]`).evaluate((el) => (
        window.scrollY > 500 && Math.abs(el.getBoundingClientRect().top) <= 4
      ))).toBe(true);
    };

    // Ordinary documents start interactive (sandbox="allow-scripts"); the disabled mode is covered above.
    await expect(page.locator('#document-sandbox')).toHaveAttribute('sandbox', 'allow-scripts');
    const secondSection = frame.locator('.toc a[href="#s2"]');
    await expect(secondSection).toBeInViewport({ ratio: 1 });
    await secondSection.click();
    await expectSectionInView('s2');

    // Return to top via empty fragment `#`, then jump to a Japanese ID anchor
    await frame.locator('#back-to-top').click();
    await expect.poll(() => frame.locator('body').evaluate(() => window.scrollY)).toBeLessThanOrEqual(4);
    await frame.locator('.toc a[href="#まとめ"]').click();
    await expectSectionInView('まとめ');
    expect(page.url()).toBe(doc.url);
    await expect(page.getByRole('button', { name: 'この資料を信頼して操作を有効にする' })).toHaveCount(0);
  });

  test('top controls float over an interactive full-screen article and reading requires a same-origin post', async ({ ownerPage: page, context }) => {
    const unique = Date.now().toString(36);
    const title = `既読ボタン検証-${unique}`;
    const doc = await writeDocument('publish_html', {
      project: `既読検証-${unique}`,
      title,
      html: `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>${title}</title></head>`
        + `<body><input type="checkbox" aria-label="本文の操作" style="position:fixed;top:18px;left:50%;width:24px;height:24px;margin:0;transform:translateX(-50%)">`
        + `<h1>${title}</h1><div style="height:2400px">長い本文</div><p id="last">最後の段落</p></body></html>`,
    });
    const documentId = doc.document_id;
    const readUrl = doc.url.replace(/\/d\/([^/]+)$/, '/d/$1/read');

    await page.goto(doc.url);

    // A document without scripts gets no "enable scripts" control.
    await expect(page.getByRole('button', { name: 'この資料を信頼して操作を有効にする' })).toHaveCount(0);

    const home = page.getByRole('link', { name: 'My Library 資料一覧へ戻る' });
    const readButton = page.getByRole('button', { name: '既読にして戻る' });
    await expect(home).toHaveAttribute('href', `${ADMIN_ORIGIN}/#from=${documentId}`);
    await expect(readButton).toBeInViewport();
    const viewport = page.viewportSize()!;
    const homeBox = await home.boundingBox();
    const readBox = await readButton.boundingBox();
    expect(await page.locator('#document-sandbox').boundingBox()).toEqual({ x: 0, y: 0, ...viewport });
    expect(homeBox!.y).toBeLessThanOrEqual(16);
    expect(homeBox!.x).toBeLessThanOrEqual(16);
    expect(Math.abs(readBox!.y + readBox!.height / 2 - (homeBox!.y + homeBox!.height / 2))).toBeLessThanOrEqual(1);
    expect(Math.abs(viewport.width - (readBox!.x + readBox!.width) - homeBox!.x)).toBeLessThanOrEqual(1);
    expect(readBox!.x).toBeGreaterThan(viewport.width / 2);

    const checkboxBetweenControls = page.frameLocator('#document-sandbox').getByRole('checkbox', { name: '本文の操作' });
    await expect(checkboxBetweenControls).toBeInViewport({ ratio: 1 });
    await checkboxBetweenControls.click();
    await expect(checkboxBetweenControls).toBeChecked();

    // Cross-site and origin-less posts cannot change read state.
    const foreign = await context.request.post(readUrl, {
      form: { updated_at: new Date().toISOString() },
      headers: { origin: 'http://attacker.localhost:9999' },
    });
    expect(foreign.status()).toBe(403);
    const originless = await context.request.post(readUrl, { form: { updated_at: new Date().toISOString() } });
    expect(originless.status()).toBe(403);

    await readButton.click();
    await page.waitForURL(`${ADMIN_ORIGIN}/`);
    await expect(documentRow(page, documentId)).toBeVisible();
    await expect(unreadMark(documentRow(page, documentId))).toHaveCount(0);

    await page.goto(doc.url);
    const done = page.getByRole('link', { name: '既読・資料一覧へ戻る' });
    await expect(done).toHaveText('', { useInnerText: true });
    await expect(done).toHaveAttribute('href', `${ADMIN_ORIGIN}/#from=${documentId}`);
    await expect(done.getByRole('img', { name: '既読済み' })).toBeVisible();
  });

  test('five round icon controls fit at 320px and return the read document ID', async ({ ownerPage: page }) => {
    await page.setViewportSize({ width: 320, height: 568 });
    const doc = await writeDocument('publish_html', {
      project: '閲覧操作',
      title: `狭幅の操作確認-${Date.now()}`,
      html: '<p>操作の確認</p><script>function load() { return fetch("/data"); }</script>',
    });
    await page.goto(`${doc.url}?theme=dark`);
    const home = page.getByRole('link', { name: 'My Library 資料一覧へ戻る' });
    const read = page.getByRole('button', { name: '既読にして戻る' });
    const controls = [
      home,
      page.getByRole('button', { name: /表示: ダーク/ }),
      page.getByRole('button', { name: 'この資料を信頼して操作を有効にする' }),
      page.getByRole('button', { name: 'この資料についてAIに質問する' }),
      read,
    ];
    let right = 0;
    for (const control of controls) {
      await expect(control).toBeInViewport({ ratio: 1 });
      await expect(control).toHaveText('', { useInnerText: true });
      await expect(control.locator('svg')).toBeVisible();
      await expect(control).toHaveCSS('border-radius', '50%');
      expect(await control.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      const box = await control.boundingBox();
      expect(box!.width).toBeGreaterThanOrEqual(44);
      expect(box!.height).toBe(box!.width);
      expect(box!.x).toBeGreaterThan(right);
      right = box!.x + box!.width;
    }

    await Promise.all([
      page.waitForURL(`${ADMIN_ORIGIN}/?theme=dark#read=${doc.document_id}`, { waitUntil: 'commit' }),
      read.click(),
    ]);
  });

  test('home screen app opens documents on the console origin with the same isolation', async ({ newOwnerContext }) => {
    const unique = Date.now().toString(36);
    const title = `ホーム画面起動-${unique}`;
    const doc = await writeDocument('publish_html', {
      project: `ホーム画面-${unique}`,
      title,
      html: `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>${title}</title></head>`
        + `<body><h1>${title}</h1><p id="out">running</p><script>`
        + `let cookie = ''; try { cookie = document.cookie; } catch (e) {}`
        + `document.getElementById('out').textContent = window.origin === 'null' && !cookie ? 'isolated' : 'leaked';`
        + `</script></body></html>`,
    });
    const documentId = doc.document_id;
    const shellUrl = `${ADMIN_ORIGIN}/d/${documentId}`;

    const context = await newOwnerContext();
    // iOS Safari reports a home screen launch through navigator.standalone.
    await context.addInitScript(() => Object.defineProperty(Navigator.prototype, 'standalone', { get: () => true }));
    const page = await context.newPage();
    await page.goto(ADMIN_ORIGIN);
    const row = page.locator('.row-wrap').filter({ hasText: title });
    await expect(row.locator('a.row')).toHaveAttribute('href', `/d/${documentId}`);

    await row.locator('a.row').click();
    await expect(readerFrame(page).locator('#out')).toHaveText('isolated');
    await expect(page).toHaveURL(`${ADMIN_ORIGIN}/`);

    // On its own page the document stays on this origin too. theme-toggle.js removes the carried ?theme= from the address.
    const response = await page.goto(`${shellUrl}?theme=light`);
    await page.waitForURL(shellUrl);
    const csp = response!.headers()['content-security-policy'];
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    const sandbox = page.locator('#document-sandbox');
    await expect(sandbox).toHaveAttribute('sandbox', 'allow-scripts');
    // The document runs in an opaque origin: no access to the console's cookies or storage.
    await expect(page.frameLocator('#document-sandbox').locator('#out')).toHaveText('isolated');

    // The read form only accepts same-origin posts on the console origin, too.
    const foreign = await context.request.post(`${shellUrl}/read`, {
      form: { updated_at: new Date().toISOString() },
      headers: { origin: VIEWER_ORIGIN },
    });
    expect(foreign.status()).toBe(403);

    await page.getByRole('button', { name: '既読にして戻る' }).click();
    await page.waitForURL(`${ADMIN_ORIGIN}/`);
    await expect(documentRow(page, documentId)).toBeVisible();
    await expect(unreadMark(documentRow(page, documentId))).toHaveCount(0);
  });

  test('viewer renders documents whose title contains legacy sentinel text and admin console enforces strict script-src', async ({ ownerPage: page }) => {
    const unique = Date.now().toString(36);
    const title = `__MY_LIBRARY_SRCDOC__-${unique}`;
    const doc = await writeDocument('publish_html', {
      project: `センチネル検証-${unique}`,
      title,
      html: `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>${title}</title></head>`
        + `<body><h1 id="real-body">本文正常表示</h1></body></html>`,
    });

    const cspErrors: string[] = [];
    page.on('console', (msg) => {
      if (msg.type() === 'error' && /content security policy/i.test(msg.text())) {
        cspErrors.push(msg.text());
      }
    });

    const adminRes = await page.goto(`${ADMIN_ORIGIN}/`);
    expect(adminRes?.headers()['content-security-policy']).toContain("script-src 'self'");
    expect(adminRes?.headers()['content-security-policy']).not.toContain("script-src 'self' 'unsafe-inline'");
    await expect(documentRow(page, doc.document_id)).toBeVisible();
    expect(cspErrors).toEqual([]);

    await page.goto(doc.url);
    await expect(page.frameLocator('#document-sandbox').locator('#real-body')).toHaveText('本文正常表示');
  });
});
