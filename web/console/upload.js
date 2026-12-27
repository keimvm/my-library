/**
 * Derived from HTML共有くん (https://github.com/minorun365/html-share) web/app/index.html
 * Copyright 2026 Minoru Onda
 * Licensed under the Apache License, Version 2.0.
 *
 * Modifications for My Library (2026):
 * - Separate HTML and PDF uploads, retain UTF-8 BOMs and isolate file reads and retries by dialog.
 * - Open the document that was just added or replaced.
 */
function setupUploads({ $, api, loadDocuments, showSaved, showToast, anyModalOpen, getProjects, getProjectId }) {
  const { uploadLimitMb, pdfLimitMb } = document.documentElement.dataset;
  const UPLOAD_FORMATS = {
    html: { accept: '.html,.htm,text/html', limit: uploadLimitMb * 1024 * 1024, label: `${uploadLimitMb}MB` },
    pdf: { accept: '.pdf,application/pdf', limit: pdfLimitMb * 1024 * 1024, label: `${pdfLimitMb} MiB` },
  };
  const PDF_PREFIX = new TextEncoder().encode('%PDF-');
  const uploadBackdrop = $('upload-modal-backdrop');
  const uploadModalTitle = $('upload-modal-title');
  const uploadModalDesc = $('upload-modal-desc');
  const uploadFileInput = $('upload-file-input');
  const uploadDropzone = $('upload-dropzone');
  const uploadDropzoneTitle = $('upload-dropzone-title');
  const uploadHint = uploadDropzone.querySelector('.dropzone-sub');
  const uploadFileMeta = $('upload-file-meta');
  const uploadProjectFields = $('upload-project-fields');
  const uploadProjectSelectWrap = $('upload-project-select-wrap');
  const uploadProjectSelect = $('upload-project-select');
  const uploadProjectLabel = $('upload-project-label');
  const uploadProjectNew = $('upload-project-new');
  const uploadTitleLabel = $('upload-title-label');
  const uploadTitleInput = $('upload-title-input');
  const uploadOptionalFields = $('upload-optional-fields');
  const uploadSummaryInput = $('upload-summary-input');
  const uploadTagsInput = $('upload-tags-input');
  const uploadMetadataInputs = [uploadProjectSelect, uploadProjectNew, uploadTitleInput, uploadSummaryInput, uploadTagsInput];
  const uploadError = $('upload-modal-error');
  const uploadCancel = $('upload-cancel');
  const uploadSubmit = $('upload-submit');
  const dropOverlay = $('drop-overlay');

  let uploadMode = 'create'; // 'create' | 'replace'
  let uploadTargetDoc = null;
  let uploadContent = null;
  let uploadAutoTitle = '';
  let uploadSubmitting = false;
  let uploadFileSeq = 0;
  // Reused while the inputs stay the same, so retrying after a lost response returns the first registration.
  let uploadIdempotencyKey = null;
  const resetUploadIdempotencyKey = () => { uploadIdempotencyKey = null; };
  // Sentinel option value for "create a new project"; project names are never empty.
  const NEW_PROJECT_OPTION = '';

  function isNewProjectMode() {
    return uploadProjectSelectWrap.hidden || uploadProjectSelect.value === NEW_PROJECT_OPTION;
  }

  function selectedUploadProject() {
    return isNewProjectMode() ? uploadProjectNew.value.trim() : uploadProjectSelect.value.trim();
  }

  function syncUploadProjectInput() {
    const newMode = isNewProjectMode();
    uploadProjectNew.hidden = !newMode;
    uploadProjectLabel.htmlFor = uploadProjectSelectWrap.hidden ? 'upload-project-new' : 'upload-project-select';
  }

  function formatFileSize(bytes) {
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
    return `${bytes} B`;
  }

  function extractHtmlTitle(html) {
    try {
      const parsed = new DOMParser().parseFromString(html, 'text/html');
      return (parsed.title || '').replace(/\s+/g, ' ').trim();
    } catch {
      return '';
    }
  }

  function updateUploadSubmitState() {
    if (uploadSubmitting || !uploadContent) {
      uploadSubmit.disabled = true;
      return;
    }
    if (uploadMode === 'create') {
      const hasProject = Boolean(selectedUploadProject());
      const hasTitle = Boolean(uploadTitleInput.value.trim());
      uploadSubmit.disabled = !(hasProject && hasTitle);
    } else {
      uploadSubmit.disabled = false;
    }
  }

  function setUploadSubmitting(submitting) {
    uploadSubmitting = submitting;
    for (const control of [uploadCancel, uploadFileInput, ...uploadMetadataInputs]) control.disabled = submitting;
    const action = uploadMode === 'create' ? '登録する' : '差し替える';
    uploadSubmit.textContent = submitting ? '送信中…' : action;
    updateUploadSubmitState();
  }

  function resetUploadFileSelection() {
    // Invalidates any file read still in progress, so it can't fill a reset or reopened modal.
    uploadFileSeq += 1;
    uploadContent = null;
    resetUploadIdempotencyKey();
    uploadFileInput.value = '';
    uploadDropzone.classList.remove('has-file', 'is-dragover');
    uploadDropzoneTitle.textContent = 'ファイルを選択';
    uploadFileMeta.textContent = '';
    uploadFileMeta.hidden = true;
  }

  function rejectSelectedFile(message) {
    resetUploadFileSelection();
    uploadError.textContent = message;
    updateUploadSubmitState();
  }

  async function handleSelectedFile(file) {
    if (uploadSubmitting || !file) return;
    const seq = ++uploadFileSeq;
    uploadError.textContent = '';
    uploadContent = null;
    resetUploadIdempotencyKey();
    updateUploadSubmitState();
    if (file.size === 0) return rejectSelectedFile('選択されたファイルが空です');
    const format = /\.pdf$/i.test(file.name) || file.type === 'application/pdf' ? 'pdf' : 'html';
    if (uploadTargetDoc && uploadTargetDoc.format !== format) {
      return rejectSelectedFile(`差し替えには${uploadTargetDoc.format.toUpperCase()}ファイルを選択してください`);
    }
    const { limit, label } = UPLOAD_FORMATS[format];
    if (file.size > limit) {
      return rejectSelectedFile(`${format.toUpperCase()}ファイルのサイズ上限（${label}）を超えています`);
    }
    let bytes;
    try {
      const source = format === 'pdf' ? file.slice(0, PDF_PREFIX.length) : file;
      bytes = new Uint8Array(await source.arrayBuffer());
    } catch {
      if (seq === uploadFileSeq) rejectSelectedFile('ファイルの読み込みに失敗しました');
      return;
    }
    if (seq !== uploadFileSeq) return;
    const hasPdfPrefix = PDF_PREFIX.every((byte, index) => bytes[index] === byte);
    if (format === 'pdf') {
      if (!hasPdfPrefix) return rejectSelectedFile('有効なPDFファイルを選択してください');
      uploadContent = { format, file };
    } else {
      if (hasPdfPrefix) return rejectSelectedFile('PDFファイルには拡張子 .pdf を付けてください');
      let html;
      try {
        // Keep a leading BOM in the original and reject invalid bytes instead of replacing them.
        html = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
      } catch {
        return rejectSelectedFile('UTF-8 で保存された HTML ファイルを選択してください（Shift_JIS などには対応していません）');
      }
      if (!/<[a-z!][^>]*>/i.test(html)) return rejectSelectedFile('有効なHTMLタグを含むHTMLファイルを選択してください');
      uploadContent = { format, html };
    }
    uploadDropzone.classList.add('has-file');
    uploadDropzoneTitle.textContent = `${format.toUpperCase()} ・ ${formatFileSize(file.size)} ・ クリックまたはドロップで変更`;
    uploadFileMeta.textContent = file.name;
    uploadFileMeta.hidden = false;

    if (uploadMode === 'create') {
      const currentTitle = uploadTitleInput.value.trim();
      if (!currentTitle || currentTitle === uploadAutoTitle) {
        uploadAutoTitle = format === 'pdf'
          ? file.name.replace(/\.pdf$/i, '')
          : extractHtmlTitle(uploadContent.html) || file.name.replace(/\.html?$/i, '');
        uploadTitleInput.value = uploadAutoTitle;
      }
    }
    updateUploadSubmitState();
  }

  function openCreateUploadModal(initialFile = null) {
    if (uploadSubmitting) return;
    uploadMode = 'create';
    uploadTargetDoc = null;
    uploadAutoTitle = '';
    resetUploadFileSelection();
    uploadModalTitle.textContent = '資料を追加';
    uploadModalDesc.textContent = '単一のHTMLファイルまたはPDFを登録できます。';
    uploadFileInput.accept = Object.values(UPLOAD_FORMATS).map((item) => item.accept).join(',');
    uploadHint.textContent = `またはドロップ ・ HTML ${UPLOAD_FORMATS.html.label} / PDF ${UPLOAD_FORMATS.pdf.label} まで`;
    uploadProjectFields.hidden = false;
    uploadOptionalFields.hidden = false;
    uploadOptionalFields.open = false;

    const allProjects = getProjects();
    uploadProjectSelect.replaceChildren();
    if (allProjects.length > 0) {
      uploadProjectSelectWrap.hidden = false;
      const focusedId = getProjectId();
      for (const proj of allProjects) {
        const opt = document.createElement('option');
        opt.value = proj.name;
        opt.textContent = proj.name;
        if (proj.id === focusedId) opt.selected = true;
        uploadProjectSelect.append(opt);
      }
      const newOpt = document.createElement('option');
      newOpt.value = NEW_PROJECT_OPTION;
      newOpt.textContent = '＋ 新しいプロジェクト';
      uploadProjectSelect.append(newOpt);
    } else {
      uploadProjectSelectWrap.hidden = true;
    }

    uploadProjectNew.value = '';
    syncUploadProjectInput();
    uploadTitleLabel.textContent = 'タイトル';
    uploadTitleInput.placeholder = 'HTMLのタイトルかファイル名を自動入力';
    uploadTitleInput.value = '';
    uploadSummaryInput.value = '';
    uploadTagsInput.value = '';
    uploadError.textContent = '';
    setUploadSubmitting(false);
    uploadBackdrop.showModal();
    if (initialFile) {
      handleSelectedFile(initialFile);
    } else {
      uploadDropzone.focus();
    }
  }

  function openReplaceUploadModal(doc) {
    if (uploadSubmitting) return;
    uploadMode = 'replace';
    uploadTargetDoc = doc;
    uploadAutoTitle = '';
    resetUploadFileSelection();
    const label = doc.format.toUpperCase();
    const { accept, label: limitLabel } = UPLOAD_FORMATS[doc.format];
    uploadFileInput.accept = accept;
    uploadHint.textContent = `またはドロップ ・ ${label} ${limitLabel} まで`;
    uploadModalTitle.textContent = `${label}ファイルを差し替え`;
    uploadModalDesc.textContent = `「${doc.title}」（v${doc.version}）を新しい${label}ファイルに差し替えます。閲覧URL・お気に入りは維持され、未読に戻ります。`;
    uploadProjectFields.hidden = true;
    uploadOptionalFields.hidden = true;
    uploadTitleLabel.textContent = 'タイトル';
    uploadTitleInput.placeholder = doc.title;
    uploadTitleInput.value = doc.title;
    uploadError.textContent = '';
    setUploadSubmitting(false);
    uploadBackdrop.showModal();
    uploadDropzone.focus();
  }

  function closeUploadModal() {
    uploadBackdrop.close();
    uploadTargetDoc = null;
    resetUploadFileSelection();
    setUploadSubmitting(false);
  }

  $('upload-open').addEventListener('click', (event) => {
    event.currentTarget.focus({ preventScroll: true });
    openCreateUploadModal();
  });
  uploadCancel.addEventListener('click', closeUploadModal);
  uploadBackdrop.addEventListener('click', (event) => {
    if (event.target === uploadBackdrop && !uploadSubmitting) closeUploadModal();
  });
  uploadFileInput.addEventListener('change', () => {
    const file = uploadFileInput.files?.[0];
    if (file) handleSelectedFile(file);
  });
  uploadDropzone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      uploadFileInput.click();
    }
  });
  uploadDropzone.addEventListener('dragover', (event) => {
    event.preventDefault();
    if (!uploadSubmitting) uploadDropzone.classList.add('is-dragover');
  });
  uploadDropzone.addEventListener('dragleave', () => {
    uploadDropzone.classList.remove('is-dragover');
  });
  uploadDropzone.addEventListener('drop', (event) => {
    event.preventDefault();
    event.stopPropagation();
    uploadDropzone.classList.remove('is-dragover');
    const file = event.dataTransfer?.files?.[0];
    if (file) handleSelectedFile(file);
  });
  for (const input of uploadMetadataInputs) {
    input.addEventListener('input', resetUploadIdempotencyKey);
    input.addEventListener('change', resetUploadIdempotencyKey);
  }
  uploadProjectSelect.addEventListener('change', () => {
    syncUploadProjectInput();
    if (isNewProjectMode()) uploadProjectNew.focus();
    updateUploadSubmitState();
  });
  uploadProjectNew.addEventListener('input', updateUploadSubmitState);
  uploadTitleInput.addEventListener('input', updateUploadSubmitState);

  function uploadRequest(content, metadata) {
    if (content.format === 'html') return { body: JSON.stringify({ ...metadata, html: content.html }) };
    return {
      headers: {
        'content-type': 'application/pdf',
        'x-my-library-metadata': encodeURIComponent(JSON.stringify({ ...metadata, sizeBytes: content.file.size })),
      },
      body: content.file,
    };
  }

  uploadSubmit.addEventListener('click', async () => {
    if (uploadSubmitting || !uploadContent) return;
    uploadError.textContent = '';
    setUploadSubmitting(true);
    try {
      if (uploadMode === 'create') {
        const project = selectedUploadProject();
        const title = uploadTitleInput.value.trim();
        if (!project) throw new Error('プロジェクト名を指定してください');
        if (!title) throw new Error('タイトルを指定してください');
        const summary = uploadSummaryInput.value.trim();
        const tags = uploadTagsInput.value
          .split(/[,、]/)
          .map((tag) => tag.trim())
          .filter(Boolean);
        uploadIdempotencyKey ??= `console:${crypto.randomUUID()}`;
        const { document: created } = await api('/api/owner/documents', {
          method: 'POST',
          ...uploadRequest(uploadContent, {
            idempotencyKey: uploadIdempotencyKey,
            title,
            project,
            ...(summary ? { summary } : {}),
            ...(tags.length > 0 ? { tags } : {}),
          }),
        });
        closeUploadModal();
        await showSaved(created, true);
        showToast(`「${created.title}」を登録しました`);
      } else if (uploadTargetDoc) {
        const nextTitle = uploadTitleInput.value.trim();
        const metadata = {
          expectedVersion: uploadTargetDoc.version,
          ...(nextTitle && nextTitle !== uploadTargetDoc.title ? { title: nextTitle } : {}),
        };
        const { document: updated } = await api(`/api/owner/documents/${encodeURIComponent(uploadTargetDoc.id)}/content`, {
          method: 'PUT',
          ...uploadRequest(uploadContent, metadata),
        });
        closeUploadModal();
        await showSaved(updated, false);
        showToast(`「${updated.title}」の${updated.format.toUpperCase()}を差し替えました（v${updated.version}）`);
      }
    } catch (error) {
      uploadError.textContent = error instanceof Error ? error.message : 'アップロードに失敗しました';
      setUploadSubmitting(false);
      // The list did not know the latest version yet. Opened again, this dialog starts from there.
      if (error.status === 409) loadDocuments({ revalidate: true });
    }
  });

  let windowDragDepth = 0;
  const hasDraggedFiles = (event) => Array.from(event.dataTransfer?.types ?? []).includes('Files');
  window.addEventListener('dragenter', (event) => {
    if (!hasDraggedFiles(event) || anyModalOpen()) return;
    event.preventDefault();
    windowDragDepth += 1;
    dropOverlay.hidden = false;
  });
  window.addEventListener('dragover', (event) => {
    if (!hasDraggedFiles(event) || anyModalOpen()) return;
    event.preventDefault();
  });
  window.addEventListener('dragleave', () => {
    if (windowDragDepth > 0) windowDragDepth -= 1;
    if (windowDragDepth === 0) dropOverlay.hidden = true;
  });
  window.addEventListener('drop', (event) => {
    if (!hasDraggedFiles(event) || anyModalOpen()) return;
    event.preventDefault();
    windowDragDepth = 0;
    dropOverlay.hidden = true;
    const file = event.dataTransfer?.files?.[0];
    if (file) openCreateUploadModal(file);
  });

  uploadBackdrop.addEventListener('cancel', (event) => {
    event.preventDefault();
    if (!uploadSubmitting) closeUploadModal();
  });

  return openReplaceUploadModal;
}
