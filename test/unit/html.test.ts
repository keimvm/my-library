import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildSearchSnippet,
  documentRequiresScriptConsent,
  extractSearchText,
  prepareDocumentForViewer,
  tokenizeSearchQuery,
} from '../../src/shared/html.js';
import { VIEWER_INNER_META_CSP } from '../../src/shared/security.js';

const NO_VIEWER_HELPERS = { mobileTables: '', mobileCalendar: '', figZoom: '' };

test('extractSearchText removes scripts, styles, comments, and normalizes Japanese body text', () => {
  const html = `<!doctype html>
  <html lang="ja" data-brief="light">
  <head>
    <title>予算試算</title>
    <style>.secret-css { color: red; }</style>
  </head>
  <body>
    <svg class="brief-defs"><defs><linearGradient id="brief-deep"></linearGradient></defs></svg>
    <!-- secret-comment -->
    <h1>来期クラウド移行コスト試算</h1>
    <p>Cloudflare Workers と R2 へ移行すると月額コストが大幅に下がります。</p>
    <script>const hiddenJsToken = "do-not-index";</script>
  </body>
  </html>`;

  const text = extractSearchText(html);
  assert.match(text, /来期クラウド移行コスト試算/);
  assert.match(text, /Cloudflare Workers と R2/);
  assert.doesNotMatch(text, /secret-css/);
  assert.doesNotMatch(text, /secret-comment/);
  assert.doesNotMatch(text, /do-not-index/);
});

test('tokenizeSearchQuery and buildSearchSnippet find Japanese body-only matches', () => {
  const tokens = tokenizeSearchQuery('  R2　月額コスト ');
  assert.deepEqual(tokens, ['r2', '月額コスト']);

  const snippet = buildSearchSnippet(
    '本資料ではAWSからCloudflare WorkersとR2へ移行した場合の月額コストを比較しています。',
    ['月額コスト'],
  );
  assert.ok(snippet);
  assert.match(snippet, /月額コスト/);
});

test('prepareDocumentForViewer strips base/meta-refresh/prefetch tags, injects CSP, about:srcdoc base, and helpers', () => {
  const raw = `<!doctype html>
  <html lang="ja">
  <head>
    <base href="https://evil.example/" target="_top">
    <meta http-equiv="refresh" content="0;url=https://evil.example/leak">
    <link rel="prefetch" href="https://evil.example/p">
    <link rel="dns-prefetch" href="https://evil.example">
    <title>Test</title>
  </head>
  <body><figure data-zoom><svg></svg></figure></body>
  </html>`;

  const prepared = prepareDocumentForViewer(raw, VIEWER_INNER_META_CSP, {
    mobileTables: '/*tables*/',
    mobileCalendar: '/*calendar*/',
    figZoom: '/*zoom*/',
  });

  assert.doesNotMatch(prepared, /https:\/\/evil\.example/i);
  assert.doesNotMatch(prepared, /http-equiv\s*=\s*["']?refresh/i);
  assert.doesNotMatch(prepared, /rel\s*=\s*["'][^"']*prefetch/i);
  assert.match(prepared, /http-equiv="Content-Security-Policy"/);
  assert.match(prepared, /<base href="about:srcdoc" target="_self">/);
  assert.ok(
    prepared.indexOf('http-equiv="Content-Security-Policy"') < prepared.indexOf('<base href="about:srcdoc" target="_self">'),
    'CSP meta must precede injected base tag',
  );
  assert.match(prepared, /\/\*tables\*\//);
  assert.match(prepared, /\/\*calendar\*\//);
  assert.match(prepared, /\/\*zoom\*\//);
});

test('prepareDocumentForViewer injects about:srcdoc base even for fragments without <head>', () => {
  const prepared = prepareDocumentForViewer('<a href="#s1">目次</a><section id="s1">本文</section>', VIEWER_INNER_META_CSP, NO_VIEWER_HELPERS);
  assert.match(prepared, /<head>\s*<meta http-equiv="Content-Security-Policy"/);
  assert.match(prepared, /<base href="about:srcdoc" target="_self">/);
});

test('prepareDocumentForViewer ignores <head> and </body> quoted in comments or script strings', () => {
  const raw = `<!doctype html>
  <!-- sample markup: <head><title>x</title></head><body></body> -->
  <html lang="ja">
  <head><title>HTML の解説</title></head>
  <body>
    <p>本文</p>
    <script>const sample = '</body>';</script>
  </body>
  </html>`;
  const prepared = prepareDocumentForViewer(raw, VIEWER_INNER_META_CSP, {
    mobileTables: '/*tables*/',
    mobileCalendar: '/*calendar*/',
    figZoom: '',
  });

  const csp = prepared.indexOf('http-equiv="Content-Security-Policy"');
  assert.match(prepared, /^<!doctype html>\n<meta http-equiv="Content-Security-Policy"/, 'CSP meta must follow the doctype');
  assert.ok(csp < prepared.indexOf('<!-- sample markup'), 'CSP meta must not be injected into the comment');
  assert.match(prepared, /const sample = '<\/body>';<\/script>/, 'script string must stay untouched');
  assert.ok(
    prepared.indexOf('/*tables*/') > prepared.indexOf("const sample = '</body>'"),
    'helpers must go before the last </body>',
  );
  assert.match(prepared, /\/\*calendar\*\/<\/script>\n<\/body>\s*<\/html>\s*$/);
});

test('documentRequiresScriptConsent lets ordinary interactive documents run automatically', () => {
  const benign = [
    '<p>本文だけ</p><a href="#s1">目次</a>',
    '<p>fetch や WebSocket、eval、&lt;iframe&gt; を解説する本文</p>',
    '<!-- <script>fetch("/x")</script><iframe> -->',
    `<script>
      const rows = [1, 2, 3].map((n) => document.createElement('tr'));
      document.querySelectorAll('[data-tab]').forEach((el) => el.addEventListener('click', () => {
        el.classList.toggle('on'); total.textContent = String(price.valueAsNumber * qty.valueAsNumber);
      }));
      const minus = '\u2212'; setTimeout(() => chart.dataset.mode = 'q', 0);
    </script>`,
    '<button onclick="calc(); return false">計算</button>',
    '<a href="javascript:void(0)" onclick="toggle()">切替</a>',
  ];
  for (const html of benign) assert.equal(documentRequiresScriptConsent(html), false, html);
});

test('documentRequiresScriptConsent asks for consent on network, WebRTC, evaluation, obfuscation, and nested frames', () => {
  const risky = [
    '<script>fetch("https://example.com")</script>',
    '<script>navigator.sendBeacon("/x", "d")</script>',
    '<script>new WebSocket("wss://example.com")</script>',
    '<script>new RTCPeerConnection({ iceServers: [] })</script>',
    '<script>new \\u0052TCPeerConnection()</script>',
    '<script>window["RTC" + "PeerConnection"]</script>',
    '<script>globalThis?.["x"]</script>',
    '<script>Reflect.get(self, k)</script>',
    '<script>eval(code)</script>',
    '<script>new Function("return 1")()</script>',
    '<script>import("data:text/javascript,1")</script>',
    '<script>setTimeout("go()", 10)</script>',
    '<script>atob("UlRD")</script>',
    '<script>String.fromCharCode(82, 84, 67)</script>',
    '<script>document.write("<p>")</script>',
    '<script>document.body.innerHTML = "<iframe>"</script>',
    '<script>frames[0].postMessage(1, "*")</script>',
    '<script>el.contentWindow</script>',
    '<script type="application/json">{"u":"x"}</script><script type="text/plain">fetch(1)</script>',
    '<svg><script>&#82;TCPeerConnection</script></svg>',
    '<button onclick="window&lsqb;k&rsqb;()">x</button>',
    '<a href="java&Tab;script:fetch(1)">x</a>',
    '<a href="&#106;avascript:eval(1)">x</a>',
    '<iframe srcdoc="&lt;script&gt;x()&lt;/script&gt;"></iframe>',
    '<object data="x"></object>',
    '<embed src="x">',
    '<script type="speculationrules">{"prefetch":[]}</script>',
  ];
  for (const html of risky) assert.equal(documentRequiresScriptConsent(html), true, html);
});

test('prepareDocumentForViewer installs the script guard before any document script', () => {
  const prepared = prepareDocumentForViewer(
    '<!doctype html><html><head><script>window.first = 1;</script></head><body></body></html>',
    VIEWER_INNER_META_CSP,
    NO_VIEWER_HELPERS,
  );
  const guard = prepared.indexOf("'RTCPeerConnection'");
  assert.ok(guard > 0);
  assert.ok(guard < prepared.indexOf('window.first = 1'));
});

test('a document cannot step through the browser history', () => {
  const prepared = prepareDocumentForViewer('<title>t</title><script>history.back()</script>', VIEWER_INNER_META_CSP, NO_VIEWER_HELPERS);
  const guard = prepared.indexOf("['back', 'forward', 'go'].forEach(function (name) {\n    lock(History.prototype, name");
  assert.ok(guard > 0);
  assert.ok(guard < prepared.indexOf('history.back()'));
  // The one exception is the entry that the enlarged figure has just added. A document can write the same state
  // into an entry that was there before, so the state alone is no proof.
  assert.equal(prepared.match(/apply\(back, this/g)?.length, 1);
  assert.ok(prepared.includes(`      if (name !== 'back' || !figureAdded) return;
      figureAdded = false;
      apply(back, this, []);`));
  assert.equal(prepared.match(/figureAdded = (?!false)/g)?.length, 1);
  assert.ok(prepared.includes("addEventListener('popstate', function () { figureAdded = false; }, true);"));
});

test('only the reading pane keeps the focus and links within a document from disturbing the library', () => {
  const html = '<title>t</title><a href="#end">x</a><script>window.first = 1;</script>';
  const [page, pane] = [false, true].map((embedded) => (
    prepareDocumentForViewer(html, VIEWER_INNER_META_CSP, NO_VIEWER_HELPERS, { embedded })
  ));
  for (const part of ['location.replace(', 'document.hasFocus()', "shell.postMessage('pressed'"]) {
    assert.ok(!page.includes(part));
    assert.ok(pane.includes(part));
  }
  assert.ok(pane.indexOf("'RTCPeerConnection'") < pane.indexOf('location.replace('));
  assert.ok(pane.indexOf('location.replace(') < pane.indexOf('window.first = 1'));
});

test('prepareDocumentForViewer installs the script guard before scripts placed ahead of <head>', () => {
  const raw = '\uFEFF <!-- note --> <!DOCTYPE html><script>var early = this["R" + "TCPeerConnection"];</script>'
    + '<html lang="ja"><head><title>x</title></head><body></body></html>';
  const prepared = prepareDocumentForViewer(raw, VIEWER_INNER_META_CSP, NO_VIEWER_HELPERS);
  const doctypeEnd = prepared.indexOf('<!DOCTYPE html>') + '<!DOCTYPE html>'.length;
  const csp = prepared.indexOf('http-equiv="Content-Security-Policy"');
  const guard = prepared.indexOf("'RTCPeerConnection'");
  assert.ok(csp > doctypeEnd, 'injected tags must follow the doctype to keep standards mode');
  assert.ok(guard > csp);
  assert.ok(guard < prepared.indexOf('var early'), 'guard must run before a script placed ahead of <head>');
});

test('prepareDocumentForViewer strips unquoted/entity-encoded prefetch/refresh tags, nested frames, and declarative shadowrootmode', () => {
  const raw = `<!doctype html>
  <html lang="ja">
  <head>
    <link rel=dns-prefetch href="//leak1.example">
    <link rel="&#100;ns-prefetch" href="//leak2.example">
    <link data-x=">" rel="preconnect" href="https://leak3.example">
    <meta data-x=">" http-equiv="refresh" content="0;url=https://leak4.example">
    <meta http-equiv="&#114;efresh" content="0;url=https://leak5.example">
    <meta http-equiv="x-dns-prefetch-control" content="on">
    <title>Test</title>
  </head>
  <body>
    <template id="keep-me"><p>normal template</p></template>
    <div><template shadowrootmode="closed"><iframe srcdoc="<script>x()</script>"></iframe></template></div>
    <script>const literal = '<iframe srcdoc="x"></iframe><base href="https://keep.in.js">';</script>
  </body>
  </html>`;

  const prepared = prepareDocumentForViewer(raw, VIEWER_INNER_META_CSP, NO_VIEWER_HELPERS);

  assert.doesNotMatch(prepared, /leak[1-5]\.example/i);
  assert.doesNotMatch(prepared, /content="on"/i);
  assert.doesNotMatch(prepared, /shadowrootmode/i);
  assert.match(prepared, /<meta http-equiv="x-dns-prefetch-control" content="off">/i);
  assert.match(prepared, /<template id="keep-me"><p>normal template<\/p><\/template>/);
  assert.match(prepared, /const literal = '<iframe srcdoc="x"><\/iframe><base href="https:\/\/keep\.in\.js">';/);
  // Static <iframe> outside <script> is stripped, leaving no HTML iframe element.
  const withoutScript = prepared.replace(/<script>[\s\S]*?<\/script>/gi, '');
  assert.doesNotMatch(withoutScript, /<iframe\b/i);
});

test('documentRequiresScriptConsent catches slash-separated handlers, shadowrootmode, and prototype tampering', () => {
  const risky = [
    '<svg/onload="fetch(1)">',
    '<a/href="javascript:eval(1)">x</a>',
    '<div><template shadowrootmode="closed"></template></div>',
    '<script>Element.prototype.remove = () => {};</script>',
    '<script>host.attachShadow({ mode: "closed" })</script>',
    '<script>document.createElement("iframe")</script>',
  ];
  for (const html of risky) assert.equal(documentRequiresScriptConsent(html), true, html);
});

test('extractSearchText handles many unclosed comments/scripts without quadratic backtracking', () => {
  // A single unclosed comment would hide all subsequent script tags.
  for (const opening of ['<!--', '<script>']) {
    const pathological = `<p>正常な前文</p>${opening.repeat(15_000)}<p>閉じていない範囲</p>`;
    const started = Date.now();
    const text = extractSearchText(pathological);
    assert.ok(Date.now() - started < 500, `extractSearchText took too long on unclosed ${opening}`);
    assert.equal(text, '正常な前文', opening);
  }
});
