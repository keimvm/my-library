/**
 * Light / dark display mode toggle shared by the admin console and the viewer shell.
 * Standalone pages keep the choice on this origin and pass it to the other origin on a link.
 * A connected console follows the site preference in place. Viewer links never write it back.
 */
(() => {
  const COOKIE = 'ml_theme';
  const MODES = {
    light: {
      next: 'dark', label: 'ライト',
      icon: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.6 4.6 6 6M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4 6 18M18 6l1.4-1.4"/>',
    },
    dark: {
      next: 'light', label: 'ダーク',
      icon: '<path d="M19.5 14.5A7.5 7.5 0 0 1 9.5 4.5a7.5 7.5 0 1 0 10 10z"/>',
    },
  };
  const pick = (value) => (Object.hasOwn(MODES, value ?? '') ? value : null);
  const url = new URL(location.href);
  function savedMode() {
    try {
      return pick(document.cookie.split('; ').find((part) => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1));
    } catch {
      return null;
    }
  }

  function remember(mode) {
    try {
      const secure = location.protocol === 'https:' ? '; Secure' : '';
      document.cookie = `${COOKIE}=${mode}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
    } catch {
      // Storage can be disabled. The connected console can still follow the active theme.
    }
  }

  const root = document.documentElement;
  let site = null;
  let current = pick(url.searchParams.get('theme')) ?? savedMode() ?? 'light';

  // The server already rendered and remembered a mode carried from the other origin; drop it from the URL.
  if (url.searchParams.has('theme')) {
    url.searchParams.delete('theme');
    history.replaceState(history.state, '', url);
  }

  const button = document.getElementById('theme-toggle');
  const automatic = document.getElementById('theme-auto');
  function render() {
    if (site) {
      root.dataset.libraryTheme = current;
      document.querySelector('meta[name="color-scheme"]').content = current;
      document.getElementById('theme-note').hidden = false;
      automatic.hidden = false;
      automatic.setAttribute('aria-checked', String(site.theme === 'auto'));
    }
    const { next, label } = MODES[current];
    const text = `表示: ${label}（クリックで${MODES[next].label}に切り替え）`;
    if ('withText' in button.dataset) {
      button.textContent = `${MODES[next].label}表示にする`;
    } else {
      button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${MODES[next].icon}</svg>`;
      button.setAttribute('aria-label', text);
      button.title = text;
    }
  }

  // Site navigation loads asynchronously. It may be ready before the console starts or halfway through reading.
  function syncSiteTheme() {
    const shell = window.siteShell;
    if (!root.hasAttribute('data-site-navigation') || shell?.version !== 1 || typeof shell.setTheme !== 'function') return;
    const resolved = pick(shell.resolvedTheme);
    if (!resolved) return;
    const changed = current !== resolved;
    site = shell;
    current = resolved;
    // Let the server paint the next visit in the last displayed color, even if navigation is offline.
    if (savedMode() !== current) remember(current);
    render();
    if (changed) window.dispatchEvent(new Event('library-theme-change'));
  }

  if (button) {
    if (root.dataset.siteShell === '1') {
      // Allow the first paint to include the navigation, without waiting indefinitely for the network.
      const script = document.getElementById('site-navigation');
      if (script && !window.siteShell) setTimeout(() => script.removeAttribute('blocking'), 150);
      automatic.addEventListener('click', () => site?.setTheme(site.theme === 'auto' ? current : 'auto'));
      window.addEventListener('site-navigation-ready', syncSiteTheme);
      window.addEventListener('site-theme-change', syncSiteTheme);
      syncSiteTheme();
    }
    if (!site) render();
    button.addEventListener('click', () => {
      const { next } = MODES[current];
      if (site) return site.setTheme(next);
      remember(next);
      if (savedMode() === next) location.reload();
    });
  }

  const carry = (event) => {
    const link = event.target.closest?.('a[data-theme-link]');
    if (!link) return;
    const target = new URL(link.href);
    target.searchParams.set('theme', current);
    link.href = target.href;
  };
  document.addEventListener('click', carry, true);
  document.addEventListener('auxclick', carry, true);
})();
