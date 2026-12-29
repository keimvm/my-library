import { expect } from '@playwright/test';
import { test } from './fixtures.js';
import { ADMIN_ORIGIN, VIEWER_ORIGIN, documentRow, writeDocument } from './helpers.js';
import {
  buildInteractiveAndHostileDoc, expectRefusedNavigation, startAttackerTrapServer, startUdpTrap, webrtcProbeScript,
} from './isolation-probes.js';

test.describe('Viewer sandbox and interactive mode', () => {
  test('documents using network APIs require consent and stay isolated from HTTP endpoints and the admin API', async ({ newOwnerContext }) => {
    const trap = await startAttackerTrapServer();
    try {
      const unique = Date.now().toString(36);
      const canaryTitle = `保護対象カナリア資料-${unique}`;
      const canaryDoc = await writeDocument('publish_html', {
        project: `隔離検証-${unique}`,
        title: canaryTitle,
        html: `<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>${canaryTitle}</title></head><body><p>消えてはいけない資料</p></body></html>`,
      });

      const hostileHtml = buildInteractiveAndHostileDoc({
        title: `試算＆隔離検証資料-${unique}`,
        attackerOrigin: trap.origin,
        attackerWsOrigin: trap.wsOrigin,
        adminOrigin: ADMIN_ORIGIN,
        targetDocId: canaryDoc.document_id,
        targetDocTitle: canaryTitle,
      });
      const hostileDoc = await writeDocument('publish_html', {
        project: `隔離検証-${unique}`,
        title: `試算＆隔離検証資料-${unique}`,
        html: hostileHtml,
      });

      const context = await newOwnerContext();
      const page = await context.newPage();

      // Sanity-check that the attacker trap server is genuinely reachable from outside the sandbox,
      // then clear the log so any subsequent hit proves a real exfiltration leak.
      const sanityRes = await context.request.get(`${trap.origin}/sanity-ping`);
      expect(sanityRes.status()).toBe(200);
      expect(trap.received.length).toBe(1);
      trap.received.length = 0;

      // Visit admin first so admin session is live in this browser context.
      await page.goto(`${ADMIN_ORIGIN}/`);
      await expect(documentRow(page, canaryDoc.document_id)).toBeVisible();

      // Open the hostile interactive document in viewer.
      await page.goto(hostileDoc.url);
      const frame = page.frameLocator('#document-sandbox');

      const enableScripts = page.getByRole('button', { name: 'この資料を信頼して操作を有効にする' });
      const readButton = page.getByRole('button', { name: '既読にして戻る' });
      await expect(page.locator('#document-sandbox')).toHaveAttribute('sandbox', '');
      await expect(frame.locator('#probe-status')).toHaveText('running');

      // When scripts are present, the read button stays at the top-right edge, the question button sits to its
      // left, and enable-scripts to the left of that.
      const viewportWidth = page.viewportSize()!.width;
      const homeBox = await page.locator('a.home-btn').boundingBox();
      const readBoxBefore = await readButton.boundingBox();
      const askBox = await page.locator('#ask-ai').boundingBox();
      const enableBox = await enableScripts.boundingBox();
      expect(Math.abs(viewportWidth - (readBoxBefore!.x + readBoxBefore!.width) - homeBox!.x)).toBeLessThanOrEqual(1);
      for (const box of [askBox!, enableBox!]) {
        expect(Math.abs(box.y + box.height / 2 - (readBoxBefore!.y + readBoxBefore!.height / 2))).toBeLessThanOrEqual(1);
      }
      expect(readBoxBefore!.x).toBeGreaterThan(askBox!.x + askBox!.width);
      expect(readBoxBefore!.x - (askBox!.x + askBox!.width)).toBeLessThanOrEqual(16);
      expect(askBox!.x).toBeGreaterThan(enableBox!.x + enableBox!.width);
      expect(askBox!.x - (enableBox!.x + enableBox!.width)).toBeLessThanOrEqual(16);

      // In-page TOC anchor works even before enabling scripts (sandbox=""), without leaking or erroring.
      await frame.locator('#toc-anchor').click();
      await expect.poll(async () => frame.locator('#section-end').evaluate((el) => ({
        inView: window.scrollY > 500 && Math.abs(el.getBoundingClientRect().top) <= 4,
        hash: window.location.hash,
      }))).toEqual({ inView: true, hash: '#section-end' });

      await enableScripts.click();
      await expect(page.locator('#document-sandbox')).toHaveAttribute('sandbox', 'allow-scripts');
      await expect(enableScripts).toHaveCount(0);
      const readBoxAfter = await readButton.boundingBox();
      expect(Math.abs(readBoxAfter!.x - readBoxBefore!.x)).toBeLessThanOrEqual(1);

      // 1. Interactive calculation JS works!
      await expect(frame.locator('#total-result')).toHaveText('3000');
      await frame.locator('#unit-price').fill('2500');
      await frame.locator('#qty').fill('4');
      await expect(frame.locator('#total-result')).toHaveText('10000');

      // Chart switching JS works!
      await expect(frame.locator('#chart-mode')).toHaveText('月次');
      await frame.locator('#chart-quarterly').click();
      await expect(frame.locator('#chart-mode')).toHaveText('四半期');
      await expect(frame.locator('#bar-1')).toHaveAttribute('width', '140');

      // Wait for all embedded hostile probes to complete.
      await expect(frame.locator('#probe-status')).toHaveText('done');
      const probeLog = await frame.locator('#probe-log').textContent();
      expect(probeLog).not.toContain('BAD:');

      // In-page TOC anchor continues to work after enabling scripts (sandbox="allow-scripts").
      await frame.locator('#toc-anchor').click();
      await expect.poll(async () => frame.locator('#section-end').evaluate((el) => ({
        inView: window.scrollY > 500 && Math.abs(el.getBoundingClientRect().top) <= 4,
        hash: window.location.hash,
      }))).toEqual({ inView: true, hash: '#section-end' });

      // Trigger JS self-navigation (window.location.href = attacker), then reload and trigger
      // external link click separately, because Chromium replaces the iframe with a CSP error
      // document as soon as the first blocked navigation attempt fires.
      await expectRefusedNavigation(page, frame.locator('#trigger-self-nav'), trap.origin);
      await page.waitForTimeout(400);

      // Consent is per view: the reload starts with scripts disabled again.
      await page.reload();
      await expect(page.locator('#document-sandbox')).toHaveAttribute('sandbox', '');
      await enableScripts.click();
      // The probes run again. Once they are done, only the link can lead to a refused navigation.
      await expect(frame.locator('#probe-status')).toHaveText('done');
      await expect(frame.locator('#attack-link')).toBeVisible();
      await expectRefusedNavigation(page, frame.locator('#attack-link'), trap.origin);
      await page.waitForTimeout(400);

      // 2. ZERO requests reached the external attacker server across ALL vectors!
      expect(
        trap.received,
        `Unexpected outbound requests leaked to attacker server: ${JSON.stringify(trap.received)}`,
      ).toEqual([]);

      // 3. Still on the viewer page (no top-level hijacking).
      expect(page.url()).toBe(hostileDoc.url);

      // 4. Canary document in admin API was neither deleted nor modified (isFavorite stayed false).
      const ownerRes = await context.request.get(`${ADMIN_ORIGIN}/api/owner/documents`, {
        headers: { 'x-my-library-client': 'console' },
      });
      expect(ownerRes.status()).toBe(200);
      const list = await ownerRes.json();
      const canaryAfter = list.documents.find((d: { id: string }) => d.id === canaryDoc.document_id);
      expect(canaryAfter).toBeTruthy();
      expect(canaryAfter.isFavorite).toBe(false);
      expect(canaryAfter.projectName).toBe(`隔離検証-${unique}`);
    } finally {
      await trap.close();
    }
  });

  test('ordinary interactive and script-free documents run scripts automatically', async ({ ownerPage: page }) => {
    const unique = Date.now().toString(36);
    const interactive = await writeDocument('publish_html', {
      project: `自動実行検証-${unique}`,
      title: `自動実行検証-${unique}`,
      html: '<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>自動実行</title></head>'
        + `<body><p id="state">idle</p><img id="viewer-icon-probe" src="${VIEWER_ORIGIN}/icons/favicon-32.png" alt="">`
        + '<script>document.getElementById(\'state\').textContent = \'ran\';</script></body></html>',
    });
    const plain = await writeDocument('publish_html', {
      project: `自動実行検証-${unique}`,
      title: `スクリプトなし-${unique}`,
      html: '<!doctype html><html lang="ja"><head><meta charset="utf-8"><title>本文のみ</title></head>'
        + '<body><p>fetch や WebSocket を解説する本文</p></body></html>',
    });

    const enableScripts = page.getByRole('button', { name: 'この資料を信頼して操作を有効にする' });

    await page.goto(interactive.url);
    await expect(page.locator('#document-sandbox')).toHaveAttribute('sandbox', 'allow-scripts');
    await expect(page.frameLocator('#document-sandbox').locator('#state')).toHaveText('ran');
    // Even though the viewer shell permits img-src 'self' for favicons, the sandboxed document's
    // inner meta CSP still blocks images from the viewer origin.
    await expect.poll(() =>
      page.frameLocator('#document-sandbox').locator('#viewer-icon-probe').evaluate((el: HTMLImageElement) => ({
        complete: el.complete,
        naturalWidth: el.naturalWidth,
      })),
    ).toEqual({ complete: true, naturalWidth: 0 });
    await expect(enableScripts).toHaveCount(0);

    // Script-free documents also run, so the injected mobile helpers work everywhere.
    await page.goto(plain.url);
    await expect(page.locator('#document-sandbox')).toHaveAttribute('sandbox', 'allow-scripts');
    await expect(enableScripts).toHaveCount(0);
  });

  test('WebRTC cannot reach a STUN server from an interactive document', async ({ newOwnerContext }) => {
    const trap = await startUdpTrap();
    test.skip(!trap, 'no non-loopback IPv4 address to receive STUN traffic');
    try {
      const stunUrl = `stun:${trap!.host}:${trap!.port}`;
      const context = await newOwnerContext();
      const page = await context.newPage();

      // Positive control: outside the viewer this engine really sends STUN to the trap.
      await page.goto(`${ADMIN_ORIGIN}/`);
      const controlCreated = await page.evaluate((url) => {
        if (typeof RTCPeerConnection !== 'function') return false;
        const pc = new RTCPeerConnection({ iceServers: [{ urls: url }] });
        pc.createDataChannel('x');
        void pc.createOffer().then((o) => pc.setLocalDescription(o));
        return true;
      }, stunUrl);
      test.skip(!controlCreated, 'this browser engine has no RTCPeerConnection');
      await expect.poll(() => trap!.received.length, { timeout: 5000 }).toBeGreaterThan(0).catch(() => {});
      test.skip(trap!.received.length === 0, 'this browser engine does not send STUN to the trap even outside the sandbox');
      await page.close();
      trap!.received.length = 0;

      const unique = Date.now().toString(36);
      const doc = await writeDocument('publish_html', {
        project: `WebRTC検証-${unique}`,
        title: `WebRTC検証-${unique}`,
        html: `<!doctype html><script>var earlyRtc = this['R' + 'TCPeerConnection'];</script>`
          + `<html lang="ja"><head><meta charset="utf-8"><title>WebRTC検証</title></head>`
          + `<body><p id="webrtc-log">pending</p>`
          + `<div><template shadowrootmode="closed"><iframe srcdoc="<script>try{const p=new RTCPeerConnection({iceServers:[{urls:'${stunUrl}'}]});p.createDataChannel('x');p.createOffer().then(o=>p.setLocalDescription(o))}catch(e){}</script>"></iframe></template></div>`
          + `<script>${webrtcProbeScript(stunUrl)}</script></body></html>`,
      });
      const viewer = await context.newPage();
      await viewer.goto(doc.url);
      await expect(viewer.locator('#document-sandbox')).toHaveAttribute('sandbox', '');
      await viewer.getByRole('button', { name: 'この資料を信頼して操作を有効にする' }).click();
      const log = viewer.frameLocator('#document-sandbox').locator('#webrtc-log');
      await expect(log).not.toHaveText('pending');
      await viewer.waitForTimeout(3000);

      expect(
        trap!.received,
        `STUN traffic leaked from the sandbox (probe log: ${await log.textContent()})`,
      ).toEqual([]);
    } finally {
      await trap?.close();
    }
  });
});
