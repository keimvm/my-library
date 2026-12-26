/**
 * Derived from HTML共有くん (https://github.com/minorun365/html-share) web/app/index.html
 * Copyright 2026 Minoru Onda
 * Licensed under the Apache License, Version 2.0.
 *
 * Modifications for My Library (2026):
 * - Route each row action to its selected document and keep keyboard navigation within the menu.
 */
function setupRowMenu({
  $, showToast, patchDocState, openMoveModal, openReplaceUploadModal, trashDoc, restoreDoc, openDeleteModal,
}) {
  const rowMenu = $('row-menu');
  const menuDismiss = $('menu-dismiss');
  let menuDoc = null;

  function closeRowMenu() {
    rowMenu.close();
    menuDoc = null;
  }

  const LIVE_MENU_ITEMS = ['menu-read-toggle', 'menu-move', 'menu-replace', 'menu-download', 'menu-copy-url', 'menu-delete'];
  const TRASH_MENU_ITEMS = ['menu-restore', 'menu-purge'];

  function openRowMenu(doc, anchorBtn) {
    menuDoc = doc;
    const trashed = Boolean(doc.deletedAt);
    for (const id of LIVE_MENU_ITEMS) $(id).hidden = trashed;
    for (const id of TRASH_MENU_ITEMS) $(id).hidden = !trashed;
    $('menu-ask-ai').hidden = trashed || doc.format === 'pdf';
    const label = doc.format.toUpperCase();
    $('menu-replace').querySelector('span').textContent = `${label}を差し替え…`;
    $('menu-download').querySelector('span').textContent = `${label}をダウンロード`;
    $('menu-title').textContent = doc.title;
    $('menu-read-toggle').querySelector('span').textContent = doc.isUnread ? '既読にする' : '未読に戻す';
    $('menu-download').href = `/d/${encodeURIComponent(doc.id)}/download`;
    anchorBtn.focus({ preventScroll: true });
    rowMenu.showModal();
    rowMenu.querySelector('.menu-item:not([hidden])').focus();
  }

  rowMenu.addEventListener('keydown', (event) => {
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const items = [...rowMenu.querySelectorAll('.menu-item:not([hidden])')];
    const index = items.indexOf(document.activeElement);
    const next = {
      Home: 0, End: items.length - 1,
      ArrowDown: (index + 1) % items.length,
      ArrowUp: (index < 1 ? items.length : index) - 1,
    };
    items[next[event.key]].focus();
  });
  menuDismiss.addEventListener('click', closeRowMenu);
  rowMenu.addEventListener('cancel', closeRowMenu);
  rowMenu.addEventListener('click', (event) => {
    if (event.target !== rowMenu) return;
    const rect = rowMenu.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
      closeRowMenu();
    }
  });
  $('menu-download').addEventListener('click', closeRowMenu);
  // Buttons close the menu, then act on the document the menu was opened for.
  const onMenuItem = (id, action) => $(id).addEventListener('click', () => {
    if (!menuDoc) return;
    const target = menuDoc;
    closeRowMenu();
    action(target);
  });
  onMenuItem('menu-read-toggle', (doc) => patchDocState(doc, { isRead: doc.isUnread }));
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
  onMenuItem('menu-restore', restoreDoc);
  onMenuItem('menu-purge', openDeleteModal);

  return openRowMenu;
}
