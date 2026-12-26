import { expect } from '@playwright/test';
import { toolCall } from '../mcp.js';
import { test, desktop, mobile } from './fixtures.js';
import {
  ADMIN_ORIGIN,
  MCP_ENDPOINT,
  TEST_SERVICE_ID,
  TEST_SERVICE_SECRET,
  VIEWER_ORIGIN,
  documentRow,
  mcpPost,
  sampleDocumentHtml,
  writeDocument,
} from './helpers.js';

type DocumentResult = { isError?: boolean; structuredContent: Record<string, unknown> };
type SearchResult = { isError?: boolean; structuredContent: { documents: { document_id: string; url: string }[] } };

test.describe('Remote MCP and shared library', () => {
  test('get_document restarts a changed HTML revision without losing the BOM or splitting a character', async () => {
    const prefix = '\ufeff<p>\r\n'.padEnd(999, '日');
    const html = prefix + '𠮷野家\r\n</p>';
    const { document_id } = await writeDocument('publish_html', { title: '分割確認', project: 'MCP', html });
    const get = async (offset: number, expected_version?: number) => {
      const { json } = await mcpPost(toolCall(1, 'get_document', { document_id, offset, max_chars: 1000, expected_version }));
      return json.result as {
        isError?: boolean;
        content: Array<{ text: string }>;
        structuredContent: { html: string; version: number; chunk: { next_offset: number; has_more: boolean } };
      };
    };
    const first = (await get(0)).structuredContent;
    expect(first.html).toBe(prefix);
    expect(first.chunk.next_offset).toBe(prefix.length);

    const edit = await mcpPost(toolCall(2, 'edit_document', {
      document_id, expected_version: first.version, edits: [{ old_str: '野家', new_str: '田家' }],
    }));
    expect((edit.json.result as DocumentResult).structuredContent.version).toBe(2);
    const stale = await get(first.chunk.next_offset, first.version);
    expect(stale.isError).toBe(true);
    expect(JSON.parse(stale.content[0].text)).toMatchObject({ error: 'conflict', status: 409 });
    const restart = (await get(0)).structuredContent;
    expect(restart.version).toBe(2);
    const last = (await get(restart.chunk.next_offset, restart.version)).structuredContent;
    expect(last.chunk.has_more).toBe(false);
    expect(restart.html + last.html).toBe(html.replace('野家', '田家'));
  });

  test('a 5 MiB HTML file full of JSON escapes round-trips through both upload routes', async ({ ownerPage: page }) => {
    const start = '<pre>';
    const end = '</pre>';
    const html = start + '"'.repeat(5 * 1024 * 1024 - start.length - end.length) + end;
    const payload = { title: 'エスケープ', project: '容量確認', html };
    const { document_id: id } = await writeDocument('publish_html', payload);
    const headers = { 'x-my-library-client': 'console', origin: ADMIN_ORIGIN, 'sec-fetch-site': 'same-origin' };
    const created = await page.request.post(`${ADMIN_ORIGIN}/api/owner/documents`, { headers, data: payload });
    expect(created.status()).toBe(201);
    for (const docId of [id, (await created.json()).document.id]) {
      const download = await page.request.get(`${ADMIN_ORIGIN}/d/${docId}/download`);
      expect(download.status()).toBe(200);
      expect((await download.body()).equals(Buffer.from(html))).toBe(true);
    }
  });

  test('rejects unauthenticated, wrong-token, and service-token requests to /mcp', async () => {
    const noAuth = await fetch(MCP_ENDPOINT, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    expect(noAuth.status).toBe(401);

    const wrongToken = await mcpPost(
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { authorization: 'Bearer wrong-token' },
    );
    expect(wrongToken.status).toBe(403);

    const svcTokenRes = await fetch(MCP_ENDPOINT, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'cf-access-client-id': TEST_SERVICE_ID,
        'cf-access-client-secret': TEST_SERVICE_SECRET,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }),
    });
    expect(svcTokenRes.status).toBe(403);
  });

  test('search_documents matches a 300-character Japanese keyword literally through its last character', async () => {
    const project = `長文検索-${Date.now().toString(36)}`;
    const prefix = '検索語'.repeat(99) + '%_';
    const title = '長文の部分一致';
    const doc = await writeDocument('publish_html', {
      project, title, html: sampleDocumentHtml(title, `前文${prefix}末後文`),
    });
    const search = async (query: string) => {
      const { json } = await mcpPost(toolCall(1, 'search_documents', { project, query }));
      const result = json.result as SearchResult;
      expect(result.isError).not.toBe(true);
      return result.structuredContent.documents.map((item) => item.document_id);
    };
    expect(await search(prefix + '末')).toEqual([doc.document_id]);
    expect(await search(prefix + '%')).toEqual([]);
    expect(await search(prefix + '_')).toEqual([]);
  });

  test('publishes via MCP, reflects immediately in console and PC/mobile viewer, searches in Japanese, gets, and updates', async ({ newOwnerContext }) => {
    const suffix = Date.now().toString(36);
    const project = `MCP検証-${suffix}`;
    const titleV1 = `MCP連携アーキテクチャ-${suffix}`;
    const titleV2 = `MCP連携アーキテクチャ改訂-${suffix}`;
    const bodyKeyword = `ステートレス検索語${suffix}`;

    await test.step('Initialize MCP and check the tool list', async () => {
      const init = await mcpPost({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'playwright-mcp-client', version: '1.0.0' },
        },
      });
      expect(init.status).toBe(200);

      const listTools = await mcpPost({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
      expect(listTools.status).toBe(200);
      const toolNames = ((listTools.json.result as { tools: Array<{ name: string }> }).tools).map((t) => t.name).sort();
      expect(toolNames).toEqual(['edit_document', 'get_document', 'publish_html', 'search_documents', 'update_document']);
    });

    const htmlV1 = sampleDocumentHtml(
      titleV1,
      `本レポートでは ${bodyKeyword} を含むCloudflare無料枠の構成を整理しています。`,
    );
    const publication = {
      title: titleV1,
      html: htmlV1,
      project,
      summary: 'Cloudflare Access Managed OAuthとWorkers MCPの設計概要',
      tags: ['MCP', 'Cloudflare', '日本語タグ', '設計', '認証'],
      source: 'chatgpt',
      idempotency_key: `e2e-mcp-${suffix}`,
    };
    const pub = await mcpPost(toolCall(3, 'publish_html', publication));
    expect(pub.status).toBe(200);
    const pubResult = pub.json.result as DocumentResult;
    expect(pubResult.isError).not.toBe(true);
    const docId = String(pubResult.structuredContent.document_id);
    const docUrl = String(pubResult.structuredContent.url);
    expect(docUrl).toBe(`${VIEWER_ORIGIN}/d/${docId}`);
    expect(pubResult.structuredContent.created).toBe(true);

    const pubDup = await mcpPost(toolCall(4, 'publish_html', publication));
    const pubDupResult = pubDup.json.result as DocumentResult;
    expect(pubDupResult.structuredContent.document_id).toBe(docId);
    expect(pubDupResult.structuredContent.created).toBe(false);

    const desktopCtx = await newOwnerContext(desktop);
    const mobileCtx = await newOwnerContext(mobile);

    const desktopPage = await desktopCtx.newPage();
    const mobilePage = await mobileCtx.newPage();

    const desktopFrame = desktopPage.frameLocator('#document-sandbox');

    await test.step('Check the console metadata and mark the document read on mobile', async () => {
      await desktopPage.goto(`${ADMIN_ORIGIN}/`);
      const row = documentRow(desktopPage, docId);
      await expect(row).toBeVisible();
      await expect(row.locator('.proj-badge')).toHaveText(project);
      await expect(row.locator('.dot.on')).toBeVisible();

      await row.locator('[data-action="expand"]').click();
      await expect(row.locator('.doc-summary')).toHaveText('Cloudflare Access Managed OAuthとWorkers MCPの設計概要');
      await expect(row.locator('.row-foot time')).toHaveAttribute('title', /登録元: chatgpt/);
      await expect(row.locator('.tag-btn')).toHaveText(['#MCP', '#Cloudflare', '#日本語タグ']);
      await row.locator('.tag-btn', { hasText: '#日本語タグ' }).click();
      await expect(desktopPage.locator('#filter-note')).toContainText('タグ「日本語タグ」を表示中');
      await expect(desktopPage.locator('.row-wrap')).not.toHaveCount(0);
      for (const tagRow of await desktopPage.locator('.row-wrap').all()) {
        const expand = tagRow.locator('[data-action="expand"]');
        if (await expand.getAttribute('aria-expanded') === 'false') await expand.click();
        await expect(tagRow.locator('.tag-btn', { hasText: '#日本語タグ' })).toBeVisible();
      }
      await desktopPage.locator('#filter-note .focus-back').click();
      await expect(desktopPage.locator('#filter-note')).toBeHidden();

      await row.locator('button[data-action="favorite"]').click();
      await expect(row.locator('button[data-action="favorite"]')).toHaveAttribute('aria-pressed', 'true');

      await mobilePage.goto(docUrl);
      const mobileFrame = mobilePage.frameLocator('#document-sandbox');
      await expect(mobileFrame.locator('h1')).toHaveText(titleV1);
      await expect(mobileFrame.locator('figure svg').first()).toBeVisible();
      const overflow = await mobileFrame.locator('html').evaluate(
        (el) => el.scrollWidth - el.clientWidth,
      );
      expect(overflow).toBeLessThanOrEqual(2);
      const shellOverflow = await mobilePage.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(shellOverflow).toBeLessThanOrEqual(1);

      const beforeRead = await mcpPost(toolCall(41, 'get_document', { document_id: docId }));
      expect((beforeRead.json.result as DocumentResult).structuredContent.is_read).toBe(false);
      const readButton = mobilePage.getByRole('button', { name: '既読にして戻る' });
      await readButton.click();
      await mobilePage.waitForURL(`${ADMIN_ORIGIN}/`);
    });

    await test.step('Find the document by Japanese text and tag without exposing the HTML', async () => {
      const search = await mcpPost(toolCall(5, 'search_documents', {
        query: bodyKeyword,
        project,
        tags: ['日本語タグ'],
        limit: 5,
      }));
      const searchRes = search.json.result as SearchResult;
      expect(searchRes.structuredContent.documents).toHaveLength(1);
      expect(searchRes.structuredContent.documents[0].document_id).toBe(docId);
      expect(searchRes.structuredContent.documents[0].url).toBe(docUrl);
      expect('html' in searchRes.structuredContent.documents[0]).toBe(false);
    });

    await test.step('Read the HTML and user state through MCP', async () => {
      const got = await mcpPost(toolCall(6, 'get_document', { document_id: docId }));
      const gotRes = got.json.result as DocumentResult;
      expect(gotRes.structuredContent.html).toBe(htmlV1);
      expect(gotRes.structuredContent.is_read).toBe(true);
      expect(gotRes.structuredContent.is_favorite).toBe(true);
      expect('is_pinned' in gotRes.structuredContent).toBe(false);
    });

    await test.step('Preserve read and favorite state across a metadata change', async () => {
      const metaUpd = await mcpPost(toolCall(7, 'update_document', {
        document_id: docId,
        summary: '改訂後のサマリー情報',
      }));
      const metaUpdRes = metaUpd.json.result as DocumentResult;
      expect(metaUpdRes.structuredContent.url).toBe(docUrl);
      expect(metaUpdRes.structuredContent.title).toBe(titleV1);

      const afterMeta = await mcpPost(toolCall(8, 'get_document', { document_id: docId }));
      const afterMetaData = (afterMeta.json.result as DocumentResult).structuredContent;
      expect(afterMetaData.is_read).toBe(true);
      expect(afterMetaData.is_favorite).toBe(true);
    });

    await test.step('Replace the HTML and open the same URL', async () => {
      const htmlV2 = sampleDocumentHtml(titleV2, '改訂版の本文がMCP経由で反映されました。');
      const htmlUpd = await mcpPost(toolCall(9, 'update_document', {
        document_id: docId,
        title: titleV2,
        html: htmlV2,
      }));
      const htmlUpdRes = htmlUpd.json.result as DocumentResult;
      expect(htmlUpdRes.structuredContent.url).toBe(docUrl);
      expect(htmlUpdRes.structuredContent.version).toBe(3);

      await desktopPage.goto(docUrl);
      await expect(desktopFrame.locator('h1')).toHaveText(titleV2);
      await expect(desktopFrame.locator('.lead')).toContainText('改訂版の本文がMCP経由で反映されました');
    });

    await test.step('Reject a stale edit and verify the current edit in the viewer and search', async () => {
      const diffKeyword = `差分編集語${suffix}`;
      const staleEdit = await mcpPost(toolCall(10, 'edit_document', {
        document_id: docId,
        expected_version: 2,
        edits: [{ old_str: '改訂版の本文がMCP経由で反映されました。', new_str: diffKeyword }],
      }));
      expect((staleEdit.json.result as { isError?: boolean }).isError).toBe(true);

      const diffEdit = await mcpPost(toolCall(11, 'edit_document', {
        document_id: docId,
        expected_version: 3,
        edits: [
          {
            old_str: '改訂版の本文がMCP経由で反映されました。',
            new_str: `部分差分（${diffKeyword}）だけをサーバー側で更新しました。`,
          },
        ],
      }));
      const diffEditRes = diffEdit.json.result as DocumentResult;
      expect(diffEditRes.isError).not.toBe(true);
      expect(diffEditRes.structuredContent.url).toBe(docUrl);
      expect(diffEditRes.structuredContent.version).toBe(4);
      expect(diffEditRes.structuredContent.edits_applied).toBe(1);

      await desktopPage.goto(docUrl);
      await expect(desktopFrame.locator('.lead')).toContainText(diffKeyword);

      const searchDiff = await mcpPost(toolCall(12, 'search_documents', { query: diffKeyword, project }));
      const searchDiffDocs = (searchDiff.json.result as SearchResult)
        .structuredContent.documents;
      expect(searchDiffDocs).toHaveLength(1);
      expect(searchDiffDocs[0].document_id).toBe(docId);
    });
  });
});
