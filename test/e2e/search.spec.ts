import { expect } from '@playwright/test';
import { toolCall } from '../mcp.js';
import { test } from './fixtures.js';
import { ADMIN_ORIGIN, documentRow, mcpPost, writeDocument } from './helpers.js';

test('console and MCP find a body after an implicit head end and keep its original case', async ({ ownerPage: page }) => {
  const word = `マグカップ${Date.now().toString(36)}`;
  const doc = await writeDocument('publish_html', {
    project: '語学', title: 'メモ',
    html: `<!doctype html><html><head><title>題名</title><body><p>${word} CAF<em>É</em> ÉCOLE</p></body></html>`,
  });
  const query = `${word} café école`;
  const { json } = await mcpPost(toolCall(1, 'search_documents', { query }));
  expect(json.result).toMatchObject({
    structuredContent: { documents: [{ document_id: doc.document_id, snippet: `${word} CAFÉ ÉCOLE` }] },
  });
  await page.goto(ADMIN_ORIGIN);
  await page.locator('#search-toggle').click();
  await page.locator('#q').fill(query);
  await expect(documentRow(page, doc.document_id).locator('.snippet mark')).toHaveText([word, 'CAFÉ', 'ÉCOLE']);
});
