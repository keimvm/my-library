/**
 * Derived from HTML共有くん (https://github.com/minorun365/html-share) web/app/index.html
 * Copyright 2026 Minoru Onda
 * Licensed under the Apache License, Version 2.0.
 *
 * Modifications for My Library (2026):
 * - Reposition an open settings menu when the optional site controls arrive.
 * - Route each row action to its selected document and keep keyboard navigation within the menu.
 * - Place menus beside their control or pointer, and share them between documents, scopes and headings.
 * - Show the selected row's complete summary and tags without opening or marking its document.
 * - Offer the documents before and after the open one, for which a phone's bar has no room.
 * - Let the list handle arrow keys while WebKit still has focus in a closed menu.
 */
function setupMenus({ $, small }) {
  const EDGE = 8;

  function place(dialog, anchor, point) {
    // The style sheet moves the menu to the bottom edge on a phone.
    if (small.matches) return;
    const box = point
      ? { left: point.x, right: point.x, top: point.y, bottom: point.y } : anchor.getBoundingClientRect();
    const gap = point ? 0 : 6;
    const { offsetWidth: width, offsetHeight: height } = dialog;
    const alignRight = box.left + width > innerWidth - EDGE || (!point && (box.left + box.right) / 2 > innerWidth / 2);
    const left = alignRight ? box.right - width : box.left;
    const below = box.bottom + gap + height <= innerHeight - EDGE;
    dialog.style.left = `${Math.max(EDGE, Math.min(innerWidth - width - EDGE, left))}px`;
    dialog.style.top = `${Math.max(EDGE, below ? box.bottom + gap : box.top - height - gap)}px`;
  }

  /** The items that can be chosen now. */
  const usable = (dialog) => [...dialog.querySelectorAll('.menu-item:not([hidden], :disabled)')];

  let byPointer = false;
  window.addEventListener('pointerdown', () => { byPointer = true; }, true);
  window.addEventListener('keydown', () => { byPointer = false; }, true);

  function openMenu(dialog, anchor, point = null) {
    // A long press can be reported twice, as a timer and as a context menu.
    if (document.querySelector('dialog[open]')) return;
    // Closing the dialog returns the focus to this control. After a press, Space scrolls the document
    // next and must not open the same menu again.
    if (byPointer) anchor.blur();
    (byPointer ? $('pane') : anchor).focus({ preventScroll: true });
    const expands = anchor.hasAttribute('aria-expanded');
    if (expands) anchor.setAttribute('aria-expanded', 'true');
    dialog.showModal();
    place(dialog, anchor, point);
    const items = usable(dialog);
    (items.find((item) => item.matches('[role="menuitemradio"][aria-checked="true"]')) ?? items[0])?.focus();
    dialog.addEventListener('close', () => {
      if (expands) anchor.setAttribute('aria-expanded', 'false');
    }, { once: true });
  }

  for (const dialog of [$('row-menu'), $('app-menu'), $('choice-menu')]) {
    dialog.addEventListener('keydown', (event) => {
      if (!dialog.open || !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const items = usable(dialog);
      const index = items.indexOf(document.activeElement);
      const next = {
        Home: 0, End: items.length - 1,
        ArrowDown: (index + 1) % items.length,
        ArrowUp: (index < 1 ? items.length : index) - 1,
      };
      items[next[event.key]].focus();
    });
    dialog.addEventListener('click', (event) => {
      if (event.target !== dialog) return;
      const { left, right, top, bottom } = dialog.getBoundingClientRect();
      const { clientX: x, clientY: y } = event;
      if (x < left || x > right || y < top || y > bottom) dialog.close();
    });
    dialog.addEventListener('contextmenu', (event) => event.preventDefault());
  }

  /** One choice out of several sections: `{ kind, items: [{ label, count, checked, onSelect }] }`. */
  function openChoices(anchor, label, sections) {
    const dialog = $('choice-menu');
    const menu = dialog.querySelector('[role="menu"]');
    dialog.setAttribute('aria-label', label);
    menu.setAttribute('aria-label', label);
    menu.replaceChildren();
    for (const { kind, items } of sections.filter((section) => section.items.length)) {
      if (menu.childElementCount) menu.append(document.createElement('hr'));
      const group = document.createElement('div');
      if (kind) group.className = kind;
      for (const { label: text, count, checked, onSelect } of items) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'menu-item';
        button.setAttribute('role', 'menuitemradio');
        button.setAttribute('aria-checked', String(checked));
        const name = document.createElement('span');
        name.textContent = text;
        if (kind === 'tagset') {
          button.append(name);
        } else {
          const main = document.createElement('span');
          main.className = 'g';
          const check = document.createElement('span');
          check.className = 'check';
          main.append(name, check);
          button.append(main);
        }
        if (count !== undefined) {
          const number = document.createElement('span');
          number.className = 'n';
          number.textContent = count;
          button.append(number);
        }
        button.addEventListener('click', () => {
          dialog.close();
          onSelect();
        });
        group.append(button);
      }
      menu.append(group);
    }
    openMenu(dialog, anchor);
  }

  return { openMenu, openChoices, placeMenu: place };
}

function createIcon(name, className = '') {
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('class', `i ${className}`.trim());
  icon.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
  use.setAttribute('href', `#i-${name}`);
  icon.append(use);
  return icon;
}

/** A link was followed with the main or the middle button. The right one only opens the browser's menu. */
function onFollowed(link, action) {
  link.addEventListener('click', action);
  link.addEventListener('auxclick', (event) => {
    if (event.button === 1) action();
  });
}

function setupRowMenu({
  $, openMenu, showToast, isUnread, isFavorite, documentHref, setRead, setFavorite, fmtDateTime,
  openMoveModal, openReplaceUploadModal, trashDoc, restoreDoc, openDeleteModal, notePdf,
}) {
  const rowMenu = $('row-menu');
  let menuDoc = null;
  // What the menu offers. A change saved while it is open must not turn it into the opposite.
  let offered = null;
  let steps = null; // the ways to the documents before and after, while the menu belongs to a phone's bar

  const TRASH_MENU_ITEMS = ['menu-restore', 'menu-purge'];

  function openRowMenu(doc, anchor, { point, steps: around = null } = {}) {
    menuDoc = doc;
    steps = around;
    const trashed = Boolean(doc.deletedAt);
    for (const item of rowMenu.querySelectorAll('.menu-item, hr')) item.hidden = trashed;
    for (const item of rowMenu.querySelectorAll('#menu-steps, #menu-steps > *, #menu-steps-end')) item.hidden = !steps;
    $('menu-prev').disabled = !steps?.hasPrevious;
    $('menu-next').disabled = !steps?.hasNext;
    for (const id of TRASH_MENU_ITEMS) $(id).hidden = !trashed;
    $('menu-info').hidden = false;
    $('menu-ask-ai').hidden = trashed || doc.format === 'pdf';
    const label = doc.format.toUpperCase();
    $('menu-title').textContent = doc.title;
    offered = { read: isUnread(doc), favorite: !isFavorite(doc) };
    $('menu-read-toggle').textContent = offered.read ? '既読にする' : '未読に戻す';
    $('menu-favorite').textContent = offered.favorite ? 'お気に入りに入れる' : 'お気に入りから外す';
    $('menu-replace').textContent = `${label}を差し替え…`;
    $('menu-download').textContent = `${label}をダウンロード`;
    $('menu-download').href = `/d/${encodeURIComponent(doc.id)}/download`;
    const link = $('menu-open-tab');
    link.href = documentHref(doc);
    link.toggleAttribute('data-theme-link', doc.format === 'html');
    openMenu(rowMenu, anchor, point);
  }

  for (const id of ['menu-download', 'menu-open-tab']) $(id).addEventListener('click', () => rowMenu.close());
  onFollowed($('menu-open-tab'), () => notePdf(menuDoc));
  // Buttons close the menu, then act on the document the menu was opened for.
  const onMenuItem = (id, action) => $(id).addEventListener('click', () => {
    const target = menuDoc;
    rowMenu.close();
    action(target);
  });
  onMenuItem('menu-prev', () => steps.stepBack());
  onMenuItem('menu-next', () => steps.stepOn());
  onMenuItem('menu-read-toggle', (doc) => setRead(doc, offered.read));
  onMenuItem('menu-favorite', (doc) => setFavorite(doc, offered.favorite));
  const info = $('document-info');
  onMenuItem('menu-info', (doc) => {
    $('info-title').textContent = doc.title;
    $('info-meta').textContent = `${doc.projectName} · ${doc.format.toUpperCase()} · ${fmtDateTime(doc.updatedAt)} 更新`;
    $('info-summary').textContent = doc.summary || '概要はありません';
    const tags = doc.tags.map((tag) => {
      const item = document.createElement('li');
      item.textContent = `#${tag}`;
      return item;
    });
    $('info-tags').replaceChildren(...tags);
    $('info-tags').hidden = !tags.length;
    $('info-no-tags').hidden = Boolean(tags.length);
    info.showModal();
    $('info-body').scrollTop = 0;
  });
  $('info-close').addEventListener('click', () => info.close());
  info.addEventListener('click', (event) => {
    if (event.target === info) info.close();
  });
  onMenuItem('menu-copy-url', async (doc) => {
    try {
      await navigator.clipboard.writeText(doc.viewerUrl);
      showToast('閲覧URLをコピーしました');
    } catch {
      prompt('閲覧URLをコピーしてください', doc.viewerUrl);
    }
  });
  onMenuItem('menu-ask-ai', (doc) => window.MyLibraryAskAI.choose(doc));
  onMenuItem('menu-move', openMoveModal);
  onMenuItem('menu-replace', openReplaceUploadModal);
  onMenuItem('menu-delete', trashDoc);
  onMenuItem('menu-restore', (doc) => restoreDoc(doc));
  onMenuItem('menu-purge', openDeleteModal);

  return openRowMenu;
}
