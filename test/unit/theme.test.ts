import assert from 'node:assert/strict';
import test from 'node:test';
import {
  documentPaperColor,
  forceColorScheme,
  forceDocumentColorScheme,
  readThemePreference,
  themeCookieHeader,
} from '../../src/shared/theme.js';

const ALWAYS = '(color-index >= 0)';
const NEVER = '(color-index < 0)';

test('readThemePreference prefers ?theme= over the cookie and ignores unknown values', () => {
  const readWithDarkCookie = (query: string) => readThemePreference(new Request('https://a.example/' + query, {
    headers: { Cookie: 'CF_Authorization=x; ml_theme=dark' },
  }));
  assert.deepEqual(readWithDarkCookie(''), { theme: 'dark', fromQuery: false });
  assert.deepEqual(readWithDarkCookie('?theme=light'), { theme: 'light', fromQuery: true });
  assert.deepEqual(readWithDarkCookie('?theme=auto'), { theme: 'dark', fromQuery: false });
  for (const value of ['auto', 'evil']) {
    const request = new Request('https://a.example/?theme=evil', { headers: { Cookie: `ml_theme=${value}` } });
    assert.deepEqual(readThemePreference(request), { theme: 'light', fromQuery: false });
  }
  assert.deepEqual(readThemePreference(new Request('https://a.example/')), { theme: 'light', fromQuery: false });
});

test('themeCookieHeader marks the cookie Secure only over HTTPS', () => {
  assert.match(themeCookieHeader('dark', new URL('https://a.example/')), /^ml_theme=dark; Path=\/; Max-Age=31536000; SameSite=Lax; Secure$/);
  assert.doesNotMatch(themeCookieHeader('dark', new URL('http://admin.localhost:8787/')), /Secure/);
});

test('forceColorScheme turns prefers-color-scheme into fixed conditions for the chosen mode', () => {
  const css = '@media (prefers-color-scheme: dark){a{}} @media screen and (prefers-color-scheme:light){b{}} html{color-scheme: light dark}';
  assert.equal(
    forceColorScheme(css, 'dark'),
    `@media ${ALWAYS}{a{}} @media screen and ${NEVER}{b{}} html{color-scheme: dark}`,
  );
  assert.equal(
    forceColorScheme(css, 'light'),
    `@media ${NEVER}{a{}} @media screen and ${ALWAYS}{b{}} html{color-scheme: light}`,
  );
  assert.equal(
    forceColorScheme('<meta content="light dark" name="color-scheme"><meta name="theme-color" content="#000" media="(prefers-color-scheme: dark)">', 'light'),
    `<meta content="light" name="color-scheme"><meta name="theme-color" content="#000" media="${NEVER}">`,
  );
});

test('forceDocumentColorScheme leaves prose and code samples as written', () => {
  const html = `<html><head><style>@media (prefers-color-scheme: dark){:root{--bg:#000}}</style>
<link rel="stylesheet" media="(prefers-color-scheme: dark)" href="data:text/css,">
<script>matchMedia('(prefers-color-scheme: dark)')</script></head>
<body><p>Use <code>@media (prefers-color-scheme: dark)</code> and color-scheme: light dark.</p>
<picture><source media="(prefers-color-scheme: dark)" srcset="data:,"></picture>
<div style="color-scheme: light dark"></div></body></html>`;
  const out = forceDocumentColorScheme(html, 'dark');
  assert.ok(out.includes(`<style>@media ${ALWAYS}{`));
  assert.ok(out.includes(`<link rel="stylesheet" media="${ALWAYS}"`));
  assert.ok(out.includes(`matchMedia('${ALWAYS}')`));
  assert.ok(out.includes(`<source media="${ALWAYS}"`));
  assert.ok(out.includes('<div style="color-scheme: dark">'));
  assert.ok(out.includes('<p>Use <code>@media (prefers-color-scheme: dark)</code> and color-scheme: light dark.</p>'));
});

test('documentPaperColor reads the page color of the chosen scheme and falls back to the viewer paper', () => {
  const papers = (html: string) => (['light', 'dark'] as const)
    .map((theme) => documentPaperColor(forceDocumentColorScheme(html, theme), theme));
  const own = '<style>:root{color-scheme:light dark;--bg:#fff9ec}@media (prefers-color-scheme:dark){:root{--bg:#101112}}'
    + '@media (max-width:600px){body{background:#f00}}@media print{body{background:#0f0}}body{background:var(--bg,#123456)}</style>';
  for (const [html, expected] of [
    ['<p>無地</p>', ['#faf9f5', '#ffffff']],
    ['<meta name="color-scheme" content="light dark"><p>無地</p>', ['#faf9f5', '#141413']],
    ['<style>/* body{background:#000} */ html, body { margin: 0; background: #FFF }</style>', ['#ffffff', '#ffffff']],
    [own, ['#fff9ec', '#101112']],
    // A plain color lies under the image layers; otherwise the first stop of the gradient is at the top.
    ['<style>body{background:radial-gradient(circle at 0 0,rgba(1,2,3,.2),transparent),#fafafa}</style>', ['#fafafa', '#fafafa']],
    ['<style>body{background:linear-gradient(180deg,#0f172a 0%,#1e293b)}</style>', ['#0f172a', '#0f172a']],
    ['<style>body{background:#fff}</style><body style="background: rgb(10 20 30 / 100%)">', ['#0a141e', '#0a141e']],
    ['<style>body{background:hsl(120,100%,50%)}</style>', ['#00ff00', '#00ff00']],
    ['<style>body{background:"</style><script>alert(1)</script>"}</style>', ['#faf9f5', '#ffffff']],
    ['<style>body .card{background:#000} body{background:oklch(50% .2 30)}</style>', ['#faf9f5', '#ffffff']],
  ] as const) assert.deepEqual(papers(html), expected, html);
});

test('documentPaperColor returns only #rrggbb and stays fast on hostile styles', () => {
  const started = performance.now();
  for (const html of [
    `<style>${'{'.repeat(4e6)}`, `<style>${'body{'.repeat(1e6)}`, `<style>body{background:${'var('.repeat(1e6)}`,
    `<meta ${'name=color-scheme '.repeat(3e5)}`, '<style '.repeat(7e5), `<body ${'style='.repeat(8e5)}`,
    // Numbers that overflow, as written or on the way to a color.
    ...['hsl(1e309 50% 50%)', 'hsl(90 1e309% 50%)', 'hsl(0 50% 1e309%)', 'hsl(90 1e308% 1e308%)', 'rgb(1e309 -1e309 0)']
      .map((color) => `<style>body{background:${color}}</style>`),
  ]) assert.match(documentPaperColor(html, 'dark'), /^#[0-9a-f]{6}$/, html.slice(0, 80));
  assert.ok(performance.now() - started < 3000);
});
