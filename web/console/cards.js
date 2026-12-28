/**
 * Derived from HTML共有くん (https://github.com/minorun365/html-share) web/app/index.html
 * Copyright 2026 Minoru Onda
 * Licensed under the Apache License, Version 2.0.
 *
 * Modifications for My Library (2026):
 * - Draw a flock of arrows over the grid and around the empty state.
 * - Append fixed-size document pages to date sections, project previews and the trash.
 * - Keep existing rows connected while loading, and discard responses for closed views.
 * - Preserve the visible document and keyboard focus across fresh snapshots and retries.
 * - Draw each document as a card with the project, the title, the summary and the date. The whole
 *   surface opens the document.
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

/** A title that would lose its end is set solid first, then gets one more line. */
function fitTitles(rows) {
  let cut = rows.map((row) => row.querySelector('.t'));
  for (const title of cut) title.classList.remove('long', 'longer');
  for (const name of ['long', 'longer']) {
    cut = cut.filter((title) => title.scrollHeight > title.clientHeight + 2);
    for (const title of cut) title.classList.add(name);
  }
}

function createRows({
  highlight, tags, dates, today, byProject, isFlat, query, focusTag, projectFocus, documentHref, restoreDoc, isUnread, isFavorite, trashed,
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

  /** The top line: the project, and the tag that tells why the document is in this list. */
  function createMeta(doc) {
    const meta = span('meta');
    const project = span('proj');
    meta.append(project);
    // Inside one project its tags say more than its name. A document without tags still shows the name.
    if (!trashed && !query && (projectFocus || byProject)) {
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
    return meta;
  }

  /** The bottom line: when it changed, or in the trash when it goes, and the marks. */
  function createFoot(doc) {
    const foot = span('foot');
    const time = document.createElement('time');
    if (trashed) {
      time.className = 'purge-in';
      time.dateTime = doc.purgeAt;
      time.textContent = purgeLabel(doc);
      time.title = `削除 ${dates.fmtDateTime(doc.deletedAt)}\n完全削除予定 ${dates.fmtDateTime(doc.purgeAt)}`;
    } else {
      time.dateTime = doc.updatedAt;
      // Without the heading of a period the card names the day itself.
      time.textContent = dates.shortTime(doc.updatedAt, today, byProject || isFlat);
      time.title = `更新 ${dates.fmtDateTime(doc.updatedAt)}${doc.source ? `\n登録元: ${doc.source}` : ''}`;
    }
    foot.append(time);
    if (doc.format === 'pdf') foot.append(span('pdf', 'PDF'));
    return foot;
  }

  /** Under the title: the summary, or in a search the words around the match. */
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
    const title = span('t');
    highlight(title, doc.title);
    setPhrases(title);
    // A screen reader hears the title first. The style sheet puts the top line above it.
    anchor.append(title, createMeta(doc), ...createPreview(doc), createFoot(doc), createIcon('ku', 'ku'));
    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'row-more ib';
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
      wrap.querySelector('.meta').prepend(dot);
    }
    wrap.querySelector('.star')?.remove();
    if (isFavorite(doc)) {
      const star = createIcon('star', 'star on');
      star.removeAttribute('aria-hidden');
      star.setAttribute('role', 'img');
      star.setAttribute('aria-label', 'お気に入り');
      wrap.querySelector('.foot').append(star);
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
    note.textContent = `削除から${trashRetentionDays}日後に自動で完全に削除されます。カードを押すと中身を確認できます。`;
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

/**
 * The flock of small arrows behind the name of the library and around an empty list.
 *
 * It follows the Vicsek model: every arrow moves at one speed and turns to the mean direction of the
 * others within a radius, plus some noise. The edges wrap around. Lengths are in CSS pixels.
 * It keeps clear of the controls and the text, stops after a while without input, and stands still for
 * readers who ask for less motion or switch it off.
 */
function createFlock({ count, width, height, seed, steer }) {
  const RADIUS = 52;
  const SPEED = 5.4; // per step
  const NOISE = 1;
  const GAP = 28; // closer neighbors push each other away
  const make = () => new Float32Array(count);
  const [x, y, angle, lastX, lastY, lastAngle, cos, sin] = Array.from({ length: 8 }, make);
  const next = new Int32Array(count);
  let head = new Int32Array(0);
  const force = { x: 0, y: 0 };
  /** The same seed gives the same flight. */
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = 0; i < count; i++) {
    x[i] = lastX[i] = random() * width;
    y[i] = lastY[i] = random() * height;
    angle[i] = lastAngle[i] = random() * 2 * Math.PI;
  }
  const flock = { count, width, height, x, y, angle, lastX, lastY, lastAngle, step, at, resize };

  function step() {
    // Cells of at least the radius, so that only the nine around an arrow matter.
    const { width: w, height: h } = flock;
    const columns = Math.max(1, Math.floor(w / RADIUS));
    const lines = Math.max(1, Math.floor(h / RADIUS));
    if (head.length !== columns * lines) head = new Int32Array(columns * lines);
    head.fill(-1);
    const columnOf = (i) => Math.min(columns - 1, Math.floor((x[i] / w) * columns));
    const lineOf = (i) => Math.min(lines - 1, Math.floor((y[i] / h) * lines));
    for (let i = 0; i < count; i++) {
      lastX[i] = x[i];
      lastY[i] = y[i];
      lastAngle[i] = angle[i];
      cos[i] = Math.cos(angle[i]);
      sin[i] = Math.sin(angle[i]);
      const cell = lineOf(i) * columns + columnOf(i);
      next[i] = head[cell];
      head[cell] = i;
    }
    // With fewer than three cells in a direction, count none of them twice.
    const spanX = Math.min(3, columns);
    const spanY = Math.min(3, lines);
    for (let i = 0; i < count; i++) {
      let towardY = 0;
      let towardX = 0;
      const column = columnOf(i);
      const line = lineOf(i);
      for (let dy = 0; dy < spanY; dy++) {
        const row = ((line + dy - 1 + lines) % lines) * columns;
        for (let dx = 0; dx < spanX; dx++) {
          for (let j = head[row + ((column + dx - 1 + columns) % columns)]; j >= 0; j = next[j]) {
            const offsetX = shortest(lastX[j] - lastX[i], w);
            const offsetY = shortest(lastY[j] - lastY[i], h);
            const distance = Math.sqrt(offsetX * offsetX + offsetY * offsetY);
            if (distance > RADIUS) continue;
            towardY += sin[j];
            towardX += cos[j];
            if (distance >= GAP || distance === 0) continue;
            const away = 6 * (1 / distance - 1 / GAP);
            towardY -= away * offsetY;
            towardX -= away * offsetX;
          }
        }
      }
      force.x = force.y = 0;
      steer(lastX[i], lastY[i], force);
      angle[i] = Math.atan2(towardY + force.y, towardX + force.x) + (random() - .5) * NOISE;
      x[i] = (lastX[i] + SPEED * Math.cos(angle[i]) + w) % w;
      y[i] = (lastY[i] + SPEED * Math.sin(angle[i]) + h) % h;
    }
  }

  /** Where each arrow is between the last step and this one. */
  function at(fraction, each) {
    for (let i = 0; i < count; i++) {
      each(i,
        lastX[i] + shortest(x[i] - lastX[i], flock.width) * fraction,
        lastY[i] + shortest(y[i] - lastY[i], flock.height) * fraction,
        lastAngle[i] + shortest(angle[i] - lastAngle[i], 2 * Math.PI) * fraction);
    }
  }

  function resize(newWidth, newHeight) {
    for (let i = 0; i < count; i++) {
      x[i] *= newWidth / flock.width;
      lastX[i] *= newWidth / flock.width;
      y[i] *= newHeight / flock.height;
      lastY[i] *= newHeight / flock.height;
    }
    flock.width = newWidth;
    flock.height = newHeight;
  }

  return flock;
}

/** The shorter way around, where the far edge joins the near one. */
const shortest = (distance, span) => distance - span * Math.round(distance / span);

/**
 * Draws a flock on `canvas`, which has its size and its colors (`color`, `caret-color` and
 * `border-top-color`) from the style sheet. `avoid` lists the elements to keep clear of, `accents` tells
 * how many arrows wear the accent color, and `isStill` whether nothing may move.
 */
function setupFlock({ canvas, avoid, accents, isStill }) {
  const STEPS_PER_SECOND = 12;
  const FRAME_MS = 1000 / 30 - 7.5;
  const REST_MS = 20_000;
  const EDGE = 24; // the flight goes on this far outside the canvas
  const AREA_PER_ARROW = 4800;
  const [FEWEST, MOST] = [18, 150];
  const context = canvas.getContext('2d');
  const [shownX, shownY, shownAngle, heading, opacity] = Array.from({ length: 5 }, () => new Float32Array(MOST));
  let width = 1;
  let height = 1;
  let boxes = [];
  let bounds = null;
  let flock = null;
  let colors = [];
  let isRunning = true;

  const offsetX = (box, x) => Math.max(box.left - x, 0) - Math.max(x - box.right, 0);
  const offsetY = (box, y) => Math.max(box.top - y, 0) - Math.max(y - box.bottom, 0);
  const distance = (box, x, y) => Math.hypot(offsetX(box, x), offsetY(box, y));

  function measure() {
    const frame = canvas.getBoundingClientRect();
    width = Math.max(1, frame.width);
    height = Math.max(1, frame.height);
    const side = width < 760 ? 32 : 60;
    bounds = { left: EDGE + side, right: EDGE + width - side, top: EDGE + 34, bottom: EDGE + height - 34 };
    boxes = avoid().filter((element) => element?.offsetWidth).map((element) => {
      const { left, right, top, bottom } = element.getBoundingClientRect();
      return {
        left: left - frame.left + EDGE, right: right - frame.left + EDGE,
        top: top - frame.top + EDGE, bottom: bottom - frame.top + EDGE,
      };
    });
  }

  function steer(x, y, force) {
    const push = (dx, dy, strength) => {
      const length = Math.hypot(dx, dy) || 1;
      force.x += (strength * dx) / length;
      force.y += (strength * dy) / length;
    };
    for (const box of boxes) {
      const away = distance(box, x, y);
      if (away === 0) {
        push((x - (box.left + box.right) / 2) / (box.right - box.left), (y - (box.top + box.bottom) / 2) / (box.bottom - box.top), 14);
      } else if (away < 38) {
        push(-offsetX(box, x), -offsetY(box, y), 14 * (1 - away / 38));
      }
    }
    force.x += offsetX(bounds, x) * .72;
    force.y += offsetY(bounds, y) * .72;
  }

  const wanted = () => Math.round(Math.min(MOST, Math.max(FEWEST, (width * height) / AREA_PER_ARROW)));

  function land() {
    for (let i = 0; i < flock.count; i++) {
      shownX[i] = flock.x[i];
      shownY[i] = flock.y[i];
      shownAngle[i] = heading[i] = flock.angle[i];
    }
  }

  function gather() {
    flock = createFlock({ count: wanted(), width: width + EDGE * 2, height: height + EDGE * 2, seed: 20261228, steer });
    // Long enough to have found together.
    for (let i = 0; i < 260; i++) flock.step();
    land();
  }

  /** An arrow fades out before it comes over a control, and where it would cover another one. */
  function visibility(i) {
    let shown = 1;
    for (const box of boxes) shown = Math.min(shown, distance(box, shownX[i], shownY[i]) / 8 - .9);
    for (let j = 0; j < i && shown > 0; j++) {
      const square = (shownX[j] - shownX[i]) ** 2 + (shownY[j] - shownY[i]) ** 2;
      if (square < 400) shown = Math.min(shown, (Math.sqrt(square) - 14) / 5);
    }
    return shown;
  }

  const accented = new Set();
  /** The same arrows keep the accent color as long as they can be seen, and they stay apart. */
  function chooseAccents() {
    const wantedAccents = Math.max(0, Math.min(accents(), flock.count));
    const isSeen = (i, least) => i < flock.count && opacity[i] >= least && distance(bounds, shownX[i], shownY[i]) < 23;
    for (const i of [...accented]) if (!isSeen(i, .5)) accented.delete(i);
    for (const i of [...accented].slice(wantedAccents)) accented.delete(i);
    for (let gap = 104; accented.size < wantedAccents && gap >= 0; gap -= 26) {
      for (let i = 0; i < flock.count && accented.size < wantedAccents; i++) {
        const isApart = [...accented].every((j) => Math.hypot(shownX[j] - shownX[i], shownY[j] - shownY[i]) > gap);
        if (isSeen(i, 1) && !accented.has(i) && isApart) accented.add(i);
      }
    }
  }

  let beat = 0;
  function drawArrow(i, scale) {
    const cos = Math.cos(shownAngle[i]) * scale;
    const sin = Math.sin(shownAngle[i]) * scale;
    const wing = Math.sin(beat + i * 2.4);
    context.beginPath();
    for (const [along, across] of [[8, 0], [wing, 10], [wing - 8, 10], [0, 0], [wing - 8, -10], [wing, -10]]) {
      context.lineTo(shownX[i] + along * cos - across * sin, shownY[i] + along * sin + across * cos);
    }
    context.fill();
  }

  function draw(fraction, follow) {
    measure();
    const ratio = Math.min(devicePixelRatio || 1, 2);
    const pixels = [Math.round(width * ratio), Math.round(height * ratio)];
    if (canvas.width !== pixels[0] || canvas.height !== pixels[1]) [canvas.width, canvas.height] = pixels;
    context.setTransform(ratio, 0, 0, ratio, -EDGE * ratio, -EDGE * ratio);
    context.clearRect(0, 0, flock.width, flock.height);
    flock.at(fraction, (i, x, y, angle) => {
      shownX[i] = (shownX[i] + shortest(x - shownX[i], flock.width) * follow + flock.width) % flock.width;
      shownY[i] = (shownY[i] + shortest(y - shownY[i], flock.height) * follow + flock.height) % flock.height;
      heading[i] += shortest(angle - heading[i], 2 * Math.PI) * follow;
      shownAngle[i] += shortest(heading[i] - shownAngle[i], 2 * Math.PI) * follow;
    });
    for (let i = 0; i < flock.count; i++) opacity[i] = visibility(i);
    chooseAccents();
    for (let i = flock.count - 1; i >= 0; i--) {
      if (opacity[i] <= 0) continue;
      const isFar = i > flock.count / 2 && !accented.has(i);
      context.globalAlpha = opacity[i];
      context.fillStyle = accented.has(i) ? colors[2] : isFar ? colors[0] : colors[1];
      drawArrow(i, isFar ? .64 : .78);
    }
  }

  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  let timer = 0;
  let frame = 0;
  let drawnAt = 0;
  let owed = 0; // steps that are due, with a fraction
  let touchedAt = performance.now();
  let pace = 1;
  let isAsleep = false;

  function tick(now) {
    if (now - drawnAt < FRAME_MS) {
      frame = requestAnimationFrame(tick);
      return;
    }
    const elapsed = Math.min(now - drawnAt, 100);
    drawnAt = now;
    const isIdle = now - touchedAt > REST_MS;
    pace += (Number(!isIdle) - pace) * (1 - Math.exp(-elapsed / (isIdle ? 700 : 200)));
    for (owed += (elapsed * pace * STEPS_PER_SECOND) / 1000; owed >= 1; owed--) flock.step();
    beat += elapsed * pace * .0065;
    draw(owed, 1 - Math.exp(-elapsed / 180));
    isAsleep = isIdle && pace < .01;
    if (!isAsleep) timer = setTimeout(() => { frame = requestAnimationFrame(tick); }, FRAME_MS);
  }

  function halt() {
    clearTimeout(timer);
    cancelAnimationFrame(frame);
  }

  /** Draws the flock as it is now and lets it fly on, unless it has to stand still. */
  function refresh() {
    halt();
    isAsleep = false;
    if (!isRunning || document.visibilityState === 'hidden' || !canvas.offsetWidth) return;
    const style = getComputedStyle(canvas);
    colors = [style.color, style.caretColor, style.borderTopColor];
    measure();
    const flies = !reducedMotion.matches && !isStill();
    const size = [width + EDGE * 2, height + EDGE * 2];
    if (flock && (flock.width !== size[0] || flock.height !== size[1])) {
      // Without motion nothing would lead the arrows to their new places.
      if (flies && Math.abs(wanted() - flock.count) <= flock.count / 4) flock.resize(...size);
      else flock = null;
    }
    if (!flock) gather();
    draw(owed, 0);
    if (flies) frame = requestAnimationFrame(tick);
  }

  for (const type of ['pointermove', 'pointerdown', 'keydown', 'scroll']) {
    window.addEventListener(type, () => {
      touchedAt = performance.now();
      if (isAsleep) refresh();
    }, { passive: true, capture: true });
  }
  document.addEventListener('visibilitychange', refresh);
  reducedMotion.addEventListener('change', refresh);
  new ResizeObserver(refresh).observe(canvas);

  return {
    refresh,
    /** Nothing moves beside a document. */
    run(on) {
      if (on === isRunning) return;
      isRunning = on;
      touchedAt = performance.now();
      refresh();
    },
  };
}
