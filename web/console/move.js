/**
 * Derived from HTML共有くん (https://github.com/minorun365/html-share) web/app/index.html
 * Copyright 2026 Minoru Onda
 * Licensed under the Apache License, Version 2.0.
 *
 * Modifications for My Library (2026):
 * - Keep project moves and their asynchronous responses bound to a single dialog opening.
 */
function setupProjectMoves({ $, api, loadDocuments, showToast, getProjects }) {
  const moveBackdrop = $('move-modal-backdrop');
  const moveSelect = $('move-project-select');
  const moveNewInput = $('move-project-new');
  const moveError = $('move-modal-error');
  const moveSubmit = $('move-submit');
  let moveSession = null;

  function openMoveModal(doc) {
    // Each opening owns its response, even when reopening the same document.
    moveSession = { id: doc.id, title: doc.title };
    $('move-modal-desc').textContent = `「${doc.title}」の移動先プロジェクトを選びます。移動しても閲覧URLは変わりません。`;
    moveSelect.replaceChildren();
    for (const proj of getProjects()) {
      const opt = document.createElement('option');
      opt.value = proj.id;
      opt.textContent = proj.name;
      if (proj.id === doc.projectId) opt.selected = true;
      moveSelect.append(opt);
    }
    moveNewInput.value = '';
    moveError.textContent = '';
    moveSubmit.disabled = false;
    moveBackdrop.showModal();
    moveSelect.focus();
  }

  function closeMoveModal() {
    moveBackdrop.close();
    moveSession = null;
  }

  $('move-cancel').addEventListener('click', closeMoveModal);
  moveBackdrop.addEventListener('click', (event) => {
    if (event.target === moveBackdrop) closeMoveModal();
  });
  moveSubmit.addEventListener('click', async () => {
    const session = moveSession;
    if (!session || moveSubmit.disabled) return;
    const newName = moveNewInput.value.trim();
    const payload = newName ? { projectName: newName } : { projectId: moveSelect.value };
    moveSubmit.disabled = true;
    moveError.textContent = '';
    try {
      const { document: updated } = await api(`/api/owner/documents/${encodeURIComponent(session.id)}/move`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (moveSession === session) closeMoveModal();
      await loadDocuments();
      showToast(`「${updated.projectName}」へ移動しました`);
    } catch (error) {
      const message = error instanceof Error ? error.message : '移動に失敗しました';
      if (moveSession === session) {
        moveError.textContent = message;
        moveSubmit.disabled = false;
      } else {
        showToast(`「${session.title}」の移動に失敗しました（${message}）`);
      }
    }
  });

  moveBackdrop.addEventListener('cancel', closeMoveModal);

  return openMoveModal;
}
