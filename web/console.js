/**
 * Derived from HTML共有くん (https://github.com/minorun365/html-share) web/app/index.html
 * Copyright 2026 Minoru Onda
 * Licensed under the Apache License, Version 2.0.
 *
 * Modifications for My Library (2026):
 * - Use the same upload limit and trash retention period as the Workers.
 * - Render the home timeline in batches by document update date, with links to projects
 *   and a separate project view ordered by name.
 * - Show a matching search excerpt in place of the document summary.
 * - Added filter and project icons, date headings, and responsive document metadata.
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
    if (daysAgo === 1) return `昨日 ${hm}`;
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

  const { uploadLimitMb, trashRetentionDays } = document.documentElement.dataset;
  const OWNER_HEADER = { 'x-my-library-client': 'console' };
  const PROJECT_PREVIEW = 5;
  const TIMELINE_BATCH = 50;
  const folderIcon = $('view-projects').querySelector('svg');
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
    all: '資料はまだ登録されていません。AIクライアント（MCP）または右上のアップロードボタンからHTML資料を登録してください。',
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
  let pendingList = null;
  let listEtag = null;
  let listError = null; // message of the last failed list load; the in-memory list is then stale
  let renderedDay = null;
  let toastTimer = null;
  let menuDoc = null;
  let modalDoc = null;
  const expandedProjects = new Set();

  // `action` adds a button to the toast (e.g. undo) and keeps the toast up a little longer.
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
        toastEl.hidden = true;
        clearTimeout(toastTimer);
        action.onClick();
      });
      toastEl.append(btn);
    }
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.hidden = true; }, action ? 6000 : 2600);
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
      listEtag = response.headers.get('ETag');
      listError = null;
      allDocuments = Array.isArray(data.documents) ? data.documents : [];
      allProjects = Array.isArray(data.projects) ? data.projects : [];
      allTrash = Array.isArray(data.trash) ? data.trash : [];
      if (projectFocus && !allProjects.some((p) => p.id === projectFocus.id)) {
        projectFocus = null;
      }
      render();
    } catch (error) {
      if (controller.signal.aborted) return;
      listEtag = null;
      console.error(error);
      // The kept list may belong to another query (e.g. a search just closed), so never show it as current.
      listError = error instanceof Error ? error.message : '一覧の読み込みに失敗しました';
      render();
    } finally {
      if (pendingList === controller) pendingList = null;
    }
  }

  function replaceDocInState(updated) {
    // The in-memory list no longer represents the validated response. A pending
    // read may predate the patch, so replace it before it can overwrite the change.
    listEtag = null;
    if (pendingList || listError) return loadDocuments();
    const doc = allDocuments.find((item) => item.id === updated.id);
    if (!doc) return;
    // A concurrent edit or move can change ordering, groups, snippets and search membership.
    if (doc.version !== updated.version || doc.projectId !== updated.projectId) {
      return loadDocuments();
    }
    const wasIncluded = matchesActiveFilter(doc);
    // Keep the object used by the row handlers and the project's collapsed preview up to date.
    Object.assign(doc, updated);
    if (wasIncluded !== matchesActiveFilter(doc)) {
      render();
      return;
    }
    renderChips();
    const row = tilesEl.querySelector(`.row-wrap[data-doc-id="${CSS.escape(doc.id)}"]`);
    if (row) {
      row.querySelector('.row').classList.toggle('is-unread', doc.isUnread);
      updateReadMark(row.querySelector('.dot'), doc);
      updateFavoriteButton(row.querySelector('.star'), doc);
    }
  }

  // Tail of each document's state PATCH chain. Responses can arrive out of order, and each
  // carries the full state, so an earlier one must never land after a later one.
  const stateQueues = new Map();

  function patchDocState(doc, patch) {
    const next = (stateQueues.get(doc.id) ?? Promise.resolve()).then(() => sendDocState(doc, patch));
    stateQueues.set(doc.id, next);
    next.finally(() => {
      if (stateQueues.get(doc.id) === next) stateQueues.delete(doc.id);
    });
    return next;
  }

  async function sendDocState(doc, patch) {
    // Marking read names the version on screen, so a revision made elsewhere stays unread.
    const body = patch.isRead === true ? { ...patch, readUpdatedAt: doc.updatedAt } : patch;
    try {
      const { document: updated } = await api(`/api/owner/documents/${encodeURIComponent(doc.id)}/state`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      });
      await replaceDocInState(updated);
      if (patch.isRead === true && updated.isUnread) {
        showToast('資料が更新されていたため既読にしませんでした。最新版を確認してください');
      }
    } catch (error) {
      showToast(error instanceof Error ? error.message : '状態の更新に失敗しました');
    }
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
    if (activeFilter === 'favorite') return doc.isFavorite;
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
    chipsEl.replaceChildren();
    if (searchQuery.trim()) return;

    const counts = {
      all: allDocuments.length,
      unread: allDocuments.filter((d) => d.isUnread).length,
      favorite: allDocuments.filter((d) => d.isFavorite).length,
      trash: allTrash.length,
    };

    for (const [key, labelText] of Object.entries(FILTER_LABELS)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      const isOn = activeFilter === key && !projectFocus && !focusTag;
      btn.className = `chip${isOn ? ' on' : ''}`;
      btn.dataset.filter = key;
      btn.setAttribute('aria-pressed', String(isOn));
      btn.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${FILTER_ICONS[key]}</svg>`;
      const label = document.createElement('span');
      label.textContent = labelText;
      const n = document.createElement('span');
      n.className = 'n';
      n.textContent = String(counts[key]);
      btn.append(label, n);
      btn.addEventListener('click', () => {
        projectFocus = null;
        focusTag = null;
        setActiveFilter(key);
        render();
        window.scrollTo({ top: 0 });
      });
      chipsEl.append(btn);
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

  function renderFilterNote(count) {
    searchInput.placeholder = projectFocus ? 'このプロジェクト内を検索' : focusTag ? 'このタグ内を検索' : 'すべての資料を検索';
    if (!projectFocus && !focusTag) {
      filterNoteEl.hidden = true;
      return;
    }
    filterNoteEl.hidden = false;
    filterNoteEl.replaceChildren();
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'focus-back';
    const source = projectFocus?.tag ? '絞り込み結果' : searchQuery.trim() ? '検索結果' : FILTER_LABELS[activeFilter];
    back.textContent = `‹ ${source}`;
    back.addEventListener('click', leaveFocus);
    filterNoteEl.append(back);
    if (projectFocus) {
      const project = allProjects.find((p) => p.id === projectFocus.id);
      const title = document.createElement('h1');
      title.className = 'tname';
      title.textContent = project.name;
      const total = document.createElement('span');
      total.className = 'tcount';
      total.textContent = `${count}件`;
      filterNoteEl.append(title, total);
    }
    if (focusTag) {
      const text = document.createElement('span');
      text.textContent = `タグ「${focusTagLabel()}」を表示中`;
      filterNoteEl.append(text);
    }
  }

  function setTagFilter(tag) {
    const key = tagKey(tag);
    focusTag = focusTag === key ? null : key;
    render();
    window.scrollTo({ top: 0 });
  }

  function updateFavoriteButton(btn, doc) {
    btn.className = `icon-btn star${doc.isFavorite ? ' on' : ''}`;
    btn.title = doc.isFavorite ? 'お気に入りを外す' : 'お気に入りに追加';
    btn.setAttribute('aria-pressed', String(doc.isFavorite));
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
      patchDocState(doc, { isFavorite: !doc.isFavorite });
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
    btn.setAttribute('aria-haspopup', 'menu');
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
    const name = document.createElement('span');
    name.textContent = projectName;
    button.append(folderIcon.cloneNode(true), name);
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

  function createDocumentRow(doc, options = {}) {
    const trashed = Boolean(options.trashed);
    const wrap = document.createElement('div');
    wrap.className = 'row-wrap';
    wrap.dataset.docId = doc.id;

    const anchor = document.createElement('a');
    anchor.className = `row${doc.isUnread ? ' is-unread' : ''}`;
    // The iOS home screen app shows other origins in an in-app browser, so it opens documents
    // through this origin's /d/<id>, which serves the same isolated viewer shell.
    anchor.href = isStandaloneApp ? `/d/${encodeURIComponent(doc.id)}` : doc.viewerUrl;
    anchor.rel = 'noopener noreferrer';
    // Carries the display mode to the viewer origin (web/theme-toggle.js).
    anchor.dataset.themeLink = '';
    // Opening a document does not mark it read; the read button at the end of the document does.

    // Status mark: an accent-colored dot for unread, a quiet check for read.
    const dot = document.createElement('span');
    dot.setAttribute('role', 'img');
    updateReadMark(dot, doc);

    const mainCol = document.createElement('div');
    mainCol.className = 'row-main';

    const title = document.createElement('div');
    title.className = 't';
    title.textContent = doc.title;
    title.title = doc.title;
    mainCol.append(title);

    const snippet = searchQuery.trim() && doc.snippet;
    const previewText = snippet || doc.summary;
    if (previewText) {
      const preview = document.createElement('div');
      preview.className = snippet ? 'snippet' : 'doc-summary';
      preview.textContent = previewText;
      preview.title = previewText;
      mainCol.append(preview);
    }

    anchor.append(dot, mainCol);

    const actions = document.createElement('div');
    actions.className = 'row-actions';
    if (trashed) actions.append(createRestoreButton(doc), createMoreButton(doc));
    else actions.append(createFavoriteButton(doc), createMoreButton(doc));

    // The footer sits outside the <a> so projects and tags can be real buttons;
    // the link's ::before still covers it, so clicking the time opens the document.
    const foot = document.createElement('div');
    foot.className = 'row-foot';
    const meta = document.createElement('div');
    meta.className = 'row-meta';
    foot.append(meta);
    if (options.showProjectBadge) meta.append(createProjectButton(doc, doc.id));
    if (trashed) {
      const badge = document.createElement('span');
      badge.className = 'proj-badge';
      badge.textContent = doc.projectName;
      meta.append(badge);
      const purge = document.createElement('time');
      purge.className = 'purge-in';
      purge.dateTime = doc.purgeAt;
      purge.textContent = purgeLabel(doc);
      purge.title = `削除 ${fmtDateTime(doc.deletedAt)}\n完全削除予定 ${fmtDateTime(doc.purgeAt)}`;
      meta.append(purge);
      wrap.append(anchor, foot, actions);
      return wrap;
    }

    const time = document.createElement('time');
    time.dateTime = doc.updatedAt;
    time.textContent = shortTime(doc.updatedAt);
    time.title = `更新 ${fmtDateTime(doc.updatedAt)}${doc.source ? `\n登録元: ${doc.source}` : ''}`;
    meta.append(time);

    const tags = docTags(doc);
    const tagList = document.createElement('div');
    tagList.className = 'row-tags';
    if (tags.length) foot.append(tagList);
    // Rows show at most ROW_TAG_LIMIT tags; a focused tag beyond the limit takes the last slot.
    const shownTags = tags.slice(0, ROW_TAG_LIMIT);
    const focusedTag = tags.slice(ROW_TAG_LIMIT).find((tag) => tagKey(tag) === focusTag);
    if (focusedTag) shownTags[ROW_TAG_LIMIT - 1] = focusedTag;
    for (const tag of shownTags) {
      const tagBtn = document.createElement('button');
      tagBtn.type = 'button';
      const on = focusTag === tagKey(tag);
      tagBtn.className = `tag-btn${on ? ' on' : ''}`;
      tagBtn.textContent = `#${tag}`;
      tagBtn.setAttribute('aria-pressed', String(on));
      tagBtn.title = on ? 'タグの絞り込みを解除' : `タグ「${tag}」で絞り込む`;
      tagBtn.addEventListener('click', () => setTagFilter(tag));
      tagList.append(tagBtn);
    }

    wrap.append(anchor, foot, actions);
    return wrap;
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

  /** A labeled section of the list, appended in display order. */
  function appendSection(label, countText, id = null) {
    const wrap = document.createElement('div');
    wrap.className = 'dgroup';
    if (id) wrap.id = id;
    const head = document.createElement('h2');
    head.className = 'dhead';
    const title = document.createElement('span');
    title.textContent = label;
    const count = document.createElement('span');
    count.className = 'dcount';
    count.textContent = countText;
    head.append(title, count);
    wrap.append(head);
    tilesEl.append(wrap);
    return wrap;
  }

  function createSectionBody() {
    const body = document.createElement('div');
    body.className = 'dbody';
    return body;
  }

  function createCard() {
    const card = document.createElement('section');
    card.className = 'theme';
    return card;
  }

  function renderProjects(docs) {
    const groups = groupByProject(docs);
    const body = createSectionBody();
    for (const group of groups) appendProjectCard(body, group);
    appendSection(`${groups.length}プロジェクト`, `${docs.length}件`).append(body);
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
          card = createCard();
          if (projectFocus) card.classList.add('focus-day');
          appendSection(label, `${counts.get(label)}件`).append(card);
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
    const body = createSectionBody();
    const card = createCard();
    for (const doc of docs) card.append(createDocumentRow(doc, { trashed: true }));
    body.append(note, card);
    appendSection('ゴミ箱', `${docs.length}件`, 'trash-section').append(body);
  }

  function renderListError() {
    viewSwitch.hidden = true;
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
    renderedDay = jstDate(new Date());
    if (listError) {
      renderListError();
      return;
    }
    const docs = filteredDocuments();
    const inTrash = activeFilter === 'trash' && !searchQuery.trim() && !projectFocus && !focusTag;
    renderChips();
    renderFilterNote(docs.length);
    viewSwitch.hidden = Boolean(projectFocus) || inTrash || !docs.length;
    tilesEl.replaceChildren();

    if (docs.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      if (searchQuery.trim()) {
        empty.textContent = `「${searchQuery.trim()}」に一致する資料は見つかりませんでした`;
      } else if (focusTag) {
        empty.textContent = `タグ「${focusTagLabel()}」の資料はありません`;
      } else {
        empty.textContent = EMPTY_MESSAGES[activeFilter];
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
    rowMenu.hidden = true;
    menuDismiss.hidden = true;
    menuDoc = null;
  }

  const LIVE_MENU_ITEMS = ['menu-read-toggle', 'menu-move', 'menu-replace', 'menu-download', 'menu-copy-url', 'menu-ask-ai', 'menu-delete'];
  const TRASH_MENU_ITEMS = ['menu-restore', 'menu-purge'];

  function openRowMenu(doc, anchorBtn) {
    menuDoc = doc;
    const trashed = Boolean(doc.deletedAt);
    for (const id of LIVE_MENU_ITEMS) $(id).hidden = trashed;
    for (const id of TRASH_MENU_ITEMS) $(id).hidden = !trashed;
    $('menu-read-toggle').textContent = doc.isUnread ? '既読にする' : '未読に戻す';
    $('menu-download').href = `/d/${encodeURIComponent(doc.id)}/download`;
    const rect = anchorBtn.getBoundingClientRect();
    rowMenu.hidden = false;
    menuDismiss.hidden = false;
    const menuWidth = rowMenu.offsetWidth || 220;
    const menuHeight = rowMenu.offsetHeight || 180;
    const left = Math.max(10, Math.min(window.innerWidth - menuWidth - 10, rect.right - menuWidth));
    const top = rect.bottom + menuHeight + 12 <= window.innerHeight
      ? rect.bottom + 6
      : Math.max(10, rect.top - menuHeight - 6);
    rowMenu.style.left = `${left}px`;
    rowMenu.style.top = `${top}px`;
  }

  menuDismiss.addEventListener('pointerdown', closeRowMenu);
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
  async function trashDoc(doc) {
    try {
      await api(`/api/owner/documents/${encodeURIComponent(doc.id)}/trash`, {
        method: 'POST',
        body: JSON.stringify({ expectedVersion: doc.version }),
      });
      await loadDocuments();
      showToast(`「${doc.title}」をゴミ箱に移動しました`, { label: '元に戻す', onClick: () => restoreDoc(doc) });
    } catch (error) {
      showToast(error instanceof Error ? error.message : 'ゴミ箱への移動に失敗しました');
    }
  }

  async function restoreDoc(doc) {
    try {
      await api(`/api/owner/documents/${encodeURIComponent(doc.id)}/restore`, {
        method: 'POST',
        body: '{}',
      });
      await loadDocuments();
      showToast(`「${doc.title}」を元に戻しました`);
    } catch (error) {
      showToast(error instanceof Error ? error.message : '元に戻せませんでした');
    }
  }

  // ── Upload / Replace HTML file modal ──
  const MAX_UPLOAD_HTML_BYTES = Number(uploadLimitMb) * 1024 * 1024;
  const uploadBackdrop = $('upload-modal-backdrop');
  const uploadModalTitle = $('upload-modal-title');
  const uploadModalDesc = $('upload-modal-desc');
  const uploadFileInput = $('upload-file-input');
  const uploadDropzone = $('upload-dropzone');
  const uploadDropzoneTitle = $('upload-dropzone-title');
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
  let uploadHtmlText = '';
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
    if (uploadSubmitting || !uploadHtmlText) {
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
    uploadHtmlText = '';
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

  async function handleSelectedHtmlFile(file) {
    if (uploadSubmitting || !file) return;
    const seq = ++uploadFileSeq;
    uploadError.textContent = '';
    // Drop the previous file until this one is read, so submitting meanwhile can't send the old HTML.
    uploadHtmlText = '';
    resetUploadIdempotencyKey();
    updateUploadSubmitState();
    const tooLarge = `HTMLファイルのサイズ上限（${uploadLimitMb}MB）を超えています`;
    if (file.size === 0) return rejectSelectedFile('選択されたファイルが空です');
    if (file.size > MAX_UPLOAD_HTML_BYTES) return rejectSelectedFile(tooLarge);
    let bytes;
    try {
      bytes = await file.arrayBuffer();
    } catch {
      if (seq === uploadFileSeq) rejectSelectedFile('ファイルの読み込みに失敗しました');
      return;
    }
    if (seq !== uploadFileSeq) return;
    let text;
    try {
      // file.text() would silently replace invalid bytes, saving a garbled document.
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return rejectSelectedFile('UTF-8 で保存された HTML ファイルを選択してください（Shift_JIS などには対応していません）');
    }
    if (!/<[a-z!][^>]*>/i.test(text)) return rejectSelectedFile('有効なHTMLタグを含むHTMLファイルを選択してください');
    const byteLength = new TextEncoder().encode(text).byteLength;
    if (byteLength > MAX_UPLOAD_HTML_BYTES) return rejectSelectedFile(tooLarge);
    uploadHtmlText = text;
    uploadDropzone.classList.add('has-file');
    uploadDropzoneTitle.textContent = `${formatFileSize(byteLength)} ・ クリックまたはドロップで変更`;
    uploadFileMeta.textContent = file.name;
    uploadFileMeta.hidden = false;

    if (uploadMode === 'create') {
      const currentTitle = uploadTitleInput.value.trim();
      if (!currentTitle || currentTitle === uploadAutoTitle) {
        const extracted = extractHtmlTitle(text) || file.name.replace(/\.html?$/i, '');
        uploadAutoTitle = extracted;
        uploadTitleInput.value = extracted;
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
    uploadModalTitle.textContent = 'HTMLファイルをアップロード';
    uploadModalDesc.textContent = '自己完結型の HTML ファイルを新しい資料として登録します。';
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
    uploadTitleInput.placeholder = 'HTMLの <title> から自動入力';
    uploadTitleInput.value = '';
    uploadSummaryInput.value = '';
    uploadTagsInput.value = '';
    uploadError.textContent = '';
    setUploadSubmitting(false);
    uploadBackdrop.hidden = false;
    if (initialFile) {
      handleSelectedHtmlFile(initialFile);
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
    uploadModalTitle.textContent = 'HTMLファイルを差し替え';
    uploadModalDesc.textContent = `「${doc.title}」（v${doc.version}）の本文を新しいHTMLファイルで置き換えます。閲覧URL・お気に入りは維持され、未読に戻ります。`;
    uploadProjectFields.hidden = true;
    uploadOptionalFields.hidden = true;
    uploadTitleLabel.textContent = 'タイトル';
    uploadTitleInput.placeholder = doc.title;
    uploadTitleInput.value = doc.title;
    uploadError.textContent = '';
    setUploadSubmitting(false);
    uploadBackdrop.hidden = false;
    uploadDropzone.focus();
  }

  function closeUploadModal() {
    uploadBackdrop.hidden = true;
    uploadTargetDoc = null;
    resetUploadFileSelection();
    setUploadSubmitting(false);
  }

  $('upload-open').addEventListener('click', () => openCreateUploadModal());
  uploadCancel.addEventListener('click', closeUploadModal);
  uploadBackdrop.addEventListener('click', (event) => {
    if (event.target === uploadBackdrop && !uploadSubmitting) closeUploadModal();
  });
  uploadFileInput.addEventListener('change', () => {
    const file = uploadFileInput.files?.[0];
    if (file) handleSelectedHtmlFile(file);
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
    if (file) handleSelectedHtmlFile(file);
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

  uploadSubmit.addEventListener('click', async () => {
    if (uploadSubmitting || !uploadHtmlText) return;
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
          body: JSON.stringify({
            idempotencyKey: uploadIdempotencyKey,
            title,
            project,
            html: uploadHtmlText,
            ...(summary ? { summary } : {}),
            ...(tags.length > 0 ? { tags } : {}),
          }),
        });
        closeUploadModal();
        await loadDocuments();
        showToast(`「${created.title}」を登録しました`);
      } else if (uploadTargetDoc) {
        const nextTitle = uploadTitleInput.value.trim();
        const body = {
          html: uploadHtmlText,
          expectedVersion: uploadTargetDoc.version,
          ...(nextTitle && nextTitle !== uploadTargetDoc.title ? { title: nextTitle } : {}),
        };
        const { document: updated } = await api(`/api/owner/documents/${encodeURIComponent(uploadTargetDoc.id)}/content`, {
          method: 'PUT',
          body: JSON.stringify(body),
        });
        closeUploadModal();
        await loadDocuments();
        showToast(`「${updated.title}」のHTMLを差し替えました（v${updated.version}）`);
      }
    } catch (error) {
      uploadError.textContent = error instanceof Error ? error.message : 'アップロードに失敗しました';
      setUploadSubmitting(false);
    }
  });

  // Allow dropping a .html file directly onto the dashboard to start uploading.
  let windowDragDepth = 0;
  const hasDraggedFiles = (event) => Array.from(event.dataTransfer?.types ?? []).includes('Files');
  const anyModalOpen = () => !uploadBackdrop.hidden || !moveBackdrop.hidden || !deleteBackdrop.hidden;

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
    moveBackdrop.hidden = false;
    moveSelect.focus();
  }

  function closeMoveModal() {
    moveBackdrop.hidden = true;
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
    deleteBackdrop.hidden = false;
    deleteConfirmInput.focus();
  }

  function closeDeleteModal() {
    deleteBackdrop.hidden = true;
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
        body: JSON.stringify({ confirmTitle, expectedVersion: doc.version, expectedTrashGeneration: doc.trashGeneration }),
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

  // ── Search interactions ──
  function setSearching(open) {
    document.body.classList.toggle('searching', open);
    searchToggle.setAttribute('aria-expanded', String(open));
    searchToggle.setAttribute('aria-label', open ? '検索を閉じる' : '資料を検索');
    searchInput.tabIndex = open ? 0 : -1;
    if (open) searchInput.focus();
  }

  function scheduleSearch(value) {
    pendingList?.abort();
    searchQuery = value;
    document.body.classList.toggle('has-query', value.trim() !== '');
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

  searchToggle.addEventListener('mousedown', (event) => {
    // Keep the search input focused until click runs, so blur doesn't close and reopen on click.
    if (document.body.classList.contains('searching')) event.preventDefault();
  });
  searchToggle.addEventListener('click', () => {
    if (document.body.classList.contains('searching')) closeSearch();
    else setSearching(true);
  });
  searchClear.addEventListener('click', () => {
    searchInput.value = '';
    scheduleSearch('');
    searchInput.focus();
  });
  searchInput.addEventListener('input', (event) => scheduleSearch(event.target.value));
  searchInput.addEventListener('blur', (event) => {
    if (event.relatedTarget === searchToggle) return;
    if (searchInput.value.trim() === '') setSearching(false);
  });

  $('brand').addEventListener('click', () => {
    setView(false);
    projectFocus = null;
    focusTag = null;
    setActiveFilter('all');
    setSearching(false);
    if (searchQuery) {
      clearTimeout(searchTimer);
      searchInput.value = '';
      searchQuery = '';
      document.body.classList.remove('has-query');
      loadDocuments();
    } else {
      render();
    }
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  window.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (!rowMenu.hidden) { closeRowMenu(); return; }
      if (!uploadBackdrop.hidden) { if (!uploadSubmitting) closeUploadModal(); return; }
      if (!moveBackdrop.hidden) { closeMoveModal(); return; }
      if (!deleteBackdrop.hidden) { closeDeleteModal(); return; }
      if (event.target === searchInput) { closeSearch(); return; }
      if (projectFocus || focusTag) { leaveFocus(); return; }
    }
    if (event.key === '/' && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const tag = event.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      event.preventDefault();
      setSearching(true);
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      loadDocuments({ revalidate: true });
    }
  });

  loadDocuments();
})();
