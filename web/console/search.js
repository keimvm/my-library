/**
 * Derived from HTML共有くん (https://github.com/minorun365/html-share) web/app/index.html
 * Copyright 2026 Minoru Onda
 * Licensed under the Apache License, Version 2.0.
 *
 * Modifications for My Library (2026):
 * - Highlight normalized matches at grapheme boundaries.
 * - Start excerpts near the first match.
 * - Break titles between phrases in browsers that cannot do it themselves.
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

// The excerpt has the match in its middle, but a row shows only two lines. Start just before the match.
function shortenLead(snippet) {
  const lead = snippet.firstChild;
  if (lead?.nodeType !== Node.TEXT_NODE || !lead.nextSibling) return;
  let from = lead.data.length;
  let room = 24;
  for (const { index, segment } of [...graphemes.segment(lead.data)].reverse()) {
    room -= /^[ -~]$/.test(segment) ? 1 : 2;
    if (room < 0) break;
    from = index;
  }
  if (!from) return;
  let near = lead.data.slice(from);
  if (/\w$/.test(lead.data.slice(0, from))) near = near.replace(/^\w+/, '');
  lead.data = `…${near.slice(near.lastIndexOf('。') + 1).trimStart()}`;
}

// Safari has no `word-break: auto-phrase`. Mark the places where a title may turn instead.
const phraseSegmenter = CSS.supports('word-break', 'auto-phrase') ? null : new Intl.Segmenter('ja', { granularity: 'word' });
if (phraseSegmenter) document.documentElement.classList.add('phrase');

function setPhrases(element) {
  const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
  const texts = [];
  while (walker.nextNode()) texts.push(walker.currentNode);
  for (const node of texts) {
    // Keep a number or Latin word on the line of the Japanese that follows it.
    node.data = node.data.replace(/([A-Za-z0-9]) (?=[ぁ-んァ-ヶ一-龠])/g, '$1\u00a0');
    if (!phraseSegmenter) continue;
    const parts = [];
    let from = 0;
    for (const { segment, index } of phraseSegmenter.segment(node.data)) {
      const before = node.data.slice(0, index);
      const opens = /^[（「『]/.test(segment);
      const starts = /^[一-龠々ァ-ヶ]/.test(segment) && !/[一-龠々ァ-ヶー0-9（「『・\u00a0]$/.test(before);
      if (!index || !(opens || starts)) continue;
      parts.push(node.data.slice(from, index), document.createElement('wbr'));
      from = index;
    }
    if (parts.length) node.replaceWith(...parts, node.data.slice(from));
  }
}
