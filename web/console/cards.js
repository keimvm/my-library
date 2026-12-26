/**
 * Derived from HTML共有くん (https://github.com/minorun365/html-share) web/app/index.html
 * Copyright 2026 Minoru Onda
 * Licensed under the Apache License, Version 2.0.
 *
 * Modifications for My Library (2026):
 * - Append fixed-size document pages to date sections, project previews and the trash.
 * - Keep existing rows connected while loading, and discard responses for closed views.
 * - Preserve the visible document and keyboard focus across fresh snapshots and retries.
 */
function renderAtCurrentRow(tilesEl, rowFor, render) {
  // Capture at render time so scrolling and keyboard input during the fetch still count.
  const active = document.activeElement;
  const focused = active?.closest('.row-wrap');
  const project = active?.closest('.theme[data-project-id]');
  const visible = [];
  for (const row of tilesEl.querySelectorAll('.row-wrap')) {
    const { top, bottom } = row.getBoundingClientRect();
    if (top >= innerHeight) break;
    if (bottom > 0) visible.push({ id: row.dataset.docId, top });
  }
  render();
  // If the first visible document disappeared, keep the next surviving one in its old spot.
  let anchor;
  for (const { id, top } of visible) {
    anchor = rowFor(id);
    if (!anchor) continue;
    window.scrollBy({ top: anchor.getBoundingClientRect().top - top, behavior: 'instant' });
    break;
  }
  if (focused) {
    const row = rowFor(focused.dataset.docId);
    const action = active.dataset.action;
    const index = [...focused.querySelectorAll('a, button')].indexOf(active);
    const control = action
      ? row?.querySelector(`[data-action="${CSS.escape(action)}"]`)
      : row?.querySelectorAll('a, button')[index];
    (control ?? row?.querySelector('a.row') ?? anchor?.querySelector('a.row'))?.focus({ preventScroll: true });
  } else if (project) {
    const card = tilesEl.querySelector(`[data-project-id="${CSS.escape(project.dataset.projectId)}"]`);
    card?.querySelector(active.matches('.more') ? '.more' : '.tname-btn')?.focus({ preventScroll: true });
  }
}

function renderCards({
  list, pages, tilesEl, signal, inTrash, projectFocus, expandedProjects, search,
  trashRetentionDays, loadDocuments, showToast, createDocumentRow, createProjectButton, dateLabel,
}) {
  const actions = new WeakMap();
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) actions.get(entry.target)?.();
    }
  }, { rootMargin: '0px 0px 800px' });
  signal.addEventListener('abort', () => observer.disconnect(), { once: true });

  function addContinuation(parent, target, append, before = null) {
    if (!target.nextCursor) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn timeline-more';
    button.textContent = '続きを表示';
    let staleCursor = false;
    async function loadMore() {
      if (signal.aborted || !button.isConnected || button.disabled) return;
      observer.unobserve(button);
      const previous = document.activeElement === button ? parent.querySelectorAll('.row-wrap') : null;
      // Disabling the button can blur it. Leave any new focus chosen while loading alone.
      const needsFocus = () => previous && (document.activeElement === document.body || document.activeElement === button);
      function focusNextRow() {
        if (!needsFocus()) return;
        const container = target === list ? tilesEl : tilesEl.querySelector(`[data-project-id="${CSS.escape(target.projectId)}"]`);
        const rows = [...(container?.querySelectorAll('.row-wrap') ?? [])];
        // Inserts before the old last row can change its index in a fresh snapshot.
        const lastId = previous[previous.length - 1]?.dataset.docId;
        const index = rows.findIndex(row => row.dataset.docId === lastId);
        const next = rows[index < 0 ? previous.length : index + 1] ?? rows.at(-1);
        (next?.querySelector('a.row') ?? document.getElementById('list-title')).focus();
      }
      button.disabled = true;
      button.textContent = '読み込み中…';
      let data;
      if (!staleCursor) {
        try {
          data = await pages.next(list, target, signal);
        } catch (error) {
          if (signal.aborted || !button.isConnected) return;
          if (error.status === 409) staleCursor = true;
          else showToast(error.message);
        }
      }
      if (staleCursor) {
        // Once invalidated, even a manual retry must rebuild with fresh cursors.
        const depth = pages.depth(list);
        if (target === list) depth.pages++;
        else depth.projects[target.projectId] = target.pages + 1;
        if (await loadDocuments({ depth, continuation: true })) {
          focusNextRow();
          return;
        }
      }
      if (signal.aborted || !button.isConnected) return;
      if (!data) {
        button.disabled = false;
        button.textContent = '続きを再読み込み';
        if (needsFocus()) button.focus({ preventScroll: true });
        return;
      }
      const page = pages.append(list, target, data);
      button.remove();
      append(page);
      focusNextRow();
    }
    actions.set(button, loadMore);
    button.addEventListener('click', loadMore);
    parent.insertBefore(button, before);
    observer.observe(button);
  }

  function createCard() {
    const card = document.createElement('section');
    card.className = 'theme';
    tilesEl.append(card);
    return card;
  }

  function appendProjectCard(group) {
    const card = createCard();
    card.dataset.projectId = group.projectId;
    card.dataset.projectName = group.projectName;
    const head = document.createElement('div');
    head.className = 'th';
    const count = document.createElement('span');
    count.className = 'tcount';
    count.textContent = `${group.count}件`;
    head.append(createProjectButton(group), count);
    card.append(head);
    for (const doc of group.documents.slice(0, group.preview)) card.append(createDocumentRow(doc));
    if (group.count <= group.preview) return;

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'more';
    if (!search) card.append(toggle);

    function appendExtra({ documents }) {
      for (const doc of documents) card.insertBefore(createDocumentRow(doc), search ? null : toggle);
      addContinuation(card, group, appendExtra, search ? null : toggle);
    }
    function setExpanded(expanded) {
      group.expanded = expanded;
      if (expanded) {
        appendExtra({ documents: group.documents.slice(group.preview) });
      } else {
        for (const extra of [...card.children].slice(1 + group.preview, -1)) {
          observer.unobserve(extra);
          extra.remove();
        }
      }
      toggle.textContent = expanded ? '折りたたむ ‹' : `他 ${group.count - group.preview} 件を表示 ›`;
      toggle.setAttribute('aria-expanded', String(expanded));
    }
    setExpanded(search || expandedProjects.has(group.projectId));
    toggle.addEventListener('click', () => {
      const expanded = expandedProjects.has(group.projectId);
      if (expanded) expandedProjects.delete(group.projectId);
      else expandedProjects.add(group.projectId);
      setExpanded(!expanded);
    });
  }

  function renderProjects({ groups }) {
    for (const group of groups) appendProjectCard(group);
    addContinuation(tilesEl, list, renderProjects);
  }

  function renderTimeline() {
    const counts = new Map();
    for (const [day, count] of Object.entries(list.days)) {
      const label = dateLabel(day + 'T00:00:00+09:00');
      counts.set(label, (counts.get(label) ?? 0) + count);
    }
    let lastLabel;
    let card;
    function appendRows({ documents }) {
      for (const doc of documents) {
        const label = dateLabel(doc.updatedAt);
        if (label !== lastLabel) {
          lastLabel = label;
          card = createCard();
          card.classList.add('dgroup');
          const head = document.createElement('h2');
          head.className = 'dhead';
          const count = document.createElement('span');
          count.className = 'sr-only';
          count.textContent = `${counts.get(label)}件`;
          head.append(label, count);
          card.append(head);
        }
        card.append(createDocumentRow(doc, { showProjectBadge: !projectFocus }));
      }
      addContinuation(tilesEl, list, appendRows);
    }
    appendRows(list);
  }

  function renderTrash() {
    const note = document.createElement('p');
    note.className = 'trash-note';
    note.textContent = `削除から${trashRetentionDays}日後に自動で完全に削除されます。タップで中身をプレビューできます。`;
    tilesEl.append(note);
    const card = createCard();
    card.id = 'trash-section';
    function appendRows({ documents }) {
      for (const doc of documents) card.append(createDocumentRow(doc, { trashed: true }));
      addContinuation(tilesEl, list, appendRows);
    }
    appendRows(list);
  }

  if (inTrash) renderTrash();
  else if (list.groups.length) renderProjects(list);
  else renderTimeline();
}
