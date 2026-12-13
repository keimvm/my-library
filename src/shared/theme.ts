/**
 * Light / dark display mode chosen with the toggle in the console and the viewer (web/theme-toggle.js).
 *
 * The server applies the selected mode (light by default) by rewriting `prefers-color-scheme`
 * media queries into fixed conditions. The choice is stored in a per-origin cookie; `?theme=`
 * carries it between the console and viewer origins, which cannot share cookies on workers.dev.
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
