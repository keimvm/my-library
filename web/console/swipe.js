/**
 * Derived from HTML共有くん (https://github.com/minorun365/html-share) web/app/index.html
 * Copyright 2026 Minoru Onda
 * Licensed under the Apache License, Version 2.0.
 *
 * Modifications for My Library (2026):
 * - Isolate swipe-to-reveal gestures and suppress clicks caused by scrolling or swiping.
 * - Swipe only on a phone width, and open the document menu on a long press.
 */
function setupSwipes({ small, onHold }) {
  const REVEALED = 112;
  const HOLD_MS = 480;
  let drag = null;
  let revealed = null;
  let blockClick = false;
  let holdTimer = null;

  function dismissSwipe() {
    if (!revealed) return false;
    revealed.classList.remove('revealed');
    revealed.querySelector('.swipe-read').tabIndex = -1;
    revealed = null;
    return true;
  }

  document.addEventListener('pointerdown', (event) => {
    if (event.button !== 0 || !event.isPrimary || drag) return;
    blockClick = false;
    const row = event.target.closest('.row-wrap');
    if (revealed && !event.target.closest('.swipe-read')) {
      blockClick = Boolean(event.target.closest('.row'));
      if (revealed !== row || event.target.closest('button')) dismissSwipe();
    }
    if (!row || event.target.closest('button') || (event.pointerType === 'mouse' && !small.matches)) return;
    drag = {
      row, id: event.pointerId, x: event.clientX, y: event.clientY, start: row === revealed ? REVEALED : 0,
      swipes: small.matches && Boolean(row.querySelector('.swipe-read')),
    };
    if (event.pointerType === 'mouse' || blockClick) return;
    holdTimer = setTimeout(() => {
      if (!drag || drag.surface || !drag.row.isConnected) return;
      blockClick = true;
      drag = null;
      onHold(row);
    }, HOLD_MS);
  });
  document.addEventListener('pointermove', (event) => {
    if (drag?.id !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (Math.hypot(dx, dy) > 8) clearTimeout(holdTimer);
    if (!drag.surface) {
      if (Math.abs(dy) > 6 && Math.abs(dy) >= Math.abs(dx)) {
        blockClick = true;
        clearTimeout(holdTimer);
        drag = null;
        return;
      }
      if (!drag.swipes || Math.abs(dx) <= 9 || !drag.row.isConnected) return;
      drag.surface = drag.row.querySelector('.row');
      drag.row.classList.add('dragging');
      drag.row.setPointerCapture(event.pointerId);
      blockClick = true;
    }
    drag.offset = Math.max(0, drag.start + dx);
    const shown = drag.offset > REVEALED ? REVEALED + (drag.offset - REVEALED) / 5 : drag.offset;
    drag.surface.style.transform = `translateX(${shown}px)`;
  });
  function releaseSwipe(event) {
    if (drag?.id !== event.pointerId) return;
    clearTimeout(holdTimer);
    if (drag.surface) {
      dismissSwipe();
      if (event.type === 'pointerup' && drag.offset > REVEALED / 2 && drag.row.isConnected) {
        revealed = drag.row;
        revealed.classList.add('revealed');
        revealed.querySelector('.swipe-read').tabIndex = 0;
      }
      drag.row.classList.remove('dragging');
      drag.surface.style.removeProperty('transform');
    } else if (revealed === drag.row) {
      dismissSwipe();
    }
    drag = null;
  }
  document.addEventListener('pointerup', releaseSwipe);
  document.addEventListener('pointercancel', releaseSwipe);
  window.addEventListener('blur', () => {
    if (drag) releaseSwipe({ pointerId: drag.id, type: 'pointercancel' });
    dismissSwipe();
  });
  window.addEventListener('click', (event) => {
    if (!blockClick || !event.detail) return;
    blockClick = false;
    event.preventDefault();
    event.stopPropagation();
  }, true);

  return dismissSwipe;
}
