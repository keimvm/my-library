/**
 * Derived from HTML共有くん (https://github.com/minorun365/html-share) web/app/index.html
 * Copyright 2026 Minoru Onda
 * Licensed under the Apache License, Version 2.0.
 *
 * Modifications for My Library (2026):
 * - Append fixed-size document pages to date sections, project previews and the trash.
 * - Keep existing rows connected while loading, and discard responses for closed views.
 * - Preserve the visible document and keyboard focus across fresh snapshots and retries.
 * - Draw rows like those of a mail app, with the project, the date, the title and the summary. The whole
 *   surface opens the document in the reading pane.
 * - Load further rows on request, so "next unread" and the period menu can go past the loaded pages.
 */
function renderAtCurrentRow({ tilesEl, scroller, rowFor, render }) {
  // Capture at render time so scrolling and keyboard input during the fetch still count.
  const active = document.activeElement;
  const focused = active?.closest('.row-wrap');
  const section = active?.closest('.theme');
  const view = scroller.getBoundingClientRect();
  const visible = [];
  for (const row of tilesEl.querySelectorAll('.row-wrap')) {
    const { top, bottom } = row.getBoundingClientRect();
    if (top >= view.bottom) break;
    if (bottom > view.top) visible.push({ id: row.dataset.docId, top });
  }
  render();
  // If the first visible document disappeared, keep the next surviving one in its old spot.
  let anchor;
  for (const { id, top } of visible) {
    anchor = rowFor(id);
    if (!anchor) continue;
    scroller.scrollTop += anchor.getBoundingClientRect().top - top;
    break;
  }
  if (focused) {
    const row = rowFor(focused.dataset.docId);
    const control = active.dataset.action && row?.querySelector(`[data-action="${CSS.escape(active.dataset.action)}"]`);
    (control || row?.querySelector('a.row') || anchor?.querySelector('a.row'))?.focus({ preventScroll: true });
  } else if (section && tilesEl.contains(section) === false) {
    const { projectId, label } = section.dataset;
    const same = [...tilesEl.querySelectorAll('.theme')]
      .find((el) => projectId ? el.dataset.projectId === projectId : el.dataset.label === label);
    same?.querySelector(active.matches('.more') ? '.more' : ':is(.dhead, .th) button')?.focus({ preventScroll: true });
  }
}

/**
 * Titles keep two lines. One that would lose its end is set solid first, then gets a third line.
 * The summary takes what a title leaves of three lines, so that the rows are equally high.
 */
function fitTitles(rows) {
  const titles = rows.map((row) => row.querySelector('.t'));
  for (const title of titles) title.classList.remove('short', 'long', 'longer');
  let cut = titles;
  for (const name of ['long', 'longer']) {
    cut = cut.filter((title) => title.scrollHeight > title.clientHeight + 2);
    for (const title of cut) title.classList.add(name);
  }
  const short = titles.filter((title) => title.clientHeight < parseFloat(getComputedStyle(title).lineHeight) * 1.5);
  for (const title of short) title.classList.add('short');
}

function createRows({
  highlight, tags, dates, today, byProject, query, focusTag, projectFocus, documentHref, restoreDoc, isUnread, isFavorite, trashed,
}) {
  const span = (className, text = '') => {
    const element = document.createElement('span');
    element.className = className;
    element.textContent = text;
    return element;
  };

  function purgeLabel(doc) {
    const days = Math.ceil((Date.parse(doc.purgeAt) - Date.now()) / 86_400_000);
    return days >= 1 ? `あと${days}日で完全削除` : 'まもなく完全削除';
  }

  /** The top line: the project on the left, the date on the right. */
  function createMeta(doc) {
    const meta = span('meta');
    const time = document.createElement('time');
    const marks = span('marks');
    if (doc.format === 'pdf') marks.append(span('pdf', 'PDF'));
    if (trashed) {
      time.className = 'purge-in';
      time.dateTime = doc.purgeAt;
      time.textContent = purgeLabel(doc);
      time.title = `削除 ${dates.fmtDateTime(doc.deletedAt)}\n完全削除予定 ${dates.fmtDateTime(doc.purgeAt)}`;
      meta.append(time, marks);
      return meta;
    }
    time.dateTime = doc.updatedAt;
    time.textContent = dates.shortTime(doc.updatedAt, today, byProject);
    time.title = `更新 ${dates.fmtDateTime(doc.updatedAt)}${doc.source ? `\n登録元: ${doc.source}` : ''}`;
    marks.append(time);
    const project = span('proj');
    meta.append(project);
    // Inside one project its tags say more than its name. A document without tags still shows the name.
    if (!query && (projectFocus || byProject)) {
      project.textContent = tags(doc).map((tag) => `#${tag}`).join(' ') || doc.projectName;
    } else {
      highlight(project, doc.projectName);
    }
    const words = query ? tagKey(query).split(/\s+/).filter(Boolean) : [];
    const found = tags(doc).find((tag) => (focusTag && tagKey(tag) === tagKey(focusTag))
      || words.some((word) => tagKey(tag).includes(word)));
    if (found && project.textContent && !project.textContent.includes(`#${found}`)) {
      const tag = span('tag');
      highlight(tag, `#${found}`);
      meta.append(tag);
    }
    meta.append(marks);
    return meta;
  }

  /** Where a mail shows how it begins: the summary, or in a search the words around the match. */
  function createPreview(doc) {
    if (query && doc.snippet) {
      const snippet = span('snippet');
      highlight(snippet, doc.snippet);
      shortenLead(snippet);
      return [snippet];
    }
    // Two lines hold little more than this. The document information has all of it.
    const { summary } = doc;
    return summary ? [span('gist', summary.length > 200 ? `${summary.slice(0, 200)}…` : summary)] : [];
  }

  function createRow(doc) {
    const wrap = document.createElement('div');
    wrap.className = 'row-wrap';
    wrap.dataset.docId = doc.id;
    const anchor = document.createElement('a');
    anchor.className = 'row';
    anchor.href = documentHref(doc);
    anchor.rel = 'noopener noreferrer';
    if (doc.format === 'html') anchor.dataset.themeLink = '';
    anchor.draggable = false;
    anchor.tabIndex = -1;
    const text = span('txt');
    const title = span('t');
    highlight(title, doc.title);
    setPhrases(title);
    // A screen reader hears the title first and the summary last. The style sheet puts the top line above both.
    text.append(title, createMeta(doc), ...createPreview(doc));
    anchor.append(text);
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'row-more';
    more.dataset.action = 'menu';
    more.tabIndex = -1;
    more.setAttribute('aria-label', `${doc.title}の操作メニュー`);
    more.setAttribute('aria-haspopup', 'dialog');
    more.setAttribute('aria-expanded', 'false');
    more.append(createIcon('dots'));
    if (trashed) {
      wrap.classList.add('trashed');
      const restore = document.createElement('button');
      restore.type = 'button';
      restore.className = 'restore';
      restore.dataset.action = 'restore';
      restore.textContent = '元に戻す';
      restore.setAttribute('aria-label', `${doc.title}を元に戻す`);
      restore.addEventListener('click', () => restoreDoc(doc));
      wrap.append(anchor, more, restore);
      return wrap;
    }
    const swipe = document.createElement('button');
    swipe.type = 'button';
    swipe.className = 'swipe-read';
    swipe.dataset.action = 'swipe-read';
    swipe.tabIndex = -1;
    wrap.append(swipe, anchor, more);
    updateRow(wrap, doc);
    return wrap;
  }

  /** Unread and favorite marks change in place, without touching the other rows. */
  function updateRow(wrap, doc) {
    const swipe = wrap.querySelector('.swipe-read');
    if (!swipe) return;
    const unread = isUnread(doc);
    wrap.classList.toggle('is-unread', unread);
    swipe.textContent = unread ? '既読にする' : '未読に戻す';
    wrap.querySelector('.dot')?.remove();
    if (unread) {
      const dot = span('dot');
      dot.setAttribute('role', 'img');
      dot.setAttribute('aria-label', '未読');
      wrap.querySelector('.t').before(dot);
    }
    wrap.querySelector('.star')?.remove();
    if (isFavorite(doc)) {
      const star = createIcon('star', 'star on');
      star.removeAttribute('aria-hidden');
      star.setAttribute('role', 'img');
      star.setAttribute('aria-label', 'お気に入り');
      wrap.querySelector('.marks').prepend(star);
    }
    // Bold letters are wider, so a title can turn elsewhere now.
    if (wrap.isConnected) fitTitles([wrap]);
  }

  return { createRow, updateRow };
}

function renderCards({
  list, pages, tilesEl, scroller, signal, expandedProjects, trashRetentionDays,
  loadDocuments, showToast, createRow, dateLabel, openHeadings, onRows,
}) {
  const actions = new WeakMap();
  const toggles = new Map();
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      if (entry.isIntersecting) actions.get(entry.target)?.();
    }
  }, { root: scroller, rootMargin: '0px 0px 800px' });
  signal.addEventListener('abort', () => observer.disconnect(), { once: true });

  function addContinuation(parent, target, append, before = null) {
    if (!target.nextCursor) return;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'timeline-more';
    button.textContent = '続きを表示';
    let staleCursor = false;
    let loading = null;
    async function loadMore() {
      if (signal.aborted || !button.isConnected) return false;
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
          if (signal.aborted || !button.isConnected) return false;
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
          return true;
        }
      }
      if (signal.aborted || !button.isConnected) return false;
      if (!data) {
        button.disabled = false;
        button.textContent = '続きを再読み込み';
        if (needsFocus()) button.focus({ preventScroll: true });
        return false;
      }
      const page = pages.append(list, target, data);
      button.remove();
      append(page);
      onRows();
      focusNextRow();
      return true;
    }
    // Scrolling, a click and "next unread" can ask for the same page. They share one request.
    const load = () => {
      loading ??= loadMore().finally(() => { loading = null; });
      return loading;
    };
    actions.set(button, load);
    button.addEventListener('click', load);
    parent.insertBefore(button, before);
    observer.observe(button);
  }

  function createCard() {
    const card = document.createElement('section');
    card.className = 'theme';
    tilesEl.append(card);
    return card;
  }

  function createHeading(card, className, label, count) {
    const head = document.createElement('h2');
    head.className = className;
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-expanded', 'false');
    const name = document.createElement('span');
    name.textContent = label;
    const total = document.createElement('span');
    total.className = className === 'th' ? 'tcount' : 'sr-only';
    total.textContent = `${count}件`;
    button.append(name, total, createIcon('down'));
    button.addEventListener('click', () => openHeadings(button, label));
    head.append(button);
    card.dataset.label = label;
    card.append(head);
  }

  function appendProjectCard(group) {
    const card = createCard();
    card.dataset.projectId = group.projectId;
    card.dataset.projectName = group.projectName;
    createHeading(card, 'th', group.projectName, group.count);
    for (const doc of group.documents.slice(0, group.preview)) card.append(createRow(doc));
    if (group.count <= group.preview) return;

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'more';
    card.append(toggle);

    function appendExtra({ documents }) {
      for (const doc of documents) card.insertBefore(createRow(doc), toggle);
      addContinuation(card, group, appendExtra, toggle);
    }
    function setExpanded(expanded) {
      group.expanded = expanded;
      if (expanded) {
        expandedProjects.add(group.projectId);
        appendExtra({ documents: group.documents.slice(group.preview) });
      } else {
        expandedProjects.delete(group.projectId);
        for (const extra of [...card.children].slice(1 + group.preview, -1)) {
          observer.unobserve(extra);
          extra.remove();
        }
      }
      toggle.textContent = expanded ? '折りたたむ' : `他 ${group.count - group.preview} 件を表示`;
      toggle.setAttribute('aria-expanded', String(expanded));
      onRows();
    }
    toggles.set(group, () => setExpanded(true));
    setExpanded(expandedProjects.has(group.projectId));
    toggle.addEventListener('click', () => setExpanded(!group.expanded));
  }

  function renderProjects({ groups }) {
    for (const group of groups) appendProjectCard(group);
    addContinuation(tilesEl, list, renderProjects);
  }

  function renderTimeline() {
    let card;
    function appendRows({ documents }) {
      for (const doc of documents) {
        const label = dateLabel(doc.updatedAt);
        if (label !== card?.dataset.label) {
          card = createCard();
          card.classList.add('dgroup');
          createHeading(card, 'dhead', label, list.periods.get(label));
        }
        card.append(createRow(doc));
      }
      addContinuation(tilesEl, list, appendRows);
    }
    list.periods = new Map();
    for (const [day, count] of Object.entries(list.days).sort(([a], [b]) => b.localeCompare(a))) {
      const label = dateLabel(day + 'T00:00:00+09:00');
      list.periods.set(label, (list.periods.get(label) ?? 0) + count);
    }
    appendRows(list);
  }

  function renderTrash() {
    const note = document.createElement('p');
    note.className = 'trash-note';
    note.textContent = `削除から${trashRetentionDays}日後に自動で完全に削除されます。押すと中身をプレビューできます。`;
    tilesEl.append(note);
    const card = createCard();
    card.id = 'trash-section';
    function appendRows({ documents }) {
      for (const doc of documents) card.append(createRow(doc));
      addContinuation(tilesEl, list, appendRows);
    }
    appendRows(list);
  }

  if (list.inTrash) renderTrash();
  else if (list.groups.length) renderProjects(list);
  else renderTimeline();

  const loadBelow = (parent) => {
    const button = parent.querySelector(':scope > .timeline-more');
    return button ? actions.get(button)() : null;
  };
  return {
    // Each resolves to true with new rows, to false after a failure and to null when there is nothing more.
    /** Loads the next page of the whole list. */
    more: () => loadBelow(tilesEl),
    /** Brings in more rows of one project: the project itself, then its folded rows, then further pages. */
    async moreOf(projectId) {
      const group = list.groups.find((item) => item.projectId === projectId);
      if (!group) return loadBelow(tilesEl);
      if (!group.expanded && toggles.has(group)) {
        toggles.get(group)();
        return true;
      }
      return loadBelow(tilesEl.querySelector(`[data-project-id="${CSS.escape(projectId)}"]`));
    },
    /** Brings in rows below `id` that may hold an unread document: first folded ones, then further pages. */
    async moreUnread(id, isUnread) {
      const hidden = (group) => group.unread
        - group.documents.slice(0, group.expanded ? undefined : group.preview).filter(isUnread).length;
      const from = list.groups.findIndex((group) => group.documents.some((doc) => doc.id === id));
      const group = list.groups.slice(Math.max(0, from)).find((item) => hidden(item) > 0);
      if (!group) return loadBelow(tilesEl);
      if (!group.expanded) {
        toggles.get(group)();
        return true;
      }
      return loadBelow(tilesEl.querySelector(`[data-project-id="${CSS.escape(group.projectId)}"]`));
    },
  };
}
