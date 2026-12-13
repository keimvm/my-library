import { expect, test } from '@playwright/test';
import {
  ADMIN_ORIGIN,
  TEST_SERVICE_ID,
  TEST_SERVICE_SECRET,
  MCP_ENDPOINT,
  mcpPost,
  VIEWER_ORIGIN,
  loginOwnerContext,
  sampleDocumentHtml,
  writeDocument,
} from './helpers.js';

test.describe('Remote MCP Server E2E (Streamable HTTP + Shared D1/R2 + Desktop/Mobile Viewer)', () => {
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
      const { json } = await mcpPost({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'search_documents', arguments: { project, query } },
      });
      const result = json.result as { isError?: boolean; structuredContent: { documents: { document_id: string }[] } };
      expect(result.isError).not.toBe(true);
      return result.structuredContent.documents.map((item) => item.document_id);
    };
    expect(await search(prefix + '末')).toEqual([doc.document_id]);
    expect(await search(prefix + '%')).toEqual([]);
    expect(await search(prefix + '_')).toEqual([]);
  });

  test('publishes via MCP, reflects immediately in console and PC/mobile viewer, searches in Japanese, gets, and updates', async ({
    browser,
  }) => {
    const suffix = Date.now().toString(36);
    const project = `MCP検証-${suffix}`;
    const titleV1 = `MCP連携アーキテクチャ-${suffix}`;
    const titleV2 = `MCP連携アーキテクチャ改訂-${suffix}`;
    const bodyKeyword = `ステートレス検索語${suffix}`;

    // 1. Initialize & list tools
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

    // 2. Publish self-contained HTML via publish_html (with idempotency_key)
    const htmlV1 = sampleDocumentHtml(
      titleV1,
      `本レポートでは ${bodyKeyword} を含むCloudflare無料枠の構成を整理しています。`,
    );
    const pub = await mcpPost({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'publish_html',
        arguments: {
          title: titleV1,
          html: htmlV1,
          project,
          summary: 'Cloudflare Access Managed OAuthとWorkers MCPの設計概要',
          tags: ['MCP', 'Cloudflare', '日本語タグ', '設計', '認証'],
          source: 'chatgpt',
          idempotency_key: `e2e-mcp-${suffix}`,
        },
      },
    });
    expect(pub.status).toBe(200);
    const pubResult = (pub.json.result as { isError?: boolean; structuredContent: Record<string, unknown> });
    expect(pubResult.isError).not.toBe(true);
    const docId = String(pubResult.structuredContent.document_id);
    const docUrl = String(pubResult.structuredContent.url);
    expect(docUrl).toBe(`${VIEWER_ORIGIN}/d/${docId}`);
    expect(pubResult.structuredContent.created).toBe(true);

    // Duplicate publish with identical idempotency_key returns same docId without duplicating
    const pubDup = await mcpPost({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'publish_html',
        arguments: {
          title: titleV1,
          html: htmlV1,
          project,
          summary: 'Cloudflare Access Managed OAuthとWorkers MCPの設計概要',
          tags: ['MCP', 'Cloudflare', '日本語タグ', '設計', '認証'],
          source: 'chatgpt',
          idempotency_key: `e2e-mcp-${suffix}`,
        },
      },
    });
    const pubDupResult = pubDup.json.result as { structuredContent: Record<string, unknown> };
    expect(pubDupResult.structuredContent.document_id).toBe(docId);
    expect(pubDupResult.structuredContent.created).toBe(false);

    // 3. Verify immediate reflection in Admin Console & viewing on Desktop + Mobile (390px)
    const desktopCtx = await browser.newContext({ viewport: { width: 1280, height: 820 } });
    const mobileCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    await loginOwnerContext(desktopCtx);
    await loginOwnerContext(mobileCtx);

    const desktopPage = await desktopCtx.newPage();
    const mobilePage = await mobileCtx.newPage();

    await desktopPage.goto(`${ADMIN_ORIGIN}/`);
    const row = desktopPage.locator(`.row-wrap[data-doc-id="${docId}"]`);
    await expect(row).toBeVisible();
    await expect(row.locator('.proj-badge')).toHaveText(project);
    await expect(row.locator('.dot.on')).toBeVisible(); // unread on initial publish!

    // MCP metadata is shown on the row, and a tag narrows the list to documents carrying it.
    await expect(row.locator('.doc-summary')).toHaveText('Cloudflare Access Managed OAuthとWorkers MCPの設計概要');
    await expect(row.locator('.row-foot time')).toHaveAttribute('title', /登録元: chatgpt/);
    // Rows show at most three tags and no control to reveal the rest.
    await expect(row.locator('.tag-btn')).toHaveText(['#MCP', '#Cloudflare', '#日本語タグ']);
    await row.locator('.tag-btn', { hasText: '#日本語タグ' }).click();
    await expect(desktopPage.locator('#filter-note')).toContainText('タグ「日本語タグ」を表示中');
    await expect(desktopPage.locator('.row-wrap')).not.toHaveCount(0);
    for (const tagRow of await desktopPage.locator('.row-wrap').all()) {
      await expect(tagRow.locator('.tag-btn', { hasText: '#日本語タグ' })).toBeVisible();
    }
    await desktopPage.locator('#filter-note .focus-back').click();
    await expect(desktopPage.locator('#filter-note')).toBeHidden();

    // Star on desktop to verify MCP update_document preserves user states!
    await row.locator('button[data-action="favorite"]').click();
    await expect(row.locator('button[data-action="favorite"]')).toHaveAttribute('aria-pressed', 'true');

    // View on iPhone width (390px) -> check heading, visible SVG figure, zero horizontal overflow.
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

    // Viewing alone keeps it unread; the read button at the top right marks it read.
    const beforeRead = await mcpPost({
      jsonrpc: '2.0',
      id: 41,
      method: 'tools/call',
      params: { name: 'get_document', arguments: { document_id: docId } },
    });
    expect((beforeRead.json.result as { structuredContent: Record<string, unknown> }).structuredContent.is_read).toBe(false);
    const readButton = mobilePage.getByRole('button', { name: '既読にする' });
    await readButton.click();
    await mobilePage.waitForURL(`${ADMIN_ORIGIN}/`);

    // 4. Japanese search via search_documents (title/summary/body/tags) without returning HTML
    const search = await mcpPost({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: {
        name: 'search_documents',
        arguments: {
          query: bodyKeyword,
          project,
          tags: ['日本語タグ'],
          limit: 5,
        },
      },
    });
    const searchRes = search.json.result as { structuredContent: { documents: Array<Record<string, unknown>> } };
    expect(searchRes.structuredContent.documents).toHaveLength(1);
    expect(searchRes.structuredContent.documents[0].document_id).toBe(docId);
    expect(searchRes.structuredContent.documents[0].url).toBe(docUrl);
    expect('html' in searchRes.structuredContent.documents[0]).toBe(false);

    // 5. get_document returns metadata + full HTML + preserved user state (read, favorite)
    const got = await mcpPost({
      jsonrpc: '2.0',
      id: 6,
      method: 'tools/call',
      params: {
        name: 'get_document',
        arguments: { document_id: docId },
      },
    });
    const gotRes = got.json.result as { structuredContent: Record<string, unknown> };
    expect(gotRes.structuredContent.html).toBe(htmlV1);
    expect(gotRes.structuredContent.is_read).toBe(true);
    expect(gotRes.structuredContent.is_favorite).toBe(true);
    expect('is_pinned' in gotRes.structuredContent).toBe(false);

    // 6. Metadata-only update via update_document keeps URL, read state, favorite, and HTML
    const metaUpd = await mcpPost({
      jsonrpc: '2.0',
      id: 7,
      method: 'tools/call',
      params: {
        name: 'update_document',
        arguments: {
          document_id: docId,
          summary: '改訂後のサマリー情報',
        },
      },
    });
    const metaUpdRes = metaUpd.json.result as { structuredContent: Record<string, unknown> };
    expect(metaUpdRes.structuredContent.url).toBe(docUrl);
    expect(metaUpdRes.structuredContent.title).toBe(titleV1);

    const afterMeta = await mcpPost({
      jsonrpc: '2.0',
      id: 8,
      method: 'tools/call',
      params: { name: 'get_document', arguments: { document_id: docId } },
    });
    const afterMetaData = (afterMeta.json.result as { structuredContent: Record<string, unknown> }).structuredContent;
    expect(afterMetaData.is_read).toBe(true);
    expect(afterMetaData.is_favorite).toBe(true);

    // 7. HTML update via update_document keeps same URL and reflects immediately in Viewer!
    const htmlV2 = sampleDocumentHtml(titleV2, '改訂版の本文がMCP経由で反映されました。');
    const htmlUpd = await mcpPost({
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'update_document',
        arguments: {
          document_id: docId,
          title: titleV2,
          html: htmlV2,
        },
      },
    });
    const htmlUpdRes = htmlUpd.json.result as { structuredContent: Record<string, unknown> };
    expect(htmlUpdRes.structuredContent.url).toBe(docUrl);
    expect(htmlUpdRes.structuredContent.version).toBe(3);

    await desktopPage.goto(docUrl);
    const desktopFrame = desktopPage.frameLocator('#document-sandbox');
    await expect(desktopFrame.locator('h1')).toHaveText(titleV2);
    await expect(desktopFrame.locator('.lead')).toContainText('改訂版の本文がMCP経由で反映されました');

    // 8. Targeted diff edit via edit_document keeps URL, bumps version, and updates Viewer & Search
    const diffKeyword = `差分編集語${suffix}`;
    const staleEdit = await mcpPost({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: {
        name: 'edit_document',
        arguments: {
          document_id: docId,
          expected_version: 2,
          edits: [{ old_str: '改訂版の本文がMCP経由で反映されました。', new_str: diffKeyword }],
        },
      },
    });
    expect((staleEdit.json.result as { isError?: boolean }).isError).toBe(true);

    const diffEdit = await mcpPost({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: {
        name: 'edit_document',
        arguments: {
          document_id: docId,
          expected_version: 3,
          edits: [
            {
              old_str: '改訂版の本文がMCP経由で反映されました。',
              new_str: `部分差分（${diffKeyword}）だけをサーバー側で更新しました。`,
            },
          ],
        },
      },
    });
    const diffEditRes = diffEdit.json.result as { isError?: boolean; structuredContent: Record<string, unknown> };
    expect(diffEditRes.isError).not.toBe(true);
    expect(diffEditRes.structuredContent.url).toBe(docUrl);
    expect(diffEditRes.structuredContent.version).toBe(4);
    expect(diffEditRes.structuredContent.edits_applied).toBe(1);

    await desktopPage.goto(docUrl);
    await expect(desktopFrame.locator('.lead')).toContainText(diffKeyword);

    const searchDiff = await mcpPost({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: {
        name: 'search_documents',
        arguments: { query: diffKeyword, project },
      },
    });
    const searchDiffDocs = (searchDiff.json.result as { structuredContent: { documents: Array<Record<string, unknown>> } })
      .structuredContent.documents;
    expect(searchDiffDocs).toHaveLength(1);
    expect(searchDiffDocs[0].document_id).toBe(docId);

    await desktopCtx.close();
    await mobileCtx.close();
  });
});
