/**
 * Derived from HTML共有くん (https://github.com/minorun365/html-share) web/app/index.html
 * Copyright 2026 Minoru Onda
 * Licensed under the Apache License, Version 2.0.
 *
 * Modifications for My Library (2026):
 * - Isolate swipe-to-reveal gestures and suppress clicks caused by scrolling or swiping.
 */
function setupSwipes() {
  let drag = null;
  let revealed = null;
  let blockClick = false;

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
    if (!row?.querySelector('.swipe-read') || event.target.closest('button, .detail')) return;
    drag = { row, id: event.pointerId, x: event.clientX, y: event.clientY, start: row === revealed ? 90 : 0 };
  });
  document.addEventListener('pointermove', (event) => {
    if (drag?.id !== event.pointerId) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!drag.surface) {
      if (Math.abs(dy) > 6 && Math.abs(dy) >= Math.abs(dx)) {
        blockClick = true;
        drag = null;
        return;
      }
      if (Math.abs(dx) <= 9 || !drag.row.isConnected) return;
      drag.surface = drag.row.querySelector('.row-surface');
      drag.row.classList.add('dragging');
      drag.row.setPointerCapture(event.pointerId);
      blockClick = true;
    }
    drag.offset = Math.min(100, Math.max(0, drag.start + dx));
    drag.surface.style.transform = `translateX(${drag.offset}px)`;
  });
  function releaseSwipe(event) {
    if (drag?.id !== event.pointerId) return;
    if (drag.surface) {
      dismissSwipe();
      if (event.type === 'pointerup' && drag.offset > 48 && drag.row.isConnected) {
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
