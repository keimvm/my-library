/**
 * Derived from HTML共有くん (https://github.com/minorun365/html-share) web/app/index.html
 * Copyright 2026 Minoru Onda
 * Licensed under the Apache License, Version 2.0.
 *
 * Modifications for My Library (2026):
 * - Rebuilt the console as a list beside the open document. Documents load from the console origin
 *   into frames that start when the reader opens them and stay alive while moving between them.
 * - Sync the list toggle with keyboard access and ignore a second press where it just was.
 * - Read one unread document after the other from the bar or the keyboard, with undo for each step.
 * - Run undo requests in order per document, keeping the last saved state even after its row disappears.
 * - Register consecutive marks for pagehide and keep removals behind outstanding undo requests.
 * - Report a cancelled removal with a failed move and keep explicit choices across trash previews.
 * - Leaving the plain list for a search, project, tag or the trash remembers the place to return to.
 * - Preserve the requested pages, visible rows and keyboard focus through concurrent updates.
 * - Carry the chosen row across interrupted reloads, nested searches and failed background refreshes.
 * - Give an enlarged figure time to finish closing before detaching its document.
 * - Keep a document chosen beside the list open on a turn to portrait, without promoting automatic previews.
 * - Keep uploads selected and let only the latest layout change finish a pending turn.
 * - Load filtered pages from D1 and restore the view after a reload or a visit to a document's own page.
 * - Split page loading, rows, dates, search, menus, uploads, moves, trash and swipes by responsibility.
 * - Mark only the version on screen as read, and send each document's state changes in order.
 * - Extracted console application script from web/index.html into an external asset so ADMIN_CSP
 *   can drop \x27unsafe-inline\x27 from script-src.
 * - Revalidate the open list on return, and replace the list with a retry prompt when loading it fails.
 * - Upload and replace PDFs as binary files, and reject non-UTF-8 HTML.
 * - Open PDFs from the console origin, except in an iPhone or iPad home-screen app.
 * - Keep the row and the bar of an open document readable on any color it brings.
 */
(() => {
  const $ = (id) => document.getElementById(id);

  const { jstDate, dayNumber, dateGroup, fmtDateTime, shortTime } = createJstDates();

  const app = $('app');
  const listEl = $('list');
  const scroller = $('scroll');
  const chipsEl = $('chips');
  const tilesEl = $('tiles');
  const pane = $('pane');
  const bar = $('reader-bar');
  const stage = $('stage');
  const searchInput = $('q');
  const toastEl = $('toast');

  const { trashRetentionDays } = document.documentElement.dataset;
  const OWNER_HEADER = { 'x-my-library-client': 'console' };
  const small = matchMedia('(max-width: 759px)');
  const phone = matchMedia('(max-width: 759px) and (hover: none)');
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  // The server rewrites this query to the display mode chosen here (src/shared/theme.ts).
  const isDark = matchMedia('(prefers-color-scheme: dark)').matches;
  // An iPhone or iPad gives a home-screen app no controls of its own, not even a way back.
  const isHomeScreenApp = navigator.standalone === true;
  const isStandaloneApp = isHomeScreenApp || matchMedia('(display-mode: standalone)').matches;

  const FILTER_STORAGE_KEY = 'my-library:active-filter';
  const LAST_OPEN_KEY = 'my-library:last-open';
  const VIEW_KEY = 'my-library:view';
  const STARTING_KEY = 'my-library:starting';
  const FILTER_LABELS = { all: 'すべて', unread: '未読', favorite: 'お気に入り' };

  const EMPTY_MESSAGES = {
    all: '資料はまだ登録されていません。上の「＋」からHTMLまたはPDFを追加できます。',
    unread: '未読の資料はありません',
    favorite: 'お気に入りの資料はありません',
    trash: `ゴミ箱は空です。削除した資料はここに${trashRetentionDays}日間保管され、その後自動で完全に削除されます。`,
  };

  /** Browsers can disable storage. The console then works without remembering anything. */
  function readStorage(storage, key) {
    try {
      return window[storage].getItem(key);
    } catch {
      return null;
    }
  }

  function writeStorage(storage, key, value) {
    try {
      window[storage].setItem(key, value);
    } catch {
      // Private browsing or a full storage.
    }
  }

  const savedFilter = readStorage('localStorage', FILTER_STORAGE_KEY);
  /** What the list shows. `filter` is a tab or the trash; a project or tag and the search combine with a tab. */
  const view = {
    filter: Object.hasOwn(FILTER_LABELS, savedFilter ?? '') ? savedFilter : 'all',
    byProject: false, project: null, tag: null, query: '',
  };
  const inTrash = () => view.filter === 'trash';
  const isPlain = () => !view.query && !view.project && !view.tag && view.filter === 'all';

  const pages = createDocumentPages(apiResponse);
  let list = { documents: [], projects: [], groups: [], pages: 0, unread: 0 };
  let pendingList = null;
  let listError = null; // message of the last failed list load; the in-memory list is then stale
  let waitingForList = false;
  let searchTimer = null;
  let cards = null;
  let cardController = null;
  let rowTools = null;
  let renderedDay = null;
  let tabCounts = null; // { scope, all, unread, favorite }
  let trashCount = null;
  const expandedProjects = new Set();

  let current = null; // the open document
  let currentIndex = 0; // the place of its row
  let around = []; // the documents in the list when its row was last there
  let picked = false; // the reader chose the open document, so returning to a list keeps it
  let chosenBeside = null; // the last explicit choice beside the list, even across a temporary search preview
  let sought = null; // the open document's id, while its row has yet to be reached
  let reading = false; // on a phone the document covers the list
  let wide = false;
  /** What to do once the requested list is on screen: { returnId, depth, run }. */
  let arrival = null;
  // Places to return to: before a filter, before a search and before the trash.
  const places = { filter: null, search: null, trash: null };

  // ── Requests and notices ──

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

  /** The document is gone or no longer what it was, so the same request would be refused again. */
  const isRefused = (error) => error.status === 404 || error.status === 409;

  const UNDO_LIMIT = 20;
  const undos = [];
  const undoQueues = new Map();
  let steps = 0;
  let toastTimer = null;
  let toastAction = null;

  function hideToast() {
    clearTimeout(toastTimer);
    toastEl.hidden = true;
  }

  /** Does what a notice offers. `isRetry`: it has been tried before, so the reader can be elsewhere by now. */
  function perform(action, isRetry = false) {
    hideToast();
    if (!action.step) action.onClick(isRetry);
    else if (canUndo(action) || (isRetry && action.retryable)) {
      // Reserve the step at the keypress, even when another undo is still waiting for the server.
      action.retryable = false;
      forgetUndo(action);
      const queue = undoQueues.get(action.id) ?? [];
      const previous = queue.at(-1);
      const step = { action };
      queue.push(step);
      undoQueues.set(action.id, queue);
      step.saved = runUndo(queue, step, previous, isRetry);
    }
    // A notice about unsaved changes that lay under this one gets its turn, unless another follows.
    if (toastEl.hidden && unsaved.size) showUnsaved();
  }
  const undo = () => undos.length && perform(undos.at(-1));

  const isMark = (action) => action.kind === 'favorite' || action.kind === 'read';
  /** A failed restore blocks every step behind it. Other failures can be retried independently. */
  async function runUndo(queue, step, previous, isRetry) {
    const { action } = step;
    const stillHere = watchReader();
    try {
      // patchDocState already sends consecutive marks in order. Register both at the keypress so the
      // list reflects them at once and the last change of each kind survives pagehide.
      if (previous && !(isMark(action) && previous.savingMark)) {
        if (await previous.saved === 'still-trashed') {
          returnUndo(action);
          return 'still-trashed';
        }
      }
      step.savingMark = isMark(action);
      const result = await action.onClick(isRetry || !stillHere(), step);
      // A refused move cannot be retried, but still cancels a removal waiting for it.
      if (action.kind === 'move' && result === null) return false;
      if (result !== false) return true;
      // A second undo of the same kind has a different destination. Never offer the interim one.
      if (action.kind !== 'trash' && queue.some((other) => other !== step && other.action.kind === action.kind)) return true;
      // A notice can still offer this retry after twenty newer actions have pushed it out of the history.
      action.retryable = true;
      returnUndo(action);
      return action.kind === 'trash' ? 'still-trashed' : false;
    } finally {
      queue.splice(queue.indexOf(step), 1);
      if (!queue.length) undoQueues.delete(action.id);
    }
  }

  /** Noted as soon as a change is made, not once it is saved: ⌘Z takes changes back in their order. */
  function noteUndo(action) {
    action.step = ++steps;
    returnUndo(action);
    return action;
  }
  /** An undo that failed goes back to its place, also when another one failed before it. */
  function returnUndo(action) {
    const index = undos.findIndex(({ step }) => step > action.step);
    undos.splice(index < 0 ? undos.length : index, 0, action);
    if (undos.length > UNDO_LIMIT) undos.shift();
  }
  const canUndo = (action) => undos.includes(action);
  function forgetUndo(action) {
    if (canUndo(action)) undos.splice(undos.indexOf(action), 1);
  }

  // On a touch screen the last thing tapped counts as hovered for good.
  const canHover = matchMedia('(hover: hover)').matches;
  /** The notice goes away on its own, but not from under the pointer and not while nobody can see it. */
  function hideToastLater() {
    clearTimeout(toastTimer);
    const duration = !toastAction ? 3500 : toastAction.one && small.matches ? 4000 : 8000;
    toastTimer = setTimeout(function hide() {
      if (document.visibilityState === 'hidden') return;
      if (toastEl.matches(canHover ? ':hover, :focus-within' : ':focus-within')) toastTimer = setTimeout(hide, 1000);
      else leaveToast();
    }, duration);
  }
  /** The reader is done with this notice. One about unsaved changes that lay under it gets its turn. */
  function leaveToast() {
    hideToast();
    if (toastAction?.isUnsaved) unsaved.clear();
    else if (unsaved.size) showUnsaved();
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !toastEl.hidden) hideToastLater();
  });

  function showToast(message, action = null) {
    const text = document.createElement('span');
    text.textContent = message;
    text.classList.toggle('one', Boolean(action?.one));
    toastEl.replaceChildren(text);
    toastAction = action;
    if (action) {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = action.label;
      button.addEventListener('click', () => perform(action));
      toastEl.append(button);
    }
    toastEl.hidden = false;
    hideToastLater();
  }

  // ── Loading the list ──

  const findDoc = (id) => list.documents.find((doc) => doc.id === id)
    ?? (list.returnDocument?.id === id ? list.returnDocument : null);
  const rows = () => [...tilesEl.querySelectorAll('.row-wrap')];
  const rowDoc = (row) => row && findDoc(row.dataset.docId);
  const rowFor = (id) => tilesEl.querySelector(`.row-wrap[data-doc-id="${CSS.escape(id)}"]`);
  const currentRow = () => current && rowFor(current.id);

  async function loadDocuments(options = {}) {
    const { revalidate = false, depth, retry = true, continuation = false } = options;
    clearTimeout(searchTimer);
    pendingList?.controller.abort();
    const controller = new AbortController();
    const { signal } = controller;
    const params = pages.parameters(view);
    const sameList = params === list.params;
    const request = {
      controller, continuation, depth: depth ?? arrival?.depth ?? (sameList ? pages.depth(list) : null),
    };
    const answered = new Promise((resolve) => { request.finish = resolve; });
    request.answered = answered;
    pendingList = request;
    const usable = sameList && !waitingForList && !listError;
    const keepView = usable && (continuation || revalidate);
    if (!sameList || waitingForList) {
      waitingForList = true;
      render();
    }
    try {
      const etag = revalidate && usable ? list.etag : null;
      const data = await pages.open(params, {
        // Scrolling can bring in further pages meanwhile.
        signal, etag, depth: () => pages.deeper(request.depth, params === list.params ? pages.depth(list) : null),
        // Revalidate the same first-page URL, including the document asked for last time.
        returnId: arrival?.returnId ?? (etag ? list.returnId : current?.id),
      });
      if (signal.aborted) return false;
      if (!data) {
        // A new JST day changes the headings; trash countdowns can change within a day.
        if (dayNumber(renderedDay) !== dayNumber(jstDate(new Date())) || list.inTrash) renderMoving();
        arrive();
        return true;
      }
      if (view.project && !data.projects.some((project) => project.id === view.project.id)) {
        view.project = null;
        return loadDocuments();
      }
      // Another device can have changed the open document, which need not be in this list.
      const missing = current && (!current.deletedAt || data.inTrash)
        && ![...data.documents, data.returnDocument].some((doc) => doc?.id === current.id) ? current : null;
      const open = missing && await refetch(missing.id, data.inTrash ? 'trash' : 'all', signal);
      if (signal.aborted) return false;
      const removal = missing && !open && current === missing && !leaving.has(missing.id) ? beforeRemoval(missing) : null;
      waitingForList = false;
      listError = null;
      list = data;
      if (open && open.id === current?.id) current = open;
      trashCount = list.counts?.trash ?? trashCount;
      if (current) current = findDoc(current.id) ?? current;
      renderNewer();
      if (usable) renderMoving();
      else render();
      arrive();
      if (removal) {
        const what = missing.deletedAt ? '完全に削除されました' : '別の端末でゴミ箱に移動されたか、削除されました';
        if (!small.matches || reading) showToast(`「${missing.title}」は${what}`);
        await removal.done();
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
      // The message takes the place of the list. A second try goes back to where the reader was.
      if (usable) {
        const { top, anchor } = place();
        const covered = reading;
        const then = arrival?.run;
        arrival = {
          ...arrival, place: { ...arrival?.place, top, anchor },
          run() {
            returnToTop({ top, anchor });
            then?.();
            // Back could not show the row while the retry button stood in for the list.
            if (covered && !reading && small.matches) showRow(currentRow());
          },
        };
      }
      waitingForList = false;
      list.etag = null;
      console.error(error);
      // The kept list may belong to another query (e.g. a search just closed), so never show it as current.
      listError = error instanceof Error ? error.message : '一覧の読み込みに失敗しました';
      render();
      return false;
    } finally {
      if (pendingList === request) {
        pendingList = null;
        // Without a document there is nothing to show in full view.
        if (wide && !current) setWide(false);
      }
      request.finish();
    }
  }

  /** Loads the list again and waits for it, or for what the reader asked for in the meantime. */
  async function loadLatest() {
    await loadDocuments();
    while (pendingList) await pendingList.answered;
  }

  /** One document as it is now, or nothing when it is no longer in the library. The trash finds both kinds. */
  async function refetch(id, filter, signal) {
    const params = new URLSearchParams({ view: 'console', filter, limit: '1', returnId: id });
    return (await api(`/api/owner/documents?${params}`, { signal })).returnDocument;
  }

  function arrive() {
    const target = arrival;
    arrival = null;
    target?.run();
  }

  /** A new list cancels the pending return to the reader, including its step in the phone's history. */
  function changeDestination(target) {
    if (arrival?.isRestoring && !reading && history.state?.reading) leaveReading();
    arrival = target;
  }

  // ── Read and favorite: shown at once, sent in order, taken back when the server refuses ──

  const stateQueues = new Map(); // for each document the last change of each kind, in their order
  const favoriteIntents = new Map();
  const readIntents = new Map();
  const isFavorite = (doc) => favoriteIntents.get(doc.id)?.isFavorite ?? doc.isFavorite;
  const isUnread = (doc) => readIntents.has(doc.id) ? !readIntents.get(doc.id).isRead : doc.isUnread;

  function matchesFilter(doc) {
    if (view.filter === 'unread') return doc.isUnread;
    if (view.filter === 'favorite') return doc.isFavorite || favoriteIntents.has(doc.id);
    return view.filter === 'all';
  }

  function refreshDoc(id) {
    const row = rowFor(id);
    if (row) rowTools.updateRow(row, findDoc(id));
    renderChips();
    renderBar();
  }

  /** Never writes into a document: what was started for one version, like a replacement, must not turn to the next. */
  function swapDoc(target, updated) {
    for (const { documents } of [target, ...target.groups]) {
      const index = documents.findIndex((doc) => doc.id === updated.id);
      if (index >= 0) documents[index] = { ...documents[index], ...updated };
    }
  }

  function replaceDocInState(updated) {
    list.etag = null;
    for (const place of Object.values(places)) {
      for (const name of ['doc', 'kept']) {
        if (place?.[name]?.id === updated.id) place[name] = { ...place[name], ...updated };
      }
      if (!place?.list) continue;
      place.list.etag = null;
      swapDoc(place.list, updated);
    }
    if (current?.id === updated.id) current = { ...current, ...updated };
    trail = trail.map((doc) => doc.id === updated.id ? { ...doc, ...updated } : doc);
    if (listError || waitingForList) return loadDocuments();
    const doc = list.documents.find((item) => item.id === updated.id);
    const isSame = doc?.version === updated.version && doc?.projectId === updated.projectId;
    // The list on screen follows at once. Until a new one arrives it still decides what is next.
    if (doc) updateDocInList(doc, updated);
    if (pendingList) {
      // A state change invalidates the in-flight snapshot, but the reader still needs the same pages.
      const { depth, continuation } = pendingList;
      return loadDocuments({ revalidate: true, depth, continuation });
    }
    // A move, edit, or change in filter membership affects the page boundaries and totals.
    if (!isSame || !matchesFilter(updated)) return loadDocuments();
  }

  function updateDocInList(doc, updated) {
    const unread = Number(updated.isUnread) - Number(doc.isUnread);
    const favorite = Number(updated.isFavorite) - Number(doc.isFavorite);
    for (const counts of [list.counts, list.scopeCounts]) {
      if (!counts) continue;
      counts.unread += unread;
      counts.favorite += favorite;
    }
    const group = list.groups.find((item) => item.projectId === doc.projectId);
    for (const target of [list, group]) if (target) target.unread += unread;
    swapDoc(list, updated);
    if (current?.id === doc.id) current = findDoc(doc.id);
    refreshDoc(doc.id);
  }

  // Changes that are not saved yet. A request that outlives the page (`keepalive`) cannot be called off any
  // more and could arrive after a later one. So only the last state of each document goes out that way, and
  // the next one waits for its answer. Only the end of the page leaves no time for that.
  const openChanges = new Set();
  const outliving = new Set();
  const finishSaving = (isEnding) => openChanges.forEach((finish) => finish(isEnding));
  window.addEventListener('pagehide', () => finishSaving(true));

  // What could not be saved, until it is tried again or the reader is done with its notice. Reading goes on
  // meanwhile, so the notice of the next step can cover it.
  const unsaved = new Map();
  const kindsOf = (id) => [`read ${id}`, `favorite ${id}`];

  /** They were settled in another way, so the notice must not offer them any more. */
  function forgetUnsaved(...kinds) {
    const known = unsaved.size;
    for (const kind of kinds) unsaved.delete(kind);
    if (unsaved.size === known || toastEl.hidden || !toastAction?.isUnsaved) return;
    if (unsaved.size) showUnsaved();
    else hideToast();
  }

  /** One notice names all of them and tries them all again. */
  function showUnsaved() {
    const failures = [...unsaved.values()];
    const [{ doc, message }] = failures;
    const titles = [...new Set(failures.map((failure) => failure.doc.title))];
    const names = titles.slice(0, 2).map((title) => `「${title}」`).join('') + (titles.length > 2 ? `ほか${titles.length - 2}件` : '');
    const { outcome } = failures.find((failure) => failure.outcome) ?? {};
    const text = failures.length > 1 ? `${names}の状態を保存できませんでした` : about(doc, 'の') + message;
    showToast(outcome ? `${text}。${outcome}` : text, {
      label: '再試行', isUnsaved: true,
      onClick() {
        const again = [...unsaved.values()];
        unsaved.clear();
        for (const { retry } of again) retry();
      },
    });
  }

  /** Waits for what is being saved about a document. When that fails, `outcome` tells what did not follow. */
  async function stateSaved(doc, outcome) {
    const results = new Map();
    // A mark queued behind a move has yet to reach stateQueues. Take a snapshot now: waiting for an
    // undo of the removal itself would leave each request waiting for the other.
    const pending = [...undoQueues.get(doc.id) ?? []];
    const move = pending.findLast(({ action }) => action.kind === 'move');
    if (move) move.outcome = outcome;
    // The reader knew of what had failed before.
    const known = [...stateQueues.get(doc.id)?.values() ?? []].filter((change) => change.isDone);
    // Another change can be made in the meantime. What counts is the last one of each kind.
    while (stateQueues.has(doc.id) || pending.length) {
      for (const [kind, change] of [...stateQueues.get(doc.id) ?? []]) {
        if (!known.includes(change)) results.set(kind, await change.saved);
      }
      const step = pending.shift();
      if (step) {
        const result = await step.saved;
        if (result === 'still-trashed') return false;
        if (isMark(step.action)) results.set(`${step.action.kind} ${doc.id}`, result);
        else if (!result) return false;
      }
    }
    if (![...results.values()].includes(false)) return true;
    const failure = kindsOf(doc.id).map((kind) => unsaved.get(kind)).find(Boolean);
    if (failure) {
      failure.outcome = outcome;
      showUnsaved();
    } else {
      showToast(`「${doc.title}」の状態を保存できなかったため、${outcome}`);
    }
    return false;
  }

  /**
   * Resolves to the saved document when the change took effect, to false when it could not be saved, and to null when a
   * later change took its place, the document is gone or the server knows a newer version. A notice tells
   * about it and offers to `retry`, which takes the same steps as the first time.
   */
  function patchDocState(doc, body, retry) {
    const isStar = 'isFavorite' in body;
    const intents = isStar ? favoriteIntents : readIntents;
    const kind = `${isStar ? 'favorite' : 'read'} ${doc.id}`;
    forgetUnsaved(kind);
    intents.set(doc.id, body);
    refreshDoc(doc.id);
    const send = (options) => api(`/api/owner/documents/${encodeURIComponent(doc.id)}/state`, {
      method: 'PATCH', body: JSON.stringify(body), ...options,
    });
    const controller = new AbortController();
    let last = null;
    const finish = (isEnding = false) => {
      if (last || (outliving.has(kind) && !isEnding)) return;
      controller.abort();
      if (intents.get(doc.id) !== body) return;
      outliving.add(kind);
      last = send({ keepalive: true }).finally(() => outliving.delete(kind));
    };
    openChanges.add(finish);
    const queue = stateQueues.get(doc.id) ?? new Map();
    const lastInQueue = () => [...queue.values()].at(-1)?.saved;
    const next = Promise.resolve(lastInQueue()).then(async () => {
      let updated;
      if (document.visibilityState === 'hidden') finish();
      try {
        ({ document: updated } = await (last ?? send({ signal: controller.signal }).catch((error) => {
          if (last) return last;
          throw error;
        })));
      } catch (error) {
        if (intents.get(doc.id) !== body) return null;
        intents.delete(doc.id);
        const shown = list.documents.find((item) => item.id === doc.id);
        if (shown && !listError && !waitingForList && !matchesFilter(shown)) await loadDocuments();
        else refreshDoc(doc.id);
        const detail = error instanceof Error ? `（${error.message}）` : '';
        const message = (isStar ? 'お気に入りを保存できず、元に戻しました' : '既読状態を保存できませんでした') + detail;
        if (isRefused(error)) {
          showToast(about(doc, 'の') + message);
          loadDocuments({ revalidate: true });
          return null;
        }
        unsaved.set(kind, { doc, message, retry });
        showUnsaved();
        return false;
      }
      const latest = intents.get(doc.id) === body;
      if (latest) intents.delete(doc.id);
      await replaceDocInState(updated);
      const isStale = Boolean(body.isRead && updated.isUnread);
      if (latest && isStale) showToast(`${about(doc, 'は') || '資料が'}更新されていたため既読にしませんでした。最新版を確認してください`);
      return isStale ? null : updated;
    });
    const change = { saved: next, isDone: false };
    queue.delete(kind);
    stateQueues.set(doc.id, queue.set(kind, change));
    next.finally(() => {
      change.isDone = true;
      openChanges.delete(finish);
      if (lastInQueue() === next) stateQueues.delete(doc.id);
    });
    return next;
  }

  /** Names the document in a notice when the reader is already in the next one. */
  const about = (doc, particle) => current?.id === doc.id ? '' : `「${doc.title}」${particle}`;

  /** The way back, for the notice and for ⌘Z. `revert` sends the change and gets the way to try it again. */
  function createUndo(doc, kind, revert) {
    const action = {
      id: doc.id, kind, label: '元に戻す',
      onClick(isRetry) {
        const undone = revert(() => perform(action, true), isRetry);
        showToast('元に戻しました');
        return undone;
      },
    };
    return action;
  }

  /** Announces a change at once. When it is not saved, there is nothing to undo until it is tried again. */
  function change(doc, patch, back, message) {
    const action = createUndo(doc, 'isFavorite' in patch ? 'favorite' : 'read', (retry) => patchDocState(doc, back, retry));
    async function make(isRetry) {
      const saved = patchDocState(doc, patch, () => make(true));
      showToast((isRetry ? about(doc, 'を') : '') + message, noteUndo(action));
      if (!await saved) forgetUndo(action);
    }
    make(false);
  }

  /** A read mark is about the version that was seen, also when it is tried again later. */
  const readMark = (doc, readUpdatedAt = updatedAtOnScreen(doc)) => ({ isRead: true, readUpdatedAt });

  function setRead(doc, isRead) {
    if (isRead) return change(doc, readMark(doc), { isRead: false }, '既読にしました');
    // The latest version had been read, whichever is on screen.
    change(doc, { isRead: false }, readMark(doc, doc.isRead ? doc.updatedAt : undefined), '未読に戻しました');
  }

  const setFavorite = (doc, favorite) => change(
    doc, { isFavorite: favorite }, { isFavorite: !favorite }, favorite ? 'お気に入りに入れました' : 'お気に入りから外しました');
  const toggleFavorite = (doc) => setFavorite(doc, !isFavorite(doc));

  // ── Drawing the list ──

  const scopeName = () => view.project?.name ?? (view.tag ? `#${view.tag}` : '');
  const scopeKey = () => JSON.stringify([view.project?.id, view.tag, view.query.trim()]);

  function renderChips() {
    const query = view.query.trim();
    const trash = inTrash();
    if (!waitingForList && !listError && !trash) {
      const counts = !query ? { ...(list.scopeCounts ?? list.counts) }
        : view.filter === 'all' ? { all: list.total, unread: list.unread } : { [view.filter]: list.total };
      // A search knows only some of the numbers.
      for (const doc of list.documents) {
        if ('unread' in counts) counts.unread += Number(isUnread(doc)) - Number(doc.isUnread);
        if ('favorite' in counts) counts.favorite += Number(isFavorite(doc)) - Number(doc.isFavorite);
      }
      tabCounts = { ...counts, scope: scopeKey() };
    }
    const counts = tabCounts?.scope === scopeKey() && !listError ? tabCounts : {};
    chipsEl.classList.toggle('only', trash);
    chipsEl.classList.toggle('found', Boolean(query));
    for (const id of ['trash-close', 'trash-title']) $(id).hidden = !trash;
    chipsEl.querySelector('#trash-title .n').textContent = trashCount ?? '';
    document.querySelector('#menu-trash .n').textContent = trashCount ?? '';
    for (const chip of chipsEl.querySelectorAll('.chip')) {
      const { filter } = chip.dataset;
      const pressed = view.filter === filter;
      chip.hidden = trash;
      chip.setAttribute('aria-pressed', String(pressed));
      const total = chip.querySelector('.n');
      const shown = filter === 'unread' || pressed || (filter === 'all' && Boolean(query));
      total.hidden = !shown || counts[filter] === undefined;
      total.textContent = counts[filter] ?? '';
    }
    const scope = scopeName();
    $('scope').hidden = trash;
    $('scope').classList.toggle('set', Boolean(scope));
    $('scope-clear').hidden = !scope;
    const open = $('scope-open');
    open.querySelector('span').textContent = scope || (view.byProject ? 'プロジェクト別' : 'プロジェクト');
    open.setAttribute('aria-label', scope ? `絞り込み: ${scope}` : 'プロジェクトとタグで絞り込む');
    searchInput.placeholder = scope && !trash ? `${scope}を検索` : 'My Library を検索';
    fitChips();
  }

  const NAME_ROOM = 56;
  /** A long project name is cut. Only when hardly any of it is left does the favorites tab make room, then the numbers. */
  function fitChips() {
    chipsEl.classList.remove('less', 'least');
    if (!scopeName() || inTrash()) return;
    const name = $('scope-open').querySelector('span');
    const range = document.createRange();
    range.selectNodeContents(name);
    const isLost = () => {
      const { width } = name.getBoundingClientRect();
      return width < NAME_ROOM && range.getBoundingClientRect().width > width + .1;
    };
    for (const step of ['less', 'least']) if (isLost()) chipsEl.classList.add(step);
  }

  function renderTitle() {
    const query = view.query.trim();
    const title = inTrash() ? 'ゴミ箱' : query ? '検索結果'
      : [scopeName(), view.filter === 'all' ? '' : FILTER_LABELS[view.filter]].filter(Boolean).join(' / ') || 'すべての資料';
    const message = waitingForList ? (query ? `「${query}」を検索中…` : '一覧を読み込み中…')
      : listError ?? `${title}、${list.total}件`;
    $('list-title').textContent = title;
    $('list-count').textContent = waitingForList || listError ? '' : `${list.total}件`;
    if ($('announce').textContent !== message) $('announce').textContent = message;
    return message;
  }

  function showMessage(message, className = 'empty', button = null) {
    const box = document.createElement('div');
    box.className = className;
    const text = document.createElement('p');
    text.textContent = message;
    box.append(text);
    if (button) {
      const action = document.createElement('button');
      action.type = 'button';
      action.textContent = button.label;
      action.addEventListener('click', button.onClick);
      box.append(action);
    }
    tilesEl.replaceChildren(box);
    return box;
  }

  function renderEmpty() {
    const query = view.query.trim();
    const scope = scopeName();
    if (inTrash()) {
      showMessage(EMPTY_MESSAGES.trash);
    } else if (query) {
      const narrowed = [scope, view.filter === 'all' ? '' : FILTER_LABELS[view.filter]].filter(Boolean).join(' / ');
      const box = showMessage(narrowed ? `${narrowed} の中に「${query}」はありません` : `「${query}」に一致する資料は見つかりませんでした`,
        'empty', { label: '検索を終了', onClick: endSearch });
      if (narrowed) offerWholeLibrary(box, query);
    } else if (scope) {
      const message = view.filter === 'all' ? `${scope} の資料はありません` : EMPTY_MESSAGES[view.filter];
      showMessage(message, 'empty', { label: '絞り込みを解除', onClick: clearScope });
    } else {
      showMessage(EMPTY_MESSAGES[view.filter], 'empty',
        view.filter === 'all' ? null : { label: 'すべての資料を見る', onClick: () => chooseTab('all') });
    }
  }

  async function offerWholeLibrary(box, query) {
    const params = new URLSearchParams({ view: 'console', q: query, filter: 'all', limit: '1' });
    const { total } = await api(`/api/owner/documents?${params}`).catch((error) => {
      console.error(error);
      return { total: 0 };
    });
    if (!total || !box.isConnected) return;
    const button = box.querySelector('button').cloneNode();
    button.textContent = `すべての資料から探す（${total} 件）`;
    button.addEventListener('click', () => {
      Object.assign(view, { filter: 'all', project: null, tag: null });
      places.search = { ...places.search, view: { ...view, query: '' }, list: null, depth: null, top: 0 };
      changeDestination({ run: openBestMatch });
      loadDocuments();
    });
    box.querySelector('p').after(button);
  }

  let drawing = false;
  const fitted = new WeakSet();

  function afterRows() {
    if (drawing) return;
    const fresh = rows().filter((row) => !fitted.has(row));
    fitTitles(fresh);
    for (const row of fresh) fitted.add(row);
    mark();
    markHeading();
    renderBar();
  }

  function render() {
    cardController?.abort();
    cardController = new AbortController();
    cards = null;
    dismissSwipe();
    renderedDay = jstDate(new Date());
    tilesEl.setAttribute('aria-busy', String(waitingForList));
    renderChips();
    const message = renderTitle();
    if (waitingForList) {
      showMessage(message, 'waiting');
    } else if (listError) {
      showMessage(listError, 'empty', { label: '再読み込み', onClick: () => loadDocuments() });
    } else if (!list.documents.length) {
      renderEmpty();
    } else {
      const query = view.query.trim();
      rowTools = createRows({
        highlight: createHighlighter(query), tags: (doc) => Array.isArray(doc.tags) ? doc.tags : [],
        dates: { fmtDateTime, shortTime }, today: renderedDay, byProject: list.groups.length > 0, query,
        focusTag: view.tag, projectFocus: view.project, trashed: list.inTrash,
        documentHref, restoreDoc: pressRestore, isUnread, isFavorite,
      });
      tilesEl.replaceChildren();
      drawing = true;
      cards = renderCards({
        list, pages, tilesEl, scroller, signal: cardController.signal, expandedProjects, trashRetentionDays,
        loadDocuments, showToast, createRow: rowTools.createRow, dateLabel: (iso) => dateGroup(iso, renderedDay),
        openHeadings, onRows: afterRows,
      });
      drawing = false;
    }
    afterRows();
  }

  /** Draws the same list again: what the reader sees stays in place, and moved rows glide. */
  function renderMoving() {
    const before = new Map(reducedMotion.matches ? []
      : rows().map((row) => [row.dataset.docId, row.getBoundingClientRect().top]));
    renderAtCurrentRow({ tilesEl, scroller, rowFor, render });
    for (const row of before.size ? rows() : []) {
      const delta = before.get(row.dataset.docId) - row.getBoundingClientRect().top;
      if (Math.abs(delta) > 1 && Math.abs(delta) < 240) {
        row.animate([{ transform: `translateY(${delta}px)` }, { transform: 'none' }],
          { duration: 220, easing: 'cubic-bezier(.2,.7,.2,1)' });
      }
    }
  }

  /** Only the heading of the period in view shows that it opens the list of periods. */
  function markHeading() {
    const line = scroller.getBoundingClientRect().top + (small.matches ? 0 : chipsEl.offsetHeight) + 2;
    let here = null;
    for (const section of tilesEl.querySelectorAll('.theme')) {
      section.classList.remove('here');
      if (!here || section.getBoundingClientRect().top <= line) here = section;
    }
    here?.classList.add('here');
  }
  scroller.addEventListener('scroll', () => requestAnimationFrame(markHeading), { passive: true });

  let listWidth = listEl.offsetWidth;
  new ResizeObserver(() => {
    if (listEl.offsetWidth === listWidth) return;
    listWidth = listEl.offsetWidth;
    fitTitles(rows());
    fitChips();
    markHeading();
  }).observe(listEl);

  /** Shows which row is open, and leaves one tab stop in the list beside a document. */
  function mark() {
    const all = rows();
    const row = currentRow();
    const index = all.indexOf(row);
    if (index >= 0) {
      currentIndex = index;
      around = all.map((item) => item.dataset.docId);
    }
    const everyRow = small.matches || inTrash();
    for (const item of all) {
      const here = item === row;
      item.classList.toggle('now', here);
      const link = item.querySelector('a.row');
      if (here) link.setAttribute('aria-current', 'true');
      else link.removeAttribute('aria-current');
      const stop = everyRow || here || (!row && item === all[0]);
      for (const control of [link, item.querySelector('.row-more')]) control.tabIndex = stop ? 0 : -1;
    }
    return row;
  }

  /** Keeps the open row clear of the notice at the foot of the list, with the next one in sight. */
  const FOOT = 120;
  function reveal(row, foot = FOOT) {
    const { top, bottom } = row.getBoundingClientRect();
    const frame = scroller.getBoundingClientRect();
    const head = (small.matches ? 0 : chipsEl.offsetHeight) + (tilesEl.querySelector('.dhead, .th') ? 30 : 0);
    if (top < frame.top + head && bottom + scroller.scrollTop < frame.bottom - foot) scroller.scrollTop = 0;
    else if (top < frame.top + head) scroller.scrollTop += top - frame.top - head;
    else if (bottom > frame.bottom - foot) scroller.scrollTop += bottom - frame.bottom + foot;
  }

  // ── Paper: the bar and the open row continue the color of the document ──

  const DIM = .76; // the brightness filter in themes/site/dark.css
  const DEFAULT_PAPER = isDark ? '#141413' : '#faf9f5';
  const PDF_PAPER = isDark ? '#141413' : '#f7f7f5';
  const channels = (color) => [1, 3, 5].map((index) => parseInt(color.slice(index, index + 2), 16));
  function luminance(color) {
    const [r, g, b] = channels(color).map((value) => value / 255)
      .map((value) => value <= .03928 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4);
    return .2126 * r + .7152 * g + .0722 * b;
  }
  const isLight = (color) => luminance(color) > .3;
  /** The first of these inks that can be read on this color. */
  const readable = (color, ...inks) => inks.find((ink) => {
    const [low, high] = [luminance(ink), luminance(color)].sort((a, b) => a - b);
    return (high + .05) / (low + .05) >= 4.5;
  });
  const isDimmed = (paper) => isDark && isLight(paper);

  function applyPaper(paper) {
    const color = isDimmed(paper)
      ? `#${channels(paper).map((value) => Math.round(value * DIM).toString(16).padStart(2, '0')).join('')}` : paper;
    const light = isLight(color);
    const ink = readable(color, light ? '#1b1b19' : '#f2f2ee', '#ffffff', '#1b1b19', '#000000');
    const base = channels(isDark ? '#232322' : '#eaeae8');
    const isNearList = channels(color).reduce((sum, value, index) => sum + Math.abs(value - base[index]), 0) < 16;
    const colors = {
      '--paper': color,
      '--paper-ink': ink,
      '--paper-sub': readable(color, light ? (luminance(color) > .8 ? '#62625d' : '#4a4a46') : '#acaca6', '#3a3a37', ink),
      '--paper-dot': light ? (isDark ? '#b93610' : '#d9481f') : '#ff7d55',
      '--paper-line': isNearList ? (isDark ? '#ffffff24' : '#0000001f') : 'transparent',
    };
    for (const [name, value] of Object.entries(colors)) app.style.setProperty(name, value);
    renderThemeColor();
  }

  /** The browser's own bar continues what is below it: the document, or the list on a phone. */
  function renderThemeColor() {
    const below = small.matches && !reading ? document.body : pane;
    const color = below === pane ? app.style.getPropertyValue('--paper') : getComputedStyle(below).backgroundColor;
    for (const meta of document.querySelectorAll('meta[name="theme-color"]')) meta.content = color;
  }

  // ── The open document: frames stay alive, so scroll position and input survive going back and forth ──

  const FRAME_LIMIT = 4;
  const FRAME_TIMEOUT_MS = 20_000;
  const frames = new Map();
  let showTurn = 0;

  /**
   * Where a document opens outside the pane. A PDF comes from this origin: the reader is signed in here, and a
   * network can block the viewer's host. An app shows other origins in an in-app browser, so HTML stays here, too.
   * In a home-screen app a PDF needs that browser, because nothing else there leads back from it.
   */
  function documentHref(doc) {
    const isHere = doc.format === 'pdf' ? !isHomeScreenApp : isStandaloneApp;
    return isHere ? `/d/${encodeURIComponent(doc.id)}` : doc.viewerUrl;
  }

  const isNewer = (doc, entry) => Date.parse(doc.updatedAt) > Date.parse(entry.updatedAt);
  const isOnScreen = (doc) => Boolean(frames.get(doc.id)?.element.classList.contains('on'));
  /** A frame can come on screen before the document in it. What has not appeared yet cannot have been read. */
  const canBeRead = (doc) => isOnScreen(doc) && frames.get(doc.id).opened;
  // The version of each document the reader saw: as it appeared here, or when its PDF was opened on a page
  // of its own. It outlives the frame, because the next version can fail to load.
  const seen = new Map();
  const SEEN_LIMIT = 200; // kept for the return to this page
  function noteSeen(id, updatedAt) {
    // The latest one last.
    seen.delete(id);
    seen.set(id, updatedAt);
  }
  /** A version read on another page or device is as good as seen here. */
  const sawOlder = (doc) => doc.isUnread && Date.parse(seen.get(doc.id)) < Date.parse(doc.updatedAt);
  const showsOlder = (doc) => isOnScreen(doc) && isNewer(doc, frames.get(doc.id));
  /** On a phone the open document stays the current one while its list is in front. */
  const isInFront = (doc) => current?.id === doc.id && (!small.matches || reading);
  /** "Read" belongs to the version in front of the reader, which can be older or newer than the list. */
  const updatedAtOnScreen = (doc) => (isInFront(doc) && seen.get(doc.id)) || doc.updatedAt;

  function dropFrame(id) {
    const entry = frames.get(id);
    if (!entry) return;
    frames.delete(id);
    const closed = closeFigure(entry);
    if (!closed) return entry.element.remove();
    entry.element.inert = true;
    entry.element.classList.remove('on');
    return closed.then(() => entry.element.remove());
  }

  /** While nobody is reading the version from before. */
  function dropOlder(doc) {
    if (frames.has(doc.id) && isNewer(doc, frames.get(doc.id))) dropFrame(doc.id);
  }

  function createPdfSheet(doc) {
    const sheet = document.createElement('div');
    sheet.className = 'paper';
    const leaf = document.createElement('div');
    leaf.className = 'leaf';
    leaf.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    for (const [name, value] of [['b', doc.title], ['em', doc.summary], ['small', 'PDF']]) {
      if (!value) continue;
      const line = document.createElement(name);
      line.textContent = value;
      if (name === 'b') setPhrases(line);
      text.append(line);
    }
    leaf.append(text);
    const link = document.createElement('a');
    link.className = 'go-pdf';
    link.href = documentHref(doc);
    link.rel = 'noopener noreferrer';
    link.textContent = 'PDF を開く';
    setPdfTarget(link);
    onFollowed(link, () => notePdf(findDoc(doc.id) ?? doc));
    sheet.append(leaf, link);
    return sheet;
  }

  /**
   * On a phone a PDF replaces this page, and going back restores it. On a Mac it gets a tab or a window of its own,
   * however narrow this one is: an app's window has nothing to go back with.
   */
  function setPdfTarget(link) {
    link.target = phone.matches || isHomeScreenApp ? '' : '_blank';
  }

  /** A link to a PDF was followed, wherever it is. */
  function notePdf(doc) {
    if (doc.format !== 'pdf') return;
    noteSeen(doc.id, doc.updatedAt);
    renderNewer();
  }

  function createHtmlFrame(doc, entry) {
    const frame = document.createElement('iframe');
    frame.title = doc.title;
    frame.src = `/d/${encodeURIComponent(doc.id)}?embed=1`;
    entry.loading = new Promise((resolve) => {
      const timer = setTimeout(() => {
        // It can still arrive on a slow line.
        entry.failed = entry.isLate = true;
        resolve();
      }, FRAME_TIMEOUT_MS);
      frame.addEventListener('load', () => {
        clearTimeout(timer);
        // An expired login or an error answers with a page that is not the shell.
        const shell = frame.contentDocument;
        const { updatedAt, paper } = shell?.documentElement.dataset ?? {};
        const wasLate = entry.isLate;
        entry.isLate = false;
        entry.failed = !updatedAt;
        entry.ready = !entry.failed;
        entry.started = entry.opened = false;
        if (entry.ready) {
          entry.updatedAt = updatedAt;
          entry.paper = paper;
          frame.classList.toggle('dim', isDimmed(paper));
          watchLinks(doc, entry, shell);
          shell.addEventListener('pointerdown', () => { pressedAt = performance.now(); }, true);
          frame.contentWindow.addEventListener('message', ({ source, data }) => {
            if (source !== sandboxOf(entry)?.contentWindow) return;
            if (data === 'pressed') {
              pressedAt = performance.now();
              if (isInFront(doc)) picked = true;
            }
            if (data === 'leave' && document.activeElement === frame) takeFocusBack(pane);
            if (data === 'ready') tellPlace(entry);
            if (data === 'here') entry.heard?.();
          });
        }
        resolve();
        if (!frame.classList.contains('on')) {
          if (wasLate && isInFront(doc)) show(current);
          return;
        }
        // The browser can reload a frame on its own.
        if (entry.failed) return show(current);
        noteSeen(doc.id, updatedAt);
        startDocument(doc.id, entry);
      });
    });
    return frame;
  }

  /**
   * A link can lead out of the document. Its frame does not allow that, and most browsers leave an error page
   * or nothing at all in its place. All that this page hears of it is that the frame loaded once more.
   */
  function watchLinks(doc, entry, shell) {
    const isSafari = navigator.vendor.startsWith('Apple');
    let sandbox = null;
    let isBlocked = false;
    shell.addEventListener('securitypolicyviolation', ({ effectiveDirective }) => {
      if (effectiveDirective === 'frame-src') isBlocked = true;
    });
    // Load events do not bubble.
    shell.addEventListener('load', async ({ target }) => {
      // The frame is empty before it gets the document.
      if (target !== sandboxOf(entry) || !target.hasAttribute('srcdoc')) return;
      const isFirst = target !== sandbox;
      sandbox = target;
      // Safari keeps a document whose link was stopped by the policy.
      const isGone = isBlocked && !isSafari;
      isBlocked = false;
      if (isFirst) return;
      // A step in the history within the document counts as a load, too. Without scripts it cannot answer.
      if (!isGone && (!target.sandbox.contains('allow-scripts') || await answers(entry))) return;
      entry.failed = entry.ledOut = true;
      if (current?.id === doc.id && isOnScreen(doc)) present(doc, entry);
    }, true);
  }

  // The script that src/shared/html.ts puts into a document here reports when it starts, when it was pressed
  // and when Shift+Tab leaves it. This page tells it whether it covers the list, which it confirms, and when
  // it goes out of sight.
  let pressedAt = -1e4;
  const sandboxOf = (entry) => entry?.element.contentDocument?.getElementById('document-sandbox');
  function tell(entry, message) {
    sandboxOf(entry)?.contentWindow.postMessage(message, '*');
  }
  const tellPlace = (entry) => tell(entry, small.matches ? 'covers' : 'beside');
  const answers = (entry) => new Promise((resolve) => {
    entry.heard = () => resolve(true);
    setTimeout(() => resolve(false), 500);
    tellPlace(entry);
  });

  // Safari runs a document on this page's own thread, so an endless script in it freezes the whole library.
  // A document is noted in storage while it starts. If the page did not outlive that, the note is still there
  // on the next visit, and the document no longer opens by itself: the list and its trash stay within reach.
  const startingNotes = () => (readStorage('localStorage', STARTING_KEY) ?? '').split(' ').filter(Boolean);
  const frozen = new Set(startingNotes());
  const opensByItself = (doc) => Boolean(doc) && !frozen.has(doc.id);
  const starting = new Set();

  function noteStart(id) {
    // The page is still alive, so the ones before are not to blame.
    for (const other of [...starting]) clearNote(other);
    starting.add(id);
    writeStorage('localStorage', STARTING_KEY, [...startingNotes().filter((other) => other !== id), id].slice(-20).join(' '));
    setTimeout(() => clearNote(id), 1500);
  }

  function clearNote(id) {
    if (!starting.delete(id)) return;
    frozen.delete(id);
    writeStorage('localStorage', STARTING_KEY, startingNotes().filter((other) => other !== id).join(' '));
  }
  window.addEventListener('pagehide', () => {
    for (const id of [...starting]) clearNote(id);
  });

  /** Until the reader opens it, a frame holds the document only as text. */
  async function startDocument(id, entry) {
    entry.started = true;
    noteStart(id);
    const opened = entry.element.contentWindow.openDocument().then(() => {
      entry.opened = true;
      if (current?.id === id) renderBar();
    });
    // Show it once it is drawn, but do not wait for a slow one.
    await Promise.race([opened, new Promise((resolve) => { setTimeout(resolve, 200); })]);
  }

  function frameFor(doc, ahead = false) {
    let entry = frames.get(doc.id);
    if (entry && ((entry.failed && !entry.isLate) || (isNewer(doc, entry) && !entry.element.classList.contains('on')))) {
      dropFrame(doc.id);
      entry = null;
    }
    if (entry) {
      if (ahead) return entry;
      // Most recently used last.
      frames.delete(doc.id);
      frames.set(doc.id, entry);
      entry.ahead = false;
      dropOldFrames();
      return entry;
    }
    entry = { ahead, ready: false, failed: false, started: false, opened: false, updatedAt: doc.updatedAt, paper: DEFAULT_PAPER };
    if (doc.format === 'pdf') {
      entry.element = createPdfSheet(doc);
      entry.element.hidden = true;
      entry.paper = PDF_PAPER;
      entry.ready = entry.started = entry.opened = true;
    } else {
      entry.element = createHtmlFrame(doc, entry);
    }
    // A document that is still loading must not take the keyboard.
    entry.element.inert = true;
    stage.append(entry.element);
    frames.set(doc.id, entry);
    dropOldFrames();
    return entry;
  }

  /** Documents fetched ahead never push out one that was read, which can hold a position or input. */
  function dropOldFrames() {
    for (const [ahead, limit] of [[false, FRAME_LIMIT], [true, 1]]) {
      const ids = [...frames.keys()].filter((id) => frames.get(id).ahead === ahead);
      for (const id of ids.slice(0, -limit)) if (id !== current?.id) dropFrame(id);
    }
  }

  /** An enlarged figure left open in a document out of sight would use up the next step back. */
  function closeFigure(entry) {
    if (entry.closing) return entry.closing;
    const sandbox = sandboxOf(entry);
    if (!entry.element.classList.contains('on') || !sandbox?.sandbox.contains('allow-scripts')) return;
    // The reply belongs only to this request. A silent document must not prevent its own replacement.
    entry.closing = new Promise((resolve) => {
      const { port1, port2 } = new MessageChannel();
      const timer = setTimeout(done, 500);
      function done() {
        clearTimeout(timer);
        port1.close();
        entry.closing = null;
        resolve();
      }
      port1.onmessage = done;
      sandbox.contentWindow.postMessage('away', '*', [port2]);
    });
    return entry.closing;
  }

  function showOnly(entry) {
    for (const item of frames.values()) {
      const on = item === entry;
      if (!on && document.activeElement === item.element) takeFocusBack(pane);
      if (!on) closeFigure(item);
      item.element.classList.toggle('on', on);
      item.element.inert = !on;
      if (item.element.matches('.paper')) item.element.hidden = !on;
    }
  }

  function showNotice(message, button = null) {
    stage.querySelector('.notice')?.remove();
    if (!message) return;
    const notice = document.createElement('div');
    notice.className = 'notice';
    const text = document.createElement('p');
    text.textContent = message;
    notice.append(text);
    if (button) {
      const action = document.createElement('button');
      action.type = 'button';
      action.textContent = button.label;
      action.addEventListener('click', button.onClick);
      notice.append(action);
    }
    stage.append(notice);
  }

  async function show(doc) {
    const turn = ++showTurn;
    const entry = frameFor(doc);
    // Before the next document starts, which can have steps of its own to add.
    for (const item of frames.values()) if (item !== entry) closeFigure(item);
    if (!entry.ready) {
      // Until the document answers, the previous one stays. After a moment, say what is going on.
      const slow = setTimeout(() => {
        if (turn !== showTurn) return;
        showOnly(null);
        applyPaper(entry.paper);
        showNotice('読み込み中…');
        renderNewer();
      }, 600);
      await entry.loading;
      clearTimeout(slow);
      if (turn !== showTurn) return;
    }
    if (!entry.failed && !entry.started) {
      await startDocument(doc.id, entry);
      if (turn !== showTurn) return;
    }
    if (!entry.failed && doc.format === 'html') noteSeen(doc.id, entry.updatedAt);
    present(doc, entry);
    // The frame brought a version that the list does not know yet. Its title and number belong to it.
    if (!entry.failed && Date.parse(entry.updatedAt) > Date.parse(doc.updatedAt)) loadDocuments({ revalidate: true });
    // Fetch the next one ahead. It starts only when it is opened.
    const next = nextUnread();
    if (next) setTimeout(() => {
      if (turn === showTurn && rowFor(next.id)) frameFor(next, true);
    }, 300);
  }

  function present(doc, entry) {
    showOnly(entry.failed ? null : entry);
    applyPaper(entry.paper);
    const failure = entry.ledOut ? '資料の外へのリンクは、ここでは開けません。'
      : entry.isLate ? '資料がまだ届きません。このまま待つか、通信とログインの状態を確認してください。'
        : '資料を表示できませんでした。通信とログインの状態を確認してください。';
    showNotice(entry.failed ? failure : '', {
      label: entry.ledOut ? '資料をもう一度表示' : '再読み込み',
      onClick: () => {
        dropFrame(doc.id);
        show(current);
      },
    });
    renderNewer();
    renderBar();
  }

  async function showLatest(doc) {
    // A turn can change the layout while the old frame is closing without moving on to another document.
    const stillHere = isInFront(doc) ? () => isInFront(doc) : watchReader();
    await dropFrame(doc.id);
    if (stillHere()) openDoc(findDoc(doc.id) ?? doc);
  }

  /** Never swap a document under the reader. Offer the new version instead. */
  function renderNewer() {
    const offered = stage.querySelector('.newer');
    const entry = current && frames.get(current.id);
    if (!entry?.element.classList.contains('on')) return offered?.remove();
    const isPdf = current.format === 'pdf';
    // The sheet only names the PDF, so it follows at once.
    if (isPdf && isNewer(current, entry)) {
      dropFrame(current.id);
      return show(current);
    }
    if (!(isPdf ? sawOlder(current) : isNewer(current, entry))) return offered?.remove();
    if (offered?.dataset.docId === current.id) return;
    offered?.remove();
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'newer';
    button.dataset.docId = current.id;
    button.classList.toggle('low', Boolean(entry.element.contentDocument?.getElementById('enable-scripts')));
    button.textContent = `更新されました。最新版を${isPdf ? '開く' : '表示'}`;
    button.addEventListener('click', () => {
      if (isPdf) return frames.get(current.id).element.querySelector('a').click();
      button.remove();
      showLatest(current);
    });
    stage.append(button);
  }

  function closeDocument() {
    showTurn++;
    current = null;
    chosenBeside = null;
    if (wide) setWide(false);
    showOnly(null);
    showNotice('');
    applyPaper(DEFAULT_PAPER);
    renderNewer();
    mark();
    renderBar();
  }

  // ── Opening and moving ──

  let openedAt = -1e4;
  let leftAt = -1e4;
  let readOnAt = -1e4;
  let openTimer = null;
  let trail = []; // on a phone, "previous" first goes back the way the reader came

  function selectDoc(doc, options) {
    picked = true;
    chosenBeside = small.matches ? null : doc.id;
    openDoc(doc, options);
  }

  /**
   * press: the row was pressed, so it stays under the pointer. quiet: do not leave the list on a phone.
   * back: returning to an earlier document. stay: leave the list where it is. fast: a key is held down.
   */
  function openDoc(doc, { press = false, quiet = false, back = false, stay = false, fast = false } = {}) {
    if (doc.id !== current?.id) {
      if (reading && !back && current) trail.push(current);
      openedAt = performance.now();
      if (doc.id !== sought) sought = null;
    }
    if (!reading) trail = [];
    if (back) while (trail.at(-1)?.id === doc.id) trail.pop();
    if (small.matches && !quiet && !reading) {
      dropOlder(doc);
      blankPane(doc.id);
    }
    current = doc;
    writeStorage('localStorage', LAST_OPEN_KEY, doc.id);
    const row = mark();
    if (row && !small.matches) {
      if (!stay) reveal(row, !press ? FOOT : toastEl.hidden ? 0 : 72);
      if (document.activeElement.closest('.row-wrap')) row.querySelector('a.row').focus({ preventScroll: true });
    }
    if (small.matches && !quiet) setReading(true);
    renderBar();
    clearTimeout(openTimer);
    if (small.matches && (quiet || !reading)) return;
    if (fast) openTimer = setTimeout(() => show(doc), 90);
    else show(doc);
  }

  /** The page slides in as blank paper, never with the previous document on it. */
  function blankPane(id) {
    const entry = frames.get(id);
    showNotice('');
    stage.querySelector('.newer')?.remove();
    for (const item of frames.values()) {
      if (item === entry) continue;
      item.element.style.transition = 'none';
      item.element.classList.remove('on');
      if (item.element.matches('.paper')) item.element.hidden = true;
      void item.element.offsetWidth;
      item.element.style.transition = '';
    }
    applyPaper(entry?.paper ?? DEFAULT_PAPER);
  }

  function applyReading(on) {
    reading = on;
    document.body.classList.toggle('reading', on);
    pane.inert = small.matches && !on;
    syncListVisibility();
  }

  function withoutSliding(change) {
    document.body.classList.add('snap');
    change();
    setTimeout(() => document.body.classList.remove('snap'), 50);
  }

  function setReading(on) {
    if (on === reading) return;
    applyReading(on);
    if (on) {
      if (!history.state?.reading) history.pushState({ ...history.state, reading: true }, '');
      pane.focus({ preventScroll: true });
    } else {
      leftAt = performance.now();
      trail = [];
      clearTimeout(openTimer);
      showRow(currentRow());
    }
    renderBar();
  }

  /** Back in the list on a phone: show which document that was. */
  function showRow(row) {
    if (!row) return;
    row.querySelector('a.row').focus({ preventScroll: true });
    const { top, bottom } = row.getBoundingClientRect();
    const foot = toastEl.hidden ? chipsEl.getBoundingClientRect().top : toastEl.getBoundingClientRect().top;
    if (top < scroller.getBoundingClientRect().top + 36 || bottom > foot) row.scrollIntoView({ block: 'center' });
    row.classList.add('back');
    setTimeout(() => row.classList.remove('back'), 800);
  }

  function leaveReading() {
    setReading(false);
    // Links inside the document add history entries of their own. Step back until this page's entry is gone.
    const stepBack = (left) => {
      if (reading || !history.state?.reading || !left) return;
      history.back();
      setTimeout(() => stepBack(left - 1), 300);
    };
    stepBack(history.length);
  }

  function forgetSidewaysChoice() {
    chosenBeside = null;
    if (places.trash) places.trash.chosenBeside = null;
  }

  window.addEventListener('popstate', (event) => {
    // After a reload with a frame's own history, WebKit can report the list in the event but leave
    // the reader in history.state. Stop here, before leaveReading steps out of the library.
    if (!event.state?.reading && history.state?.reading) history.replaceState(event.state, '');
    // As with the Escape key, a dialog may refuse, e.g. while it is uploading.
    for (const dialog of document.querySelectorAll('dialog[open]')) {
      if (dialog.dispatchEvent(new Event('cancel', { cancelable: true }))) dialog.close();
    }
    const on = Boolean(event.state?.reading && current);
    if (!event.state?.reading) forgetSidewaysChoice();
    else if (on && !small.matches) chosenBeside = current.id;
    if (on === reading || (on && !small.matches)) return;
    const change = () => {
      if (on) dropOlder(current);
      setReading(on);
      if (on) show(current);
    };
    // Safari already slid the page when the swipe came from the edge.
    if (event.hasUAVisualTransition) withoutSliding(change);
    else change();
  });

  // A step in history can belong to the document that was open before an automatic preview.
  // Only a choice that is still on screen should cover the list on a turn back to portrait.
  let layoutTurn = 0;
  small.addEventListener('change', async () => {
    const turn = ++layoutTurn;
    dismissSwipe();
    stage.querySelectorAll('.go-pdf').forEach(setPdfTarget);
    frames.forEach(tellPlace);
    if (!small.matches) {
      if (reading && history.state?.reading) chosenBeside = current?.id ?? null;
      if (current && !reading) dropOlder(current);
      applyReading(false);
      if (current) show(current);
      else if (!waitingForList && !listError && !inTrash()) openFirst();
    } else {
      // Finish a figure's history step before adding or removing the reader's step.
      const entry = current && frames.get(current.id);
      if (entry && (chosenBeside === current.id) !== Boolean(history.state?.reading)) await closeFigure(entry);
      if (turn !== layoutTurn || !small.matches) return;
      withoutSliding(() => {
        if (chosenBeside && chosenBeside === current?.id) setReading(true);
        else {
          applyReading(false);
          if (!arrival?.isRestoring && history.state?.reading) leaveReading();
        }
      });
      forgetSidewaysChoice();
      // The next step back belongs to the list in front.
      if (!reading) frames.forEach(closeFigure);
    }
    mark();
    renderBar();
    renderThemeColor();
  });

  const afterCurrent = () => {
    const all = rows();
    const index = all.indexOf(currentRow());
    const place = index < 0 ? formerIndex(all) : index;
    return { before: all.slice(0, place), after: all.slice(index < 0 ? place : index + 1) };
  };

  /** The open row can leave the list, e.g. once it is read. Its neighbors still tell the place it had. */
  function formerIndex(all) {
    const at = around.indexOf(current?.id);
    if (at < 0) return currentIndex;
    const indexes = new Map(all.map((row, index) => [row.dataset.docId, index]));
    const below = around.slice(at + 1).find((id) => indexes.has(id));
    if (below) return indexes.get(below);
    const above = around.slice(0, at).findLast((id) => indexes.has(id));
    return above ? indexes.get(above) + 1 : 0;
  }
  const firstUnread = (candidates) => candidates.map(rowDoc).find((doc) => opensByItself(doc) && isUnread(doc));

  function nextUnread() {
    const { before, after } = afterCurrent();
    return firstUnread(after) ?? firstUnread(before);
  }

  /** Unread documents of this view without a row: on a further page or in a folded project. */
  function hiddenUnread() {
    if (waitingForList || listError || inTrash()) return 0;
    return list.unread - rows().map(rowDoc).filter((doc) => doc?.isUnread).length;
  }

  let moving = false;
  /** Runs one move at a time. A move can wait for a further page of the list. */
  async function moveOnce(move) {
    if (moving) return;
    moving = true;
    renderBar();
    try {
      await move();
    } finally {
      moving = false;
      renderBar();
    }
  }

  function step(direction, fast = false) {
    if (inTrash() || !cards) return;
    picked = true;
    const { before, after } = afterCurrent();
    const next = rowDoc(direction > 0 ? after[0] : before.at(-1));
    if (next) return selectDoc(next, { fast });
    if (direction < 0 || !list.nextCursor) return;
    const isHere = watchReader();
    return moveOnce(async () => {
      if (!await cards.more() || !isHere()) return;
      const [row] = afterCurrent().after;
      if (row) selectDoc(rowDoc(row));
    });
  }

  /** Tells later whether the reader is still in the document that is open now. */
  function watchReader() {
    const [id, wasReading] = [current?.id, reading];
    return () => current?.id === id && reading === wasReading;
  }

  /** Looks below first, then above. `failed`: further documents could not be loaded, which a notice says. */
  async function findNextUnread() {
    for (const [from, find] of [[current?.id, () => firstUnread(afterCurrent().after)], [null, nextUnread]]) {
      let next = find();
      while (!next && hiddenUnread() > 0) {
        const loaded = await cards?.moreUnread(from, (doc) => doc.isUnread);
        next = find();
        if (loaded === false && !next) return { failed: true };
        if (!loaded) break;
      }
      if (next) return { next };
    }
    return {};
  }

  /** One direction only: read this, then open the next unread one. On a document already read it just moves on. */
  function readOnward() {
    const doc = current;
    if (!doc || moving || inTrash()) return;
    const marking = isUnread(doc);
    if (marking && !canBeRead(doc)) return;
    picked = true;
    if (waitingForList || listError) {
      // Without the list there is no next document, but this one can still be marked.
      if (marking) setRead(doc, true);
      if (reading) leaveReading();
      return;
    }
    const mark = readMark(doc);
    let recorded = doc;
    const action = createUndo(doc, 'read', (retry, isRetry) => {
      const undone = patchDocState(doc, { isRead: false }, retry);
      if (!isRetry && current?.id !== doc.id) selectDoc(findDoc(doc.id) ?? recorded, { quiet: !reading, back: true });
      return undone;
    });
    const announceRead = () => {
      action.one = current?.id !== doc.id;
      showToast(action.one ? `既読：${doc.title}` : '既読にしました', action);
    };
    async function save() {
      const saved = patchDocState(doc, mark, () => {
        save();
        announceRead();
      });
      noteUndo(action);
      const updated = await saved;
      if (updated) {
        recorded = updated;
        return true;
      }
      forgetUndo(action);
      return false;
    }
    const saved = marking && save();
    const announce = (next) => {
      const range = [scopeName(), view.query.trim() ? '検索結果' : view.filter === 'favorite' ? FILTER_LABELS.favorite : '']
        .filter(Boolean).join(' / ');
      const finished = hiddenUnread() > 0 ? '既読にしました' : range ? `${range}の未読はすべて読みました` : 'すべて読みました';
      if (!marking) return next || showToast(finished);
      action.one = Boolean(next);
      showToast(next ? `既読：${doc.title}` : finished, action);
    };
    const next = firstUnread(afterCurrent().after) ?? (hiddenUnread() > 0 ? null : nextUnread());
    if (next) {
      announce(next);
      readOnAt = performance.now();
      return selectDoc(next);
    }
    const isHere = watchReader();
    return moveOnce(async () => {
      // Saving changes the list's revision. Read on from the new one.
      if (marking && (!await saved || !canUndo(action))) return;
      const { next: found, failed } = isHere() ? await findNextUnread() : {};
      if (!isHere()) {
        // The reader went on alone, but can still take it back. Only the notice about a step before that gives way.
        const isAfterToast = undos.indexOf(toastAction) < undos.indexOf(action) && canUndo(toastAction);
        if (marking && canUndo(action) && (toastEl.hidden || isAfterToast)) announceRead();
        return;
      }
      if (failed) return;
      announce(found);
      readOnAt = performance.now();
      if (found) selectDoc(found);
      else if (reading) leaveReading();
      else openedAt = performance.now() + 200; // the same spot now says "read"
    });
  }

  // ── The bar ──

  function setIcon(button, name, label, on = false) {
    const icon = button.querySelector('svg');
    icon.querySelector('use').setAttribute('href', `#i-${name}`);
    icon.classList.toggle('on', on);
    button.setAttribute('aria-label', label);
    button.title = label;
  }

  function renderBar() {
    bar.hidden = !current;
    renderThemeColor();
    if (!current) return;
    const trashed = Boolean(current.deletedAt);
    const unread = isUnread(current);
    const hasNext = Boolean(nextUnread()) || hiddenUnread() > Number(current.isUnread && !currentRow());
    const [title, project] = $('reader-name').children;
    title.textContent = current.title;
    project.textContent = current.projectName;

    const read = $('reader-read');
    read.hidden = trashed;
    read.classList.toggle('done', !unread);
    const failed = Boolean(frames.get(current.id)?.failed) && !isOnScreen(current);
    read.disabled = unread && failed;
    read.setAttribute('aria-busy', String(moving || (unread && !trashed && !failed && !canBeRead(current))));
    const onward = hasNext && !inTrash();
    if (small.matches) {
      read.textContent = unread ? (onward ? '既読にして次へ' : '既読にして戻る') : onward ? '次の未読へ' : '一覧へ';
      read.removeAttribute('title');
    } else {
      read.textContent = unread ? (onward ? '既読にして次へ' : '既読にする') : '既読';
      if (!unread) read.prepend(createIcon('check'));
      read.title = unread ? 'M キー' : '未読に戻す';
    }
    $('reader-restore').hidden = !trashed;
    const star = $('reader-star');
    star.hidden = trashed;
    const favorite = isFavorite(current);
    setIcon(star, 'star', favorite ? 'お気に入りから外す' : 'お気に入りに入れる', favorite);
    star.setAttribute('aria-pressed', String(favorite));
    const { before, after } = afterCurrent();
    $('reader-prev').disabled = inTrash() || !(before.length || trail.length);
    $('reader-next').disabled = inTrash() || !(after.length || list.nextCursor);
  }

  function syncListVisibility() {
    const hidden = small.matches ? reading : wide;
    listEl.inert = hidden;
    const toggle = $('reader-wide');
    toggle.setAttribute('aria-expanded', String(!hidden));
    setIcon(toggle, 'list', hidden ? '一覧を表示' : '一覧を折りたたむ');
  }

  function setWide(on) {
    wide = on;
    app.classList.toggle('wide', on);
    syncListVisibility();
    renderBar();
    const row = currentRow();
    if (!on && !small.matches && row) reveal(row);
  }

  const onBar = (id, action) => $(id).addEventListener('click', (event) => {
    action(event);
    // Space scrolls the document next. It must not press the same button again.
    if (event.detail && bar.contains(document.activeElement)) document.activeElement.blur();
  });
  onBar('reader-back', leaveReading);
  onBar('reader-prev', () => {
    if (!small.matches || !trail.length) return step(-1);
    const doc = trail.pop();
    const listed = findDoc(doc.id);
    if (listed) return openDoc(listed, { back: true });
    // It left the list, so it can have changed or be gone. Without a connection its frame may still be there.
    const isHere = watchReader();
    return moveOnce(async () => {
      const found = await refetch(doc.id, 'all').catch(() => doc);
      if (!isHere()) return;
      if (found) openDoc(found, { back: true });
      else showToast(`「${doc.title}」は別の端末でゴミ箱に移動されたか、削除されました`);
    });
  });
  onBar('reader-next', () => step(1));
  onBar('reader-read', () => {
    // The next document has just appeared under the pointer: a second press was not meant for it.
    if (moving || performance.now() - openedAt < 400 || (isUnread(current) && !canBeRead(current))) return;
    if (inTrash() && small.matches) {
      if (isUnread(current)) setRead(current, true);
      leaveReading();
    } else if (inTrash()) setRead(current, isUnread(current));
    else if (isUnread(current) || small.matches) readOnward();
    else setRead(current, false);
  });
  // Holding Enter presses a button again and again, each time in the next document.
  $('reader-read').addEventListener('keydown', (event) => {
    if (event.repeat && event.key === 'Enter') event.preventDefault();
  });
  onBar('reader-restore', () => pressRestore(current));
  onBar('reader-star', () => toggleFavorite(current));
  let revealPress = null;
  onBar('reader-wide', (event) => {
    if (wide && event.detail) revealPress = { x: event.clientX, y: event.clientY, at: performance.now() };
    setWide(!wide);
  });
  $('reader-menu').addEventListener('click', (event) => openRowMenu(current, event.currentTarget));

  // ── Leaving a list and coming back ──

  function place() {
    const usable = !waitingForList && !listError;
    const here = {
      view: { ...view }, list: usable ? list : null, doc: current, id: current?.id, picked,
      depth: pages.parameters(view) === list.params ? pages.depth(list) : null,
      top: scroller.scrollTop, anchor: anchorRow(),
      // While a message stands in for the list, the place is the one it leads to.
      ...arrival?.place,
    };
    return { ...here, isSought: Boolean(sought) && sought === here.id && !rowFor(sought) };
  }

  const offsetOf = (row) => row.getBoundingClientRect().top - scroller.getBoundingClientRect().top;

  /** A row in view, best the open one. What is added above it later must not move it. */
  function anchorRow() {
    const inView = (row) => row && offsetOf(row) >= 0 && offsetOf(row) + row.offsetHeight <= scroller.clientHeight;
    const row = [currentRow(), ...rows()].find(inView);
    return row ? { id: row.dataset.docId, offset: offsetOf(row) } : null;
  }

  function returnToTop({ top, anchor }) {
    scroller.scrollTop = top;
    const row = anchor && rowFor(anchor.id);
    if (row) scroller.scrollTop += offsetOf(row) - anchor.offset;
  }

  /** A changed view starts at its top, with something from it open. */
  function look() {
    sought = null;
    changeDestination({
      run() {
        scroller.scrollTop = 0;
        settle();
      },
    });
    return loadDocuments();
  }

  function settle() {
    const row = currentRow();
    if (small.matches || inTrash()) return;
    if (row) return reveal(row);
    const all = rows();
    const doc = firstUnread(all) ?? all.map(rowDoc).find(opensByItself);
    if (doc) openDoc(doc);
  }

  /** Before a reload finishes only the id of the chosen document is known. Never reopen a trash preview. */
  function chosenDoc() {
    if (!picked) return null;
    if (current) return current.deletedAt ? null : current;
    const id = arrival?.place?.id;
    return id && !inTrash() && !frozen.has(id) ? { id } : null;
  }

  /** Returns to a remembered place. A document chosen on the way stays open, and its row comes into view. */
  function comeBack(to, kept = chosenDoc()) {
    Object.assign(view, to.view);
    if (kept && !kept.version) {
      // Ask for the selection even if it is outside the first page of the destination.
      to = { ...to, list: null, doc: undefined, id: kept.id, picked: true, isSought: true };
      kept = null;
    }
    picked = Boolean(kept || to.picked);
    if (kept && kept.id !== current?.id) openDoc(kept, { quiet: true, stay: true });
    sought = kept?.id ?? (to.isSought ? to.id : null);
    const openAgain = () => {
      // A fresh answer also tells whether the document is still there.
      const doc = findDoc(to.id) ?? (to.list ? to.doc : null);
      if (small.matches) {
        // A preview shown beside the list before a turn is not a choice to keep.
        current = doc ?? null;
        mark();
        renderBar();
      } else if (doc) {
        openDoc(doc, { stay: true });
      } else {
        settle();
      }
    };
    let left; // where the list was left without the row in question
    const run = () => {
      returnToTop(to);
      left = { top: scroller.scrollTop, anchor: anchorRow() };
      if (!kept) openAgain();
      const row = sought && currentRow();
      if (!row) return;
      row.scrollIntoView({ block: 'center' });
      sought = null;
    };
    // Kept for the list that arrives in the end, whatever happens to the one asked for first.
    const find = () => sought && current?.id === sought && reachRow(current, left);
    if (!to.list) {
      const { depth, top, anchor, id, doc } = to;
      changeDestination({
        depth, returnId: id, place: { depth, top, anchor, ...(!kept && { id, doc }) },
        run: () => { run(); find(); },
      });
    } else {
      pendingList?.controller.abort();
      clearTimeout(searchTimer);
      waitingForList = false;
      listError = null;
      list = to.list;
      render();
      run();
      changeDestination({ run: find });
    }
    return loadDocuments({ revalidate: Boolean(to.list) });
  }

  /**
   * The open document can lie below the loaded pages. Without a row, reading goes on from where it would be.
   * `left` is the place of the list: a reader who has scrolled on since then is not taken away.
   */
  async function reachRow(doc, left) {
    const { id, updatedAt, projectId } = doc;
    const { params } = list;
    const grouped = list.groups.length > 0;
    const isHere = () => current?.id === id && list.params === params && !waitingForList && !listError && !inTrash();
    const isOlder = (doc) => Date.parse(doc?.updatedAt) < Date.parse(updatedAt);
    const isBelow = () => {
      if (!grouped) return !isOlder(list.documents.at(-1));
      const group = list.groups.find((item) => item.projectId === projectId);
      return matchesFilter(current) && (!group?.expanded || !isOlder(group.documents.at(-1)));
    };
    let interrupted = false;
    while (isHere() && !currentRow() && isBelow()) {
      const drawn = cards;
      const loaded = await (grouped ? cards?.moreOf(projectId) : cards?.more());
      if (loaded || cards !== drawn) continue;
      if (!pendingList) {
        // A reload can cancel the request before pagehide. Only a real end of the list rules out the row.
        interrupted = loaded === false;
        break;
      }
      // A change saved meanwhile asked for the list again. Carry on from there.
      arrival ??= { run: () => reachRow(doc, left) };
      return;
    }
    if (!isHere()) return;
    if (!interrupted && sought === id) sought = null;
    const row = currentRow();
    if (row) {
      const anchor = left.anchor && rowFor(left.anchor.id);
      const isStill = scroller.scrollTop === left.top || (anchor && Math.abs(offsetOf(anchor) - left.anchor.offset) < 2);
      if (isStill) row.scrollIntoView({ block: 'center' });
      return;
    }
    const all = rows();
    const near = grouped ? all.filter((item) => rowDoc(item).projectId === projectId) : all;
    const older = near.find((item) => isOlder(rowDoc(item)));
    currentIndex = older ? all.indexOf(older) : all.indexOf(near.at(-1)) + 1;
    around = [];
    renderBar();
  }

  function rememberPlace() {
    if (!isPlain()) return;
    places.filter = place();
    picked = false;
  }

  function changeView(change) {
    rememberPlace();
    Object.assign(view, change);
    const to = places.filter;
    if (isPlain() && to && to.view.byProject === view.byProject) {
      places.filter = null;
      return comeBack(to);
    }
    // Without the tab, project or tag there are more documents to see, among them the chosen one.
    const isWider = change.filter === 'all' || (change.project === null && change.tag === null);
    return isWider ? showChosen() : look();
  }

  /** Shows the present view with the chosen document in it, or else from its top. */
  const showChosen = () => chosenDoc() ? comeBack({ view: { ...view }, list: null, depth: null, top: 0 }) : look();

  function chooseTab(filter) {
    if (filter === view.filter) {
      scroller.scrollTo({ top: 0, behavior: reducedMotion.matches ? 'auto' : 'smooth' });
      return;
    }
    if (!view.query) writeStorage('localStorage', FILTER_STORAGE_KEY, filter);
    changeView({ filter });
  }

  const clearScope = () => changeView({ project: null, tag: null });

  // Searching looks through every document of the chosen project or tag, whatever tab was open.
  function openBestMatch() {
    scroller.scrollTop = 0;
    // The reader went into a document while the results were on their way.
    if (picked) return;
    const doc = !small.matches && rowDoc(rows()[0]);
    if (opensByItself(doc)) openDoc(doc);
  }

  function search(value) {
    const query = value.trim();
    if (!query) return endSearch();
    if (query === view.query.trim()) return;
    if (!places.search) {
      places.search = place();
      view.filter = 'all';
    }
    picked = false;
    sought = null;
    view.query = query;
    pendingList?.controller.abort();
    changeDestination({ run: openBestMatch });
    waitingForList = true;
    render();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(loadDocuments, 180);
  }

  function endSearch() {
    searchInput.value = '';
    const to = places.search;
    places.search = null;
    if (!to) return;
    const { project, tag } = view;
    const sameScope = project?.id === to.view.project?.id && tag === to.view.tag;
    if (sameScope) return comeBack(to);
    // A project chosen while searching stays chosen. Leaving it goes back to the place before both.
    const from = to.view.filter === 'trash' ? leaveTrash() : to;
    Object.assign(view, from.view);
    if (isPlain()) places.filter = from;
    Object.assign(view, { project, tag });
    return showChosen();
  }

  function openTrash() {
    let from = place();
    if (places.search) {
      // The trash ends the search. A document found by it is still there afterwards.
      from = { ...places.search, kept: chosenDoc() };
      places.search = null;
      searchInput.value = '';
    }
    // A choice inside the trash lasts only until the preview ends, unless it is restored.
    let choice = chosenBeside;
    if (from.view.filter === 'trash') {
      const original = leaveTrash();
      if (!from.kept) choice = original.chosenBeside;
      from = { ...original, kept: from.kept ?? original.kept };
    }
    places.trash = { ...from, chosenBeside: choice };
    picked = false;
    sought = null;
    Object.assign(view, from.view, { filter: 'trash' });
    changeDestination({ run: () => { scroller.scrollTop = 0; } });
    loadDocuments();
  }

  function leaveTrash() {
    const from = places.trash ?? { view: { ...view, filter: 'all' }, list: null, depth: null, top: 0 };
    places.trash = null;
    Object.assign(view, from.view);
    return from;
  }

  function closeTrash() {
    // A document opened and restored in the trash was chosen last.
    const chosen = chosenDoc();
    const from = leaveTrash();
    if (!chosen && !small.matches) chosenBeside = from.chosenBeside ?? null;
    return comeBack(from, chosen ?? from.kept ?? null);
  }

  // ── Dialogs and menus ──

  const anyModalOpen = () => Boolean(document.querySelector('dialog[open]'));
  // Safari ends a Japanese conversion before it sends the key that confirmed or cancelled it.
  const isComposing = (event) => event.isComposing || event.keyCode === 229;
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey || isComposing(event)) return;
    const dialog = event.target.closest('dialog[open]');
    if (!dialog) return;
    const controls = [...dialog.querySelectorAll('button, a[href], input, select, textarea, summary, [tabindex]')]
      .filter((el) => el.tabIndex >= 0 && !el.disabled && el.getClientRects().length);
    if (!controls.length) return;
    event.preventDefault();
    const index = controls.indexOf(document.activeElement);
    const next = event.shiftKey ? (index <= 0 ? controls.length : index) - 1 : (index + 1) % controls.length;
    controls[next].focus();
  }, true);

  const leaving = new Set(); // on their way to the trash or deleted from here
  /** The open document can be the one that goes to the trash, comes back or is deleted. */
  function beforeRemoval(doc) {
    let wasOpen = false;
    let wasChosen = false;
    let replacement;
    const all = rows().map((row) => row.dataset.docId);
    const index = all.indexOf(doc.id);
    const former = index < 0 ? formerIndex(rows()) : index;
    const neighbors = [all[index < 0 ? former : former + 1], all[former - 1]];
    return {
      async done() {
        await dropFrame(doc.id);
        // The reader can have opened or left it while the request ran.
        wasOpen = current?.id === doc.id;
        wasChosen = chosenBeside === doc.id;
        if (wasChosen) chosenBeside = null;
        forgetUnsaved(...kindsOf(doc.id));
        trail = trail.filter((item) => item.id !== doc.id);
        for (const target of Object.values(places)) {
          if (!target) continue;
          target.list = null;
          if (target.id === doc.id) target.id = target.doc = undefined;
          if (target.kept?.id === doc.id) target.kept = null;
          if (target.chosenBeside === doc.id) target.chosenBeside = null;
        }
        if (!wasOpen) return;
        // What takes its place was not chosen by the reader.
        picked = false;
        const isHere = (item) => item && item.id !== doc.id && opensByItself(item);
        const next = neighbors.map((id) => id && rowDoc(rowFor(id))).find(isHere)
          ?? rows().map(rowDoc).find(isHere) ?? (inTrash() ? places.trash?.doc : null);
        if (next) openDoc(next, { quiet: true });
        else closeDocument();
        if (reading) leaveReading();
        // It was the last one in this view: go back a step, as an empty list is of no use.
        const isEmpty = () => !small.matches && !inTrash() && !isPlain() && !waitingForList && !listError && !rows().length;
        if (isEmpty() && places.search) await endSearch();
        if (isEmpty()) await changeView({ filter: 'all', project: null, tag: null });
        replacement = current?.id;
      },
      undone(live) {
        // Unless the reader opened another one since.
        if (!wasOpen || reading || current?.id !== replacement) return;
        const reopen = wasChosen ? selectDoc : openDoc;
        reopen(findDoc(live.id) ?? live, { quiet: true, back: true });
      },
      restored(live) {
        if (current?.id !== live.id) return;
        current = live;
        // "Mark as read" has just appeared under the pointer.
        openedAt = performance.now();
        renderBar();
      },
    };
  }

  /** After an upload or a replacement, the document opens beside the list. */
  async function showSaved(doc, created) {
    if (created) {
      searchInput.value = '';
      Object.assign(places, { filter: null, search: null, trash: null });
      Object.assign(view, { query: '', tag: null });
      if (view.project && view.project.id !== doc.projectId) view.project = null;
      // A new document is unread, so it shows up in that tab as well.
      if (view.filter !== 'unread') view.filter = 'all';
    }
    picked = true;
    changeDestination(null);
    await dropFrame(doc.id);
    // The reader made this version.
    noteSeen(doc.id, doc.updatedAt);
    await loadDocuments();
    selectDoc(findDoc(doc.id) ?? doc);
  }

  const dismissSwipe = setupSwipes({
    small, onHold: (row) => openRowMenu(rowDoc(row), row.querySelector('.row-more')),
  });
  const actions = {
    $, api, isRefused, loadDocuments, loadLatest, showToast, perform, noteUndo, canUndo, forgetUndo,
    getProjects: () => list.projects,
  };
  const openUploadForReplacement = setupUploads({ ...actions, showSaved, anyModalOpen, getProjectId: () => view.project?.id });
  /** Another device's change must not be overwritten by a reader who still sees the version before it. */
  function openReplaceUploadModal(doc) {
    if (!sawOlder(doc) && !showsOlder(doc)) return openUploadForReplacement(doc);
    showToast('この資料は更新されています。最新版を確認してから差し替えてください', { label: '最新版を表示', onClick: () => showLatest(doc) });
  }
  const openMoveModal = setupProjectMoves({ ...actions, replaceDocInState });
  // Search results come without the number of documents in the trash.
  const countTrash = (change) => {
    if (trashCount !== null) trashCount += change;
  };
  const { trashDoc, restoreDoc, pressRestore, openDeleteModal } = setupTrash({
    ...actions, beforeRemoval, countTrash, leaving, stateSaved,
  });
  const { openMenu, openChoices } = setupMenus({ $, small });
  const openRowMenu = setupRowMenu({
    $, openMenu, showToast, isUnread, isFavorite, documentHref, setRead, setFavorite, fmtDateTime,
    openMoveModal, openReplaceUploadModal, trashDoc, restoreDoc, openDeleteModal, notePdf,
  });

  $('brand').addEventListener('click', (event) => {
    // A second press can land on the newly revealed logo. Leave Enter for the document.
    if (event.detail && revealPress && performance.now() - revealPress.at < 400
      && Math.hypot(event.clientX - revealPress.x, event.clientY - revealPress.y) < 12) return event.currentTarget.blur();
    openMenu($('app-menu'), event.currentTarget);
  });
  $('menu-trash').addEventListener('click', () => {
    $('app-menu').close();
    if (!inTrash()) openTrash();
  });

  let scopes = null; // the filter menu's contents, kept while the same list is on screen
  let loadingScopes = false;
  async function openFilterMenu(button) {
    if (loadingScopes) return;
    if (scopes?.list !== list) {
      loadingScopes = true;
      try {
        scopes = { list, ...await api('/api/owner/scopes') };
      } catch (error) {
        showToast(error instanceof Error ? error.message : '絞り込みの候補を読み込めませんでした');
        return;
      } finally {
        loadingScopes = false;
      }
      // The reader went on in the meantime.
      if (reading || inTrash() || anyModalOpen()) return;
    }
    const { projects, tags } = scopes;
    // A project shows its own documents by date, and so do search results.
    const grouped = view.byProject && !view.project;
    openChoices(button, 'プロジェクトとタグで絞り込む', [
      {
        kind: 'pair',
        items: view.query.trim() ? [] : [['更新順', false], ['プロジェクト別', true]].map(([label, byProject]) => ({
          label, checked: grouped === byProject,
          onSelect: () => grouped === byProject || changeView(byProject ? { byProject, project: null } : { byProject }),
        })),
      },
      {
        // A tab that made room for a long name stays within reach.
        items: chipsEl.querySelector('[data-filter="favorite"]').getClientRects().length ? []
          : [{ label: FILTER_LABELS.favorite, checked: false, onSelect: () => chooseTab('favorite') }],
      },
      {
        items: projects.filter((project) => project.documentCount).map(({ id, name, documentCount }) => ({
          label: name, count: documentCount, checked: view.project?.id === id,
          onSelect: () => changeView({ project: { id, name }, tag: null }),
        })),
      },
      {
        kind: 'tagset',
        items: tags.map(({ name }) => ({
          label: `#${name}`, checked: Boolean(view.tag) && tagKey(view.tag) === tagKey(name),
          onSelect: () => changeView({ tag: name, project: null }),
        })),
      },
    ]);
  }

  const findSection = (label) => [...tilesEl.querySelectorAll('.theme')].find((section) => section.dataset.label === label);

  /** A period (or project) heading lists every heading and jumps there, also past the loaded pages. */
  async function openHeadings(button, label) {
    const grouped = list.groups.length > 0;
    while (grouped && list.nextCursor && await cards?.more());
    // A change since then has drawn the list again.
    if (!button.isConnected) button = findSection(label)?.querySelector(':is(.dhead, .th) button');
    if (!button) return;
    const headings = grouped ? list.groups.map((group) => [group.projectName, group.count]) : [...list.periods];
    openChoices(button, '見出しへ移動', [{
      items: headings.map(([name, count]) => ({ label: name, count, checked: name === label, onSelect: () => jumpTo(name) })),
    }]);
  }

  async function jumpTo(label) {
    while (!findSection(label) && await cards?.more());
    const section = findSection(label);
    if (!section) return;
    const head = small.matches ? 0 : chipsEl.offsetHeight;
    scroller.scrollTop += section.getBoundingClientRect().top - scroller.getBoundingClientRect().top - head;
  }

  // ── Input ──

  chipsEl.addEventListener('click', (event) => {
    const button = event.target.closest('button');
    // A second tap on "back" lands on what was behind the document.
    if (!button || performance.now() - leftAt < 400) return;
    if (button.dataset.filter) chooseTab(button.dataset.filter);
    else if (button.id === 'trash-close') closeTrash();
    else if (button.id === 'scope-clear') clearScope();
    else if (button.id === 'scope-open') openFilterMenu(button);
    // Pressed with the keyboard, the button that ends a filter or the trash hides itself.
    if (!event.detail && button.hidden) $('scope-open').focus();
  });

  tilesEl.addEventListener('click', (event) => {
    const row = event.target.closest('.row-wrap');
    const doc = rowDoc(row);
    if (!doc || event.defaultPrevented) return;
    const button = event.target.closest('[data-action]');
    if (button?.dataset.action === 'menu') return openRowMenu(doc, button);
    if (button?.dataset.action === 'swipe-read') {
      dismissSwipe();
      return setRead(doc, isUnread(doc));
    }
    // With a modifier key the link opens in a new tab, as everywhere else.
    if (button || !event.target.closest('a.row')) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return notePdf(doc);
    event.preventDefault();
    selectDoc(doc, { press: true });
  });
  tilesEl.addEventListener('auxclick', (event) => {
    // The middle button opens a new tab, too.
    if (event.button === 1 && event.target.closest('a.row')) notePdf(rowDoc(event.target.closest('.row-wrap')));
  });
  tilesEl.addEventListener('contextmenu', (event) => {
    const row = event.target.closest('.row-wrap');
    if (!row) return;
    event.preventDefault();
    if (!small.matches) openRowMenu(rowDoc(row), row.querySelector('.row-more'), { x: event.clientX, y: event.clientY });
  });

  searchInput.addEventListener('input', () => search(searchInput.value));
  $('search-clear').addEventListener('click', () => {
    endSearch();
    searchInput.focus();
  });

  function enterDocument() {
    const { element } = frames.get(current.id) ?? {};
    if (current.format === 'pdf') return element?.querySelector('a').click();
    if (!element?.classList.contains('on')) return;
    pressedAt = performance.now();
    element.focus();
    element.contentDocument.getElementById('document-sandbox').focus();
  }

  function onEscape(event) {
    if (dismissSwipe()) return;
    if (reading) return leaveReading();
    const typing = event.target === searchInput;
    if (wide && !typing) return setWide(false);
    if (typing || view.query) {
      event.preventDefault();
      endSearch();
      return searchInput.blur();
    }
    if (inTrash()) return closeTrash();
    if (view.project || view.tag) return clearScope();
    if (!toastEl.hidden) leaveToast();
  }

  const KEYS = {
    j: (event) => step(1, event.repeat),
    k: (event) => step(-1, event.repeat),
    // Two quick presses were meant for one document.
    m: (event) => event.repeat || performance.now() - readOnAt < 400 || readOnward(),
    s: (event) => event.repeat || toggleFavorite(current),
    f: () => setWide(!wide),
  };

  /** In a narrow window the arrow keys scroll what is in front. */
  function scrollWithKeys(event) {
    if (reading) {
      event.preventDefault();
      if (current.format !== 'pdf') enterDocument();
    } else if (document.activeElement === document.body) {
      event.preventDefault();
      scroller.scrollBy({ top: event.key === 'ArrowDown' ? 40 : -40 });
    }
  }

  window.addEventListener('keydown', (event) => {
    if (isComposing(event) || anyModalOpen()) return;
    const typing = event.target === searchInput;
    const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
    if (key === 'Escape') return onEscape(event);
    if ((event.metaKey || event.ctrlKey) && key === 'z' && !event.shiftKey && !typing) {
      event.preventDefault();
      return undo();
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      if (small.matches && !typing) return scrollWithKeys(event);
      if (inTrash() || small.matches) return;
      event.preventDefault();
      return step(key === 'ArrowDown' ? 1 : -1, event.repeat);
    }
    if (typing) {
      // Enter keeps the results and gives the keys back to the list.
      if (key === 'Enter') searchInput.blur();
      return;
    }
    const focused = document.activeElement;
    if (key === 'Enter' && !small.matches && current
      && (focused === document.body || focused === pane || focused.matches('.now a.row'))) {
      event.preventDefault();
      return enterDocument();
    }
    if (key === '/') {
      event.preventDefault();
      if (wide) setWide(false);
      searchInput.focus();
      return searchInput.select();
    }
    if (!Object.hasOwn(KEYS, key) || small.matches || !current || (inTrash() && key !== 'f')) return;
    event.preventDefault();
    KEYS[key](event);
    // After Shift+Tab a button of the bar can have the focus. Enter now means the next document.
    if ('jkm'.includes(key) && bar.contains(document.activeElement)) pane.focus({ preventScroll: true });
  });

  // A press inside the document moves the keyboard there. Coming back over the list or bar brings it home.
  let pointer = null;
  let restedAt = null; // the pointer when the document took the focus
  for (const type of ['pointerover', 'pointermove', 'pointerdown']) {
    window.addEventListener(type, ({ clientX, clientY }) => { pointer = { clientX, clientY }; }, true);
  }
  const leaveFrame = ({ clientX, clientY }) => {
    if (document.activeElement?.tagName !== 'IFRAME') return;
    // The pointer can still lie on the row that was opened, and a closing menu puts a resting one on the list.
    // A nudge is not a wish to come back.
    if (restedAt && Math.hypot(clientX - restedAt.clientX, clientY - restedAt.clientY) < 3) return;
    document.activeElement.blur();
    window.focus();
  };
  for (const element of [listEl, bar]) {
    for (const type of ['pointerenter', 'pointermove']) element.addEventListener(type, leaveFrame);
  }

  // A document that was pressed once can take the focus later on. Do not let it read along when it is
  // hidden or behind a dialog, or in the middle of a search.
  let homeFocus = null;
  let leftSearchAt = -1e4;
  searchInput.addEventListener('blur', () => { leftSearchAt = performance.now(); });
  document.addEventListener('focusin', ({ target }) => {
    if (target.tagName !== 'IFRAME') homeFocus = target;
  });
  function takeFocusBack(target = homeFocus?.isConnected ? homeFocus : pane) {
    document.activeElement?.blur();
    window.focus();
    target.focus({ preventScroll: true });
  }
  window.addEventListener('blur', () => {
    const frame = document.activeElement;
    if (frame?.tagName !== 'IFRAME') return;
    restedAt = pointer;
    // The keys follow only a change made after this event.
    if (frame.closest('[inert]') || anyModalOpen()) return setTimeout(takeFocusBack);
    // Without scripts a document gets the focus only from the reader.
    const isSuspect = performance.now() - leftSearchAt < 100
      && sandboxOf(frames.get(current?.id))?.sandbox.contains('allow-scripts');
    if (!isSuspect) {
      picked = true;
      return;
    }
    // This page never hears of a press inside the document. The document's own notice follows in a moment.
    setTimeout(() => {
      if (document.activeElement !== frame) return;
      if (performance.now() - pressedAt < 400) picked = true;
      else takeFocusBack();
    }, 100);
  });

  // ── Returning to this page ──

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') return loadDocuments({ revalidate: true });
    // A phone can end the page from here on without another word.
    saveView();
    finishSaving();
  });
  window.addEventListener('pagehide', saveView);

  function saveView() {
    // Until the list is there, what was saved before is still the place to return to.
    if (arrival?.isRestoring) return;
    // Lists and documents stay out of the browser's storage. Only the way to ask for them again is kept.
    const strip = (from) => from && {
      view: from.view, depth: from.depth, top: from.top, anchor: from.anchor, id: from.id, picked: from.picked,
      kept: from.kept && { id: from.kept.id }, isSought: from.isSought, chosenBeside: from.chosenBeside,
    };
    const { before, after } = afterCurrent();
    // While sideways, Back can still dismiss a reader opened in portrait, even during a reload.
    const hasReadingStep = Boolean(history.state?.reading && chosenBeside === current?.id);
    writeStorage('sessionStorage', VIEW_KEY, JSON.stringify({
      ...strip(place()), expanded: [...expandedProjects], reading: reading || hasReadingStep, wide, chosenBeside,
      seen: [...seen].slice(-SEEN_LIMIT),
      // The open row can be gone on return, e.g. once its document was read on its own page.
      next: after[0]?.dataset.docId, previous: before.at(-1)?.dataset.docId,
      places: Object.fromEntries(Object.entries(places).map(([name, from]) => [name, strip(from)])),
    }));
  }

  function savedView() {
    const text = readStorage('sessionStorage', VIEW_KEY);
    if (!text) return null;
    const saved = JSON.parse(text);
    return typeof saved?.view?.query === 'string' && Array.isArray(saved.expanded) ? saved : null;
  }

  /** The first screen: the newest unread document that can be read right here, else the one left open last time. */
  function openFirst() {
    if (small.matches) return;
    const all = rows().map(rowDoc).filter(opensByItself);
    const unread = all.filter(isUnread);
    const last = opensByItself(list.returnDocument) ? list.returnDocument : null;
    const doc = unread.find((item) => item.format !== 'pdf') ?? last ?? unread[0] ?? all[0];
    if (doc) openDoc(doc, { stay: true });
  }

  function start() {
    const visited = location.hash.match(/^#(read|from)=([a-z0-9_-]{6,64})$/i);
    const { type } = performance.getEntriesByType('navigation')[0] ?? {};
    const saved = visited || type === 'reload' || type === 'back_forward' ? savedView() : null;
    if (visited) history.replaceState(history.state, '', location.pathname + location.search);
    if (saved) {
      Object.assign(view, saved.view);
      Object.assign(places, saved.places);
      for (const id of saved.expanded) expandedProjects.add(id);
      for (const [id, updatedAt] of saved.seen ?? []) noteSeen(id, updatedAt);
      picked = saved.picked;
      if (!visited && !small.matches && !saved.reading) chosenBeside = saved.chosenBeside ?? null;
      searchInput.value = view.query;
      setWide(saved.wide);
    }
    const lastOpen = readStorage('localStorage', LAST_OPEN_KEY);
    const id = visited?.[2] ?? saved?.id;
    if (!visited && saved?.isSought) sought = id;
    arrival = {
      isRestoring: Boolean(saved),
      place: saved && { depth: saved.depth, top: saved.top, anchor: saved.anchor, id },
      depth: saved?.depth,
      returnId: id ?? (/^[a-z0-9_-]{6,64}$/i.test(lastOpen ?? '') ? lastOpen : null),
      run() {
        if (saved) returnToTop(saved);
        const held = list.documents.find((item) => frozen.has(item.id));
        if (held) showToast(`前回「${held.title}」を開いたときに画面が止まったため、自動では開いていません`);
        const doc = id && !frozen.has(id) && findDoc(id);
        const near = doc && saved?.id === id && !rowFor(id) ? rowFor(saved.next ?? '') ?? rowFor(saved.previous ?? '') : null;
        if (near) {
          currentIndex = rows().indexOf(near) + Number(near.dataset.docId !== saved.next);
          around = [];
        }
        if (!doc) {
          if (saved && history.state?.reading) leaveReading();
          openFirst();
        } else if (!small.matches) {
          if (!visited && saved?.reading && history.state?.reading) chosenBeside = id;
          openDoc(doc, { stay: Boolean(saved) && !visited });
        } else if (visited || (saved.reading && !history.state?.reading)) {
          // Back can arrive while the list is still on its way.
          current = doc;
          showRow(mark() ?? near);
        } else if (saved.reading || saved.chosenBeside === id) {
          // The page may have been discarded sideways and restarted upright. Reuse an existing step.
          withoutSliding(() => openDoc(doc));
        } else {
          if (history.state?.reading) leaveReading();
          current = doc;
          mark();
        }
        if (doc && sought === id) reachRow(doc, { top: scroller.scrollTop, anchor: anchorRow() });
        if (visited?.[1] !== 'read' || !doc) return;
        if (doc.isRead) {
          showToast('既読にしました', noteUndo(createUndo(doc, 'read', (retry) => patchDocState(doc, { isRead: false }, retry))));
        }
        else showToast('最新版は未読です。内容を確認してください');
      },
    };
    applyReading(false);
    applyPaper(DEFAULT_PAPER);
    loadDocuments();
  }
  start();
})();
