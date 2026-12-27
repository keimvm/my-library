/**
 * Derived from HTML共有くん (https://github.com/minorun365/html-share) web/app/index.html
 * Copyright 2026 Minoru Onda
 * Licensed under the Apache License, Version 2.0.
 *
 * Modifications for My Library (2026):
 * - Keep restore, undo, and single-entry deletion together with their version and trash generation checks.
 * - Tell the reading pane when the open document goes to the trash, comes back or is deleted.
 * - Take a removal back from the moment it is chosen, and restore one document with a double press.
 * - Stop a removal when a change made just before it was not saved, and offer a failed restore again.
 * - Ignore duplicate removals, finish restoring before the next undo, and distinguish retries from new steps.
 */
function setupTrash({
  $, api, isRefused, loadDocuments, loadLatest, showToast, perform, noteUndo, canUndo, forgetUndo,
  beforeRemoval, countTrash, leaving, stateSaved,
}) {
  // ── Trash: one-tap move with undo, restore ──
  function trashEntry(doc) {
    return { expectedVersion: doc.version, expectedTrashGeneration: doc.trashGeneration };
  }

  async function moveToTrash(doc, removal) {
    leaving.add(doc.id);
    try {
      // The server refuses a read mark or favorite for what is already in the trash.
      if (!await stateSaved(doc, 'ゴミ箱には移動していません')) return null;
      const { document: trashed } = await api(`/api/owner/documents/${encodeURIComponent(doc.id)}/trash`, {
        method: 'POST',
        body: JSON.stringify({ expectedVersion: doc.version }),
      });
      countTrash(1);
      await loadLatest();
      await removal.done();
      return trashed;
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'ゴミ箱への移動に失敗しました');
      // The list did not know the latest version yet.
      if (error.status === 409) loadDocuments({ revalidate: true });
      return null;
    } finally {
      leaving.delete(doc.id);
    }
  }

  async function trashDoc(doc) {
    if (leaving.has(doc.id)) return;
    const removal = beforeRemoval(doc);
    const moving = moveToTrash(doc, removal);
    // ⌘Z means this step from now on, also before the server has answered.
    const action = noteUndo({
      id: doc.id, kind: 'trash', label: '元に戻す',
      onClick: async () => {
        const trashed = await moving;
        if (trashed) return restoreDoc(trashed, removal.undone, () => perform(action, true));
      },
    });
    const trashed = await moving;
    if (!trashed) forgetUndo(action);
    else if (canUndo(action)) showToast(`「${trashed.title}」をゴミ箱に移動しました`, action);
  }

  const restoring = new Set();
  let restoredAt = -1e4;
  /** The first press takes time on a slow line, and then moves the next row under the pointer. */
  function pressRestore(doc) {
    if (!restoring.has(doc.id) && performance.now() - restoredAt > 500) restoreDoc(doc);
  }

  /** Resolves to false when it can be tried again, and to null when the trash no longer holds this entry. */
  async function restoreDoc(doc, restored = beforeRemoval(doc).restored, retry = () => restoreDoc(doc)) {
    restoring.add(doc.id);
    try {
      const { document: live } = await api(`/api/owner/documents/${encodeURIComponent(doc.id)}/restore`, {
        method: 'POST',
        body: JSON.stringify(trashEntry(doc)),
      });
      countTrash(-1);
      await loadLatest();
      restoredAt = performance.now();
      restored(live);
      showToast(`「${doc.title}」を元に戻しました`);
      return true;
    } catch (error) {
      if (isRefused(error)) {
        showToast(error.message, { label: '再読み込み', onClick: () => loadDocuments() });
        return null;
      }
      const detail = error instanceof Error ? `（${error.message}）` : '';
      showToast(`「${doc.title}」を元に戻せませんでした${detail}`, { label: '再試行', onClick: retry });
      return false;
    } finally {
      restoring.delete(doc.id);
    }
  }

  let modalDoc = null;
  // ── Permanent deletion modal for trashed documents (requires exact title confirmation) ──
  const deleteBackdrop = $('delete-modal-backdrop');
  const deleteTargetTitle = $('delete-target-title');
  const deleteConfirmInput = $('delete-confirm-input');
  const deleteError = $('delete-modal-error');
  const deleteSubmit = $('delete-submit');

  function openDeleteModal(doc) {
    modalDoc = doc;
    deleteTargetTitle.textContent = doc.title;
    deleteConfirmInput.value = '';
    deleteError.textContent = '';
    deleteSubmit.disabled = true;
    deleteBackdrop.showModal();
    deleteConfirmInput.focus();
  }

  function closeDeleteModal() {
    deleteBackdrop.close();
    modalDoc = null;
  }

  deleteConfirmInput.addEventListener('input', () => {
    if (!modalDoc) return;
    deleteSubmit.disabled = deleteConfirmInput.value.trim() !== modalDoc.title.trim();
  });

  $('delete-cancel').addEventListener('click', closeDeleteModal);
  deleteBackdrop.addEventListener('click', (event) => {
    if (event.target === deleteBackdrop) closeDeleteModal();
  });
  deleteSubmit.addEventListener('click', async () => {
    // The modal can be closed while the request runs, so keep the target document locally.
    const doc = modalDoc;
    if (!doc) return;
    const confirmTitle = deleteConfirmInput.value.trim();
    if (confirmTitle !== doc.title.trim()) return;
    deleteSubmit.disabled = true;
    deleteError.textContent = '';
    leaving.add(doc.id);
    try {
      await api(`/api/owner/documents/${encodeURIComponent(doc.id)}`, {
        method: 'DELETE',
        body: JSON.stringify({ confirmTitle, ...trashEntry(doc) }),
      });
      const removal = beforeRemoval(doc);
      if (modalDoc === doc) closeDeleteModal();
      countTrash(-1);
      await loadLatest();
      await removal.done();
      showToast(`「${doc.title}」を完全に削除しました`);
    } catch (error) {
      const message = error instanceof Error ? error.message : '削除に失敗しました';
      if (modalDoc === doc) {
        deleteError.textContent = message;
        deleteSubmit.disabled = false;
      } else {
        showToast(message);
      }
    } finally {
      leaving.delete(doc.id);
    }
  });

  deleteBackdrop.addEventListener('cancel', closeDeleteModal);

  return { trashDoc, restoreDoc, pressRestore, openDeleteModal };
}
