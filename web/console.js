/**
 * Derived from HTML共有くん (https://github.com/minorun365/html-share) web/app/index.html
 * Copyright 2026 Minoru Onda
 * Licensed under the Apache License, Version 2.0.
 *
 * Modifications for My Library (2026):
 * - Preserve the requested pages, visible rows and keyboard focus through concurrent updates.
 * - Load filtered pages from D1 and restore the reading position across page boundaries.
 * - Split page loading, cards, dates, search, menus, uploads, moves, trash and swipes by responsibility.
 * - Keep UTF-8 BOMs on upload and prevent delayed moves from changing a reopened dialog.
 * - Bind restore and undo to the exact version and trash generation shown to the owner.
 * - Return to the same reading list and row after viewing a document in this tab.
 * - Upload and replace PDFs as binary files, label PDF rows, and restrict AI questions to HTML.
 * - Use the same upload limits and trash retention period as the Workers.
 * - Render the home timeline in batches by document update date, with links to projects
 *   and a separate project view ordered by name.
 * - Added expandable reading list rows, highlighted search results and a keyboard-accessible
 *   action sheet. Support swipe-to-reveal, read undo, and optimistic favorite changes.
 * - Extracted console application script from web/index.html into an external asset so ADMIN_CSP
 *   can drop \x27unsafe-inline\x27 from script-src.
 * - Inlined the JST date helpers of HTML共有くん's web/page-list.js (dateGroup / fmtDateTime /
 *   shortTime) and dropped the rest of that file, whose list rendering and styles this console
 *   does not use.
 * - Removed the toolbar refresh handler.
 * - Wired the row menu's HTML download to the selected document on the console origin.
 * - Reused one Intl.DateTimeFormat per format in the JST date helpers instead of creating them per call.
 * - Removed document pinning (pin button, pinned filter, and pinned section).
 * - Limited each row to three tags without a control to reveal the rest.
 * - Marked only the displayed version read, kept project focus during a search, ignored stale file
 *   reads in the upload modal, and kept permanent deletion consistent when its modal closes early.
 * - Updated row state and project previews in place to avoid rebuilding unrelated cards.
 * - Revalidated the open list on return and skipped trash data during search.
 * - Rejected non-UTF-8 uploads, made upload retries idempotent, sent each document's state changes
 *   in order, and replaced the list with a retry prompt when loading it fails.
 * - Locked the upload form during submission and bound permanent deletion to the confirmed trash entry.
 */
(() => {
  const $ = (id) => document.getElementById(id);

  const { jstDate, dayNumber, dateGroup, dayLabel, fmtDateTime, shortTime } = createJstDates();

  const tilesEl = $('tiles');
  const chipsEl = $('chips');
  const viewSwitch = $('view-switch');
  const filterNoteEl = $('filter-note');
  const searchToggle = $('search-toggle');
  const searchInput = $('q');
  const toastEl = $('toast');

  const { trashRetentionDays } = document.documentElement.dataset;
  const OWNER_HEADER = { 'x-my-library-client': 'console' };
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const projectIcons = [
    ['#8063ce', 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z'],
    ['#1878bf', 'm8 8-5 4 5 4m8-8 5 4-5 4M14 4l-4 16'],
    ['#128269', 'm3 6 6-3 6 3 6-3v15l-6 3-6-3-6 3zM9 3v15m6-12v15'],
    ['#c15c37', 'm4 16 12-12 4 4-12 12-5 1zM13 7l4 4'],
    ['#97631d', 'M2 5q5-2 10 1 5-3 10-1v14q-5-2-10 1-5 3-10-1zM12 6v14'],
  ];

  const FILTER_STORAGE_KEY = 'my-library:active-filter';
  const FILTER_LABELS = {
    all: 'すべて',
    unread: '未読',
    favorite: 'お気に入り',
    trash: 'ゴミ箱',
  };
  const STAR_ICON = '<path d="m12 2.8 2.85 5.77 6.37.93-4.61 4.49 1.09 6.34-5.7-3-5.7 3 1.09-6.34L2.78 9.5l6.37-.93z"/>';
  const FILTER_ICONS = {
    all: '<path d="M4 4v16m5-16v16m4-15 4-1 4 15-4 1z"/>',
    unread: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4" fill="currentColor" stroke="none"/>',
    favorite: STAR_ICON,
    trash: '<path d="M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15m-8 4v7m4-7v7"/>',
  };

  const EMPTY_MESSAGES = {
    all: '資料はまだ登録されていません。右上の「＋」からHTMLまたはPDFを追加できます。',
    unread: '未読の資料はありません',
    favorite: 'お気に入りの資料はありません',
    trash: `ゴミ箱は空です。削除した資料はここに${trashRetentionDays}日間保管され、その後自動で完全に削除されます。`,
  };

  function loadSavedFilter() {
    try {
      const saved = window.localStorage.getItem(FILTER_STORAGE_KEY);
      return saved && Object.hasOwn(FILTER_LABELS, saved) ? saved : 'all';
    } catch {
      return 'all';
    }
  }

  function setActiveFilter(filter) {
    activeFilter = Object.hasOwn(FILTER_LABELS, filter) ? filter : 'all';
    try {
      window.localStorage.setItem(FILTER_STORAGE_KEY, activeFilter);
    } catch {
      // Ignore storage failures (e.g. private browsing restrictions).
    }
  }

  const pages = createDocumentPages(apiResponse);
  let list = { documents: [], projects: [], groups: [], pages: 0 };
  let activeFilter = loadSavedFilter(); // 'all' | 'unread' | 'favorite' | 'trash'
  let byProject = false;
  let projectFocus = null;
  let cardController = null;
  let focusTag = null;
  let searchQuery = '';
  let searchTimer = null;
  let waitingForList = false;
  let expandedDocId = null;
  let highlight;
  let pendingList = null;
  let listError = null; // message of the last failed list load; the in-memory list is then stale
  let renderedDay = null;
  let toastTimer = null;
  const expandedProjects = new Set();

  function hideToast() {
    clearTimeout(toastTimer);
    toastEl.hidden = true;
  }

  function showToast(message, action = null) {
    const text = document.createElement('span');
    text.textContent = message;
    toastEl.replaceChildren(text);
    if (action) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'toast-action';
      btn.textContent = action.label;
      btn.addEventListener('click', () => {
        hideToast();
        action.onClick();
      });
      toastEl.append(btn);
    }
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'icon-btn';
    close.setAttribute('aria-label', '通知を閉じる');
    close.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';
    close.addEventListener('click', hideToast);
    toastEl.append(close);
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (!toastEl.matches(':hover, :focus-within')) hideToast();
    }, action ? 8000 : 3200);
  }

  async function apiResponse(path, options = {}) {
    const headers = { ...OWNER_HEADER, ...(options.headers ?? {}) };
    if (options.body && !headers['content-type']) {
      headers['content-type'] = 'application/json';
    }
    const response = await fetch(path, {
      cache: 'no-store',
      credentials: 'same-origin',
      ...options,
      headers,
    });
    if (!response.ok && response.status !== 304) {
      const payload = await response.json().catch(() => ({}));
      const error = new Error(payload.error || `リクエストに失敗しました (${response.status})`);
      error.status = response.status;
      throw error;
    }
    return response;
  }

  async function api(path, options) {
    return (await apiResponse(path, options)).json();
  }

  async function loadDocuments(options = {}) {
    const { revalidate = false, depth, focus, retry = true, continuation = false } = options;
    clearTimeout(searchTimer);
    pendingList?.controller.abort();
    const controller = new AbortController();
    const { signal } = controller;
    const params = pages.parameters({ activeFilter, searchQuery, projectFocus, focusTag, byProject });
    const sameList = params === list.params;
    const request = {
      controller, continuation,
      depth: depth ?? returnPoint?.depth ?? (sameList ? pages.depth(list) : null),
    };
    pendingList = request;
    const keepView = sameList && !waitingForList && !listError && (continuation || revalidate);
    if (!sameList && !waitingForList) {
      waitingForList = true;
      render();
    }
    try {
      const etag = revalidate && sameList && !waitingForList && !listError ? list.etag : null;
      const data = await pages.open(params, {
        signal, etag, depth: request.depth,
        // Revalidate the same first-page URL, including a read-and-return undo target.
        returnId: returnPoint?.markedRead ? returnPoint.id : etag ? list.returnId : null,
      });
      if (signal.aborted) return false;
      if (!data) {
        // A new JST day changes the headings; trash countdowns can change within a day.
        if (dayNumber(renderedDay) !== dayNumber(jstDate(new Date())) || list.inTrash) {
          renderAtCurrentRow(tilesEl, rowFor, render);
        }
        return true;
      }
      if (projectFocus && !data.projects.some((p) => p.id === projectFocus.id)) {
        projectFocus = null;
        return loadDocuments();
      }
      waitingForList = false;
      listError = null;
      list = data;
      if (focus) renderPreservingRowPosition(focus.id, focus.action, focus.restoreFocus);
      else if (keepView) renderAtCurrentRow(tilesEl, rowFor, render);
      else render();
      if (returnPoint) {
        restoreReaderPosition(returnPoint);
        returnPoint = null;
      }
      return true;
    } catch (error) {
      if (signal.aborted) return false;
      // A concurrent edit can invalidate a cursor while restoring several pages.
      if (error.status === 409 && retry) return loadDocuments({ ...options, retry: false });
      if (keepView && (continuation || error.status === 409)) {
        // A continuation owns its retry button. Never replace a usable page with a conflict message.
        const message = error.status === 409 ? '一覧の更新が続いています。もう一度お試しください' : error.message;
        showToast(message, continuation ? null : { label: '再読み込み', onClick: () => loadDocuments(options) });
        return false;
      }
      waitingForList = false;
      list.etag = null;
      console.error(error);
      // The kept list may belong to another query (e.g. a search just closed), so never show it as current.
      listError = error instanceof Error ? error.message : '一覧の読み込みに失敗しました';
      render();
      return false;
    } finally {
      if (pendingList === request) pendingList = null;
    }
  }

  function rowFor(id) {
    return tilesEl.querySelector(`.row-wrap[data-doc-id="${CSS.escape(id)}"]`);
  }

  function focusRow(row, action) {
    const target = row?.querySelector(`[data-action="${action}"]`) ?? row?.querySelector('.row') ?? $('list-title');
    target.focus({ preventScroll: true });
    const rect = target.getBoundingClientRect();
    if (rect.top < 0 || rect.bottom > innerHeight - 78) target.scrollIntoView({ block: 'center' });
  }

  function renderPreservingRowPosition(id, action, restoreFocus) {
    const before = [...tilesEl.querySelectorAll('.row-wrap')];
    const index = before.findIndex((row) => row.dataset.docId === id);
    const y = window.scrollY;
    const positions = new Map();
    if (!reducedMotion.matches) {
      for (const row of before) positions.set(row.dataset.docId, row.getBoundingClientRect().top);
    }
    render();
    window.scrollTo(0, y);
    const after = [...tilesEl.querySelectorAll('.row-wrap')];
    if (restoreFocus) focusRow(rowFor(id) ?? after[Math.min(index, after.length - 1)], action);
    for (const row of after) {
      if (!positions.has(row.dataset.docId)) continue;
      const delta = positions.get(row.dataset.docId) - row.getBoundingClientRect().top;
      if (delta && Math.abs(delta) < 240) {
        row.animate([{ transform: `translateY(${delta}px)` }, { transform: 'none' }],
          { duration: 240, easing: 'cubic-bezier(.2,.78,.32,1)' });
      }
    }
  }

  function pulse(element) {
    if (reducedMotion.matches) return;
    element?.animate([.76, 1.26, .96, 1].map((scale) => ({ transform: `scale(${scale})` })),
      { duration: 340, easing: 'ease-out' });
  }

  const stateQueues = new Map();
  const favoriteIntents = new Map();
  const readIntents = new Map();
  const favoriteValue = (doc) => favoriteIntents.get(doc.id)?.isFavorite ?? doc.isFavorite;

  function refreshRow(doc) {
    const row = rowFor(doc.id);
    if (!row?.querySelector('.star')) return;
    row.querySelector('.row').classList.toggle('is-unread', doc.isUnread);
    updateReadButtons(row, doc);
    updateFavoriteButton(row.querySelector('.star'), doc);
  }

  function replaceDocInState(updated, action, restoreFocus) {
    list.etag = null;
    if (listError || waitingForList) return loadDocuments();
    if (pendingList) {
      // A state change invalidates the in-flight snapshot, but the reader still needs the same pages.
      const { depth, continuation } = pendingList;
      return loadDocuments({ revalidate: true, depth, continuation });
    }
    const doc = list.documents.find((item) => item.id === updated.id);
    // A move, edit, or change in filter membership affects the page boundaries and totals.
    if (!doc || doc.version !== updated.version || doc.projectId !== updated.projectId || !matchesActiveFilter(updated)) {
      return loadDocuments({ focus: { id: updated.id, action, restoreFocus } });
    }
    if (list.counts) {
      list.counts.unread += Number(updated.isUnread) - Number(doc.isUnread);
      list.counts.favorite += Number(updated.isFavorite) - Number(doc.isFavorite);
    }
    Object.assign(doc, updated);
    renderChips();
    refreshRow(doc);
  }

  function patchDocState(doc, patch, undo = false) {
    const isStar = 'isFavorite' in patch;
    const intents = isStar ? favoriteIntents : readIntents;
    if (!isStar && intents.has(doc.id)) return;
    hideToast();
    const body = patch.isRead === true ? { ...patch, readUpdatedAt: doc.updatedAt } : patch;
    intents.set(doc.id, body);
    const row = rowFor(doc.id);
    if (row) {
      refreshRow(doc);
      if (isStar) {
        pulse(row.querySelector('.star svg'));
        renderChips();
      }
    }
    const next = (stateQueues.get(doc.id) ?? Promise.resolve()).then(async () => {
      const action = isStar ? 'favorite' : 'read';
      let updated;
      try {
        ({ document: updated } = await api(`/api/owner/documents/${encodeURIComponent(doc.id)}/state`, {
          method: 'PATCH', body: JSON.stringify(body),
        }));
      } catch (error) {
        if (intents.get(doc.id) !== body) return;
        intents.delete(doc.id);
        const current = list.documents.find((item) => item.id === doc.id);
        if (current && !listError && !waitingForList) {
          if (!matchesActiveFilter(current)) await loadDocuments();
          else {
            refreshRow(current);
            renderChips();
          }
        }
        const message = isStar ? '星を保存できず、元に戻しました' : '既読状態を保存できませんでした';
        const detail = error instanceof Error ? `（${error.message}）` : '';
        showToast(message + detail, { label: '再試行', onClick: () => patchDocState(doc, body, undo) });
        return;
      }
      const latest = intents.get(doc.id) === body;
      if (latest) intents.delete(doc.id);
      const row = rowFor(doc.id);
      const restoreFocus = !anyModalOpen() && (row?.contains(document.activeElement) || document.activeElement === document.body);
      const removedStar = isStar && !body.isFavorite && activeFilter === 'favorite' && !projectFocus && !focusTag && !searchQuery.trim();
      await replaceDocInState(updated, action, restoreFocus);
      if (!latest || intents.has(doc.id)) return;
      if (body.isRead && updated.isUnread) {
        showToast('資料が更新されていたため既読にしませんでした。最新版を確認してください');
        return;
      }
      if (!isStar) pulse(rowFor(doc.id)?.querySelector('.dot'));
      if (undo) {
        if (restoreFocus && rowFor(doc.id)) focusRow(rowFor(doc.id), action);
        showToast('元に戻しました');
      } else if (!isStar || removedStar) {
        const message = removedStar ? 'お気に入りから外しました' : body.isRead ? '既読にしました' : '未読に戻しました';
        const inverse = isStar ? { isFavorite: true } : { isRead: !body.isRead };
        showToast(message, { label: '元に戻す', onClick: () => patchDocState(updated, inverse, true) });
      }
    });
    stateQueues.set(doc.id, next);
    next.finally(() => {
      if (stateQueues.get(doc.id) === next) stateQueues.delete(doc.id);
    });
    return next;
  }

  const ROW_TAG_LIMIT = 3;

  function docTags(doc) {
    return Array.isArray(doc.tags) ? doc.tags : [];
  }

  function matchesActiveFilter(doc) {
    if (projectFocus || focusTag || searchQuery.trim()) return true;
    if (activeFilter === 'unread') return doc.isUnread;
    if (activeFilter === 'favorite') return doc.isFavorite || favoriteIntents.has(doc.id);
    return activeFilter === 'all';
  }

  function renderChips() {
    const libraryCounts = searchQuery.trim() || waitingForList || !list.counts ? null : { ...list.counts };
    if (libraryCounts && favoriteIntents.size) {
      for (const doc of list.documents) {
        libraryCounts.favorite += Number(favoriteValue(doc)) - Number(doc.isFavorite);
      }
    }
    for (const [key, labelText] of Object.entries(FILTER_LABELS)) {
      let btn = chipsEl.querySelector(`[data-filter="${key}"]`);
      if (!btn) {
        btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'chip';
        btn.dataset.filter = key;
        btn.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${FILTER_ICONS[key]}</svg><span>${labelText}</span><span class="n"></span>`;
        btn.addEventListener('click', () => {
          returnPoint = null;
          projectFocus = null;
          focusTag = null;
          expandedDocId = null;
          setActiveFilter(key);
          if (searchQuery) closeSearch();
          else loadDocuments();
          window.scrollTo({ top: 0 });
        });
        chipsEl.append(btn);
      }
      const isOn = activeFilter === key && !projectFocus && !focusTag && !searchQuery.trim();
      btn.classList.toggle('on', isOn);
      btn.setAttribute('aria-pressed', String(isOn));
      const total = btn.querySelector('.n');
      total.hidden = !libraryCounts;
      total.textContent = libraryCounts?.[key] ?? '';
    }
  }

  async function leaveFocus() {
    const previous = projectFocus;
    projectFocus = null;
    focusTag = previous?.tag ?? null;
    if (!await loadDocuments({ depth: previous?.query === searchQuery ? previous.depth : null })) return;
    if (previous && previous.query === searchQuery) {
      const selector = previous.docId
        ? `[data-doc-id="${CSS.escape(previous.docId)}"] .proj-badge`
        : `[data-project-id="${CSS.escape(previous.id)}"] .tname-btn`;
      tilesEl.querySelector(selector)?.focus({ preventScroll: true });
      window.scrollTo({ top: previous.scrollY });
    } else {
      window.scrollTo({ top: 0 });
    }
  }

  function scopeLabel() {
    const project = list.projects.find((p) => p.id === projectFocus?.id);
    return [project?.name, focusTag && `#${focusTag}`].filter(Boolean).join(' / ') || 'すべての資料';
  }

  function renderFilterNote(count) {
    const query = searchQuery.trim();
    const scope = scopeLabel();
    const title = query ? '検索結果' : projectFocus || focusTag || activeFilter === 'all' ? scope : FILTER_LABELS[activeFilter];
    $('heading').hidden = false;
    $('list-title').textContent = title;
    $('list-count').textContent = `${count}件`;
    $('announce').textContent = `${title}、${count}件`;
    searchInput.placeholder = projectFocus ? 'このプロジェクト内を検索' : focusTag ? 'このタグ内を検索' : 'すべての資料を検索';
    filterNoteEl.hidden = !projectFocus && !focusTag && !query;
    filterNoteEl.replaceChildren();
    if (filterNoteEl.hidden) return;
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'focus-back';
    const source = projectFocus?.tag ? '絞り込み結果' : query ? '検索結果' : FILTER_LABELS[activeFilter];
    const focused = projectFocus || focusTag;
    back.textContent = focused ? `‹ ${source}` : '← 戻る';
    back.addEventListener('click', focused ? leaveFocus : closeSearch);
    const text = document.createElement('span');
    text.textContent = query ? `${scope} から「${query}」を検索` : focusTag ? `タグ「${focusTag}」を表示中` : scope;
    filterNoteEl.append(back, text);
  }

  async function setTagFilter(tag) {
    focusTag = focusTag && tagKey(focusTag) === tagKey(tag) ? null : tag;
    if (!await loadDocuments()) return;
    if (focusTag) filterNoteEl.querySelector('.focus-back')?.focus({ preventScroll: true });
    window.scrollTo({ top: 0 });
  }

  function updateFavoriteButton(btn, doc) {
    const favorite = favoriteValue(doc);
    btn.className = `icon-btn star${favorite ? ' on' : ''}`;
    btn.title = favorite ? 'お気に入りを外す' : 'お気に入りに追加';
    btn.setAttribute('aria-pressed', String(favorite));
    btn.setAttribute('aria-busy', String(favoriteIntents.has(doc.id)));
    btn.setAttribute('aria-label', `${doc.title}の${btn.title}`);
  }

  function createFavoriteButton(doc) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.dataset.action = 'favorite';
    btn.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${STAR_ICON}</svg>`;
    updateFavoriteButton(btn, doc);
    btn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      patchDocState(doc, { isFavorite: !favoriteValue(doc) });
    });
    return btn;
  }

  function createMoreButton(doc) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'icon-btn row-more';
    btn.dataset.action = 'menu';
    btn.title = '資料の操作';
    btn.setAttribute('aria-label', `${doc.title}の操作メニュー`);
    btn.setAttribute('aria-haspopup', 'dialog');
    btn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg>';
    btn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      openRowMenu(doc, btn);
    });
    return btn;
  }

  function createRestoreButton(doc) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'icon-btn restore';
    btn.dataset.action = 'restore';
    btn.title = '元に戻す';
    btn.setAttribute('aria-label', `${doc.title}を元に戻す`);
    btn.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>';
    btn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      restoreDoc(doc);
    });
    return btn;
  }

  function purgeLabel(doc) {
    const days = Math.ceil((Date.parse(doc.purgeAt) - Date.now()) / 86_400_000);
    return days >= 1 ? `あと${days}日で完全削除` : 'まもなく完全削除';
  }

  const isStandaloneApp = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;

  function updateReadMark(dot, doc) {
    dot.className = doc.isUnread ? 'dot on' : 'dot read';
    dot.title = doc.isUnread ? '未読' : '既読';
    dot.setAttribute('aria-label', dot.title);
    dot.innerHTML = doc.isUnread ? '' : '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
  }

  function createProjectButton({ projectId, projectName }, docId = null) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = docId ? 'proj-badge' : 'tname tname-btn';
    let hash = 0;
    for (const ch of projectId) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
    const [color, path] = projectIcons[hash % projectIcons.length];
    button.innerHTML = `<svg class="project-icon" viewBox="0 0 24 24" aria-hidden="true" color="${color}"><path d="${path}"/></svg>`;
    const name = document.createElement('span');
    highlight(name, projectName);
    button.append(name);
    button.title = `プロジェクト「${projectName}」を表示`;
    button.addEventListener('click', async () => {
      projectFocus = {
        id: projectId, docId, scrollY: window.scrollY, tag: focusTag, query: searchQuery, depth: pages.depth(list),
      };
      if (!await loadDocuments()) return;
      filterNoteEl.querySelector('.focus-back')?.focus({ preventScroll: true });
      window.scrollTo({ top: 0 });
    });
    return button;
  }

  function updateReadButtons(row, doc) {
    const toggle = row.querySelector('[data-action="read"]');
    updateReadMark(toggle.querySelector('.dot'), doc);
    toggle.title = doc.isUnread ? '既読にする' : '未読に戻す';
    toggle.setAttribute('aria-label', `「${doc.title}」を${toggle.title}`);
    toggle.setAttribute('aria-busy', String(readIntents.has(doc.id)));
    const swipe = row.querySelector('[data-action="swipe-read"]');
    swipe.setAttribute('aria-label', toggle.getAttribute('aria-label'));
    const path = doc.isUnread ? 'm4.5 12 5 5 10-11' : 'M3 4v6h6M3.5 10a8.5 8.5 0 1 1 1.1 7';
    swipe.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${path}"/></svg>${doc.isUnread ? '既読' : '未読'}`;
  }

  function createReadToggle(wrap, doc, trashed) {
    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.setAttribute('role', 'img');
    if (trashed) {
      const status = document.createElement('span');
      status.className = 'trash-status';
      updateReadMark(dot, doc);
      status.append(dot);
      return status;
    }
    const read = document.createElement('button');
    read.type = 'button';
    read.className = 'read-toggle';
    read.dataset.action = 'read';
    read.append(dot);
    const swipe = document.createElement('button');
    swipe.type = 'button';
    swipe.className = 'swipe-read';
    swipe.dataset.action = 'swipe-read';
    swipe.tabIndex = -1;
    wrap.append(swipe);
    const toggle = () => {
      dismissSwipe();
      read.focus({ preventScroll: true });
      patchDocState(doc, { isRead: doc.isUnread });
    };
    read.addEventListener('click', toggle);
    swipe.addEventListener('click', toggle);
    return read;
  }

  function setExpanded(button, open) {
    button.setAttribute('aria-expanded', String(open));
    button.title = open ? '概要を閉じる' : '概要とタグを表示';
    button.setAttribute('aria-label', button.title);
    button.closest('.row-surface').querySelector('.detail').classList.toggle('open', open);
  }

  function createDocumentRow(doc, options = {}) {
    const trashed = Boolean(options.trashed);
    const wrap = document.createElement('div');
    wrap.className = 'row-wrap';
    wrap.dataset.docId = doc.id;
    const surface = document.createElement('div');
    surface.className = 'row-surface';
    const line = document.createElement('div');
    line.className = 'row-line';
    const main = document.createElement('div');
    main.className = 'row-main';
    const anchor = document.createElement('a');
    anchor.className = `row${doc.isUnread ? ' is-unread' : ''}`;
    // Opening a PDF outside the app's scope gives iOS a Done button to return to this list.
    anchor.href = isStandaloneApp && doc.format === 'html' ? `/d/${encodeURIComponent(doc.id)}` : doc.viewerUrl;
    anchor.rel = 'noopener noreferrer';
    if (doc.format === 'html') anchor.dataset.themeLink = '';
    anchor.draggable = false;
    const title = document.createElement('div');
    title.className = 't';
    highlight(title, doc.title);
    anchor.append(title);

    const foot = document.createElement('div');
    foot.className = 'row-foot';
    if (doc.format === 'pdf') {
      const format = document.createElement('span');
      format.className = 'format-badge';
      format.textContent = 'PDF';
      foot.append(format);
    }
    if (options.showProjectBadge) foot.append(createProjectButton(doc, doc.id));
    const time = document.createElement('time');
    if (trashed) {
      const badge = document.createElement('span');
      badge.className = 'proj-badge';
      badge.textContent = doc.projectName;
      foot.append(badge);
      time.className = 'purge-in';
      time.dateTime = doc.purgeAt;
      time.textContent = purgeLabel(doc);
      time.title = `削除 ${fmtDateTime(doc.deletedAt)}\n完全削除予定 ${fmtDateTime(doc.purgeAt)}`;
    } else {
      time.dateTime = doc.updatedAt;
      time.textContent = shortTime(doc.updatedAt, renderedDay, { projectFocus, byProject });
      time.title = `更新 ${fmtDateTime(doc.updatedAt)}${doc.source ? `\n登録元: ${doc.source}` : ''}`;
    }
    foot.append(time);
    main.append(anchor, foot);
    const actions = document.createElement('div');
    actions.className = 'row-actions';
    actions.append(trashed ? createRestoreButton(doc) : createFavoriteButton(doc), createMoreButton(doc));
    line.append(createReadToggle(wrap, doc, trashed), main, actions);
    surface.append(line);
    wrap.append(surface);
    if (!trashed) updateReadButtons(wrap, doc);

    const expand = document.createElement('button');
    expand.type = 'button';
    expand.className = 'icon-btn expand';
    expand.dataset.action = 'expand';
    expand.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
    const detail = document.createElement('div');
    detail.className = 'detail';
    detail.id = `details-${doc.id}`;
    expand.setAttribute('aria-controls', detail.id);
    const content = document.createElement('div');
    detail.append(content);
    line.append(expand);
    surface.append(detail);
    const snippet = searchQuery.trim() && doc.snippet;
    if (snippet || doc.summary) {
      const preview = document.createElement('p');
      preview.className = snippet ? 'snippet' : 'doc-summary';
      highlight(preview, snippet || doc.summary);
      content.append(preview);
    }
    if (!trashed && docTags(doc).length) content.append(createTags(doc));
    if (!content.childElementCount) {
      const info = document.createElement('p');
      info.className = 'doc-info';
      info.textContent = time.title;
      content.append(info);
    }
    setExpanded(expand, Boolean(searchQuery.trim()) || expandedDocId === doc.id);
    expand.addEventListener('click', () => {
      const open = expand.getAttribute('aria-expanded') !== 'true';
      if (!searchQuery.trim()) {
        const previous = expandedDocId && rowFor(expandedDocId)?.querySelector('.expand');
        if (previous && previous !== expand) setExpanded(previous, false);
        expandedDocId = open ? doc.id : null;
      }
      setExpanded(expand, open);
    });
    return wrap;
  }

  function createTags(doc) {
    const tags = docTags(doc);
    const tagList = document.createElement('div');
    tagList.className = 'row-tags';
    // Rows show at most ROW_TAG_LIMIT tags; a focused tag beyond the limit takes the last slot.
    const shownTags = tags.slice(0, ROW_TAG_LIMIT);
    const activeTag = focusTag && tagKey(focusTag);
    const focusedTag = tags.slice(ROW_TAG_LIMIT).find((tag) => tagKey(tag) === activeTag);
    if (focusedTag) shownTags[ROW_TAG_LIMIT - 1] = focusedTag;
    for (const tag of shownTags) {
      const tagBtn = document.createElement('button');
      tagBtn.type = 'button';
      const on = activeTag === tagKey(tag);
      tagBtn.className = `tag-btn${on ? ' on' : ''}`;
      highlight(tagBtn, `#${tag}`);
      tagBtn.setAttribute('aria-pressed', String(on));
      tagBtn.title = on ? 'タグの絞り込みを解除' : `タグ「${tag}」で絞り込む`;
      tagBtn.addEventListener('click', () => setTagFilter(tag));
      tagList.append(tagBtn);
    }

    return tagList;
  }

  function renderListError() {
    $('heading').hidden = true;
    chipsEl.replaceChildren();
    filterNoteEl.hidden = true;
    const box = document.createElement('div');
    box.className = 'empty';
    const message = document.createElement('p');
    message.textContent = listError;
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'btn';
    retry.textContent = '再読み込み';
    retry.addEventListener('click', () => loadDocuments());
    box.append(message, retry);
    tilesEl.replaceChildren(box);
  }

  function render() {
    cardController?.abort();
    cardController = new AbortController();
    dismissSwipe();
    renderedDay = jstDate(new Date());
    tilesEl.setAttribute('aria-busy', String(waitingForList));
    if (waitingForList) {
      $('heading').hidden = true;
      filterNoteEl.hidden = true;
      renderChips();
      const waiting = document.createElement('div');
      waiting.className = 'waiting';
      const query = searchQuery.trim();
      const message = query ? `${scopeLabel()} から「${query}」を検索中…` : '一覧を読み込み中…';
      waiting.append(searchToggle.querySelector('svg').cloneNode(true), message);
      tilesEl.replaceChildren(waiting);
      $('announce').textContent = message;
      return;
    }
    if (listError) {
      renderListError();
      return;
    }
    highlight = createHighlighter(searchQuery);
    const docs = list.documents;
    const inTrash = list.inTrash;
    renderChips();
    renderFilterNote(list.total);
    viewSwitch.hidden = Boolean(projectFocus) || inTrash || !docs.length;
    tilesEl.replaceChildren();

    if (docs.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      let message = EMPTY_MESSAGES[activeFilter];
      if (searchQuery.trim()) message = `「${searchQuery.trim()}」に一致する資料は見つかりませんでした`;
      else if (focusTag) message = `タグ「${focusTag}」の資料はありません`;
      empty.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M2 5q5-2 10 1 5-3 10-1v14q-5-2-10 1-5 3-10-1zM12 6v14"/></svg>';
      empty.append(message);
      if (searchQuery.trim() || projectFocus || focusTag || activeFilter !== 'all') {
        const reset = document.createElement('button');
        reset.type = 'button';
        reset.className = 'btn';
        reset.textContent = searchQuery.trim() ? '検索を終了' : 'すべての資料を見る';
        reset.addEventListener('click', () => searchQuery.trim() ? closeSearch() : $('brand').click());
        empty.append(reset);
      }
      tilesEl.append(empty);
      return;
    }

    renderCards({
      list, pages, tilesEl, signal: cardController.signal, inTrash, projectFocus, expandedProjects,
      search: Boolean(searchQuery.trim()), trashRetentionDays, loadDocuments, showToast,
      createDocumentRow, createProjectButton,
      dateLabel: projectFocus ? dayLabel : (iso) => dateGroup(iso, renderedDay),
    });
  }

  function setView(grouped) {
    byProject = grouped;
    $('view-recent').setAttribute('aria-pressed', String(!byProject));
    $('view-projects').setAttribute('aria-pressed', String(byProject));
  }

  for (const button of viewSwitch.querySelectorAll('button')) {
    button.addEventListener('click', () => {
      const grouped = button.id === 'view-projects';
      if (byProject === grouped) return;
      setView(grouped);
      loadDocuments();
      window.scrollTo({ top: 0 });
    });
  }

  const anyModalOpen = () => Boolean(document.querySelector('dialog[open]'));
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey || event.isComposing) return;
    const dialog = event.target.closest('dialog[open]');
    if (!dialog) return;
    const controls = [...dialog.querySelectorAll('button, a[href], input, select, textarea, summary, [tabindex]')]
      .filter((el) => el.tabIndex >= 0 && !el.disabled && el.getClientRects().length);
    if (!controls.length) return;
    event.preventDefault();
    const current = controls.indexOf(document.activeElement);
    const next = event.shiftKey ? (current <= 0 ? controls.length : current) - 1 : (current + 1) % controls.length;
    controls[next].focus();
  }, true);

  const dismissSwipe = setupSwipes();
  const actions = { $, api, loadDocuments, showToast, getProjects: () => list.projects };
  const openReplaceUploadModal = setupUploads({ ...actions, anyModalOpen, getProjectId: () => projectFocus?.id });
  const openMoveModal = setupProjectMoves(actions);
  const { trashDoc, restoreDoc, openDeleteModal } = setupTrash(actions);

  const openRowMenu = setupRowMenu({
    $, showToast, patchDocState, openMoveModal, openReplaceUploadModal, trashDoc, restoreDoc, openDeleteModal,
  });

  function scheduleSearch(value) {
    returnPoint = null;
    pendingList?.controller.abort();
    searchQuery = value;
    expandedDocId = null;
    list.etag = null;
    waitingForList = true;
    render();
    clearTimeout(searchTimer);
    if (value.trim()) searchTimer = setTimeout(loadDocuments, 180);
    else loadDocuments();
  }

  const { closeSearch, setSearching } = setupSearch({
    searchInput, searchToggle, searchClear: $('search-clear'), scheduleSearch,
  });

  $('brand').addEventListener('click', () => {
    returnPoint = null;
    setView(false);
    projectFocus = null;
    focusTag = null;
    expandedDocId = null;
    setActiveFilter('all');
    if (searchQuery) closeSearch();
    else loadDocuments();
    window.scrollTo({ top: 0 });
  });

  window.addEventListener('keydown', (event) => {
    if (event.isComposing || anyModalOpen()) return;
    if (event.key === 'Escape') {
      if (dismissSwipe()) return;
      if (event.target === searchInput || searchQuery) {
        event.preventDefault();
        closeSearch();
        return;
      }
      if (projectFocus || focusTag) { leaveFocus(); return; }
      hideToast();
    }
    if (event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey) {
      if (event.target?.matches('input, textarea, select, [contenteditable]')) return;
      event.preventDefault();
      searchInput.focus();
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      loadDocuments({ revalidate: true });
    }
  });

  const READER_KEY = 'my-library:reader';
  tilesEl.addEventListener('click', (event) => {
    const link = event.target.closest('a.row');
    if (!link || event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const row = link.closest('.row-wrap');
    const rows = [...tilesEl.querySelectorAll('.row-wrap')];
    const index = rows.indexOf(row);
    const point = {
      id: row.dataset.docId,
      next: rows[index + 1]?.dataset.docId,
      previous: rows[index - 1]?.dataset.docId,
      top: row.getBoundingClientRect().top,
      activeFilter, byProject, projectFocus, focusTag, depth: pages.depth(list), searchQuery, expandedDocId,
      expandedProjects: [...expandedProjects],
    };
    history.replaceState({ ...history.state, reader: point }, '');
    try {
      sessionStorage.setItem(READER_KEY, JSON.stringify(point));
    } catch {
      // Browsers can disable storage. History back still has its own copy.
    }
  });

  function readerReturn() {
    const match = location.hash.match(/^#(read|from)=([a-z0-9_-]{6,64})$/i);
    if (!match) {
      if (performance.getEntriesByType('navigation')[0]?.type === 'back_forward') return history.state?.reader;
      return;
    }
    history.replaceState(null, '', location.pathname + location.search);
    try {
      const saved = sessionStorage.getItem(READER_KEY);
      sessionStorage.removeItem(READER_KEY);
      if (!saved) return;
      const point = JSON.parse(saved);
      if (point?.id === match[2] && Array.isArray(point.expandedProjects) && typeof point.searchQuery === 'string') {
        return { ...point, markedRead: match[1] === 'read' };
      }
    } catch {
      return;
    }
  }

  function restoreReaderPosition(point) {
    const row = rowFor(point.id) ?? (point.next && rowFor(point.next)) ?? (point.previous && rowFor(point.previous));
    if (row) {
      row.querySelector('a.row').focus({ preventScroll: true });
      window.scrollBy({ top: row.getBoundingClientRect().top - point.top, behavior: 'instant' });
    } else {
      $('list-title').focus();
    }
    if (!point.markedRead) return;
    const doc = list.returnDocument ?? list.documents.find((item) => item.id === point.id);
    if (doc?.isRead) {
      showToast('既読にしました', { label: '元に戻す', onClick: () => patchDocState(doc, { isRead: false }, true) });
    } else if (doc) {
      showToast('最新版は未読です。内容を確認してください');
    }
  }

  let returnPoint = readerReturn();
  if (returnPoint) {
    activeFilter = returnPoint.activeFilter;
    setView(returnPoint.byProject);
    projectFocus = returnPoint.projectFocus;
    focusTag = returnPoint.focusTag;
    expandedDocId = returnPoint.expandedDocId;
    for (const id of returnPoint.expandedProjects) expandedProjects.add(id);
    searchQuery = returnPoint.searchQuery;
    searchInput.value = searchQuery;
    if (searchQuery.trim()) setSearching(true);
  }
  loadDocuments();
})();
