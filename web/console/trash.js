/**
 * Derived from HTML共有くん (https://github.com/minorun365/html-share) web/app/index.html
 * Copyright 2026 Minoru Onda
 * Licensed under the Apache License, Version 2.0.
 *
 * Modifications for My Library (2026):
 * - Keep restore, undo, and single-entry deletion together with their version and trash generation checks.
 */
function setupTrash({ $, api, loadDocuments, showToast }) {
  // ── Trash: one-tap move with undo, restore ──
  function trashEntry(doc) {
    return { expectedVersion: doc.version, expectedTrashGeneration: doc.trashGeneration };
  }

  async function trashDoc(doc) {
    try {
      const { document: trashed } = await api(`/api/owner/documents/${encodeURIComponent(doc.id)}/trash`, {
        method: 'POST',
        body: JSON.stringify({ expectedVersion: doc.version }),
      });
      await loadDocuments();
      showToast(`「${trashed.title}」をゴミ箱に移動しました`, { label: '元に戻す', onClick: () => restoreDoc(trashed) });
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'ゴミ箱への移動に失敗しました');
    }
  }

  async function restoreDoc(doc) {
    try {
      await api(`/api/owner/documents/${encodeURIComponent(doc.id)}/restore`, {
        method: 'POST',
        body: JSON.stringify(trashEntry(doc)),
      });
      await loadDocuments();
      showToast(`「${doc.title}」を元に戻しました`);
    } catch (error) {
      showToast(error instanceof Error ? error.message : '元に戻せませんでした', {
        label: '再読み込み', onClick: () => loadDocuments(),
      });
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
    try {
      await api(`/api/owner/documents/${encodeURIComponent(doc.id)}`, {
        method: 'DELETE',
        body: JSON.stringify({ confirmTitle, ...trashEntry(doc) }),
      });
      if (modalDoc === doc) closeDeleteModal();
      await loadDocuments();
      showToast(`「${doc.title}」を完全に削除しました`);
    } catch (error) {
      const message = error instanceof Error ? error.message : '削除に失敗しました';
      if (modalDoc === doc) {
        deleteError.textContent = message;
        deleteSubmit.disabled = false;
      } else {
        showToast(message);
      }
    }
  });

  deleteBackdrop.addEventListener('cancel', closeDeleteModal);

  return { trashDoc, restoreDoc, openDeleteModal };
}
