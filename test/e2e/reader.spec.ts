import { expect, type Locator, type Page } from '@playwright/test';
import { samplePdf } from '../pdf.js';
import { desktop, mobile, test } from './fixtures.js';
import {
  ADMIN_ORIGIN, searchField, VIEWER_ORIGIN, chooseInRowMenu, chooseScope, documentRow, favoriteMark, leaveReader, openTrash,
  pressMenuItem, readerFrame, sampleDocumentHtml, unreadMark, writeDocument,
} from './helpers.js';
import {
  addPdf, afterDoublePressGuard, chooseInBarMenu, gate, inputDocument, linkedDocument, newerButton, onScreen, openRow, openTitle,
  ownerHeaders, patchState, pdfUrl, publishProject,
  readButton, returnToPage, savePdf, setVisible, stepBack, stubPdf, toast, trashElsewhere,
} from './reader-helpers.js';

/** The other tests share the library. This one sees a single document in it. */
const onlyThisDocument = (page: Page, id: string) => page.route(`${ADMIN_ORIGIN}/api/owner/documents?*`, async (route) => {
  const response = await route.fetch();
  const data = await response.json();
  const documents = data.documents.filter((doc: { id: string }) => doc.id === id);
  await route.fulfill({ response, json: { ...data, documents, nextCursor: null, total: documents.length, unread: documents.length } });
});

test.describe('Reading beside the list', () => {
  test('document information shows the full summary and every tag without changing the selection', async ({ ownerPage: page, isMobile }) => {
    const project = `資料の情報-${crypto.randomUUID().slice(0, 8)}`;
    const title = 'プロジェクトの記録';
    const summary = `初回の検討事項\n${'読み返したいこと。'.repeat(100)}\n<b>末尾の記録</b>`;
    const tags = ['<b>分類</b>', 'a'.repeat(50), ...Array.from({ length: 18 }, (_, i) => `分類${i + 1}`)];
    const response = await page.request.post(`${ADMIN_ORIGIN}/api/owner/documents`, {
      headers: ownerHeaders, data: { project, title, html: sampleDocumentHtml(title, '記録の本文'), summary, tags },
    });
    expect(response.status(), await response.text()).toBe(201);
    const { document: doc } = await response.json();
    const pdf = await addPdf(page, '別の資料', project);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, pdf.id);
    await expect(openTitle(page)).toHaveText(pdf.title);
    if (isMobile) await leaveReader(page);
    const row = documentRow(page, doc.id);
    const trigger = row.locator('.row-more');
    await trigger.focus();
    await chooseInRowMenu(row, 'info');
    const info = page.getByRole('dialog', { name: '資料の情報' });
    await expect(info).toBeVisible();
    await expect(info.getByRole('heading', { name: title })).toBeVisible();
    await expect(info).toContainText(project);
    expect(await info.locator('#info-summary').textContent()).toBe(summary);
    await expect(info.getByRole('listitem')).toHaveText(tags.map((tag) => `#${tag}`));
    await expect(info.locator('b')).toHaveCount(0);
    await info.getByRole('listitem').last().scrollIntoViewIfNeeded();
    await expect(info.getByRole('listitem').last()).toBeInViewport({ ratio: 1 });
    await expect(info.getByRole('button', { name: '閉じる' })).toBeInViewport({ ratio: 1 });
    expect(await info.locator('#info-body').evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await page.keyboard.press('Escape');
    await expect(info).toBeHidden();
    await expect(trigger).toBeFocused();
    await expect(documentRow(page, pdf.id)).toHaveClass(/now/);
    await expect(unreadMark(row)).toHaveCount(1);
    await openRow(page, pdf.id);
    await chooseInBarMenu(page, 'info');
    await expect(info.getByRole('heading', { name: pdf.title })).toBeVisible();
    await expect(info.getByText('概要はありません')).toBeVisible();
    await expect(info.getByText('タグはありません')).toBeVisible();
    await expect(info.getByRole('listitem')).toHaveCount(0);
    await info.getByRole('button', { name: '閉じる' }).click();
    await expect(info).toBeHidden();
    await expect(openTitle(page)).toHaveText(pdf.title);
  });

  test('the card menu can be reached by keyboard without covering the date', async ({ ownerPage: page, isMobile }) => {
    const { docs: [{ document_id: id }] } = await publishProject('行の操作', ['一行には収まらない長さの題名で、日付のすぐ下まで文字が届く資料']);
    await page.goto(ADMIN_ORIGIN);
    if (!isMobile) await openRow(page, id);
    const row = documentRow(page, id);
    const button = row.locator('.row-more');
    const focusButton = async () => {
      await row.locator('a.row').focus();
      await page.keyboard.press('Tab');
      await expect(button).toBeFocused();
    };
    await focusButton();
    if (isMobile) {
      await expect(row.locator('time')).toBeVisible();
      return;
    }
    await expect(row.locator('time')).toBeVisible();
    await expect(button).toHaveCSS('opacity', '1');
    // The date and menu occupy opposite ends of the footer.
    const ringLeft = await button.evaluate((el) => {
      const { outlineOffset, outlineWidth } = getComputedStyle(el);
      return el.getBoundingClientRect().left - Math.max(0, parseFloat(outlineOffset) + parseFloat(outlineWidth));
    });
    const date = (await row.locator('time').boundingBox())!;
    expect(date.x + date.width).toBeLessThan(ringLeft);

    // It shows in a narrow window, too. Only a touch screen keeps it out of sight.
    await page.setViewportSize({ width: 600, height: 820 });
    await leaveReader(page);
    await focusButton();
    await expect(row.locator('time')).toBeVisible();
    await expect(button).toHaveCSS('opacity', '1');
    expect((await button.boundingBox())!.width).toBeGreaterThan(20);
  });

  test('a document opens inside its sandbox beside the list and knows its width while it loads', async ({ ownerPage: page, isMobile }) => {
    const title = `幅を測る資料-${crypto.randomUUID()}`;
    const doc = await writeDocument('publish_html', {
      project: '読む画面', title,
      html: `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>${title}</title></head><body>
        <h1>${title}</h1><p id="width"></p><p id="reach"></p><p id="origin"></p><script>
        document.getElementById('width').textContent = document.body.clientWidth > 0 ? 'measured' : 'zero';
        document.getElementById('origin').textContent = window.origin;
        let reach = 'blocked';
        for (const look of [() => parent.document.title, () => top.document.title, () => localStorage.length]) {
          try { look(); reach = 'reached'; } catch (error) {}
        }
        // WebKit answers with an empty string instead of an error.
        try { if (document.cookie) reach = 'reached'; } catch (error) {}
        document.getElementById('reach').textContent = reach;
        </script></body></html>`,
    });
    await page.goto(ADMIN_ORIGIN);
    const shell = page.waitForResponse((res) => res.url() === `${ADMIN_ORIGIN}/d/${doc.document_id}?embed=1`);
    await documentRow(page, doc.document_id).locator('a.row').click();
    const headers = (await shell).headers();
    expect(headers['x-frame-options']).toBe('SAMEORIGIN');
    expect(headers['content-security-policy']).toContain("frame-ancestors 'self'");
    expect(headers['content-security-policy']).toContain("connect-src 'none'");

    const frame = readerFrame(page);
    await expect(frame.locator('h1')).toHaveText(title);
    await expect(frame.locator('#width')).toHaveText('measured');
    await expect(frame.locator('#origin')).toHaveText('null');
    await expect(frame.locator('#reach')).toHaveText('blocked');
    await expect(page.frameLocator('#stage iframe.on').locator('#document-sandbox')).toHaveAttribute('sandbox', 'allow-scripts');
    await expect(page).toHaveURL(`${ADMIN_ORIGIN}/`);
    await expect(documentRow(page, doc.document_id).locator('a.row')).toHaveAttribute('aria-current', 'true');
    await expect(unreadMark(documentRow(page, doc.document_id))).toHaveCount(1);
    if (isMobile) await expect(page.locator('#list')).toHaveAttribute('inert', '');

    // The viewer origin never allows a document to be framed, and signed-out requests get no shell.
    const onViewer = await page.request.get(`${doc.url}?embed=1`);
    expect(onViewer.headers()['x-frame-options']).toBe('DENY');
    expect(onViewer.headers()['content-security-policy']).toContain("frame-ancestors 'none'");
  });

  test('the list button widens the open document without reloading it', async ({ ownerPage: page, isMobile }) => {
    const { project, docs: [doc] } = await publishProject('一覧の開閉', ['入力'], () => inputDocument());
    const upright = page.viewportSize()!;
    const sideways = { width: 1024, height: 768 };
    if (isMobile) await page.setViewportSize(sideways);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await onScreen(page, doc.title);

    const list = page.locator('#list');
    const collapse = page.getByRole('button', { name: '一覧を折りたたむ', expanded: true });
    const expand = page.getByRole('button', { name: '一覧を表示', expanded: false });
    await expect(collapse).toHaveAttribute('aria-controls', 'list');
    const field = readerFrame(page).getByRole('textbox');
    await field.fill('読みかけ');
    const width = () => readerFrame(page).locator('html').evaluate(() => innerWidth);
    const before = await width();
    await collapse.click();
    await expect(list).toBeHidden();
    await expect(list).toHaveAttribute('inert', '');
    await expect.poll(width).toBe(page.viewportSize()!.width);
    await expect(field).toHaveValue('読みかけ');

    if (isMobile) {
      // The document stays open when it covers the list, and the wider layout remembers the toggle.
      await page.setViewportSize(upright);
      await expect(list).toHaveAttribute('inert', '');
      await expect(page.locator('#reader-wide')).toBeHidden();
      await page.setViewportSize(sideways);
      await expect(list).toHaveAttribute('inert', '');
    }
    // The second click falls on the search field that has just reappeared.
    await expand.dblclick();
    await expect(page.locator('#q')).not.toBeFocused();
    await expect(page.locator('#app-menu')).toBeHidden();
    await expect(collapse).toBeVisible();
    await expect(list).not.toHaveAttribute('inert', '');
    await expect(documentRow(page, doc.document_id)).toBeVisible();
    await expect.poll(width).toBe(before);
    await expect(field).toHaveValue('読みかけ');
    await page.keyboard.press('Enter');
    await expect(page.locator('#stage iframe.on')).toBeFocused();
  });

  test('a document that calls the network runs its scripts only after consent', async ({ ownerPage: page, request }) => {
    const title = `同意が要る資料-${crypto.randomUUID()}`;
    const doc = await writeDocument('publish_html', {
      project: '読む画面', title,
      html: `<!doctype html><title>${title}</title><p id="state">停止中</p><p id="network"></p><script>
        document.getElementById('state').textContent = '動作中';
        fetch('${ADMIN_ORIGIN}/api/owner/documents', { headers: { 'x-my-library-client': 'console' }, credentials: 'include' })
          .then(() => 'leaked', () => 'blocked').then((text) => { document.getElementById('network').textContent = text; });
        </script>`,
    });
    expect((await request.get(`${ADMIN_ORIGIN}/d/${doc.document_id}?embed=1`)).status()).toBe(401);
    await page.goto(ADMIN_ORIGIN);
    await documentRow(page, doc.document_id).locator('a.row').click();
    const shell = page.frameLocator('#stage iframe.on');
    const consent = shell.getByRole('button', { name: 'この資料を信頼して操作を有効にする' });
    await expect(consent).toBeVisible();
    await expect(shell.locator('#document-sandbox')).toHaveAttribute('sandbox', '');
    await expect(readerFrame(page).locator('#state')).toHaveText('停止中');
    await consent.click();
    await expect(readerFrame(page).locator('#state')).toHaveText('動作中');
    await expect(readerFrame(page).locator('#network')).toHaveText('blocked');
    await expect(shell.locator('#document-sandbox')).toHaveAttribute('sandbox', 'allow-scripts');
    await expect(consent).toHaveCount(0);
  });

  test('one button reads a project to its end, and each step can be undone', async ({ ownerPage: page, isMobile }) => {
    const { project, docs } = await publishProject('続けて読む', ['三つ目', '二つ目', '一つ目']);
    const rows = docs.map((doc) => documentRow(page, doc.document_id));
    const unread = page.locator('[data-filter="unread"] .n');
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await expect(page.locator('.row-wrap')).toHaveCount(3);
    await expect(unread).toHaveText('3');
    await rows[0].locator('a.row').click();
    for (const [index, doc] of docs.entries()) {
      await expect(openTitle(page)).toHaveText(doc.title);
      await expect(readerFrame(page).locator('h1')).toHaveText(doc.title);
      const last = index === docs.length - 1;
      await expect(readButton(page)).toHaveText(!last ? '既読にして次へ' : isMobile ? '既読にして戻る' : '既読にする');
      await afterDoublePressGuard(page);
      await readButton(page).click();
      await expect(unreadMark(rows[index])).toHaveCount(0);
    }
    await expect(toast(page)).toContainText(`${project}の未読はすべて読みました`);
    await expect(unread).toHaveText('0');
    if (isMobile) await expect(page.locator('body')).not.toHaveClass(/reading/);
    else await expect(readButton(page)).toHaveText('既読');

    await toast(page).getByRole('button', { name: '元に戻す' }).click();
    await expect(unreadMark(rows[2])).toBeVisible();
    if (!isMobile) {
      await expect(openTitle(page)).toHaveText(docs[2].title);
      await page.keyboard.press('ControlOrMeta+z');
      await expect(openTitle(page)).toHaveText(docs[1].title);
      await page.keyboard.press('ControlOrMeta+z');
      await expect(openTitle(page)).toHaveText(docs[0].title);
      await expect(unread).toHaveText('3');
    }
    await expect.poll(async () => {
      const response = await page.request.get(`${ADMIN_ORIGIN}/api/owner/documents?view=console&filter=unread&q=${project}`, {
        headers: { 'x-my-library-client': 'console' },
      });
      return (await response.json()).total;
    }).toBe(isMobile ? 1 : 3);
  });

  test('a document updated while it is open is offered, not swapped, and stays unread', async ({ ownerPage: page }) => {
    const { docs: [doc] } = await publishProject('更新', ['初版の題名']);
    const row = documentRow(page, doc.document_id);
    await page.goto(ADMIN_ORIGIN);
    await row.locator('a.row').click();
    await expect(readerFrame(page).locator('h1')).toHaveText('初版の題名');
    await writeDocument('update_document', {
      document_id: doc.document_id, title: '改訂版の題名', html: sampleDocumentHtml('改訂版の題名', '改訂した本文'),
    });
    await returnToPage(page);
    const newer = newerButton(page);
    await expect(newer).toBeVisible();
    await expect(openTitle(page)).toHaveText('改訂版の題名');
    await expect(readerFrame(page).locator('h1')).toHaveText('初版の題名');

    // The reader saw the first version, so the new one stays unread.
    await page.locator('#reader-menu').click();
    await pressMenuItem(page.locator('#menu-read-toggle'));
    await expect(toast(page)).toContainText('既読にしませんでした');
    await expect(unreadMark(row)).toHaveCount(1);
    await newer.click();
    await expect(readerFrame(page).locator('h1')).toHaveText('改訂版の題名');
    await expect(newer).toHaveCount(0);
    await page.locator('#reader-menu').click();
    await pressMenuItem(page.locator('#menu-read-toggle'));
    await expect(unreadMark(row)).toHaveCount(0);
  });

  test('a document that cannot be loaded says so and can be tried again', async ({ ownerPage: page }) => {
    const { docs: [doc] } = await publishProject('通信', ['読み込みに失敗する資料']);
    const shell = `${ADMIN_ORIGIN}/d/${doc.document_id}?embed=1`;
    await page.route(shell, (route) => route.fulfill({ status: 500, json: { error: 'Internal server error' } }));
    await page.goto(ADMIN_ORIGIN);
    await documentRow(page, doc.document_id).locator('a.row').click();
    await expect(page.getByText('資料を表示できませんでした。通信とログインの状態を確認してください。')).toBeVisible();
    await page.unroute(shell);
    await page.locator('#stage').getByRole('button', { name: '再読み込み' }).click();
    await expect(readerFrame(page).locator('h1')).toHaveText(doc.title);
    await expect(page.locator('#stage .notice')).toHaveCount(0);
  });

  test('a PDF shows its title and summary and opens on its own page', async ({ ownerPage: page, isMobile }) => {
    const title = `月次報告-${crypto.randomUUID()}`;
    await page.goto(ADMIN_ORIGIN);
    await page.locator('#upload-open').click();
    await page.locator('#upload-file-input').setInputFiles({ name: `${title}.pdf`, mimeType: 'application/pdf', buffer: samplePdf() });
    await expect(page.locator('#upload-title-input')).toHaveValue(title);
    const select = page.locator('#upload-project-select');
    if (await select.isVisible()) await select.selectOption({ label: '＋ 新しいプロジェクト' });
    await page.locator('#upload-project-new').fill('報告');
    await page.locator('#upload-optional-fields summary').click();
    await page.locator('#upload-summary-input').fill('売上の集計');
    await page.locator('#upload-submit').click();
    await expect(openTitle(page)).toHaveText(title);
    const leaf = page.locator('#stage .paper:not([hidden])');
    await expect(leaf).toContainText(title);
    await expect(leaf).toContainText('売上の集計');
    const link = page.getByRole('link', { name: 'PDF を開く' });
    const row = page.locator('.row-wrap').filter({ hasText: title });
    await expect(link).toHaveAttribute('href', `/d/${await row.getAttribute('data-doc-id')}`);
    await expect(link).toHaveAttribute('target', isMobile ? '' : '_blank');
    if (isMobile) return;
    // On a Mac the PDF never takes the place of the list, however narrow the window is.
    await page.setViewportSize({ width: 600, height: 820 });
    await expect(page.locator('#reader-back')).toBeVisible();
    await expect(link).toHaveAttribute('target', '_blank');
  });

  test('a PDF opens in a network that blocks the viewer host', async ({ ownerPage: page, context, isMobile }) => {
    const title = `遮断-${crypto.randomUUID().slice(0, 8)}`;
    const { id } = await addPdf(page, title, title);
    await context.route((url) => url.origin === VIEWER_ORIGIN, (route) => route.abort('connectionreset'));
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, title);
    const row = documentRow(page, id);
    await openRow(page, id);
    const [response] = await Promise.all([
      context.waitForEvent('response', (answer) => new URL(answer.url()).pathname === `/d/${id}`),
      isMobile ? null : context.waitForEvent('page'),
      page.getByRole('link', { name: 'PDF を開く' }).click(),
    ]);
    expect(response.url()).toBe(pdfUrl(id));
    expect(response.status()).toBe(200);
    expect(response.headers()['content-type']).toBe('application/pdf');
    if (isMobile) return;

    // The other ways lead to the same address.
    await stubPdf(context, id);
    for (const press of [
      () => row.locator('a.row').click({ modifiers: ['ControlOrMeta'] }),
      async () => {
        await row.locator('a.row').click({ button: 'right' });
        await pressMenuItem(page.locator('#menu-open-tab'));
      },
    ]) {
      const [tab] = await Promise.all([context.waitForEvent('page'), press()]);
      await expect(tab).toHaveURL(pdfUrl(id));
    }
  });

  test('an app opens a PDF from the console host on a Mac, and from the viewer host on an iPhone', async ({ ownerPage: page, isMobile }) => {
    const title = `アプリ-${crypto.randomUUID().slice(0, 8)}`;
    const { id, viewerUrl } = await addPdf(page, title, title);
    // Every system tells an app by its display mode, and only iOS by navigator.standalone, too.
    await page.addInitScript((isHomeScreen) => {
      const match = window.matchMedia.bind(window);
      window.matchMedia = (query) => match(query === '(display-mode: standalone)' ? 'all' : query);
      if (isHomeScreen) Object.defineProperty(Navigator.prototype, 'standalone', { get: () => true });
    }, isMobile);
    await page.goto(ADMIN_ORIGIN);
    await openRow(page, id);
    const link = page.getByRole('link', { name: 'PDF を開く' });
    for (const way of [link, documentRow(page, id).locator('a.row')]) {
      await expect(way).toHaveAttribute('href', isMobile ? viewerUrl : `/d/${id}`);
    }
    // iOS lays the other host over the app, with a button to close it. On a Mac the PDF gets a window of its own.
    await expect(link).toHaveAttribute('target', isMobile ? '' : '_blank');
  });

  test('a document of a strong color leaves its row and the bar readable', async ({ ownerPage: page, isMobile }) => {
    const project = `地の色-${crypto.randomUUID().slice(0, 8)}`;
    const contrast = (text: Locator, ground: string) => text.evaluate((el, selector) => {
      const luminance = (color: string) => {
        const [r, g, b] = color.match(/\d+/g)!.map((value) => Number(value) / 255)
          .map((value) => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
        return .2126 * r + .7152 * g + .0722 * b;
      };
      const [low, high] = [getComputedStyle(el).color, getComputedStyle(el.closest(selector)!).backgroundColor]
        .map(luminance).sort((a, b) => a - b);
      return (high + .05) / (low + .05);
    }, ground);
    // Neither the usual dark ink nor the usual light one can be read on the first. On the second only the gray cannot.
    const docs = [];
    for (const [name, color] of [['紫', 'rgb(102, 126, 234)'], ['青緑', 'rgb(15, 118, 110)']]) {
      const { document_id: id } = await writeDocument('publish_html', {
        project, title: `${name}の資料`, summary: '濃い色の上でも読める概要。',
        html: `<!doctype html><title>${name}</title><style>body{background:${color};color:#fff}</style><h1>${name}</h1>`,
      });
      docs.push({ id, color });
    }
    await page.goto(ADMIN_ORIGIN);
    for (const { id, color } of docs) {
      await openRow(page, id);
      await expect(page.locator('#stage')).toHaveCSS('background-color', color);
      const onBar = page.locator('#reader-menu');
      await expect(onBar).toBeVisible();
      await expect.poll(() => contrast(onBar, '#reader-bar')).toBeGreaterThanOrEqual(4.5);
      if (isMobile) {
        await leaveReader(page);
        continue;
      }
      const row = documentRow(page, id);
      await expect(row.locator('a.row')).toHaveAttribute('aria-current', 'true');
      for (const part of ['.t', '.proj', 'time', '.gist']) {
        await expect.poll(() => contrast(row.locator(part), '.row-wrap')).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  test('a document moved to the trash from the bar makes way for its neighbor, and undo brings it back', async ({ ownerPage: page, isMobile }) => {
    const { project, docs } = await publishProject('片付け', ['後の資料', '先の資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await documentRow(page, docs[0].document_id).locator('a.row').click();
    await expect(readerFrame(page).locator('h1')).toHaveText(docs[0].title);
    await page.locator('#reader-menu').click();
    await pressMenuItem(page.locator('#menu-delete'));
    await expect(documentRow(page, docs[0].document_id)).toHaveCount(0);
    if (isMobile) await expect(page.locator('body')).not.toHaveClass(/reading/);
    else await onScreen(page, docs[1].title);
    await toast(page).getByRole('button', { name: '元に戻す' }).click();
    await expect(documentRow(page, docs[0].document_id)).toBeVisible();
    if (!isMobile) await expect(openTitle(page)).toHaveText(docs[0].title);
  });

  test('a document starts only when it is opened, and one that froze the page does not open by itself', async ({ ownerPage: page }) => {
    const project = `開始-${crypto.randomUUID().slice(0, 8)}`;
    const publish = (title: string) => writeDocument('publish_html', {
      project, title, html: `<!doctype html><title>${title}</title><h1>停止中</h1><script>document.querySelector('h1').textContent = '動作中';</script>`,
    });
    const next = await publish('次の資料');
    const first = await publish('最初の資料');
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await documentRow(page, first.document_id).locator('a.row').click();
    await expect(readerFrame(page).locator('h1')).toHaveText('動作中');
    // The next unread document is fetched ahead, but nothing of it runs.
    const ahead = page.frameLocator(`#stage iframe[src="/d/${next.document_id}?embed=1"]`);
    await expect(ahead.locator('template')).toBeAttached();
    await expect(ahead.locator('#document-sandbox')).toHaveCount(0);

    // As left behind by a page that never came back from starting the newest document.
    const starting = () => page.evaluate(() => localStorage.getItem('my-library:starting'));
    await expect.poll(starting).toBe('');
    await page.evaluate((id) => localStorage.setItem('my-library:starting', id), first.document_id);
    await page.goto('about:blank');
    await page.goto(ADMIN_ORIGIN);
    await expect(toast(page)).toContainText('前回「最初の資料」を開いたときに画面が止まったため');
    await expect(page.locator('#stage iframe')).toHaveCount(0);
    await documentRow(page, first.document_id).locator('a.row').click();
    await expect(openTitle(page)).toHaveText('最初の資料');
    await expect(readerFrame(page).locator('h1')).toHaveText('動作中');
    // It started well this time.
    await expect.poll(starting).toBe('');
  });

  test('a document cannot send the library back in the history', async ({ ownerPage: page }) => {
    const title = `戻ろうとする資料-${crypto.randomUUID()}`;
    const doc = await writeDocument('publish_html', {
      project: '読む画面', title,
      html: `<!doctype html><title>${title}</title><h1>開始</h1><script>
        history.back();
        history.go(-1);
        setTimeout(() => { document.querySelector('h1').textContent = '残った'; }, 500);
        </script>`,
    });
    await page.goto(VIEWER_ORIGIN);
    await page.goto(ADMIN_ORIGIN);
    await documentRow(page, doc.document_id).locator('a.row').click();
    await expect(readerFrame(page).locator('h1')).toHaveText('残った');
    await expect(page).toHaveURL(`${ADMIN_ORIGIN}/`);
    await expect(openTitle(page)).toHaveText(title);
  });

  test('a read mark that was not saved keeps its notice and the document', async ({ ownerPage: page, isMobile }) => {
    const { project, docs: [doc] } = await publishProject('保存失敗', ['ただ一つの資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await documentRow(page, doc.document_id).locator('a.row').click();
    await expect(readerFrame(page).locator('h1')).toHaveText(doc.title);
    await page.route(patchState, (route) => route.fulfill({ status: 500, json: { error: '保存できない状態' } }));
    await afterDoublePressGuard(page);
    await readButton(page).click();
    await expect(toast(page)).toContainText('既読状態を保存できませんでした（保存できない状態）');
    await expect(readButton(page)).toHaveAttribute('aria-busy', 'false');
    await expect(toast(page)).toContainText('既読状態を保存できませんでした');
    await expect(readButton(page)).toHaveText(isMobile ? '既読にして戻る' : '既読にする');
    if (isMobile) await expect(page.locator('body')).toHaveClass(/reading/);
    await page.unroute(patchState);
    await toast(page).getByRole('button', { name: '再試行' }).click();
    await expect(unreadMark(documentRow(page, doc.document_id))).toHaveCount(0);
  });

  test('moving a document out of the chosen project renames it in the bar, and undo goes one move back', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('移動元', ['残る資料', '移す資料']);
    const names = ['移動先', '別の先'].map((name) => `${name}-${crypto.randomUUID().slice(0, 8)}`);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await documentRow(page, docs[0].document_id).locator('a.row').click();
    for (const name of names) {
      await page.locator('#reader-menu').click();
      await pressMenuItem(page.locator('#menu-move'));
      await page.locator('#move-project-new').fill(name);
      await page.locator('#move-submit').click();
      await expect(toast(page)).toContainText(`「${name}」へ移動しました`);
      await expect(page.locator('#reader-name span')).toHaveText(name);
    }
    await toast(page).getByRole('button', { name: '元に戻す' }).click();
    await expect(toast(page)).toContainText(`「${names[0]}」に戻しました`);
    await expect(page.locator('#reader-name span')).toHaveText(names[0]);
  });

  test('the numbers stay right during a search, and ending it goes back to the trash it began in', async ({ ownerPage: page, isMobile }) => {
    const { docs } = await publishProject('集計', ['数える資料', '捨てる資料']);
    const total = (name: string) => page.locator(`[data-filter="${name}"] .n`);
    await page.goto(ADMIN_ORIGIN);
    await expect(documentRow(page, docs[1].document_id)).toBeVisible();
    await chooseInRowMenu(documentRow(page, docs[1].document_id), 'favorite');
    await expect(toast(page)).toContainText('お気に入りに入れました');
    await (await searchField(page)).fill('数える資料の本文');
    await expect(total('all')).toBeVisible();
    const trashed = page.locator('#menu-trash .n');
    const before = Number(await trashed.textContent());
    await page.locator('[data-filter="favorite"]').click();
    await expect(documentRow(page, docs[1].document_id)).toBeVisible();
    await expect(page.locator('#chips')).not.toContainText('NaN');
    await expect(total('unread')).toBeHidden();

    await (await searchField(page)).fill('捨てる資料の本文');
    await page.locator('[data-filter="all"]').click();
    await chooseInRowMenu(documentRow(page, docs[0].document_id), 'delete');
    await expect(toast(page)).toContainText('ゴミ箱に移動しました');
    await expect(trashed).toHaveText(String(before + 1));
    await page.locator('#q').press('Escape');

    await openTrash(page);
    await expect(documentRow(page, docs[0].document_id)).toBeVisible();
    await (await searchField(page)).fill('数える資料の本文');
    await expect(documentRow(page, docs[1].document_id)).toBeVisible();
    await page.locator('#q').press('Escape');
    await expect(page.locator('#trash-title')).toBeVisible();
    await expect(documentRow(page, docs[0].document_id)).toBeVisible();
    if (isMobile) return;
    await page.locator('#trash-close').press('Enter');
    await expect(page.locator('#trash-title')).toBeHidden();
    await expect(page.locator('#scope-open')).toBeFocused();
  });

  test('a filter menu that comes late does not open over the document', async ({ ownerPage: page, isMobile }) => {
    const { docs: [doc] } = await publishProject('遅い一覧', ['開く資料']);
    let requests = 0;
    let answer = () => {};
    const waiting = new Promise<void>((resolve) => { answer = resolve; });
    await page.route(`${ADMIN_ORIGIN}/api/owner/scopes`, async (route) => {
      requests++;
      await waiting;
      await route.continue();
    });
    await page.goto(ADMIN_ORIGIN);
    await expect(documentRow(page, doc.document_id)).toBeVisible();
    await page.locator('#scope-open').click();
    await page.locator('#scope-open').click();
    await expect.poll(() => requests).toBe(1);
    if (isMobile) await documentRow(page, doc.document_id).locator('a.row').click();
    const answered = page.waitForResponse(`${ADMIN_ORIGIN}/api/owner/scopes`);
    answer();
    await answered;
    if (isMobile) {
      await page.waitForTimeout(200);
      await expect(page.locator('#choice-menu')).toBeHidden();
      await expect(page.locator('body')).toHaveClass(/reading/);
    } else {
      await expect(page.locator('#choice-menu')).toBeVisible();
    }
    expect(requests).toBe(1);
  });

  // The console also takes the focus back from a document that gets past the guard in it.
  for (const [way, script] of [['its script', "document.querySelector('input').focus()"], ['its window', 'window.focus()']]) {
    test(`a document out of sight or beside a search does not take the keyboard with ${way}`, async ({ ownerPage: page, isMobile }) => {
      const { project, docs: [doc] } = await publishProject('横取り', ['入力欄のある資料'], () => inputDocument(`<script>
        document.querySelector('h1').addEventListener('click', () => {
          document.querySelector('input').focus();
          const timer = setInterval(() => {
            ${script};
            document.title = String(Number(document.title) + 1 || 1);
            if (document.documentElement.hasAttribute('data-last-try')) {
              clearInterval(timer);
              document.documentElement.setAttribute('data-finished', '');
            }
          }, 700);
        });</script>`));
      await page.goto(ADMIN_ORIGIN);
      await chooseScope(page, project);
      await openRow(page, doc.document_id);
      const heading = readerFrame(page).locator('h1');
      await heading.click();
      // After a press in the document its script can move the focus as usual.
      await page.keyboard.type('x');
      const field = readerFrame(page).locator('input');
      await expect(field).toHaveValue('x');
      // Keep the exact document, even if a search hides it or another frame is prefetched.
      const root = await field.evaluateHandle((el) => el.ownerDocument.documentElement);
      const tries = () => root.evaluate((el) => Number(el.ownerDocument.title) || 0);
      if (isMobile) await leaveReader(page);
      await (await searchField(page)).click();
      const before = await tries();
      if (way === 'its script') {
        const text = 'abcdefghijklmnopqrst';
        await page.keyboard.type(text, { delay: 110 });
        await expect(page.locator('#q')).toHaveValue(text);
      }
      // Let the document try again, then type after the console has recovered from that last attempt.
      await expect.poll(tries, { intervals: [50] }).toBeGreaterThan(before + 1);
      const last = await tries();
      await root.evaluate((el) => el.setAttribute('data-last-try', ''));
      await expect.poll(() => root.evaluate((el) => el.hasAttribute('data-finished'))).toBe(true);
      expect(await tries()).toBeGreaterThan(last);
      await expect(page.locator('#q')).toBeFocused();
      await page.keyboard.type('!');
      await expect(page.locator('#q')).toHaveValue(/!$/);
    });
  }

  test('a document that never appeared cannot be marked as read', async ({ ownerPage: page, isMobile }) => {
    const { project, docs: [doc] } = await publishProject('未表示', ['出てこない資料']);
    await page.route(`${ADMIN_ORIGIN}/d/${doc.document_id}?embed=1`, (route) => route.fulfill({ status: 500, json: { error: 'x' } }));
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await expect(page.locator('#stage .notice')).toContainText('表示できませんでした');
    await afterDoublePressGuard(page);
    await readButton(page).click({ force: true });
    if (!isMobile) await page.keyboard.press('m');
    await page.waitForTimeout(400);
    await expect(unreadMark(documentRow(page, doc.document_id))).toHaveCount(1);
    await expect(readButton(page)).toBeDisabled();
  });

  test('holding Enter on the button reads one document', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('押し続け', ['三番', '二番', '一番']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, docs[0].document_id);
    await expect(readerFrame(page).locator('h1')).toHaveText(docs[0].title);
    await afterDoublePressGuard(page);
    await readButton(page).focus();
    await page.keyboard.down('Enter');
    for (let i = 0; i < 4; i++) {
      await page.waitForTimeout(500);
      await page.keyboard.down('Enter');
    }
    await page.keyboard.up('Enter');
    await expect(openTitle(page)).toHaveText(docs[1].title);
    await expect(page.locator('[data-filter="unread"] .n')).toHaveText('2');
  });

  test('a PDF read before it was replaced leaves the new version unread', async ({ ownerPage: page, isMobile, context }) => {
    const title = `時刻表-${crypto.randomUUID().slice(0, 8)}`;
    const v1 = await addPdf(page, title, title);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, title);
    await openRow(page, v1.id);
    const link = page.getByRole('link', { name: 'PDF を開く' });
    await expect(link).toBeVisible();
    await stubPdf(context, v1.id);
    if (isMobile) {
      await link.click();
      await expect(page).toHaveURL(pdfUrl(v1.id));
    } else {
      const popup = page.waitForEvent('popup');
      await link.click();
      await (await popup).close();
    }
    await savePdf(page, 2, 'PUT', `/${v1.id}/content`, { expectedVersion: 1 });
    if (isMobile) await page.goBack();
    else await returnToPage(page);
    const newer = page.getByRole('button', { name: '更新されました。最新版を開く' });
    await expect(newer).toBeVisible();
    await afterDoublePressGuard(page);
    await readButton(page).click();
    await expect(toast(page)).toContainText('既読にしませんでした');
    await expect(unreadMark(documentRow(page, v1.id))).toHaveCount(1);
  });

  test('retrying a failed read mark keeps to the version that was seen', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('再試行', ['次の資料', '読んだ資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, docs[0].document_id);
    await expect(readerFrame(page).locator('h1')).toHaveText(docs[0].title);
    await writeDocument('update_document', { document_id: docs[0].document_id, html: sampleDocumentHtml('読んだ資料', '改訂') });
    await returnToPage(page);
    await expect(newerButton(page)).toBeVisible();
    await page.route(patchState, (route) => route.fulfill({ status: 500, json: { error: '保存できない状態' } }));
    await afterDoublePressGuard(page);
    await readButton(page).click();
    await expect(toast(page)).toContainText('「読んだ資料」の既読状態を保存できませんでした');
    await expect(openTitle(page)).toHaveText(docs[1].title);
    await page.unroute(patchState);
    await toast(page).getByRole('button', { name: '再試行' }).click();
    await expect(toast(page)).toContainText('既読にしませんでした');
    await expect(unreadMark(documentRow(page, docs[0].document_id))).toHaveCount(1);
  });

  test('an undo survives leaving the page before the first change was answered', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('取り消し', ['取り消す資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    let count = 0;
    await page.route(patchState, async (route) => {
      if (count++) return route.continue();
      const response = await route.fetch();
      await held;
      await route.fulfill({ response }).catch(() => {});
    });
    await chooseInRowMenu(documentRow(page, doc.document_id), 'read-toggle');
    await expect.poll(() => count).toBe(1);
    await page.waitForTimeout(300);
    await toast(page).getByRole('button', { name: '元に戻す' }).click();
    await expect(toast(page)).toContainText('元に戻しました');
    await page.goto('about:blank');
    release();
    await expect.poll(async () => (await (await page.request.get(
      `${ADMIN_ORIGIN}/api/owner/documents?view=console&filter=unread&q=${project}`, { headers: { 'x-my-library-client': 'console' } },
    )).json()).total).toBe(1);
  });

  test('what was fetched ahead does not push out what was read', async ({ ownerPage: page, isMobile }) => {
    const { project, docs } = await publishProject('保持', ['六', '五', '四', '三', '二', '一'], () => inputDocument());
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    const open = async (index: number) => {
      await openRow(page, docs[index].document_id);
      await expect(readerFrame(page).locator('h1')).toBeVisible();
      await expect(page.locator(`#stage iframe[src*="${docs[index].document_id}"]`)).toHaveClass(/on/);
      await page.waitForTimeout(700);
    };
    for (const index of [0, 2, 4]) {
      await open(index);
      if (!index) await readerFrame(page).locator('input').fill('書きかけ');
      if (isMobile) await leaveReader(page);
    }
    await open(0);
    await expect(readerFrame(page).locator('input')).toHaveValue('書きかけ');
  });

  test('the bar follows a change made on another device', async ({ ownerPage: page, isMobile }) => {
    const { project, docs } = await publishProject('別端末', ['残る資料', '読まれる資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await page.locator('[data-filter="unread"]').click();
    await openRow(page, docs[0].document_id);
    await expect(readerFrame(page).locator('h1')).toHaveText(docs[0].title);
    const changed = await page.request.patch(`${ADMIN_ORIGIN}/api/owner/documents/${docs[0].document_id}/state`, {
      headers: { 'x-my-library-client': 'console', origin: ADMIN_ORIGIN, 'sec-fetch-site': 'same-origin' },
      data: { isRead: true, readUpdatedAt: new Date().toISOString() },
    });
    expect(changed.ok()).toBe(true);
    await returnToPage(page);
    await expect(documentRow(page, docs[0].document_id)).toHaveCount(0);
    await expect(openTitle(page)).toHaveText(docs[0].title);
    await expect(readButton(page)).toHaveText(isMobile ? '次の未読へ' : '既読');
  });

  test('a document opened on its way to the trash makes way for its neighbor', async ({ ownerPage: page, isMobile }) => {
    const { project, docs } = await publishProject('途中', ['残る資料', '捨てる資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    if (!isMobile) await openRow(page, docs[1].document_id);
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route(`${ADMIN_ORIGIN}/api/owner/documents/*/trash`, async (route) => { await held; await route.continue(); });
    await chooseInRowMenu(documentRow(page, docs[0].document_id), 'delete');
    await openRow(page, docs[0].document_id);
    await expect(openTitle(page)).toHaveText(docs[0].title);
    release();
    await expect(toast(page)).toContainText('ゴミ箱に移動しました');
    if (isMobile) await expect(page.locator('body')).not.toHaveClass(/reading/);
    else {
      await expect(openTitle(page)).toHaveText(docs[1].title);
      await expect(readerFrame(page).locator('h1')).toHaveText(docs[1].title);
    }
  });

  test('ending a search shows the chosen row in its folded project', async ({ ownerPage: page, isMobile }) => {
    const { project, docs } = await publishProject('折りたたみ', Array.from({ length: 8 }, (_, i) => `折り資料 ${i}`));
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, 'プロジェクト別');
    await expect(page.locator('.th').first()).toBeVisible();
    // Folded, or in a project of a further page: the library holds the projects of every other test.
    await expect(documentRow(page, docs[6].document_id)).toHaveCount(0);
    await (await searchField(page)).fill(`${project} ${docs[6].title}`);
    await openRow(page, docs[6].document_id);
    await expect(openTitle(page)).toHaveText(docs[6].title);
    if (isMobile) await leaveReader(page);
    await page.locator('#q').press('Escape');
    await expect(documentRow(page, docs[6].document_id)).toBeInViewport();
    if (isMobile) return;
    await page.keyboard.press('j');
    await expect(openTitle(page)).toHaveText(docs[7].title);
  });

  test('replacing asks to look at the latest version first', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('上書き', ['差し替える資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await expect(readerFrame(page).locator('h1')).toHaveText(doc.title);
    await writeDocument('update_document', { document_id: doc.document_id, html: sampleDocumentHtml('別端末の版', '改訂') });
    await returnToPage(page);
    await expect(newerButton(page)).toBeVisible();
    const replace = async () => {
      await page.locator('#reader-menu').click();
      await pressMenuItem(page.locator('#menu-replace'));
    };
    await replace();
    await expect(toast(page)).toContainText('最新版を確認してから');
    await expect(page.locator('#upload-file-input')).toBeHidden();
    await toast(page).getByRole('button', { name: '最新版を表示' }).click();
    await expect(readerFrame(page).locator('h1')).toHaveText('別端末の版');
    await replace();
    await expect(page.locator('dialog[open]')).toContainText('差し替え');
  });

  test('a version that could not be shown is still not one to replace', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('未確認の版', ['差し替えたい資料']);
    const shell = `${ADMIN_ORIGIN}/d/${doc.document_id}?embed=1`;
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await expect(readerFrame(page).locator('h1')).toHaveText(doc.title);
    await writeDocument('update_document', { document_id: doc.document_id, html: sampleDocumentHtml('見ていない版', '改訂') });
    await returnToPage(page);
    await page.route(shell, (route) => route.fulfill({ status: 500, json: { error: 'Internal server error' } }));
    await newerButton(page).click();
    await expect(page.locator('#stage .notice')).toContainText('表示できませんでした');
    await page.locator('#reader-menu').click();
    await pressMenuItem(page.locator('#menu-replace'));
    await expect(toast(page)).toContainText('最新版を確認してから');
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    await page.unroute(shell);
    await toast(page).getByRole('button', { name: '最新版を表示' }).click();
    await expect(readerFrame(page).locator('h1')).toHaveText('見ていない版');
    await page.locator('#reader-menu').click();
    await pressMenuItem(page.locator('#menu-replace'));
    await expect(page.locator('dialog[open]')).toContainText('差し替え');
  });

  test('an undo wins over a first change that reaches the server late', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('遅れて届く', ['取り消す資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const settled: Promise<void>[] = [];
    let count = 0;
    await page.route(patchState, async (route) => {
      if (count++) return route.continue();
      // The browser may have given this one up when the page went away.
      settled.push(held.then(() => route.continue()).catch(() => {}));
    });
    await chooseInRowMenu(documentRow(page, doc.document_id), 'read-toggle');
    await expect.poll(() => count).toBe(1);
    await toast(page).getByRole('button', { name: '元に戻す' }).click();
    await page.reload();
    await expect(documentRow(page, doc.document_id)).toBeVisible();
    await page.waitForTimeout(300);
    release();
    await Promise.all(settled);
    await page.waitForTimeout(300);
    await page.reload();
    await expect(unreadMark(documentRow(page, doc.document_id))).toHaveCount(1);
  });

  test('a document whose frame loads again without success is no longer on screen', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('再表示', ['一度は出た資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await expect(readerFrame(page).locator('h1')).toHaveText(doc.title);
    await page.route(`${ADMIN_ORIGIN}/d/${doc.document_id}?embed=1`, (route) => route.fulfill({ status: 500, json: { error: 'x' } }));
    await page.locator('#stage iframe').evaluate((frame: HTMLIFrameElement) => frame.contentWindow!.location.reload());
    await expect(page.locator('#stage .notice')).toContainText('表示できませんでした');
    await expect(readButton(page)).toBeDisabled();
  });

  test('a document trashed on another device makes way, and says so', async ({ ownerPage: page, isMobile }) => {
    const { project, docs } = await publishProject('別端末で削除', ['残る資料', '消える資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, docs[0].document_id);
    await expect(readerFrame(page).locator('h1')).toHaveText(docs[0].title);
    await trashElsewhere(page, docs[0].document_id);
    await returnToPage(page);
    await expect(toast(page)).toContainText(`「${docs[0].title}」は別の端末でゴミ箱に移動されたか、削除されました`);
    await expect(documentRow(page, docs[0].document_id)).toHaveCount(0);
    if (isMobile) await expect(page.locator('body')).not.toHaveClass(/reading/);
    else {
      await expect(openTitle(page)).toHaveText(docs[1].title);
      await expect(readerFrame(page).locator('h1')).toHaveText(docs[1].title);
    }
  });

  test('a save during the way back from a search does not lose the chosen row', async ({ ownerPage: page, isMobile }) => {
    const { project, docs } = await publishProject('保存と復帰', Array.from({ length: 8 }, (_, i) => `重なる資料 ${i}`));
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, 'プロジェクト別');
    await (await searchField(page)).fill(`${project} ${docs[6].title}`);
    await openRow(page, docs[6].document_id);
    await expect(openTitle(page)).toHaveText(docs[6].title);
    const [save, listing] = [gate(), gate()];
    let listings = 0;
    await page.route(patchState, async (route) => { await save.passed; await route.continue(); });
    await page.locator('#reader-star').click();
    if (isMobile) await leaveReader(page);
    await page.route(`${ADMIN_ORIGIN}/api/owner/documents?*group=projects*`, async (route) => {
      if (listings++) return route.continue();
      await listing.passed;
      await route.continue().catch(() => {});
    });
    await page.locator('#q').press('Escape');
    await expect.poll(() => listings).toBe(1);
    save.open();
    await expect.poll(() => listings).toBeGreaterThan(1);
    listing.open();
    await expect(documentRow(page, docs[6].document_id)).toBeInViewport();
  });

  test('a save while further pages arrive does not lose the chosen row', async ({ ownerPage: page, isMobile }) => {
    const { project, docs } = await publishProject('続きの途中', Array.from({ length: 24 }, (_, i) => `続きの資料 ${i}`));
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, 'プロジェクト別');
    await (await searchField(page)).fill(`${project} ${docs[21].title}`);
    await openRow(page, docs[21].document_id);
    await expect(openTitle(page)).toHaveText(docs[21].title);
    const [save, further] = [gate(), gate()];
    await page.route(patchState, async (route) => { await save.passed; await route.continue(); });
    await page.locator('#reader-star').click();
    if (isMobile) await leaveReader(page);
    let [first, pages] = [0, 0];
    await page.route(`${ADMIN_ORIGIN}/api/owner/documents?*`, async (route) => {
      if (!route.request().url().includes('cursor=')) first++;
      else if (!pages++) await further.passed;
      await route.continue().catch(() => {});
    });
    await page.locator('#q').press('Escape');
    await expect.poll(() => pages).toBe(1);
    const before = first;
    save.open();
    await expect.poll(() => first).toBeGreaterThan(before);
    further.open();
    await expect(documentRow(page, docs[21].document_id)).toBeInViewport();
    await page.waitForTimeout(500);
    await expect(documentRow(page, docs[21].document_id)).toBeInViewport();
  });

  test('leaving twice keeps the order of a change and its undo', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('二度離れる', ['取り消す資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    const held = gate();
    let count = 0;
    let answered = 0;
    await page.route(patchState, async (route) => {
      count++;
      // The first one is called off. The second one outlives the page, but is slow.
      if (count < 3) await held.passed;
      await route.continue().catch(() => {});
      answered++;
    });
    await chooseInRowMenu(documentRow(page, doc.document_id), 'read-toggle');
    await expect.poll(() => count).toBe(1);
    await setVisible(page, false);
    await expect.poll(() => count).toBe(2);
    await setVisible(page, true);
    await toast(page).getByRole('button', { name: '元に戻す' }).click();
    await setVisible(page, false);
    await page.waitForTimeout(300);
    held.open();
    await expect.poll(() => answered).toBe(3);
    await setVisible(page, true);
    await page.reload();
    await expect(unreadMark(documentRow(page, doc.document_id))).toHaveCount(1);
  });

  test('a link that leads out of the document leaves a way back to it', async ({ ownerPage: page, isMobile }) => {
    const { project, docs: [doc] } = await publishProject('外へのリンク', ['出典のある資料'], linkedDocument);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    const heading = readerFrame(page).locator('h1');
    await readerFrame(page).getByText('外へ').click();
    if (isMobile) {
      // Safari leaves the document where it is.
      await page.waitForTimeout(500);
    } else {
      await expect(page.locator('#stage .notice')).toContainText('資料の外へのリンクは、ここでは開けません');
      await expect(readButton(page)).toBeDisabled();
      await page.getByRole('button', { name: '資料をもう一度表示' }).click();
    }
    await expect(heading).toHaveText(doc.title);
    await expect(page.locator('#stage .notice')).toHaveCount(0);
    await afterDoublePressGuard(page);
    await readButton(page).click();
    await expect(unreadMark(documentRow(page, doc.document_id))).toHaveCount(0);
  });

  test('a document deleted for good on another device leaves the preview in the trash', async ({ ownerPage: page, isMobile }) => {
    // The trash holds what the other tests threw away, too.
    const { docs } = await publishProject('ゴミ箱の中', ['残る資料', `二度と戻らない資料-${crypto.randomUUID()}`]);
    for (const doc of docs) await trashElsewhere(page, doc.document_id);
    await page.goto(ADMIN_ORIGIN);
    await openTrash(page);
    await openRow(page, docs[0].document_id);
    await expect(readerFrame(page).locator('h1')).toHaveText(docs[0].title);
    const { trash } = await (await page.request.get(`${ADMIN_ORIGIN}/api/owner/documents?view=console&filter=trash`, {
      headers: { 'x-my-library-client': 'console' },
    })).json();
    const { trashGeneration, version } = trash.find(({ id }: { id: string }) => id === docs[0].document_id);
    const response = await page.request.delete(`${ADMIN_ORIGIN}/api/owner/documents/${docs[0].document_id}`, {
      headers: { 'x-my-library-client': 'console', origin: ADMIN_ORIGIN, 'sec-fetch-site': 'same-origin' },
      data: { confirmTitle: docs[0].title, expectedVersion: version, expectedTrashGeneration: trashGeneration },
    });
    expect(response.ok(), await response.text()).toBe(true);
    await returnToPage(page);
    await expect(toast(page)).toContainText(`「${docs[0].title}」は完全に削除されました`);
    await expect(documentRow(page, docs[0].document_id)).toHaveCount(0);
    if (isMobile) await expect(page.locator('body')).not.toHaveClass(/reading/);
    else await expect(openTitle(page)).not.toHaveText(docs[0].title);
  });

  test('a document restored on another device can be read on in the trash', async ({ ownerPage: page }) => {
    const { docs: [doc] } = await publishProject('別端末で復元', ['戻る資料']);
    await trashElsewhere(page, doc.document_id);
    await page.goto(ADMIN_ORIGIN);
    await openTrash(page);
    await openRow(page, doc.document_id);
    await expect(readerFrame(page).locator('h1')).toHaveText(doc.title);
    await expect(readButton(page)).toBeHidden();
    const response = await page.request.post(`${ADMIN_ORIGIN}/api/owner/documents/${doc.document_id}/restore`, {
      headers: { 'x-my-library-client': 'console', origin: ADMIN_ORIGIN, 'sec-fetch-site': 'same-origin' },
      data: { expectedVersion: 1, expectedTrashGeneration: 1 },
    });
    expect(response.ok(), await response.text()).toBe(true);
    await returnToPage(page);
    await expect(readButton(page)).toBeVisible();
    await expect(page.locator('#reader-restore')).toBeHidden();
    await expect(openTitle(page)).toHaveText(doc.title);
  });

  test('a read mark saved on the second try can be undone from the next document', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('次へ進んだ後', ['次の資料', '読んだ資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, docs[0].document_id);
    await expect(readerFrame(page).locator('h1')).toHaveText(docs[0].title);
    await page.route(patchState, (route) => route.fulfill({ status: 500, json: { error: '保存できない状態' } }));
    await afterDoublePressGuard(page);
    await readButton(page).click();
    await expect(openTitle(page)).toHaveText(docs[1].title);
    await expect(toast(page)).toContainText(`「${docs[0].title}」の既読状態を保存できませんでした`);
    // Nothing was saved, so there is nothing to undo yet.
    await page.keyboard.press('ControlOrMeta+z');
    await expect(openTitle(page)).toHaveText(docs[1].title);
    await page.unroute(patchState);
    await toast(page).getByRole('button', { name: '再試行' }).click();
    await expect(toast(page)).toContainText(`既読：${docs[0].title}`);
    await expect(unreadMark(documentRow(page, docs[0].document_id))).toHaveCount(0);
    await toast(page).getByRole('button', { name: '元に戻す' }).click();
    await expect(openTitle(page)).toHaveText(docs[0].title);
    await expect(unreadMark(documentRow(page, docs[0].document_id))).toHaveCount(1);
  });

  test('a read mark saved on the second try can be undone', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('二度目', ['最後の未読']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await expect(readerFrame(page).locator('h1')).toHaveText(doc.title);
    await page.route(patchState, (route) => route.fulfill({ status: 500, json: { error: '保存できない状態' } }));
    await afterDoublePressGuard(page);
    await readButton(page).click();
    await expect(toast(page)).toContainText('保存できませんでした');
    await page.unroute(patchState);
    await toast(page).getByRole('button', { name: '再試行' }).click();
    await expect(toast(page)).toContainText('既読にしました');
    await toast(page).getByRole('button', { name: '元に戻す' }).click();
    await expect(unreadMark(documentRow(page, doc.document_id))).toHaveCount(1);
  });
});

test.describe('On a Mac', () => {
  test.use(desktop);

  test('two quick presses of M read one document', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('連打', ['三番', '二番', '一番']);
    await page.clock.install();
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, docs[0].document_id);
    await onScreen(page, docs[0].title);
    // A slow load must not consume the double-press interval or be the reason M is ignored.
    await page.clock.pauseAt(new Date(Date.now() + 1000));
    await page.keyboard.press('m');
    await onScreen(page, docs[1].title);
    await page.clock.runFor(150);
    await page.keyboard.press('m');
    await expect(openTitle(page)).toHaveText(docs[1].title);
    await page.clock.runFor(450);
    await expect(openTitle(page)).toHaveText(docs[1].title);
    await expect(page.locator('[data-filter="unread"] .n')).toHaveText('2');
    await page.keyboard.press('m');
    await page.clock.resume();
    await expect(openTitle(page)).toHaveText(docs[2].title);
  });

  test('the key that confirms a Japanese conversion in Safari stays in the search', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('変換', ['後の資料', '先の資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, docs[0].document_id);
    await expect(openTitle(page)).toHaveText(docs[0].title);
    const field = page.locator('#q');
    await field.fill('資料');
    await expect(page.locator('.row-wrap')).toHaveCount(2);
    // Safari sends this key after the end of the conversion, marked only by its key code.
    for (const key of ['Enter', 'Escape']) {
      await field.evaluate((el, name) => el.dispatchEvent(new KeyboardEvent('keydown', {
        key: name, keyCode: 229, bubbles: true, cancelable: true,
      })), key);
      await expect(field).toBeFocused();
      await expect(field).toHaveValue('資料');
    }
    await field.press('Enter');
    await expect(field).not.toBeFocused();
  });

  test('a file can be dropped anywhere once it was dragged over the list', async ({ ownerPage: page }) => {
    const { docs: [doc] } = await publishProject('重ねる', ['開いている資料']);
    await page.goto(ADMIN_ORIGIN);
    await documentRow(page, doc.document_id).locator('a.row').click();
    await expect(readerFrame(page).locator('h1')).toHaveText(doc.title);
    const under = () => page.evaluate(() => {
      const { left, top, width, height } = document.getElementById('stage')!.getBoundingClientRect();
      return document.elementFromPoint(left + width / 2, top + height / 2)?.closest('iframe, #drop-overlay')?.tagName;
    });
    expect(await under()).toBe('IFRAME');
    await page.locator('#list').evaluate((list) => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(['x'], 'a.html', { type: 'text/html' }));
      list.dispatchEvent(new DragEvent('dragenter', { bubbles: true, cancelable: true, dataTransfer }));
    });
    expect(await under()).toBe('DIV');
  });

  test('without a usable list the open document can still be marked as read', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('一覧なし', ['読んでいる資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await expect(readerFrame(page).locator('h1')).toHaveText(doc.title);
    const listing = `${ADMIN_ORIGIN}/api/owner/documents?*`;
    await page.route(listing, (route) => route.fulfill({ status: 500, json: { error: '一覧が読めない状態' } }));
    await returnToPage(page);
    await expect(page.locator('#tiles')).toContainText('一覧が読めない状態');
    await afterDoublePressGuard(page);
    await page.keyboard.press('m');
    await expect(toast(page)).toContainText('既読にしました');
    await expect(readButton(page)).toHaveText('既読');
    await page.unroute(listing);
  });

  test('the keyboard moves through the list, reads, marks and widens', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('キー操作', ['三番', '二番', '一番']);
    const rows = docs.map((doc) => documentRow(page, doc.document_id));
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await expect(page.locator('#stage iframe')).toHaveCount(0);
    await page.keyboard.press('j');
    await expect(rows[0].locator('a.row')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(openTitle(page)).toHaveText(docs[0].title);
    await page.keyboard.press('j');
    await page.keyboard.press('ArrowDown');
    await expect(openTitle(page)).toHaveText(docs[2].title);
    await page.keyboard.press('k');
    await expect(openTitle(page)).toHaveText(docs[1].title);
    await expect(readerFrame(page).locator('h1')).toHaveText(docs[1].title);
    await expect(unreadMark(rows[1])).toBeVisible();

    await page.keyboard.press('s');
    await expect(favoriteMark(rows[1])).toBeVisible();
    await page.keyboard.press('m');
    await expect(unreadMark(rows[1])).toHaveCount(0);
    await expect(openTitle(page)).toHaveText(docs[2].title);

    await page.keyboard.press('f');
    await expect(page.locator('#list')).toHaveAttribute('inert', '');
    await expect(page.locator('#list')).toBeHidden();
    expect((await page.locator('#pane').boundingBox())!.width).toBeGreaterThan(1200);
    await page.keyboard.press('Escape');
    await expect(page.locator('#list')).toBeVisible();

    // Keys typed into the search are text, and Escape gives the list back.
    await page.keyboard.press('/');
    await page.keyboard.type(docs[0].title);
    await expect(page.locator('#q')).toHaveValue(docs[0].title);
    await expect(page.locator('.row-wrap')).toHaveCount(1);
    await expect(page.locator('#pane')).toBeHidden();
    await expect(unreadMark(rows[0])).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('.row-wrap')).toHaveCount(3);
    await expect(page.locator('#q')).toHaveValue('');
  });

  test('a right click opens the menu of that row and leaves the open document alone', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('右クリック', ['離れた資料', '開いている資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, docs[0].document_id);
    await expect(openTitle(page)).toHaveText(docs[0].title);
    const other = documentRow(page, docs[1].document_id);
    await other.locator('.t').click({ button: 'right' });
    await expect(page.locator('#menu-title')).toHaveText(docs[1].title);
    await pressMenuItem(page.locator('#menu-read-toggle'));
    await expect(unreadMark(other)).toHaveCount(0);
    await expect(openTitle(page)).toHaveText(docs[0].title);
    // With a modifier the row is an ordinary link.
    const [tab] = await Promise.all([
      page.context().waitForEvent('page'), other.locator('a.row').click({ modifiers: ['ControlOrMeta'] }),
    ]);
    await tab.waitForURL(docs[1].url);
    await tab.close();
    await expect(openTitle(page)).toHaveText(docs[0].title);
  });

  test('a reload keeps the list, its position and the open document', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('再読み込み', Array.from({ length: 18 }, (_, i) => `資料 ${i}`));
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await expect(page.locator('.row-wrap')).toHaveCount(18);
    const row = documentRow(page, docs[12].document_id);
    await row.locator('a.row').click();
    await expect(readerFrame(page).locator('h1')).toHaveText(docs[12].title);
    const top = () => page.locator('#scroll').evaluate((el) => el.scrollTop);
    const position = await top();
    expect(position).toBeGreaterThan(0);
    await page.reload();
    await expect(page.locator('#scope-open span')).toHaveText(project);
    await expect(openTitle(page)).toHaveText(docs[12].title);
    await expect(row.locator('a.row')).toHaveAttribute('aria-current', 'true');
    expect(Math.abs(await top() - position)).toBeLessThanOrEqual(2);
  });

  test('dragging a file over the list offers to add it', async ({ ownerPage: page }) => {
    await page.goto(ADMIN_ORIGIN);
    await expect(page.locator('#list-count')).toHaveText(/\d+件/);
    await page.locator('#list').evaluate((list) => {
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(new File(['<title>落とした資料</title><p>本文</p>'], 'dropped.html', { type: 'text/html' }));
      list.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
    });
    await expect(page.locator('#upload-modal-backdrop')).toBeVisible();
    await expect(page.locator('#upload-title-input')).toHaveValue('落とした資料');
  });

  test('a menu gives the focus back to its button only when the keyboard opened it', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('メニュー', ['開いている資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await expect(readerFrame(page).locator('h1')).toHaveText(doc.title);
    const button = page.locator('#reader-menu');
    // Read in the same turn: Space can follow before the page hears that the menu was closed.
    const focusAfterClosing = () => page.evaluate(() => {
      document.querySelector<HTMLDialogElement>('#row-menu')!.close();
      return document.activeElement!.id;
    });
    await button.click();
    expect(await focusAfterClosing()).toBe('pane');
    await button.press('Enter');
    expect(await focusAfterClosing()).toBe('reader-menu');
  });

  test('going back undoes a jump within a document beside the list, also in a narrow window', async ({ ownerPage: page }) => {
    await page.setViewportSize({ width: 1000, height: 700 });
    const { project, docs: [doc] } = await publishProject('横の目次', ['目次のある資料'], linkedDocument);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await readerFrame(page).getByText('末尾へ').click();
    await expect(readerFrame(page).locator('h2')).toBeInViewport();
    await stepBack(page);
    await expect(readerFrame(page).locator('h1')).toBeInViewport();
    await expect(page).toHaveURL(`${ADMIN_ORIGIN}/`);
    await expect(openTitle(page)).toHaveText(doc.title);
  });

  test('a PDF opened many documents ago is still known by its version', async ({ ownerPage: page, context }) => {
    const { project } = await publishProject('間の資料', Array.from({ length: 21 }, (_, i) => `間 ${i}`));
    const pdf = await addPdf(page, '最初の時刻表', project);
    await stubPdf(context, pdf.id);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, pdf.id);
    const popup = page.waitForEvent('popup');
    await page.getByRole('link', { name: 'PDF を開く' }).click();
    await (await popup).close();
    for (let i = 20; i >= 0; i--) {
      await page.keyboard.press('j');
      await expect(readerFrame(page).locator('h1')).toHaveText(`間 ${i}`);
    }
    await savePdf(page, 2, 'PUT', `/${pdf.id}/content`, { expectedVersion: 1 });
    await page.reload();
    await openRow(page, pdf.id);
    await expect(page.getByRole('button', { name: '更新されました。最新版を開く' })).toBeVisible();
  });

  test('the notice about a new version goes away with the last document', async ({ ownerPage: page }) => {
    const { docs: [doc] } = await publishProject('最後の更新', ['更新される一件']);
    await onlyThisDocument(page, doc.document_id);
    await page.goto(ADMIN_ORIGIN);
    await openRow(page, doc.document_id);
    await expect(readerFrame(page).locator('h1')).toHaveText(doc.title);
    await writeDocument('update_document', { document_id: doc.document_id, html: sampleDocumentHtml(doc.title, '改訂') });
    await returnToPage(page);
    await expect(newerButton(page)).toBeVisible();
    await page.locator('#reader-menu').click();
    await pressMenuItem(page.locator('#menu-delete'));
    await expect(toast(page)).toContainText('ゴミ箱に移動しました');
    await expect(page.locator('#reader-bar')).toBeHidden();
    await expect(newerButton(page)).toHaveCount(0);
  });

  test('the last document going to the trash ends the full screen', async ({ ownerPage: page }) => {
    const { docs: [doc] } = await publishProject('最後', ['最後の一件']);
    await onlyThisDocument(page, doc.document_id);
    await page.goto(ADMIN_ORIGIN);
    await openRow(page, doc.document_id);
    await expect(readerFrame(page).locator('h1')).toHaveText(doc.title);
    await page.locator('#reader-wide').click();
    await page.locator('#reader-menu').click();
    await pressMenuItem(page.locator('#menu-delete'));
    await expect(toast(page)).toContainText('ゴミ箱に移動しました');
    await expect(page.locator('#upload-open')).toBeVisible();
    await expect(page.locator('#tiles')).toContainText('まだ');
  });

  test('a press in the document moves the keyboard there, also right after typing a search', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('移る', ['入力欄のある資料'], () => inputDocument());
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await expect(readerFrame(page).locator('h1')).toBeVisible();
    await (await searchField(page)).click();
    await page.keyboard.type('入');
    await page.waitForTimeout(250);
    await readerFrame(page).locator('input').click();
    await page.keyboard.type('123', { delay: 60 });
    await expect(readerFrame(page).locator('input')).toHaveValue('123');
    await expect(page.locator('#q')).toHaveValue('入');
  });

  test('a PDF counts as read in the version that was opened, whichever way', async ({ ownerPage: page, context }) => {
    const title = `二つの開き方-${crypto.randomUUID().slice(0, 8)}`;
    const pdf = await addPdf(page, title, title);
    await stubPdf(context, pdf.id);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, title);
    await openRow(page, pdf.id);
    const row = documentRow(page, pdf.id);
    const opened = async (press: () => Promise<void>) => {
      const popup = context.waitForEvent('page');
      await press();
      await (await popup).close();
    };
    const mark = async () => {
      await afterDoublePressGuard(page);
      await readButton(page).click();
    };
    await opened(() => row.locator('a.row').click({ modifiers: ['ControlOrMeta'] }));
    await savePdf(page, 2, 'PUT', `/${pdf.id}/content`, { expectedVersion: 1 });
    await returnToPage(page);
    const latest = page.getByRole('button', { name: '更新されました。最新版を開く' });
    await expect(latest).toBeVisible();
    // The right button only opens the browser's menu.
    await page.getByRole('link', { name: 'PDF を開く' }).click({ button: 'right' });
    await expect(latest).toBeVisible();
    await mark();
    await expect(toast(page)).toContainText('既読にしませんでした');
    await expect(unreadMark(row)).toHaveCount(1);
    await opened(() => latest.click());
    await expect(latest).toHaveCount(0);

    // A version saved from here is no news.
    await page.locator('#reader-menu').click();
    await pressMenuItem(page.locator('#menu-replace'));
    await page.locator('#upload-file-input').setInputFiles({ name: 'v3.pdf', mimeType: 'application/pdf', buffer: samplePdf(3) });
    await page.locator('#upload-submit').click();
    await expect(toast(page)).toContainText('差し替えました（v3）');
    await expect(latest).toHaveCount(0);
    await mark();
    await expect(unreadMark(row)).toHaveCount(0);
  });

  test('a collapsed list stays out of the way on reload until search brings it back', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('長いプロジェクト名'.repeat(8), ['開いた資料']);
    await page.setViewportSize({ width: 1000, height: 480 });
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await onScreen(page, doc.title);
    await page.keyboard.press('f');
    await page.reload();
    await onScreen(page, doc.title);
    await expect(page.getByRole('button', { name: '一覧を表示', expanded: false })).toBeVisible();
    await expect(page.locator('#list')).toHaveAttribute('inert', '');
    const name = await page.locator('#reader-name span').boundingBox();
    expect(name!.x + name!.width).toBeLessThan((await readButton(page).boundingBox())!.x);
    await page.keyboard.press('/');
    await expect(page.locator('#q')).toBeFocused();
    await expect(page.getByRole('button', { name: '一覧を折りたたむ', expanded: true })).toBeVisible();
  });

  test('a reload in full view shows the list when the document is gone', async ({ ownerPage: page }) => {
    const { docs: [doc] } = await publishProject('全画面の復元', ['消える一件']);
    await page.goto(ADMIN_ORIGIN);
    await (await searchField(page)).fill(`${doc.project} ${doc.title}`);
    await expect(page.locator('.row-wrap')).toHaveCount(1);
    await openRow(page, doc.document_id);
    await expect(openTitle(page)).toHaveText(doc.title);
    await page.locator('#q').press('Enter');
    await page.keyboard.press('f');
    await expect(page.locator('#list')).toBeHidden();
    await trashElsewhere(page, doc.document_id);
    await page.reload();
    await expect(page.locator('#q')).toBeVisible();
    await expect(page.locator('#tiles')).toContainText(`「${doc.project} ${doc.title}」は見つかりませんでした`);
  });
});

test.describe('On an iPhone', () => {
  test.use(mobile);

  test('a document chosen sideways stays open upright until Back returns to its row', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('横向きの選択', ['選んだ資料', '最初のカード']);
    const upright = page.viewportSize()!;
    const sideways = { width: upright.height, height: upright.width };
    await page.setViewportSize(sideways);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await expect(page.locator('#pane')).toBeHidden();
    await openRow(page, docs[1].document_id);
    await expect(readerFrame(page).locator('h1')).toHaveText(docs[1].title);
    await page.setViewportSize(upright);
    await expect(page.locator('body')).toHaveClass(/reading/);
    await expect(readerFrame(page).locator('h1')).toHaveText(docs[1].title);
    await stepBack(page);
    await expect(page.locator('body')).not.toHaveClass(/reading/);
    await expect(documentRow(page, docs[1].document_id).locator('a.row')).toBeFocused();
    await expect(page).toHaveURL(`${ADMIN_ORIGIN}/`);
    // Merely turning the phone again does not select anything.
    await page.setViewportSize(sideways);
    await expect(page.locator('#pane')).toHaveJSProperty('inert', true);
    await page.setViewportSize(upright);
    await expect(page.locator('#pane')).toHaveJSProperty('inert', true);
    await expect(page.locator('body')).not.toHaveClass(/reading/);
  });

  for (const interruption of ['reload', 'search', 'read and undo', 'trash and undo', 'trash preview']) {
    test(`a sideways choice survives a ${interruption} before the phone turns upright`, async ({ ownerPage: page }) => {
      const { project, docs } = await publishProject('横向きの続き', ['縦でも読む資料', '検索で出る資料']);
      if (interruption === 'trash preview') await trashElsewhere(page, docs[0].document_id);
      const upright = page.viewportSize()!;
      await page.setViewportSize({ width: 1024, height: 768 });
      await page.goto(ADMIN_ORIGIN);
      await chooseScope(page, project);
      await openRow(page, docs[1].document_id);
      await expect(readerFrame(page).locator('h1')).toHaveText(docs[1].title);
      if (interruption === 'reload') await page.reload();
      else if (interruption === 'read and undo') {
        await afterDoublePressGuard(page);
        await readButton(page).click();
        await expect(openTitle(page)).toHaveText(docs[0].title);
        await toast(page).getByRole('button', { name: '元に戻す' }).click();
      } else if (interruption === 'trash and undo') {
        await chooseInBarMenu(page, 'delete');
        await expect(openTitle(page)).toHaveText(docs[0].title);
        await toast(page).getByRole('button', { name: '元に戻す' }).click();
      } else if (interruption === 'trash preview') {
        await openTrash(page);
        await openRow(page, docs[0].document_id);
        await expect(readerFrame(page).locator('h1')).toHaveText(docs[0].title);
        await page.locator('#trash-close').click();
      } else {
        await (await searchField(page)).fill(docs[0].title);
        await expect(documentRow(page, docs[0].document_id)).toBeVisible();
        await expect(readerFrame(page).locator('h1')).toHaveText(docs[1].title);
        await page.locator('#search-clear').click();
      }
      await expect(readerFrame(page).locator('h1')).toHaveText(docs[1].title);
      await page.setViewportSize(upright);
      await expect(page.locator('body')).toHaveClass(/reading/);
      await expect(readerFrame(page).locator('h1')).toHaveText(docs[1].title);
      await stepBack(page);
      await expect(documentRow(page, docs[1].document_id).locator('a.row')).toBeFocused();
    });
  }

  for (const first of ['upright', 'sideways']) {
    test(`search results do not replace a document chosen ${first} on a turn`, async ({ ownerPage: page }) => {
      const { project, docs: [preview, chosen] } = await publishProject('回転中の検索', ['元の資料', '検索に一致する資料']);
      const upright = page.viewportSize()!;
      const sideways = { width: 1024, height: 768 };
      if (first === 'sideways') await page.setViewportSize(sideways);
      await page.goto(`${ADMIN_ORIGIN}/favicon.ico`);
      await page.goto(ADMIN_ORIGIN);
      await chooseScope(page, project);
      await openRow(page, chosen.document_id);
      await expect(readerFrame(page).locator('h1')).toHaveText(chosen.title);
      await page.setViewportSize(sideways);
      await expect(page.locator('#list')).toHaveJSProperty('inert', false);
      await (await searchField(page)).fill(preview.title);
      await expect(documentRow(page, preview.document_id)).toBeVisible();
      await expect(readerFrame(page).locator('h1')).toHaveText(chosen.title);
      await page.setViewportSize(upright);
      await expect(page.locator('#pane')).toHaveJSProperty('inert', false);
      await expect.poll(() => page.evaluate(() => Boolean(history.state?.reading))).toBe(true);
      await leaveReader(page);
      await page.locator('#search-clear').click();
      await expect(documentRow(page, chosen.document_id)).toHaveClass(/now/);
      await page.setViewportSize(sideways);
      await expect(page.locator('#pane')).toHaveJSProperty('inert', true);
      await page.goBack();
      await expect(page).toHaveURL(`${ADMIN_ORIGIN}/favicon.ico`);
    });
  }

  test('a document uploaded sideways stays open when the phone turns upright', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('横向きで追加', ['追加前の資料']);
    const upright = page.viewportSize()!;
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await expect(readerFrame(page).locator('h1')).toHaveText(doc.title);
    await page.setViewportSize({ width: 1024, height: 768 });
    await page.locator('#upload-open').click();
    const title = '横向きで追加した資料';
    await page.locator('#upload-file-input').setInputFiles({
      name: 'added.html', mimeType: 'text/html', buffer: Buffer.from(sampleDocumentHtml(title, '新しい本文')),
    });
    await page.locator('#upload-submit').click();
    await expect(readerFrame(page).locator('h1')).toHaveText(title);
    await page.setViewportSize(upright);
    await expect(page.locator('body')).toHaveClass(/reading/);
    await expect(readerFrame(page).locator('h1')).toHaveText(title);
    await stepBack(page);
    await expect(page.locator('a.row').filter({ hasText: title })).toBeFocused();
  });

  test('trashing sideways returns to the cards and leaves the list visible upright', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('横向きで整理', ['隣にあった資料', '片付ける資料']);
    const upright = page.viewportSize()!;
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, docs[0].document_id);
    await expect(readerFrame(page).locator('h1')).toHaveText(docs[0].title);
    await page.setViewportSize({ width: upright.height, height: upright.width });
    await expect(page.locator('#list')).toHaveJSProperty('inert', true);
    await chooseInBarMenu(page, 'delete');
    await expect(page.locator('#pane')).toHaveJSProperty('inert', true);
    await page.setViewportSize(upright);
    await expect(page.locator('#pane')).toHaveJSProperty('inert', true);
    await expect.poll(() => page.evaluate(() => Boolean(history.state?.reading))).toBe(false);
    await expect(documentRow(page, docs[1].document_id)).toBeVisible();
  });

  for (const first of ['upright', 'sideways']) {
    test(`a document opened ${first} and left sideways resumes upright with a single step back`, async ({ ownerPage: page }) => {
      const { project, docs } = await publishProject('画面を復元', ['読んでいた資料', '最初の資料']);
      const upright = page.viewportSize()!;
      const sideways = { width: upright.height, height: upright.width };
      if (first === 'sideways') await page.setViewportSize(sideways);
      await page.goto(ADMIN_ORIGIN);
      await chooseScope(page, project);
      await openRow(page, docs[1].document_id);
      await expect(readerFrame(page).locator('h1')).toHaveText(docs[1].title);
      await page.setViewportSize(sideways);
      await expect(page.locator('body')).toHaveClass(/reading/);
      const ready = gate();
      await page.route(`${ADMIN_ORIGIN}/console.js`, async (route) => {
        await ready.passed;
        await route.continue();
      }, { times: 1 });
      await page.reload({ waitUntil: 'commit' });
      await page.setViewportSize(upright);
      ready.open();
      await expect(page.locator('body')).toHaveClass(/reading/);
      await expect(readerFrame(page).locator('h1')).toHaveText(docs[1].title);
      await stepBack(page);
      await expect(documentRow(page, docs[1].document_id).locator('a.row')).toBeFocused();
      expect(await page.evaluate(() => Boolean(history.state?.reading))).toBe(false);
    });
  }

  test('the document covers the list, and going back returns to its row', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('戻る', ['後の一件', '先の一件']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    const row = documentRow(page, docs[1].document_id);
    await row.locator('a.row').tap();
    await expect(page.locator('body')).toHaveClass(/reading/);
    await expect(readerFrame(page).locator('h1')).toHaveText(docs[1].title);
    await expect(page.locator('#reader-bar')).toBeInViewport({ ratio: 1 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);

    // A reload stays in the document. The browser's back leaves it without leaving the page.
    await page.reload();
    await expect(page.locator('body')).toHaveClass(/reading/);
    await expect(readerFrame(page).locator('h1')).toHaveText(docs[1].title);
    await page.goBack();
    await expect(page.locator('body')).not.toHaveClass(/reading/);
    await expect(page).toHaveURL(`${ADMIN_ORIGIN}/`);
    await expect(page.locator('#scope-open span')).toHaveText(project);
    await expect(row).toBeInViewport();

    await documentRow(page, docs[0].document_id).locator('a.row').tap();
    await expect(readerFrame(page).locator('h1')).toHaveText(docs[0].title);
    await page.locator('#reader-back').tap();
    await expect(page.locator('body')).not.toHaveClass(/reading/);
    await expect(documentRow(page, docs[0].document_id).locator('a.row')).toBeFocused();
    await expect.poll(() => page.evaluate(() => history.state?.reading ?? null)).toBeNull();
  });

  test('a long press opens the menu without opening the document', async ({ ownerPage: page }) => {
    const { docs: [doc] } = await publishProject('長押し', ['長く押す資料']);
    await page.goto(ADMIN_ORIGIN);
    const row = documentRow(page, doc.document_id);
    await expect(row).toBeVisible();
    await row.locator('a.row').evaluate((el) => {
      const { left, top } = el.getBoundingClientRect();
      const touch = { bubbles: true, cancelable: true, pointerId: 7, pointerType: 'touch', isPrimary: true, button: 0, clientX: left + 40, clientY: top + 20 };
      el.dispatchEvent(new PointerEvent('pointerdown', touch));
    });
    await expect(page.locator('#menu-title')).toHaveText(doc.title);
    await expect(page.locator('body')).not.toHaveClass(/reading/);
    await page.locator('body').evaluate((el) => el.dispatchEvent(new PointerEvent('pointerup', {
      bubbles: true, pointerId: 7, pointerType: 'touch', isPrimary: true,
    })));
    await expect(page.locator('#row-menu')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('#row-menu')).toBeHidden();
    await chooseInRowMenu(row, 'favorite');
    await expect(favoriteMark(row)).toBeVisible();
  });

  test('a document restored in the trash can be left with the button that says so', async ({ ownerPage: page }) => {
    const { docs: [doc] } = await publishProject('復元', ['戻す資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseInRowMenu(documentRow(page, doc.document_id), 'delete');
    await expect(toast(page)).toContainText('ゴミ箱に移動しました');
    await openTrash(page);
    await documentRow(page, doc.document_id).locator('a.row').tap();
    await page.locator('#reader-restore').tap();
    await expect(readButton(page)).toHaveText('既読にして戻る');
    await onScreen(page, doc.title);
    await afterDoublePressGuard(page);
    await readButton(page).tap();
    await expect(page.locator('body')).not.toHaveClass(/reading/);
    await expect(toast(page)).toContainText('既読にしました');
  });

  test('going back to a document that was just read shows it as read', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('行き来', ['二番', '一番']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await page.locator('[data-filter="unread"]').tap();
    await documentRow(page, docs[0].document_id).locator('a.row').tap();
    await expect(readerFrame(page).locator('h1')).toHaveText(docs[0].title);
    await afterDoublePressGuard(page);
    await readButton(page).tap();
    await expect(readerFrame(page).locator('h1')).toHaveText(docs[1].title);
    await expect(documentRow(page, docs[0].document_id)).toHaveCount(0);
    await chooseInBarMenu(page, 'prev');
    await expect(readerFrame(page).locator('h1')).toHaveText(docs[0].title);
    await expect(readButton(page)).toHaveText('次の未読へ');
  });

  test('turning the phone keeps the list in its place, and going back sideways counts', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('回転', Array.from({ length: 16 }, (_, i) => `資料 ${i}`));
    const upright = page.viewportSize()!;
    const sideways = { width: upright.height, height: upright.width };
    const top = () => page.locator('#scroll').evaluate((el) => el.scrollTop);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await expect(page.locator('.row-wrap')).toHaveCount(16);
    await page.locator('#scroll').evaluate((el) => el.scrollTo(0, 200));
    await page.setViewportSize(sideways);
    await expect(page.locator('#pane')).toHaveJSProperty('inert', true);
    expect(await top()).toBe(200);
    await page.setViewportSize(upright);
    expect(await top()).toBe(200);

    await documentRow(page, docs[4].document_id).locator('a.row').tap();
    await expect(page.locator('body')).toHaveClass(/reading/);
    await page.setViewportSize(sideways);
    await expect(page.locator('body')).toHaveClass(/reading/);
    await page.setViewportSize(upright);
    await expect(page.locator('body')).toHaveClass(/reading/);
    await page.setViewportSize(sideways);
    await page.goBack();
    await page.setViewportSize(upright);
    await expect(page.locator('body')).not.toHaveClass(/reading/);
    await expect(page).toHaveURL(`${ADMIN_ORIGIN}/`);
  });

  test('going back counts even before the page hears that the phone was turned', async ({ ownerPage: page }) => {
    // Let matches reflect the real viewport, but deliver the notification only after Back.
    await page.addInitScript(() => {
      if (window !== top) return;
      const match = window.matchMedia.bind(window);
      window.matchMedia = (query) => {
        const list = match(query);
        if (query !== '(max-width: 759px)') return list;
        list.addEventListener('change', (event) => {
          if (!event.isTrusted) return;
          event.stopImmediatePropagation();
          const root = document.documentElement;
          root.dataset.pendingTurn = String(event.matches);
          document.addEventListener('report-turn', () => {
            delete root.dataset.pendingTurn;
            list.dispatchEvent(new MediaQueryListEvent('change', { matches: event.matches, media: event.media }));
            root.dataset.turns = String(Number(root.dataset.turns ?? 0) + 1);
          }, { once: true });
        });
        return list;
      };
    });
    const { project, docs } = await publishProject('回転の知らせ', ['後の資料', '先の資料']);
    const upright = page.viewportSize()!;
    const root = page.locator('html');
    const reportTurn = () => page.evaluate(() => document.dispatchEvent(new Event('report-turn')));
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await documentRow(page, docs[1].document_id).locator('a.row').tap();
    await expect(page.locator('body')).toHaveClass(/reading/);
    await page.setViewportSize({ width: upright.height, height: upright.width });
    await expect(root).toHaveAttribute('data-pending-turn', 'false');
    await page.goBack();
    expect(await page.evaluate(() => Boolean(history.state?.reading))).toBe(false);
    await expect(root).not.toHaveAttribute('data-turns');
    await reportTurn();
    await expect(root).toHaveAttribute('data-turns', '1');
    await page.setViewportSize(upright);
    await expect(root).toHaveAttribute('data-pending-turn', 'true');
    await reportTurn();
    await expect(root).toHaveAttribute('data-turns', '2');
    await expect(page.locator('body')).not.toHaveClass(/reading/);
    await expect(documentRow(page, docs[1].document_id)).toBeVisible();
  });

  test('going back closes a dialog together with the document', async ({ ownerPage: page }) => {
    const { docs: [doc] } = await publishProject('窓', ['窓を開く資料']);
    await page.goto(ADMIN_ORIGIN);
    await documentRow(page, doc.document_id).locator('a.row').tap();
    await page.locator('#reader-menu').tap();
    await pressMenuItem(page.locator('#menu-move'));
    await expect(page.locator('#move-modal-backdrop')).toBeVisible();
    await page.goBack();
    await expect(page.locator('body')).not.toHaveClass(/reading/);
    await expect(page.locator('dialog[open]')).toHaveCount(0);
  });

  for (const [name, size] of [['a narrow screen', { width: 320, height: 568 }], ['a low screen', { width: 667, height: 375 }]] as const) {
    test(`the buttons of the open document stay within ${name}`, async ({ ownerPage: page }) => {
      const { project, docs } = await publishProject('小さい画面', ['次の資料', '開く資料']);
      const pdf = await addPdf(page, '小さい画面の PDF', project);
      await page.setViewportSize(size);
      await page.goto(ADMIN_ORIGIN);
      await chooseScope(page, project);
      await documentRow(page, docs[0].document_id).locator('a.row').tap();
      await expect(readButton(page)).toHaveText('既読にして次へ');
      await expect(readButton(page)).toBeInViewport({ ratio: 1 });
      await leaveReader(page);
      await documentRow(page, pdf.id).locator('a.row').tap();
      await expect(page.getByRole('link', { name: 'PDF を開く' })).toBeInViewport({ ratio: 1 });
    });
  }

  test('going back leaves the document although a link in the one before was used', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('目次', ['後の資料', '先の資料'], linkedDocument);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, docs[0].document_id);
    await readerFrame(page).getByText('末尾へ').click();
    await expect(readerFrame(page).locator('h2')).toBeInViewport();
    await chooseInBarMenu(page, 'next');
    await expect(readerFrame(page).locator('h1')).toHaveText(docs[1].title);
    await page.goBack();
    await expect(page.locator('body')).not.toHaveClass(/reading/);
    await expect(page).toHaveURL(`${ADMIN_ORIGIN}/`);
  });

  test('a document learns that the phone was turned', async ({ ownerPage: page }) => {
    const { project, docs: [doc] } = await publishProject('回す目次', ['回す資料'], linkedDocument);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await openRow(page, doc.document_id);
    await expect(readerFrame(page).locator('h1')).toHaveText(doc.title);
    await page.setViewportSize({ width: 1024, height: 768 });
    await expect(page.locator('#list')).not.toHaveAttribute('inert', '');
    await readerFrame(page).getByText('末尾へ').click();
    await expect(readerFrame(page).locator('h2')).toBeInViewport();
    await stepBack(page);
    await expect(readerFrame(page).locator('h1')).toBeInViewport();
    await expect(openTitle(page)).toHaveText(doc.title);
  });

  test('a PDF opens in the same page after the phone is turned upright', async ({ ownerPage: page }) => {
    const upright = page.viewportSize()!;
    const title = `回す時刻表-${crypto.randomUUID().slice(0, 8)}`;
    const pdf = await addPdf(page, title, title);
    await page.setViewportSize({ width: upright.height, height: upright.width });
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, title);
    await openRow(page, pdf.id);
    const link = page.locator('.go-pdf');
    await expect(link).toHaveAttribute('target', '_blank');
    await page.setViewportSize(upright);
    await expect(page.locator('#list')).toHaveJSProperty('inert', true);
    await expect(link).toBeVisible();
    await expect(link).not.toHaveAttribute('target', '_blank');
  });

  test('a long project name leaves room for the favorites', async ({ ownerPage: page }) => {
    const { project, docs } = await publishProject('とても長い名前の付いたプロジェクトの資料置き場', ['資料']);
    await page.goto(ADMIN_ORIGIN);
    await chooseScope(page, project);
    await expect(documentRow(page, docs[0].document_id)).toBeVisible();
    const favorites = page.locator('[data-filter="favorite"]');
    await expect(favorites).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole('button', { name: '絞り込みを解除' })).toBeInViewport({ ratio: 1 });

    // The filter and favorites remain within reach even at 320 pixels.
    await page.setViewportSize({ width: 320, height: 568 });
    await expect(favorites).toBeInViewport({ ratio: 1 });
    await expect(page.locator('#scope-open')).toBeInViewport({ ratio: 1 });
    await favorites.tap();
    await expect(favorites).toHaveAttribute('aria-pressed', 'true');
    await expect(favorites).toBeVisible();
    await expect(page.locator('#scope-open')).toContainText(project);
  });
});
