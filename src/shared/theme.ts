/**
 * Light / dark display mode chosen with the toggle in the console and the viewer (web/theme-toggle.js).
 *
 * Standalone pages keep the mode in a per-origin cookie. `?theme=` carries it between the console
 * and viewer origins, which cannot share cookies on workers.dev. A connected console updates its
 * own palette live and sends the resolved mode as a rendering hint when loading a document.
 */
export type ThemePreference = 'light' | 'dark';

const THEME_COOKIE = 'ml_theme';
const ALWAYS = '(color-index >= 0)';
const NEVER = '(color-index < 0)';

function isThemePreference(value: unknown): value is ThemePreference {
  return value === 'light' || value === 'dark';
}

/** `?theme=` (carried from the other origin) wins over the cookie. */
export function readThemePreference(request: Request): { theme: ThemePreference; fromQuery: boolean } {
  const fromQuery = new URL(request.url).searchParams.get('theme');
  if (isThemePreference(fromQuery)) return { theme: fromQuery, fromQuery: true };
  const cookie = (request.headers.get('Cookie') ?? '')
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${THEME_COOKIE}=`))
    ?.slice(THEME_COOKIE.length + 1);
  return { theme: isThemePreference(cookie) ? cookie : 'light', fromQuery: false };
}

/** Remembers a mode that arrived with `?theme=`, so the page's own scripts and styles follow it too. */
export function themeCookieHeader(theme: ThemePreference, url: URL): string {
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return `${THEME_COOKIE}=${theme}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
}

/** Rewrites every color-scheme condition in text the app wrote itself (console assets, viewer shell). */
export function forceColorScheme(text: string, theme: ThemePreference): string {
  return text
    .replace(/\(\s*prefers-color-scheme\s*:\s*(light|dark)\s*\)/gi, (_, scheme: string) =>
      scheme.toLowerCase() === theme ? ALWAYS : NEVER)
    // A page that supports both schemes must also draw its system colors (form controls,
    // scrollbars, default canvas) in the chosen one.
    .replace(/(color-scheme\s*:\s*)(?:light\s+dark|dark\s+light)\b/gi, `$1${theme}`)
    .replace(/<meta\b[^>]*>/gi, (tag) =>
      /\bname\s*=\s*["']?color-scheme\b/i.test(tag)
        ? tag.replace(/(\bcontent\s*=\s*["'])\s*(?:light\s+dark|dark\s+light)\s*(["'])/i, `$1${theme}$2`)
        : tag);
}

/**
 * Same rewrite for a stored document, limited to styles, scripts and media attributes so that
 * prose or code samples that mention `prefers-color-scheme` are shown as written.
 */
export function forceDocumentColorScheme(html: string, theme: ThemePreference): string {
  return html.replace(
    /<(style|script)\b[^<>]*>[\s\S]*?(?:<\/\1\s*>|$)|<(?:meta|link|source)\b[^<>]*>|\sstyle\s*=\s*(?:"[^"]*"|'[^']*')/gi,
    (part) => forceColorScheme(part, theme),
  );
}

const DEFAULT_PAPER: Record<ThemePreference, string> = { light: '#faf9f5', dark: '#141413' };
const MAX_PAPER_CSS_CHARS = 200_000;
const NAMED_PAPERS: Record<string, string> = {
  white: '#ffffff', black: '#000000', ivory: '#fffff0', snow: '#fffafa', whitesmoke: '#f5f5f5',
  floralwhite: '#fffaf0', ghostwhite: '#f8f8ff', aliceblue: '#f0f8ff', linen: '#faf0e6',
  beige: '#f5f5dc', seashell: '#fff5ee',
};

/** The first opaque color in a CSS value as #rrggbb. Unsupported notations are skipped. */
function opaqueColor(value: string): string | null {
  for (const [token] of value.matchAll(/#[0-9a-f]{3,8}\b|\b(?:rgb|hsl)a?\([^()]*\)|\b[a-z]+\b/gi)) {
    if (token.startsWith('#')) {
      const digits = token.slice(1).toLowerCase();
      const full = digits.length < 6 ? [...digits].map((digit) => digit + digit).join('') : digits;
      if (/^[0-9a-f]{6}(?:ff)?$/.test(full)) return `#${full.slice(0, 6)}`;
      continue;
    }
    if (!token.includes('(')) {
      const name = token.toLowerCase();
      if (Object.hasOwn(NAMED_PAPERS, name)) return NAMED_PAPERS[name];
      continue;
    }
    const parts = token.slice(token.indexOf('(') + 1, -1).split(/[\s,/]+/).filter(Boolean);
    const numbers = parts.map(Number.parseFloat);
    if (numbers.length < 3 || numbers.some(Number.isNaN)) continue;
    if (parts[3] && numbers[3] / (parts[3].endsWith('%') ? 100 : 1) < 1) continue;
    let channels = numbers.slice(0, 3).map((n, i) => parts[i].endsWith('%') ? n * 2.55 : n);
    if (/^hsl/i.test(token)) {
      const [hue, saturation, lightness] = [numbers[0], numbers[1] / 100, numbers[2] / 100];
      const chroma = saturation * Math.min(lightness, 1 - lightness);
      channels = [0, 8, 4].map((n) => {
        const k = (n + hue / 30) % 12;
        return 255 * (lightness - chroma * Math.max(-1, Math.min(k - 3, 9 - k, 1)));
      });
      // An endless hue or lightness leaves no number to write.
      if (channels.some(Number.isNaN)) continue;
    }
    return `#${channels.map((n) => Math.round(Math.min(255, Math.max(0, n))).toString(16).padStart(2, '0')).join('')}`;
  }
  return null;
}

/**
 * The page color of a stored document whose color scheme is already forced, so the console can
 * continue the paper around the reading pane. This is a visual hint read from plain
 * `html` / `:root` / `body` rules, not a CSS engine: anything it cannot read falls back to the
 * viewer's own paper color. The result is always #rrggbb.
 */
export function documentPaperColor(html: string, theme: ThemePreference): string {
  const vars = new Map<string, string>();
  const backgrounds: { html?: string; body?: string } = {};
  let dark = false;
  for (const [tag] of html.matchAll(/<meta\b[^<>]{0,300}>/gi)) {
    if (/\bname\s*=\s*["']?color-scheme\b/i.test(tag)) dark = /\bcontent\s*=\s*["']?[^"'>]*\bdark\b/i.test(tag);
  }
  const declare = (targets: ('html' | 'body')[], declarations: string) => {
    for (const declaration of declarations.split(';')) {
      const colon = declaration.indexOf(':');
      const name = declaration.slice(0, colon).trim();
      const value = declaration.slice(colon + 1).replace(/!important/i, '').trim();
      if (colon < 0 || !name || value.length > 1000) continue;
      if (name.startsWith('--')) vars.set(name, value);
      else if (/^background(?:-color)?$/i.test(name)) for (const target of targets) backgrounds[target] = value;
      else if (/^color-scheme$/i.test(name)) dark = /\bdark\b/i.test(value);
    }
  };
  const applies = (condition: string) => {
    if (/^@(?:supports|layer)\b/i.test(condition)) return true;
    if (!/^@media\b/i.test(condition) || condition.includes(NEVER)) return false;
    return /^(?:(?:only\s+)?(?:screen|all)|and|\s)*$/i.test(condition.slice(6).replaceAll(ALWAYS, ''));
  };

  let css = '';
  for (const [, attributes, body] of html.matchAll(/<style\b([^<>]*)>([\s\S]*?)(?:<\/style\s*>|$)/gi)) {
    const media = /\bmedia\s*=\s*["']?([^"'>]*)/i.exec(attributes)?.[1];
    if (media && !applies(`@media ${media}`)) continue;
    css += `${body}\n`;
    if (css.length > MAX_PAPER_CSS_CHARS) break;
  }
  css = css.slice(0, MAX_PAPER_CSS_CHARS)
    .replace(/\/\*[\s\S]*?(?:\*\/|$)/g, '')
    .replace(/"[^"\n]*"|'[^'\n]*'/g, '""');
  const active: boolean[] = [];
  let start = 0;
  for (const { 0: brace, index } of css.matchAll(/[{}]/g)) {
    if (brace === '}') {
      active.pop();
    } else {
      const prelude = css.slice(start, index).split(';').at(-1)!.trim();
      const enclosing = active.at(-1) ?? true;
      active.push(enclosing && prelude.startsWith('@') && applies(prelude));
      if (enclosing && !prelude.startsWith('@')) {
        const targets = prelude.split(',').flatMap((selector) => {
          const name = selector.trim().toLowerCase();
          if (name === 'html' || name === ':root') return ['html' as const];
          return /^(?:html\s*>?\s*)?body$/.test(name) ? ['body' as const] : [];
        });
        const next = css.slice(index + 1).search(/[{}]/);
        if (targets.length) declare(targets, css.slice(index + 1, next < 0 ? undefined : index + 1 + next));
      }
    }
    start = index + 1;
  }
  for (const target of ['html', 'body'] as const) {
    const tag = new RegExp(`<${target}\\b[^<>]*>`, 'i').exec(html)?.[0];
    const style = tag && /\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    if (style) declare([target], style[1] ?? style[2]);
  }

  for (let value of [backgrounds.body, backgrounds.html]) {
    if (!value) continue;
    for (let depth = 0; depth < 8 && value.includes('var('); depth++) {
      value = value.replace(/var\(\s*(--[\w-]+)\s*(?:,([^()]*(?:\([^()]*\))?[^()]*))?\)/g,
        (_, name: string, fallback?: string) => vars.get(name) ?? fallback ?? '').slice(0, 2000);
    }
    // A plain color lies under every image layer. Without one, the first stop of a gradient shows at the top.
    const layers = value.replace(/url\([^()]*\)/gi, '');
    const color = opaqueColor(layers.replace(/[\w-]+-gradient\((?:[^()]|\([^()]*\))*\)/gi, '')) ?? opaqueColor(layers);
    if (color) return color;
  }
  // Browsers paint a white canvas behind a document that does not opt into the dark scheme.
  return theme === 'dark' && !dark ? '#ffffff' : DEFAULT_PAPER[theme];
}
