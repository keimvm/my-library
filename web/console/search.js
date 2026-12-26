/**
 * Derived from HTML共有くん (https://github.com/minorun365/html-share) web/app/index.html
 * Copyright 2026 Minoru Onda
 * Licensed under the Apache License, Version 2.0.
 *
 * Modifications for My Library (2026):
 * - Handle search controls and highlight normalized matches at grapheme boundaries.
 */
const tagKey = (tag) => tag.normalize('NFKC').toLowerCase();
const graphemes = new Intl.Segmenter('ja');

function createHighlighter(searchQuery) {
  const searchTokens = tagKey(searchQuery).trim().split(/\s+/).filter(Boolean).slice(0, 12);
  return function highlight(element, text) {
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
  };
}

function setupSearch({ searchInput, searchToggle, searchClear, scheduleSearch }) {
  function setSearching(open) {
    searchToggle.setAttribute('aria-expanded', String(open));
    searchToggle.setAttribute('aria-label', open ? '検索を閉じる' : '資料を検索');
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

  return { closeSearch, setSearching };
}
