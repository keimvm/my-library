/**
 * Derived from HTML共有くん (https://github.com/minorun365/html-share) web/app/index.html
 * Copyright 2026 Minoru Onda
 * Licensed under the Apache License, Version 2.0.
 *
 * Modifications for My Library (2026):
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

  // ── JST dates: one implementation so date groups never shift between devices ──
  // Formatters are costly to construct and every list row formats dates, so build each once.
  const JST_DAY_PARTS = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: 'numeric', day: 'numeric',
  });
  const JST_DATE_TIME = new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const JST_HOUR_MINUTE = new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  });
  const JST_WEEKDAY = new Intl.DateTimeFormat('ja-JP', { timeZone: 'Asia/Tokyo', weekday: 'short' });
  const JST_DAY_LABEL = new Intl.DateTimeFormat('ja-JP', {
    timeZone: 'Asia/Tokyo', year: 'numeric', month: 'numeric', day: 'numeric', weekday: 'short',
  });

  const jstDate = (value) => {
    const d = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(d.getTime())) return null;
    const parts = JST_DAY_PARTS.formatToParts(d);
    const get = (type) => Number(parts.find((part) => part.type === type)?.value);
    return { year: get('year'), month: get('month'), day: get('day') };
  };
  const dayNumber = ({ year, month, day }) => Date.UTC(year, month - 1, day) / 86400000;

  /** Date group label for the list (today, yesterday, this week, ... month). Weeks start on Monday. */
  function dateGroup(iso) {
    const date = jstDate(iso);
    const today = renderedDay;
    if (!date || !today) return '日付不明';

    const daysAgo = dayNumber(today) - dayNumber(date);
    if (daysAgo <= 0) return '今日';
    if (daysAgo === 1) return '昨日';

    const daysSinceMonday = (new Date(dayNumber(today) * 86400000).getUTCDay() + 6) % 7;
    if (daysAgo <= daysSinceMonday) return '今週';
    if (daysAgo <= daysSinceMonday + 7) return '先週';
    if (date.year === today.year && date.month === today.month) return '今月';

    const lastMonth = today.month === 1
      ? { year: today.year - 1, month: 12 }
      : { year: today.year, month: today.month - 1 };
    if (date.year === lastMonth.year && date.month === lastMonth.month) return '先月';
    return date.year === today.year ? `${date.month}月` : `${date.year}年${date.month}月`;
  }

  function fmtDateTime(iso) {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    return JST_DATE_TIME.format(date);
  }

  /** Project cards have no date heading, so spell out today and dates in previous years. */
  function shortTime(iso) {
    const date = jstDate(iso);
    const today = renderedDay;
    if (!date || !today) return '';
    const daysAgo = dayNumber(today) - dayNumber(date);
    if (projectFocus) return JST_HOUR_MINUTE.format(new Date(iso));
    if (daysAgo >= 7) return date.year === today.year
      ? `${date.month}/${date.day}` : `${date.year}/${date.month}/${date.day}`;
    const at = new Date(iso);
    const hm = JST_HOUR_MINUTE.format(at);
    if (daysAgo <= 0) return byProject ? `今日 ${hm}` : hm;
    if (daysAgo === 1) return byProject ? `昨日 ${hm}` : hm;
    return `${JST_WEEKDAY.format(at)}曜 ${hm}`;
  }

  const tilesEl = $('tiles');
  const chipsEl = $('chips');
  const viewSwitch = $('view-switch');
  const filterNoteEl = $('filter-note');
  const searchToggle = $('search-toggle');
  const searchInput = $('q');
  const searchClear = $('search-clear');
  const rowMenu = $('row-menu');
  const menuDismiss = $('menu-dismiss');
  const toastEl = $('toast');

  const { uploadLimitMb, pdfLimitMb, trashRetentionDays } = document.documentElement.dataset;
  const OWNER_HEADER = { 'x-my-library-client': 'console' };
  const PROJECT_PREVIEW = 5;
  const TIMELINE_BATCH = 50;
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const projectIcons = [
    ['#8063ce', 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z'],
    ['#1878bf', 'm8 8-5 4 5 4m8-8 5 4-5 4M14 4l-4 16'],
    ['#128269', 'm3 6 6-3 6 3 6-3v15l-6 3-6-3-6 3zM9 3v15m6-12v15'],
    ['#c15c37', 'm4 16 12-12 4 4-12 12-5 1zM13 7l4 4'],
    ['#97631d', 'M2 5q5-2 10 1 5-3 10-1v14q-5-2-10 1-5 3-10-1zM12 6v14'],
  ];

  const projectNames = new Intl.Collator('ja', { numeric: true });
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
    timelineLimit = TIMELINE_BATCH;
    activeFilter = Object.hasOwn(FILTER_LABELS, filter) ? filter : 'all';
    try {
      window.localStorage.setItem(FILTER_STORAGE_KEY, activeFilter);
    } catch {
      // Ignore storage failures (e.g. private browsing restrictions).
    }
  }

  let allDocuments = [];
  let allProjects = [];
  let allTrash = []; // trashed documents, most recently deleted first
  let activeFilter = loadSavedFilter(); // 'all' | 'unread' | 'favorite' | 'trash'
  let byProject = false;
  let projectFocus = null;
  let timelineLimit = TIMELINE_BATCH;
  let timelineObserver = null;
  let focusTag = null; // normalized tag key (NFKC + lower case), matching the server's tag_lower
  let searchQuery = '';
  let searchTimer = null;
  let waitingForList = false;
  let expandedDocId = null;
  let searchTokens = [];
  let pendingList = null;
  let listEtag = null;
  let listError = null; // message of the last failed list load; the in-memory list is then stale
  let renderedDay = null;
  let toastTimer = null;
  let menuDoc = null;
  let modalDoc = null;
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
      throw new Error(payload.error || `リクエストに失敗しました (${response.status})`);
    }
    return response;
  }

  async function api(path, options) {
    return (await apiResponse(path, options)).json();
  }

  async function loadDocuments({ revalidate = false } = {}) {
    clearTimeout(searchTimer);
    pendingList?.abort();
    const controller = new AbortController();
    pendingList = controller;
    try {
      const params = new URLSearchParams({ view: 'console' });
      if (searchQuery.trim()) params.set('q', searchQuery.trim());
      const response = await apiResponse(`/api/owner/documents?${params}`, {
        signal: controller.signal,
        headers: revalidate && listEtag ? { 'If-None-Match': listEtag } : {},
      });
      if (controller.signal.aborted) return;
      if (response.status === 304) {
        // A new JST day changes the headings; trash countdowns can change within a day.
        if (dayNumber(renderedDay) !== dayNumber(jstDate(new Date())) || activeFilter === 'trash') render();
        return;
      }
      const data = await response.json();
      if (controller.signal.aborted) return;
      waitingForList = false;
      listEtag = response.headers.get('ETag');
      listError = null;
      allDocuments = Array.isArray(data.documents) ? data.documents : [];
      allProjects = Array.isArray(data.projects) ? data.projects : [];
      allTrash = Array.isArray(data.trash) ? data.trash : [];
      if (projectFocus && !allProjects.some((p) => p.id === projectFocus.id)) {
        projectFocus = null;
      }
      render();
      if (returnPoint) {
        restoreReaderPosition(returnPoint);
        returnPoint = null;
      }
    } catch (error) {
      if (controller.signal.aborted) return;
      waitingForList = false;
      listEtag = null;
      console.error(error);
      // The kept list may belong to another query (e.g. a search just closed), so never show it as current.
      listError = error instanceof Error ? error.message : '一覧の読み込みに失敗しました';
      render();
    } finally {
      if (pendingList === controller) pendingList = null;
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

  function syncRowToState(doc, action, restoreFocus) {
    if (Boolean(rowFor(doc.id)) !== matchesActiveFilter(doc)) {
      renderPreservingRowPosition(doc.id, action, restoreFocus);
      return;
    }
    renderChips();
    refreshRow(doc);
  }

  function replaceDocInState(updated, action, restoreFocus) {
    listEtag = null;
    if (pendingList || listError || waitingForList) return loadDocuments();
    const doc = allDocuments.find((item) => item.id === updated.id);
    if (!doc) return;
    // A concurrent edit or move can change ordering, groups, snippets and search membership.
    if (doc.version !== updated.version || doc.projectId !== updated.projectId) return loadDocuments();
    Object.assign(doc, updated);
    syncRowToState(doc, action, restoreFocus);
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
        const current = allDocuments.find((item) => item.id === doc.id);
        if (current && !listError && !waitingForList) {
          syncRowToState(current, action, rowFor(doc.id)?.contains(document.activeElement));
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

  const tagKey = (tag) => tag.normalize('NFKC').toLowerCase();
  const ROW_TAG_LIMIT = 3;

  function docTags(doc) {
    return Array.isArray(doc.tags) ? doc.tags : [];
  }

  function matchesActiveFilter(doc) {
    if (projectFocus && doc.projectId !== projectFocus.id) return false;
    if (focusTag && !docTags(doc).some((tag) => tagKey(tag) === focusTag)) return false;
    if (projectFocus || focusTag || searchQuery.trim()) return true;
    if (activeFilter === 'unread') return doc.isUnread;
    if (activeFilter === 'favorite') return doc.isFavorite || favoriteIntents.has(doc.id);
    return activeFilter === 'all';
  }

  function filteredDocuments() {
    if (!projectFocus && !focusTag && !searchQuery.trim()) {
      if (activeFilter === 'trash') return allTrash;
      if (activeFilter === 'all') return allDocuments;
    }
    return allDocuments.filter(matchesActiveFilter);
  }

  function renderChips() {
    const libraryCounts = searchQuery.trim() || waitingForList ? null : {
      all: allDocuments.length,
      unread: allDocuments.filter((doc) => doc.isUnread).length,
      favorite: allDocuments.filter(favoriteValue).length,
      trash: allTrash.length,
    };
    for (const [key, labelText] of Object.entries(FILTER_LABELS)) {
      let btn = chipsEl.querySelector(`[data-filter="${key}"]`);
      if (!btn) {
        btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'chip';
        btn.dataset.filter = key;
        btn.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${FILTER_ICONS[key]}</svg><span>${labelText}</span><span class="n"></span>`;
        btn.addEventListener('click', () => {
          projectFocus = null;
          focusTag = null;
          expandedDocId = null;
          setActiveFilter(key);
          if (searchQuery) closeSearch();
          else render();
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

  function focusTagLabel() {
    for (const doc of allDocuments) {
      const match = docTags(doc).find((tag) => tagKey(tag) === focusTag);
      if (match) return match;
    }
    return focusTag;
  }

  function leaveFocus() {
    const previous = projectFocus;
    projectFocus = null;
    focusTag = previous?.tag ?? null;
    timelineLimit = previous?.limit ?? TIMELINE_BATCH;
    render();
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
    const project = allProjects.find((p) => p.id === projectFocus?.id);
    return [project?.name, focusTag && `#${focusTagLabel()}`].filter(Boolean).join(' / ') || 'すべての資料';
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
    text.textContent = query ? `${scope} から「${query}」を検索` : focusTag ? `タグ「${focusTagLabel()}」を表示中` : scope;
    filterNoteEl.append(back, text);
  }

  function setTagFilter(tag) {
    const key = tagKey(tag);
    focusTag = focusTag === key ? null : key;
    render();
    if (focusTag) filterNoteEl.querySelector('.focus-back').focus({ preventScroll: true });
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

  const graphemes = new Intl.Segmenter('ja');
  function highlight(element, text) {
    const key = searchTokens.length ? tagKey(text) : '';
    const ranges = [];
    for (const token of searchTokens) {
      const start = key.indexOf(token);
      if (start >= 0) ranges.push([start, start + token.length]);
    }
    if (!ranges.length) {
      element.textContent = text;
      return;
    }
    // Map NFKC expansions (e.g. ㌔) back onto whole source graphemes.
    const offsets = [];
    for (const { index, segment } of graphemes.segment(text)) {
      for (let n = tagKey(segment).length; n > 0; n--) offsets.push(index);
    }
    offsets.push(text.length);
    let cursor = 0;
    for (const [start, end] of ranges.sort((a, b) => a[0] - b[0])) {
      const left = Math.max(cursor, offsets[start]);
      let right = end;
      while (right < offsets.length && offsets[right] === offsets[end - 1]) right++;
      if (left >= offsets[right]) continue;
      const mark = document.createElement('mark');
      mark.textContent = text.slice(left, offsets[right]);
      element.append(text.slice(cursor, left), mark);
      cursor = offsets[right];
    }
    element.append(text.slice(cursor));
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
    button.addEventListener('click', () => {
      projectFocus = {
        id: projectId, docId, scrollY: window.scrollY, tag: focusTag, query: searchQuery, limit: timelineLimit,
      };
      timelineLimit = TIMELINE_BATCH;
      render();
      filterNoteEl.querySelector('.focus-back').focus({ preventScroll: true });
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
      time.textContent = shortTime(doc.updatedAt);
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
    const focusedTag = tags.slice(ROW_TAG_LIMIT).find((tag) => tagKey(tag) === focusTag);
    if (focusedTag) shownTags[ROW_TAG_LIMIT - 1] = focusedTag;
    for (const tag of shownTags) {
      const tagBtn = document.createElement('button');
      tagBtn.type = 'button';
      const on = focusTag === tagKey(tag);
      tagBtn.className = `tag-btn${on ? ' on' : ''}`;
      highlight(tagBtn, `#${tag}`);
      tagBtn.setAttribute('aria-pressed', String(on));
      tagBtn.title = on ? 'タグの絞り込みを解除' : `タグ「${tag}」で絞り込む`;
      tagBtn.addEventListener('click', () => setTagFilter(tag));
      tagList.append(tagBtn);
    }

    return tagList;
  }

  function groupByProject(docs) {
    const map = new Map();
    for (const doc of docs) {
      if (!map.has(doc.projectId)) {
        map.set(doc.projectId, {
          projectId: doc.projectId,
          projectName: doc.projectName,
          docs: [],
        });
      }
      map.get(doc.projectId).docs.push(doc);
    }
    return [...map.values()].sort((a, b) => projectNames.compare(a.projectName, b.projectName));
  }

  function appendProjectCard(parent, group) {
    const card = createCard();
    card.dataset.projectId = group.projectId;
    card.dataset.projectName = group.projectName;

    const head = document.createElement('div');
    head.className = 'th';

    const count = document.createElement('span');
    count.className = 'tcount';
    count.textContent = `${group.docs.length}件`;
    head.append(createProjectButton(group), count);
    card.append(head);

    const collapsible = !searchQuery.trim() && group.docs.length > PROJECT_PREVIEW;
    const preview = collapsible ? group.docs.slice(0, PROJECT_PREVIEW) : group.docs;
    for (const doc of preview) card.append(createDocumentRow(doc));

    if (collapsible) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'more';
      card.append(more);
      const extraRows = [];
      const setExpanded = (expanded) => {
        if (expanded) {
          for (const doc of group.docs.slice(PROJECT_PREVIEW)) {
            const row = createDocumentRow(doc);
            extraRows.push(row);
            more.before(row);
          }
        } else {
          for (const row of extraRows) row.remove();
          extraRows.length = 0;
        }
        more.textContent = expanded ? '折りたたむ ‹' : `他 ${group.docs.length - PROJECT_PREVIEW} 件を表示 ›`;
        more.setAttribute('aria-expanded', String(expanded));
      };
      setExpanded(expandedProjects.has(group.projectId));
      more.addEventListener('click', () => {
        const expanded = expandedProjects.has(group.projectId);
        if (expanded) expandedProjects.delete(group.projectId);
        else expandedProjects.add(group.projectId);
        setExpanded(!expanded);
      });
    }

    parent.append(card);
  }

  function createDateCard(label, count) {
    const card = createCard();
    card.classList.add('dgroup');
    const head = document.createElement('h2');
    head.className = 'dhead';
    head.textContent = label;
    const n = document.createElement('span');
    n.className = 'sr-only';
    n.textContent = `${count}件`;
    head.append(n);
    card.append(head);
    tilesEl.append(card);
    return card;
  }

  function createCard() {
    const card = document.createElement('section');
    card.className = 'theme';
    return card;
  }

  function renderProjects(docs) {
    for (const group of groupByProject(docs)) appendProjectCard(tilesEl, group);
  }

  function renderTimeline(docs) {
    // The API already orders documents by updatedAt, then createdAt. Keep that order across projects.
    const labels = docs.map((doc) => projectFocus
      ? JST_DAY_LABEL.format(new Date(doc.updatedAt)) : dateGroup(doc.updatedAt));
    const counts = new Map();
    for (const label of labels) counts.set(label, (counts.get(label) ?? 0) + 1);

    // Count the entire period, but only build rows as the reader approaches them.
    let next = 0;
    let card;
    function appendRows() {
      for (; next < Math.min(timelineLimit, docs.length); next++) {
        const label = labels[next];
        if (!card || label !== labels[next - 1]) {
          card = createDateCard(label, counts.get(label));
        }
        card.append(createDocumentRow(docs[next], { showProjectBadge: !projectFocus }));
      }
    }
    appendRows();
    if (next === docs.length) return;

    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'btn timeline-more';
    more.textContent = '続きを表示';
    const loadMore = () => {
      if (!more.isConnected) return;
      // A second End keypress can reach the new bottom before the observer sees an exit.
      timelineObserver.disconnect();
      const focused = document.activeElement === more;
      const firstId = docs[next].id;
      more.remove();
      timelineLimit += TIMELINE_BATCH;
      appendRows();
      if (next < docs.length) {
        tilesEl.append(more);
        timelineObserver.observe(more);
      }
      if (focused) tilesEl.querySelector(`[data-doc-id="${CSS.escape(firstId)}"] .row`).focus();
    };
    more.addEventListener('click', loadMore);
    tilesEl.append(more);
    timelineObserver = new IntersectionObserver((entries) => {
      if (entries.at(-1).isIntersecting) loadMore();
    }, { rootMargin: '0px 0px 800px' });
    timelineObserver.observe(more);
  }

  function renderTrash(docs) {
    const note = document.createElement('p');
    note.className = 'trash-note';
    note.textContent = `削除から${trashRetentionDays}日後に自動で完全に削除されます。タップで中身をプレビューできます。`;
    // Trashed rows open a read-only preview and offer restore / permanent deletion instead of states and tags.
    const card = createCard();
    card.id = 'trash-section';
    for (const doc of docs) card.append(createDocumentRow(doc, { trashed: true }));
    tilesEl.append(note, card);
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
    timelineObserver?.disconnect();
    timelineObserver = null;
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
    searchTokens = tagKey(searchQuery).trim().split(/\s+/).filter(Boolean).slice(0, 12);
    const docs = filteredDocuments();
    const inTrash = activeFilter === 'trash' && !searchQuery.trim() && !projectFocus && !focusTag;
    renderChips();
    renderFilterNote(docs.length);
    viewSwitch.hidden = Boolean(projectFocus) || inTrash || !docs.length;
    tilesEl.replaceChildren();

    if (docs.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      let message = EMPTY_MESSAGES[activeFilter];
      if (searchQuery.trim()) message = `「${searchQuery.trim()}」に一致する資料は見つかりませんでした`;
      else if (focusTag) message = `タグ「${focusTagLabel()}」の資料はありません`;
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

    if (inTrash) renderTrash(docs);
    else if (byProject && !projectFocus) renderProjects(docs);
    else renderTimeline(docs);
  }

  function setView(grouped) {
    byProject = grouped;
    timelineLimit = TIMELINE_BATCH;
    $('view-recent').setAttribute('aria-pressed', String(!byProject));
    $('view-projects').setAttribute('aria-pressed', String(byProject));
  }

  for (const button of viewSwitch.querySelectorAll('button')) {
    button.addEventListener('click', () => {
      const grouped = button.id === 'view-projects';
      if (byProject === grouped) return;
      setView(grouped);
      render();
      window.scrollTo({ top: 0 });
    });
  }

  // ── Row context menu ──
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
  onMenuItem('menu-ask-ai', (doc) => MyLibraryAskAI.choose(doc));
  onMenuItem('menu-move', openMoveModal);
  onMenuItem('menu-replace', openReplaceUploadModal);
  onMenuItem('menu-delete', trashDoc);
  onMenuItem('menu-restore', restoreDoc);
  onMenuItem('menu-purge', openDeleteModal);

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
        // file.text() would silently replace invalid bytes, saving a garbled document.
        html = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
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

    uploadProjectSelect.replaceChildren();
    if (allProjects.length > 0) {
      uploadProjectSelectWrap.hidden = false;
      const focusedProject = projectFocus ? allProjects.find((p) => p.id === projectFocus.id) : null;
      for (const proj of allProjects) {
        const opt = document.createElement('option');
        opt.value = proj.name;
        opt.textContent = proj.name;
        if (focusedProject && proj.id === focusedProject.id) opt.selected = true;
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
        await loadDocuments();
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
        await loadDocuments();
        showToast(`「${updated.title}」の${updated.format.toUpperCase()}を差し替えました（v${updated.version}）`);
      }
    } catch (error) {
      uploadError.textContent = error instanceof Error ? error.message : 'アップロードに失敗しました';
      setUploadSubmitting(false);
    }
  });

  let windowDragDepth = 0;
  const hasDraggedFiles = (event) => Array.from(event.dataTransfer?.types ?? []).includes('Files');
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

  // ── Move project modal ──
  const moveBackdrop = $('move-modal-backdrop');
  const moveSelect = $('move-project-select');
  const moveNewInput = $('move-project-new');
  const moveError = $('move-modal-error');
  const moveSubmit = $('move-submit');

  function openMoveModal(doc) {
    modalDoc = doc;
    $('move-modal-desc').textContent = `「${doc.title}」の移動先プロジェクトを選びます。移動しても閲覧URLは変わりません。`;
    moveSelect.replaceChildren();
    for (const proj of allProjects) {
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
    modalDoc = null;
  }

  $('move-cancel').addEventListener('click', closeMoveModal);
  moveBackdrop.addEventListener('click', (event) => {
    if (event.target === moveBackdrop) closeMoveModal();
  });
  moveSubmit.addEventListener('click', async () => {
    if (!modalDoc) return;
    const newName = moveNewInput.value.trim();
    const payload = newName ? { projectName: newName } : { projectId: moveSelect.value };
    moveSubmit.disabled = true;
    moveError.textContent = '';
    try {
      const { document: updated } = await api(`/api/owner/documents/${encodeURIComponent(modalDoc.id)}/move`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      closeMoveModal();
      await loadDocuments();
      showToast(`「${updated.projectName}」へ移動しました`);
    } catch (error) {
      moveError.textContent = error instanceof Error ? error.message : '移動に失敗しました';
      moveSubmit.disabled = false;
    }
  });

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

  uploadBackdrop.addEventListener('cancel', (event) => {
    event.preventDefault();
    if (!uploadSubmitting) closeUploadModal();
  });
  moveBackdrop.addEventListener('cancel', closeMoveModal);
  deleteBackdrop.addEventListener('cancel', closeDeleteModal);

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

  // ── Search interactions ──
  function setSearching(open) {
    searchToggle.setAttribute('aria-expanded', String(open));
    searchToggle.setAttribute('aria-label', open ? '検索を閉じる' : '資料を検索');
  }

  function scheduleSearch(value) {
    returnPoint = null;
    pendingList?.abort();
    searchQuery = value;
    expandedDocId = null;
    timelineLimit = TIMELINE_BATCH;
    listEtag = null;
    waitingForList = true;
    render();
    clearTimeout(searchTimer);
    if (value.trim()) searchTimer = setTimeout(loadDocuments, 180);
    else loadDocuments();
  }

  function closeSearch() {
    if (searchInput.value !== '') {
      searchInput.value = '';
      scheduleSearch('');
    }
    setSearching(false);
    searchInput.blur();
  }

  searchToggle.addEventListener('mousedown', (event) => event.preventDefault());
  searchToggle.addEventListener('click', () => {
    if (searchToggle.getAttribute('aria-expanded') === 'true') closeSearch();
    else searchInput.focus();
  });
  searchClear.addEventListener('click', () => {
    searchInput.value = '';
    scheduleSearch('');
    searchInput.focus();
  });
  searchInput.addEventListener('input', (event) => scheduleSearch(event.target.value));
  searchInput.addEventListener('focus', () => setSearching(true));
  searchInput.addEventListener('blur', (event) => {
    if (event.relatedTarget !== searchToggle && !searchInput.value) setSearching(false);
  });

  $('brand').addEventListener('click', () => {
    setView(false);
    projectFocus = null;
    focusTag = null;
    expandedDocId = null;
    setActiveFilter('all');
    if (searchQuery) closeSearch();
    else render();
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
      activeFilter, byProject, projectFocus, focusTag, timelineLimit, searchQuery, expandedDocId,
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
    const doc = allDocuments.find((item) => item.id === point.id);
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
    timelineLimit = returnPoint.timelineLimit;
    expandedDocId = returnPoint.expandedDocId;
    for (const id of returnPoint.expandedProjects) expandedProjects.add(id);
    searchQuery = returnPoint.searchQuery;
    searchInput.value = searchQuery;
    if (searchQuery.trim()) setSearching(true);
  }
  loadDocuments();
})();
