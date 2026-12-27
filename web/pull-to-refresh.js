/*
 * Derived from HTML共有くん (https://github.com/minorun365/html-share) shell/pull-to-refresh.js
 * Copyright 2026 Minoru Onda
 * Licensed under the Apache License, Version 2.0.
 *
 * Modifications for My Library (2026):
 * - Use the reading list palette and ignore gestures in dialogs, also in one that opens during the gesture.
 * - Follow a gesture to its end when the list is drawn again under the finger, and forget one that broke off
 *   or went on with a second finger.
 */
(() => {
  'use strict';

  if (window.self !== window.top || window.__myBriefsPullToRefresh) return;
  window.__myBriefsPullToRefresh = true;

  const TRIGGER_DISTANCE = 72;
  const MAX_DISTANCE = 112;
  const RESISTANCE = 0.55;
  let startX = 0;
  let startY = 0;
  let distance = 0;
  let tracking = false;
  let refreshing = false;

  const host = document.createElement('div');
  host.id = 'mybriefs-pull-to-refresh';
  host.setAttribute('role', 'status');
  host.setAttribute('aria-live', 'polite');
  host.setAttribute('aria-label', '下へ引っ張って更新');
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `
    <style>
      :host {
        position: fixed;
        z-index: 2147483001;
        top: calc(max(.55rem, env(safe-area-inset-top, 0px) + .35rem));
        left: 50%;
        width: 2.35rem;
        height: 2.35rem;
        display: grid;
        place-items: center;
        border: 1px solid var(--line);
        border-radius: 999px;
        background: var(--panel);
        color: var(--accent);
        box-shadow: var(--shadow);
        opacity: 0;
        pointer-events: none;
        transform: translate3d(-50%, -4rem, 0);
        transition: opacity .14s ease, transform .14s ease;
      }
      :host([data-active]) { opacity: 1; }
      svg {
        width: 1.05rem;
        height: 1.05rem;
        fill: none;
        stroke: currentColor;
        stroke-width: 2;
        stroke-linecap: round;
        stroke-linejoin: round;
        transition: transform .14s ease;
      }
      :host([data-ready]) svg { transform: rotate(180deg); }
      :host([data-refreshing]) svg { animation: spin .65s linear infinite; }
      @keyframes spin { to { transform: rotate(360deg); } }
      @media (prefers-reduced-motion: reduce) {
        :host, svg { transition: none; }
      }
    </style>
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M12 4v13m0 0-5-5m5 5 5-5" />
    </svg>
  `;

  const mount = () => {
    if (!host.isConnected) document.documentElement.append(host);
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount, { once: true });
  } else {
    mount();
  }

  // 触った場所を内側から包むスクロール枠。アプリ型のページは本文を overflow-y:auto の枠で
  // スクロールさせるので、ページ全体が先頭でも枠の中は途中まで読み進めていることがある
  let innerScrollers = [];
  const findScrollers = (target) => {
    const found = [];
    for (let el = target instanceof Element ? target : null; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
      if (el.scrollHeight <= el.clientHeight + 1) continue;
      const overflowY = getComputedStyle(el).overflowY;
      if (overflowY === 'auto' || overflowY === 'scroll') found.push(el);
    }
    return found;
  };

  const scrollTop = () => Math.max(
    document.scrollingElement?.scrollTop ?? 0,
    window.scrollY ?? 0,
    ...innerScrollers.map((el) => el.scrollTop),
  );

  const reset = () => {
    tracking = false;
    distance = 0;
    innerScrollers = [];
    host.removeAttribute('data-active');
    host.removeAttribute('data-ready');
    host.removeAttribute('data-refreshing');
    host.style.transform = 'translate3d(-50%, -4rem, 0)';
  };

  const update = (nextDistance) => {
    distance = Math.min(MAX_DISTANCE, nextDistance * RESISTANCE);
    host.setAttribute('data-active', '');
    host.toggleAttribute('data-ready', distance >= TRIGGER_DISTANCE);
    host.setAttribute(
      'aria-label',
      distance >= TRIGGER_DISTANCE ? '指を離して更新' : '下へ引っ張って更新',
    );
    host.style.transform = `translate3d(-50%, ${distance - 56}px, 0)`;
  };

  let touching = null;
  document.addEventListener('touchstart', (event) => {
    touching?.abort();
    if (refreshing) return;
    reset();
    innerScrollers = findScrollers(event.target);
    if (event.touches.length !== 1 || scrollTop() > 0) return;
    if (event.target.closest?.('dialog, input, textarea, select, [contenteditable="true"]')) return;
    const touch = event.touches[0];
    startX = touch.clientX;
    startY = touch.clientY;
    tracking = true;
    // The touch stays with this element, even when the list is drawn again without it.
    touching = new AbortController();
    const { signal } = touching;
    event.target.addEventListener('touchmove', move, { passive: false, signal });
    event.target.addEventListener('touchend', finish, { passive: true, signal });
    event.target.addEventListener('touchcancel', reset, { passive: true, signal });
  }, { passive: true });

  const move = (event) => {
    if (!tracking || refreshing || event.touches.length !== 1) return;
    const touch = event.touches[0];
    const deltaX = touch.clientX - startX;
    const deltaY = touch.clientY - startY;
    if (Math.abs(deltaX) > Math.abs(deltaY)) {
      reset();
      return;
    }
    if (deltaY <= 0 || scrollTop() > 0 || document.querySelector('dialog[open]')) {
      reset();
      return;
    }
    if (event.cancelable) event.preventDefault();
    update(deltaY);
  };

  const finish = () => {
    if (!tracking || refreshing) return;
    const shouldRefresh = distance >= TRIGGER_DISTANCE;
    if (!shouldRefresh) {
      reset();
      return;
    }
    tracking = false;
    refreshing = true;
    host.removeAttribute('data-ready');
    host.setAttribute('data-refreshing', '');
    host.setAttribute('aria-label', '更新しています');
    host.style.transform = 'translate3d(-50%, 0, 0)';
    location.reload();
  };

})();
