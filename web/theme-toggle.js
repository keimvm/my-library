/**
 * Light / dark display mode toggle shared by the admin console and the viewer shell.
 * The server applies the mode (src/shared/theme.ts); this script stores the choice in a cookie on
 * this origin, reloads, and carries the mode to the other origin on links marked data-theme-link.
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
  const fromCookie = document.cookie.split('; ').find((part) => part.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1);
  const current = pick(url.searchParams.get('theme')) ?? pick(fromCookie) ?? 'light';

  // The server already rendered and remembered a mode carried from the other origin; drop it from the URL.
  if (url.searchParams.has('theme')) {
    url.searchParams.delete('theme');
    history.replaceState(history.state, '', url);
  }

  const button = document.getElementById('theme-toggle');
  if (button) {
    const { next, label } = MODES[current];
    const text = `表示: ${label}（クリックで${MODES[next].label}に切り替え）`;
    if ('withText' in button.dataset) {
      button.textContent = `${MODES[next].label}表示にする`;
    } else {
      button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${MODES[next].icon}</svg>`;
      button.setAttribute('aria-label', text);
      button.title = text;
    }
    button.addEventListener('click', () => {
      const secure = location.protocol === 'https:' ? '; Secure' : '';
      document.cookie = `${COOKIE}=${next}; Path=/; Max-Age=31536000; SameSite=Lax${secure}`;
      location.reload();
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
