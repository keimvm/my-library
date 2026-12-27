import { expect } from '@playwright/test';
import { test } from './fixtures.js';
import {
  ADMIN_ORIGIN, documentRow, pressMenuItem, writeDocument,
} from './helpers.js';

test.describe('AI service selection', () => {
  test('selects an AI service to ask about a document from the viewer and the console row menu', async ({ newOwnerContext }) => {
    const unique = Date.now().toString(36);
    const project = `質問検証-${unique}`;
    const title = `ChatGPT質問検証 & "引用"-${unique}`;
    const doc = await writeDocument('publish_html', {
      project,
      title,
      html: `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>質問</title></head><body><p>本文</p></body></html>`,
    });
    const metadata = [
      `タイトル: ${title}`,
      `プロジェクト: ${project}`,
      `URL: ${doc.url}`,
      '',
      '質問: ',
    ].join('\n');

    const context = await newOwnerContext();
    // Record clipboard writes: the pages deny clipboard-read via Permissions-Policy, so the copy
    // cannot be read back.
    await context.addInitScript(() => {
      const copied: string[] = [];
      Object.defineProperty(window, '__copied', { value: copied });
      if (navigator.clipboard) {
        navigator.clipboard.writeText = async (text: string) => { copied.push(text); };
      }
    });
    const services = [
      { name: 'ChatGPT', url: 'https://chatgpt.com/' },
      { name: 'Gemini', url: 'https://gemini.google.com/app' },
      { name: 'Claude', url: 'https://claude.ai/new' },
    ];
    for (const { url } of services) {
      await context.route(new URL(url).origin + '/**', route => route.fulfill({
        contentType: 'text/html', body: '<!doctype html><title>Chat stub</title>',
      }));
    }

    const page = await context.newPage();
    const dialog = page.getByRole('dialog', { name: '質問先を選択' });
    const rowMenu = documentRow(page, doc.document_id).locator('button[data-action="menu"]');
    for (const origin of ['viewer', 'admin']) {
      await page.goto(origin === 'viewer' ? doc.url : ADMIN_ORIGIN);
      for (const service of services) {
        if (origin === 'viewer') {
          await page.getByRole('button', { name: 'この資料についてAIに質問する' }).click();
        } else {
          await rowMenu.press('Enter');
          await pressMenuItem(page.getByRole('menuitem', { name: 'AIに質問する…' }));
        }
        await expect(dialog).toBeVisible();
        const [chatPage] = await Promise.all([
          context.waitForEvent('page'),
          dialog.getByRole('button', { name: service.name, exact: true }).click(),
        ]);
        await chatPage.waitForURL(url => url.origin === new URL(service.url).origin);
        const chatUrl = new URL(chatPage.url());
        const prompt = await page.evaluate(() => (window as unknown as { __copied: string[] }).__copied.at(-1));
        expect(prompt).toContain(`get_document ツール（document_id: "${doc.document_id}"）`);
        expect(prompt).toContain(metadata);
        if (service.name === 'ChatGPT') {
          expect(prompt).toMatch(/^@my-library-mcp /);
          expect(chatUrl.searchParams.get('prompt')).toBe(prompt);
        } else if (service.name === 'Claude') {
          expect(chatUrl.pathname).toBe('/new');
          expect(chatUrl.searchParams.get('q')).toBe(prompt);
        } else {
          expect(chatUrl.href).toBe(service.url);
        }
        await chatPage.close();
        await expect(dialog).toHaveCount(0);
      }
    }
    await page.goto(doc.url);
    const ask = page.getByRole('button', { name: 'この資料についてAIに質問する' });
    await ask.click();
    await dialog.getByRole('button', { name: '閉じる' }).click();
    await expect(dialog).toHaveCount(0);
    expect(context.pages()).toHaveLength(1);

    await page.evaluate(() => {
      navigator.clipboard.writeText = async () => { throw new Error('Clipboard unavailable'); };
    });
    await ask.click();
    const [gemini] = await Promise.all([
      context.waitForEvent('page'),
      dialog.getByRole('button', { name: 'Gemini' }).click(),
    ]);
    await gemini.close();
    await expect(page.getByRole('textbox', { name: '質問文' })).toHaveValue(new RegExp(doc.document_id));
  });
});
