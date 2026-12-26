#!/usr/bin/env node
/**
 * Builds generated TypeScript asset modules for the Admin and Viewer Workers:
 * - Applies HTML共有くん's light site theme (themes/site/light.css + themes/site/_base.css)
 *   plus its dark-mode palette (themes/site/dark.css) onto web/index.html (following upstream
 *   src/theme.ts).
 * - Bundles console assets into src/generated/admin-assets.ts so every request passes
 *   through the Admin Worker's authentication gate.
 * - Bundles mobile viewing helpers, viewer icon assets, and the viewer shell's AI question and
 *   display mode scripts into src/generated/viewer-helpers.ts.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Script } from 'node:vm';
import { MAX_ADMIN_HTML_BYTES, MAX_ADMIN_PDF_BYTES, TRASH_RETENTION_DAYS } from '../src/shared/document-limits.ts';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GENERATED_DIR = path.join(ROOT, 'src', 'generated');

function applyTheme(html) {
  const readTheme = (name) => readFileSync(path.join(ROOT, 'themes', 'site', name), 'utf8').trim();
  const lightCss = readTheme('light.css');
  const darkCss = readTheme('dark.css');
  const baseCss = readTheme('_base.css');
  if ([lightCss, darkCss, baseCss].some((css) => /<\/style/i.test(css))) {
    throw new Error('Site theme CSS must not contain "</style"');
  }
  const themeBase = (css, fallback) => css.match(/--t-base\s*:\s*(#[0-9a-f]{6})\b/i)?.[1] ?? fallback;
  const lightBase = themeBase(lightCss, '#faf9f5');
  const darkBase = themeBase(darkCss, '#141413');
  const styleCloseIndex = html.lastIndexOf('</style>');
  if (styleCloseIndex < 0) {
    throw new Error('web/index.html is missing a closing </style> tag');
  }
  const themed =
    `${html.slice(0, styleCloseIndex)}\n/* ── site theme: light (+ dark palette) ── */\n${lightCss}\n${darkCss}\n${baseCss}\n${html.slice(styleCloseIndex)}`;
  return themed
    .replace(
      /<meta name="theme-color" content="#[0-9a-f]{3,8}" media="\(prefers-color-scheme: light\)">/i,
      `<meta name="theme-color" content="${lightBase}" media="(prefers-color-scheme: light)">`,
    )
    .replace(
      /<meta name="theme-color" content="#[0-9a-f]{3,8}" media="\(prefers-color-scheme: dark\)">/i,
      `<meta name="theme-color" content="${darkBase}" media="(prefers-color-scheme: dark)">`,
    );
}

const web = (...segments) => path.join(ROOT, 'web', ...segments);
const JS = 'text/javascript; charset=utf-8';

function readScript(name) {
  const code = readFileSync(web(name), 'utf8');
  new Script(code, { filename: `web/${name}` });
  return code;
}

// The feature functions receive their dependencies from the console entry point.
// Keep them private and ship one authenticated script, with no runtime loader.
function readConsole() {
  const names = ['cards', 'dates', 'menu', 'move', 'pages', 'search', 'swipe', 'trash', 'upload'];
  const features = names.map((name) => readScript(`console/${name}.js`));
  const code = ['(() => {', ...features, readScript('console.js'), '})();'].join('\n');
  new Script(code, { filename: 'console.js' });
  return code;
}

function shellScript(assets, name) {
  const code = assets[`/${name}`].content;
  if (/<\/script/i.test(code)) {
    throw new Error(`web/${name} must not contain "</script"`);
  }
  return code.trim();
}

function writeAssetModule(name, source) {
  const file = path.join(GENERATED_DIR, name);
  if (existsSync(file) && readFileSync(file, 'utf8') === source) return;
  writeFileSync(file, source);
}

function main() {
  mkdirSync(GENERATED_DIR, { recursive: true });

  const scripts = ['pull-to-refresh.js', 'ask-ai.js', 'theme-toggle.js'];
  // Both Workers serve these icons and use the same links.
  const appIconFiles = [
    ['/icons/favicon-32.png', 'image/png', 'rel="icon" sizes="32x32" type="image/png"'],
    ['/favicon.ico', 'image/x-icon', 'rel="icon" sizes="any"'],
    ['/icons/apple-touch-icon.png', 'image/png', 'rel="apple-touch-icon"'],
  ];
  const binaryFiles = [
    ...appIconFiles,
    ['/icons/icon-192.png', 'image/png'],
    ['/icons/icon-512.png', 'image/png'],
    ['/icons/icon-maskable-512.png', 'image/png'],
  ];

  const assets = {
    '/console.js': { contentType: JS, encoding: 'utf8', content: readConsole() },
  };
  for (const name of scripts) {
    assets[`/${name}`] = { contentType: JS, encoding: 'utf8', content: readScript(name) };
  }
  assets['/app.webmanifest'] = {
    contentType: 'application/manifest+json; charset=utf-8',
    encoding: 'utf8',
    content: readFileSync(web('app.webmanifest'), 'utf8'),
  };
  for (const [routePath, contentType] of binaryFiles) {
    assets[routePath] = { contentType, encoding: 'base64', content: readFileSync(web(routePath)).toString('base64') };
  }
  const viewerIcons = Object.fromEntries(
    appIconFiles.map(([routePath]) => [
      routePath,
      { contentType: assets[routePath].contentType, base64: assets[routePath].content },
    ]),
  );
  // Give browsers a new icon URL whenever the icon bytes change.
  const iconLinks = appIconFiles.map(([routePath, , attributes]) => {
    const version = createHash('sha256').update(assets[routePath].content, 'base64').digest('hex').slice(0, 12);
    return `<link ${attributes} href="${routePath}?v=${version}">`;
  }).join('\n');
  assets['/index.html'] = {
    contentType: 'text/html; charset=utf-8',
    encoding: 'utf8',
    content: applyTheme(readFileSync(web('index.html'), 'utf8'))
      .replace('<!-- APP_ICON_LINKS -->', iconLinks)
      .replaceAll('{{UPLOAD_LIMIT_MB}}', String(MAX_ADMIN_HTML_BYTES / (1024 * 1024)))
      .replaceAll('{{PDF_LIMIT_MB}}', String(MAX_ADMIN_PDF_BYTES / (1024 * 1024)))
      .replaceAll('{{TRASH_RETENTION_DAYS}}', String(TRASH_RETENTION_DAYS)),
  };

  const adminAssetsSource = `// Auto-generated by scripts/build-assets.mjs. Do not edit manually.
export interface AdminAsset {
  contentType: string;
  encoding: 'utf8' | 'base64';
  content: string;
}

export const ADMIN_ASSETS: Record<string, AdminAsset> = ${JSON.stringify(assets, null, 2)};
`;

  // Inlined into the sandboxed document.
  const viewerHelpers = {
    mobileTables: readScript('mobile-tables.js').trim(),
    mobileCalendar: readScript('mobile-calendar.js').trim(),
    figZoom: readScript('fig-zoom.js').trim(),
  };

  const viewerHelpersSource = `// Auto-generated by scripts/build-assets.mjs. Do not edit manually.
import type { MobileHelperScripts } from '../shared/html.js';

export interface ViewerIconAsset {
  contentType: string;
  base64: string;
}

export const VIEWER_HELPERS: MobileHelperScripts = ${JSON.stringify(viewerHelpers, null, 2)};

export const VIEWER_ASK_AI_SCRIPT = ${JSON.stringify(shellScript(assets, 'ask-ai.js'))};

export const VIEWER_THEME_TOGGLE_SCRIPT = ${JSON.stringify(shellScript(assets, 'theme-toggle.js'))};

export const APP_ICON_LINKS = ${JSON.stringify(iconLinks)};

export const VIEWER_ICON_ASSETS: Record<string, ViewerIconAsset> = ${JSON.stringify(viewerIcons, null, 2)};
`;
  writeAssetModule('admin-assets.ts', adminAssetsSource);
  writeAssetModule('viewer-helpers.ts', viewerHelpersSource);
}

main();
