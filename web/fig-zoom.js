/*
 * Derived from HTML共有くん (https://github.com/minorun365/html-share) shell/fig-zoom.js
 * Copyright 2026 Minoru Onda
 * Licensed under the Apache License, Version 2.0.
 *
 * Modifications for My Library (2026):
 * - Dark overlay when the page itself uses a dark color scheme.
 * - Place the title and close button below the figure, clear of the viewer controls.
 * - Close the figure when the document goes out of sight in the console, and use the browser's history even
 *   when the document has a variable of that name.
 * - Finish the figure's own history step before following a fragment or replacing the document.
 * - Follow fragments as ordinary links in the current layout, even if a later history entry blocks Back.
 * - Close on the empty background as well as the button, Escape and Back.
 * - Cover only the document's own frame. Its sandbox keeps the script from resizing the frame itself.
 */
// src/shared/html.ts inlines this file only into documents that use data-zoom.
//   <figure data-zoom data-zoom-min="1400"><svg viewBox=…>…</svg><figcaption>…</figcaption></figure>
// Below data-zoom-min (px), the overlay scrolls horizontally inside the document's frame.
(() => {
  const { history } = window;
  const targets = document.querySelectorAll('[data-zoom]');
  if (!targets.length) return;

  const css = `
.mbz-row{display:flex;justify-content:flex-end;margin:0 0 10px}
.mbz-hint{display:inline-flex;align-items:center;gap:6px;
  padding:6px 12px;border:0;border-radius:999px;background:rgba(20,28,48,.78);color:#fff;
  font:600 12.5px/1.2 -apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif;cursor:pointer;
  box-shadow:0 4px 14px rgba(20,28,48,.25)}
.mbz-hint:hover{background:rgba(20,28,48,.92)}
[data-zoom]{cursor:zoom-in}
.mbz-over{position:fixed;inset:0;z-index:2147483000;display:flex;flex-direction:column;
  background:#f6f8fc;color:#1f2433}
.mbz-bar{flex:none;display:flex;align-items:center;gap:12px;
  padding:8px max(16px,env(safe-area-inset-right)) max(8px,env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left));
  border-top:1px solid #dde3ef;background:#fff;
  font:600 14px/1.4 -apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif}
.mbz-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mbz-close{flex:none;min-height:44px;border:0;border-radius:999px;padding:7px 16px;background:#1f2433;color:#fff;
  font:600 13px/1 -apple-system,BlinkMacSystemFont,"Hiragino Sans",sans-serif;cursor:pointer}
.mbz-body{flex:1;overflow:auto;-webkit-overflow-scrolling:touch;padding:16px;overscroll-behavior:contain;
  padding-top:calc(64px + env(safe-area-inset-top))}
.mbz-over.mbz-dark{background:#11181d;color:#e6edf2}
.mbz-dark .mbz-bar{border-bottom-color:#2f3a42;background:#182127}
.mbz-dark .mbz-close{background:#e6edf2;color:#11181d}
.mbz-body svg,.mbz-body img{display:block;width:100%;height:auto;max-width:none!important;margin:0!important}
html.mbz-open,html.mbz-open body{overflow:hidden}`;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  let open = null;
  let closing = null;
  let fragment = null;

  // Use the document's ordinary link handling: beside the list the jump can be undone, while a
  // document covering it replaces the fragment so Back still belongs to the list.
  const followFragment = (href) => {
    const link = document.createElement('a');
    link.hidden = true;
    link.setAttribute('href', href);
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  const finishClose = () => {
    window.clearTimeout(closing);
    closing = null;
    if (!fragment) return;
    const href = fragment;
    fragment = null;
    // The browser restores the old scroll position after popstate returns.
    window.setTimeout(() => followFragment(href), 0);
  };

  // 暗い配色のページなら重ね画面も暗くする。図は暗い地に合わせて明るい線で描かれているので、
  // 明るい地へ出すと見えなくなる。端末の設定ではなく、実際の本文の文字色で決める
  const pageIsDark = () => {
    const ch = getComputedStyle(document.body).color.match(/[\d.]+/g);
    if (!ch || ch.length < 3) return false;
    return (0.2126 * ch[0] + 0.7152 * ch[1] + 0.0722 * ch[2]) / 255 > 0.5;
  };

  const close = (fromHistory) => {
    if (!open) return;
    const { over, focus, added } = open;
    open = null;
    over.remove();
    document.documentElement.classList.remove('mbz-open');
    if (focus) focus.focus({ preventScroll: true });
    // replaceState can change the data on our entry. The viewer guard still limits Back to this one push.
    if (!fromHistory && added) {
      // If the document pushed another entry, the guard refuses Back and no popstate will follow.
      closing = window.setTimeout(finishClose, 400);
      history.back();
    }
  };

  const show = (fig) => {
    if (open || closing) return;
    const svg = fig.querySelector('svg, img');   // 図の本体。SVG か画像
    if (!svg) return;
    const over = document.createElement('div');
    over.className = pageIsDark() ? 'mbz-over mbz-dark' : 'mbz-over';
    over.setAttribute('role', 'dialog');
    over.setAttribute('aria-modal', 'true');
    const cap = fig.querySelector('figcaption');
    const title = fig.getAttribute('data-zoom-title') || svg.getAttribute('aria-label') || svg.getAttribute('alt') || (cap ? cap.textContent : '図');
    const bar = document.createElement('div');
    bar.className = 'mbz-bar';
    const t = document.createElement('div');
    t.className = 'mbz-title';
    t.textContent = title.trim();
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'mbz-close';
    btn.textContent = '閉じる（Esc）';
    btn.addEventListener('click', () => close(false));
    bar.append(t, btn);
    const body = document.createElement('div');
    body.className = 'mbz-body';
    body.addEventListener('click', (event) => {
      if (event.target === body) return close(false);
      if (event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target.closest('a');
      const href = link?.getAttribute('href') ?? link?.getAttribute('xlink:href');
      if (!href?.startsWith('#')) return;
      // A fragment navigation inside the copy would replace the figure's entry and fire its popstate.
      event.preventDefault();
      close(false);
      if (closing) fragment = href;
      else followFragment(href);
    });
    const copy = svg.cloneNode(true);
    copy.removeAttribute('style');            // 本文側で付いた幅の上限を外す
    copy.removeAttribute('width');
    copy.removeAttribute('height');
    const min = parseFloat(fig.getAttribute('data-zoom-min'));
    if (min > 0) copy.style.minWidth = `${min}px`;
    body.appendChild(copy);
    over.append(body, bar);

    open = { over, focus: fig };
    document.documentElement.classList.add('mbz-open');
    document.body.appendChild(over);
    btn.focus({ preventScroll: true });
    // スマホの「戻る」で閉じられるように、履歴を1つ積む
    try {
      history.pushState({ mbz: 1 }, '');
      open.added = true;
    } catch (e) { /* A figure also works without history, e.g. on file://. */ }
  };

  for (const fig of targets) {
    if (!fig.querySelector('svg, img')) continue;   // 広げる本体が無い囲みにはボタンを出さない
    const hint = document.createElement('button');
    hint.type = 'button';
    hint.className = 'mbz-hint';
    hint.textContent = '⤢ 画面いっぱいに表示';
    // 図の上に1行を足して置く（図の上へ重ねると、図の端の文字や箱を隠す）
    const row = document.createElement('div');
    row.className = 'mbz-row';
    row.appendChild(hint);
    fig.insertBefore(row, fig.firstChild);
    fig.tabIndex = fig.tabIndex >= 0 ? fig.tabIndex : 0;
    fig.addEventListener('click', (e) => {
      if (e.target.closest('a')) return;      // 図の中のリンクはそのまま開く
      show(fig);
    });
    fig.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); show(fig); }
    });
  }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') close(false); });
  window.addEventListener('popstate', () => {
    close(true);
    finishClose();
  });
  window.addEventListener('my-library:away', (event) => {
    close(false);
    // The shell must keep this frame alive until its history traversal has finished.
    if (closing) event.preventDefault();
  });
})();
