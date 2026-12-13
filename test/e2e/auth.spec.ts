import { expect, test } from '@playwright/test';
import {
  ADMIN_ORIGIN,
  TEST_SERVICE_ID,
  TEST_SERVICE_SECRET,
  VIEWER_ORIGIN,
  loginOwnerContext,
  writeDocument,
} from './helpers.js';

test.describe('Authentication & Service Token Isolation', () => {
  test('unauthenticated requests cannot view console, owner API, or direct document URL', async ({ request }) => {
    const doc = await writeDocument('publish_html', {
      project: '認証検証プロジェクト', title: '非公開テスト資料',
      html: '<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>非公開テスト資料</title></head><body><p>秘密の本文</p></body></html>',
    });

    // Unauthenticated console
    const consoleRes = await request.get(`${ADMIN_ORIGIN}/`);
    expect(consoleRes.status()).toBe(401);

    // Unauthenticated owner list/search API
    const apiRes = await request.get(`${ADMIN_ORIGIN}/api/owner/documents?q=秘密`, {
      headers: { 'x-my-library-client': 'console' },
    });
    expect(apiRes.status()).toBe(401);
    expect(await apiRes.text()).not.toContain('非公開テスト資料');

    // Unauthenticated viewer direct URL and icon assets
    const viewerRes = await request.get(doc.url);
    expect(viewerRes.status()).toBe(401);
    expect(await viewerRes.text()).not.toContain('秘密の本文');
    expect((await request.get(`${VIEWER_ORIGIN}/favicon.ico`)).status()).toBe(401);
    expect((await request.get(`${VIEWER_ORIGIN}/icons/favicon-32.png`)).status()).toBe(401);
  });

  test('service tokens cannot access the console, documents, or retired ingest routes', async ({
    request,
    browser,
  }) => {
    const doc = await writeDocument('publish_html', {
      project: 'トークン権限検証', title: '権限テスト資料',
      html: '<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>権限テスト資料</title></head><body><p>本文データ</p></body></html>',
    });
    expect(doc.url).toMatch(new RegExp(`^${VIEWER_ORIGIN}/d/[a-z0-9_-]+$`));
    // Returned URL must not contain credentials or tokens.
    expect(doc.url).not.toContain(TEST_SERVICE_ID);
    expect(doc.url).not.toContain(TEST_SERVICE_SECRET);
    expect(doc.url).not.toContain('?');

    const svcHeaders = {
      'cf-access-client-id': TEST_SERVICE_ID,
      'cf-access-client-secret': TEST_SERVICE_SECRET,
      'x-my-library-client': 'console',
    };

    // Cannot read owner list/search
    const listRes = await request.get(`${ADMIN_ORIGIN}/api/owner/documents`, { headers: svcHeaders });
    expect(listRes.status()).toBe(403);

    // Cannot read console UI
    const uiRes = await request.get(`${ADMIN_ORIGIN}/`, { headers: svcHeaders });
    expect(uiRes.status()).toBe(403);

    // Cannot open viewer URL or icon assets
    const viewRes = await request.get(doc.url, { headers: svcHeaders });
    expect(viewRes.status()).toBe(403);
    expect((await request.get(`${VIEWER_ORIGIN}/favicon.ico`, { headers: svcHeaders })).status()).toBe(403);
    expect((await request.get(`${VIEWER_ORIGIN}/icons/favicon-32.png`, { headers: svcHeaders })).status()).toBe(403);

    // Cannot move document
    const moveRes = await request.post(`${ADMIN_ORIGIN}/api/owner/documents/${doc.document_id}/move`, {
      headers: { ...svcHeaders, 'content-type': 'application/json' },
      data: { projectName: '不正移動先' },
    });
    expect(moveRes.status()).toBe(403);

    // Cannot delete document
    const delRes = await request.delete(`${ADMIN_ORIGIN}/api/owner/documents/${doc.document_id}`, {
      headers: { ...svcHeaders, 'content-type': 'application/json' },
      data: { confirmTitle: doc.title },
    });
    expect(delRes.status()).toBe(403);

    // The retired registration and update paths reject the former credentials.
    expect((await request.post(`${ADMIN_ORIGIN}/api/ingest/documents`, { headers: svcHeaders })).status()).toBe(403);
    expect((await request.put(`${ADMIN_ORIGIN}/api/ingest/documents/${doc.document_id}`, { headers: svcHeaders })).status()).toBe(403);

    // Confirm document still exists for the actual owner.
    const ctx = await browser.newContext();
    await loginOwnerContext(ctx);
    const ownerRes = await ctx.request.get(`${ADMIN_ORIGIN}/api/owner/documents`, {
      headers: { 'x-my-library-client': 'console' },
    });
    expect(ownerRes.status()).toBe(200);
    const data = await ownerRes.json();
    expect(data.documents.some((d: { id: string }) => d.id === doc.document_id)).toBe(true);
    await ctx.close();
  });
});
