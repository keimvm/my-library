import assert from 'node:assert/strict';
import test from 'node:test';
import {
  forceColorScheme,
  forceDocumentColorScheme,
  readThemePreference,
  themeCookieHeader,
} from '../../src/shared/theme.js';

const ALWAYS = '(color-index >= 0)';
const NEVER = '(color-index < 0)';

test('readThemePreference prefers ?theme= over the cookie and ignores unknown values', () => {
  const cookie = { Cookie: 'CF_Authorization=x; ml_theme=dark' };
  assert.deepEqual(readThemePreference(new Request('https://a.example/', { headers: cookie })), { theme: 'dark', fromQuery: false });
  assert.deepEqual(readThemePreference(new Request('https://a.example/?theme=light', { headers: cookie })), { theme: 'light', fromQuery: true });
  assert.deepEqual(readThemePreference(new Request('https://a.example/?theme=auto', { headers: cookie })), { theme: 'dark', fromQuery: false });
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
