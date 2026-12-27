// An HTML comment as browsers parse it: `<!-->` and `<!--->` close immediately, `--!>` also ends a
// comment, and the body never runs past the first end (so backtracking cannot stretch one comment over
// later markup). Otherwise markup the browser executes, such as a script ahead of the viewer guard,
// would be treated as commented out.
const HTML_COMMENT_SOURCE = '<!--(?:-?>|(?!-?>)(?:(?!--!?>)[\\s\\S])*(?:--!?>|$))';
const HTML_COMMENT = new RegExp(HTML_COMMENT_SOURCE, 'g');

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  copy: '©',
  reg: '®',
  trade: '™',
  yen: '¥',
  // Punctuation references, so script code spelled with them is still recognized.
  lsqb: '[', rsqb: ']', lbrack: '[', rbrack: ']', lpar: '(', rpar: ')', lcub: '{', rcub: '}',
  period: '.', excl: '!', semi: ';', colon: ':', comma: ',', plus: '+', equals: '=', lowbar: '_',
  grave: '`', bsol: '\\', sol: '/', num: '#', dollar: '$', percnt: '%', ast: '*', verbar: '|',
  vert: '|', quest: '?', commat: '@', tab: '\t', newline: '\n',
};

function decodeHtmlEntities(input: string): string {
  // Browsers also decode numeric references without the trailing semicolon.
  return input.replace(/&(#x[0-9a-f]+;?|#\d+;?|[a-z][a-z0-9]+;)/gi, (match, ref: string) => {
    const entity = ref.replace(/;$/, '');
    const lower = entity.toLowerCase();
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return Object.hasOwn(NAMED_ENTITIES, lower) ? NAMED_ENTITIES[lower] : match;
  });
}

export function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function escapeHtmlAttr(value: string): string {
  return escapeHtmlText(value)
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function extractSearchText(html: string): string {
  const withoutNoise = html
    .replace(HTML_COMMENT, ' ')
    .replace(/<script\b[^<>]*>[\s\S]*?(?:<\/script\s*>|$)/gi, ' ')
    .replace(/<style\b[^<>]*>[\s\S]*?(?:<\/style\s*>|$)/gi, ' ')
    .replace(/<noscript\b[^<>]*>[\s\S]*?(?:<\/noscript\s*>|$)/gi, ' ')
    .replace(/<svg\b[^<>]*class\s*=\s*["'][^"']*\bbrief-defs\b[^"']*["'][^<>]*>[\s\S]*?(?:<\/svg\s*>|$)/gi, ' ')
    .replace(/<template(?=[\s/>])[^<>]*>[\s\S]*?(?:<\/template\s*>|$)/gi, ' ');

  // Both </head> and <body> are optional. An SVG also ends the head, and
  // its <title> is searchable text that may use the self-closing <title/>.
  // Find the opening title first so literal markup in its text cannot end the head.
  const first = /<(title|\/head|body|svg)(?=[\s/>])/i.exec(withoutNoise);
  const content = first?.[1].toLowerCase() === 'title'
    ? withoutNoise.replace(/<title(?=[\s/>])[^<>]*>[\s\S]*?(?:<\/title\s*>|$)/i, ' ')
    : withoutNoise;

  // Inline formatting can split a single word. Keep explicit whitespace and block separators.
  const text = content
    .replace(/<\/?(?:a|abbr|b|bdi|bdo|cite|code|del|dfn|em|i|ins|kbd|mark|q|s|samp|small|span|strong|sub|sup|time|u|var|wbr)(?=[\s/>])[^<>]*>/gi, '')
    .replace(/<[^<>]+>/g, ' ');
  return normalizeForSearch(decodeHtmlEntities(text))
    .replace(/\s+/g, ' ')
    .trim();
}

/** Unicode normalization shared by stored search columns and search queries. */
export function normalizeForSearch(text: string): string {
  return text.normalize('NFKC');
}

/**
 * Keep snippet positions aligned with lowercase matches. Capital dotted I is
 * the one character whose default Unicode lowercase expands to two code points.
 */
export function alignSearchText(text: string): string {
  return text.replaceAll('\u0130', 'I\u0307');
}

/** Do not split a surrogate pair or the two units of a decomposed dotted I. */
export function searchSliceBoundary(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index;
  const code = text.charCodeAt(index);
  if (code >= 0xdc00 && code <= 0xdfff) return index - 1;
  if (code === 0x0307 && text[index - 1] === 'I') return index - 1;
  return index;
}

/** Case-insensitive match key: tags (document_tags.tag_lower), project names, and search tokens. */
export function searchKey(text: string): string {
  return normalizeForSearch(text).toLowerCase();
}

/** Lower-cased, normalized title + summary used for substring search (documents.search_meta). */
export function buildSearchMeta(title: string, summary: string): string {
  return searchKey(`${title}\n${summary}`);
}

export function tokenizeSearchQuery(query: string): string[] {
  return searchKey(query)
    .trim()
    .split(/[\s\u3000]+/)
    .filter((token) => token.length > 0)
    .slice(0, 12);
}

export function buildSearchSnippet(searchText: string, tokens: string[], maxLength = 130): string | undefined {
  if (!searchText || tokens.length === 0) return undefined;
  const normalized = alignSearchText(normalizeForSearch(searchText));
  const lower = normalized.toLowerCase();
  let matchIndex = -1;
  let matchLen = 0;
  for (const token of tokens) {
    const idx = lower.indexOf(token);
    if (idx >= 0 && (matchIndex < 0 || idx < matchIndex)) {
      matchIndex = idx;
      matchLen = token.length;
    }
  }
  if (matchIndex < 0) return undefined;

  const half = Math.floor((maxLength - matchLen) / 2);
  const start = searchSliceBoundary(normalized, Math.max(0, matchIndex - Math.max(24, half)));
  const end = searchSliceBoundary(normalized, Math.min(normalized.length, start + maxLength));
  const prefix = start > 0 ? '…' : '';
  const suffix = end < normalized.length ? '…' : '';
  return `${prefix}${normalizeForSearch(normalized.slice(start, end).trim())}${suffix}`;
}

// Tags that open a nested browsing context. A srcdoc child would run its own scripts in a realm the
// guard script never touched (the guard also removes such frames at runtime).
const NESTED_CONTEXT_TAGS = ['iframe', 'frame', 'frameset', 'object', 'embed', 'fencedframe', 'portal'] as const;
const NESTED_CONTEXT_TAG_NAMES: ReadonlySet<string> = new Set(NESTED_CONTEXT_TAGS);
const NESTED_CONTEXT_TAG_ALTERNATION = NESTED_CONTEXT_TAGS.join('|');
const NESTED_CONTEXT_TAG = new RegExp(`<\\s*\\/?\\s*(?:${NESTED_CONTEXT_TAG_ALTERNATION})\\b`, 'i');

// APIs ordinary calculators, charts, and tabs never need: network and peer-to-peer channels,
// dynamic code evaluation, string/escape obfuscation, reflective global access, and reaching into
// another frame's realm. Matched against script code only, never against prose.
const RISKY_SCRIPT_CODE: readonly RegExp[] = [
  /RTC[A-Z]/,
  /\b(?:fetch|XMLHttpRequest|WebSocket|WebTransport|EventSource|sendBeacon)\b/,
  /\b(?:eval|Function|import|importScripts)\s*\(|\bset(?:Timeout|Interval)\s*\(\s*["'`]/,
  /\b(?:atob|fromCharCode|fromCodePoint|setHTMLUnsafe|parseHTMLUnsafe)\b|\bdocument\s*\.\s*(?:write|open)\b/,
  /\b(?:window|globalThis|self|frames)\s*(?:\?\.\s*)?\[|\bReflect\s*\.|\bgetOwnProperty(?:Names|Descriptors?)\b/,
  /\bcontent(?:Window|Document)\b/,
  /\b(?:attachShadow|MutationObserver|MutationRecord|HTML(?:IFrame|Frame|FrameSet|Object|Embed)Element)\b/,
  /\b(?:Element|Node|Document|NodeList|HTMLIFrameElement)\s*\.\s*prototype\b/,
  new RegExp(`\\bcreateElement(?:NS)?\\s*\\([^)]*(?:${NESTED_CONTEXT_TAG_ALTERNATION})`, 'i'),
  NESTED_CONTEXT_TAG,
];

function fromCodePointSafe(code: number): string {
  return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
}

/** Decode JavaScript escapes, which may also spell identifiers (\u0052TCPeerConnection). */
function decodeJsEscapes(code: string): string {
  return code.replace(
    /\\(?:x([0-9a-f]{2})|u([0-9a-f]{4})|u\{([0-9a-f]+)\})/gi,
    (_match, x?: string, u?: string, braced?: string) =>
      fromCodePointSafe(Number.parseInt(x ?? u ?? braced ?? '', 16)),
  );
}

/**
 * Whether the document must keep scripts disabled until the owner opts in. Ordinary interactive
 * documents run automatically; these are the ones that reach for network, peer-to-peer, dynamic
 * evaluation, obfuscation, or nested frames. This is a best-effort tripwire (obfuscation can still
 * evade it); CSP and the sandbox remain the actual isolation boundary.
 *
 * Script code is collected fail-safe: every <script> body regardless of type, and every
 * `on*=` / `javascript:` value even if it is really prose, because over-matching only means the
 * owner taps once more.
 */
export function documentRequiresScriptConsent(rawHtml: string): boolean {
  const html = rawHtml.replace(HTML_COMMENT, ' ');
  if (
    NESTED_CONTEXT_TAG.test(html)
    || /\bshadowrootmode\s*=/i.test(html)
    || /<script\b[^<>]*\btype\s*=\s*["']?\s*speculationrules/i.test(html)
  ) {
    return true;
  }

  const code: string[] = [];
  for (const match of html.matchAll(/<script\b[^<>]*>([\s\S]*?)(?:<\/script\s*>|$)/gi)) {
    code.push(match[1]);
  }
  for (const match of html.matchAll(/(?:[\s/])on[a-z]+\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    code.push(match[1] ?? match[2] ?? match[3] ?? '');
  }
  for (const match of html.matchAll(/(?:[\s/])[a-z:-]+\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    // URL parsing drops tabs and newlines, so `java&Tab;script:` is still a javascript: URL.
    const value = decodeHtmlEntities(match[1] ?? match[2] ?? match[3] ?? '').replace(/[\t\n\r]/g, '');
    if (/^[\s\u0000-\u001f]*javascript:/i.test(value)) code.push(value);
  }

  return code.some((raw) => {
    const decoded = decodeJsEscapes(decodeHtmlEntities(raw));
    return RISKY_SCRIPT_CODE.some((pattern) => pattern.test(raw) || pattern.test(decoded));
  });
}

/**
 * Runs before any document script. Browsers do not enforce CSP `webrtc 'block'`, so:
 * - WebRTC constructors are pinned to undefined on this realm.
 * - Nested browsing contexts are blocked at creation and removed as soon as they are inserted
 *   (parser, innerHTML, shadow roots). All DOM/prototype methods and getters are captured upfront
 *   and invoked via captured `Reflect.apply`, so later prototype tampering by document scripts
 *   cannot disable frame removal.
 * - HTML-writing APIs that bypass that observation (declarative shadow roots via *HTMLUnsafe,
 *   document.write/open) are disabled, and declarative `shadowrootmode` attributes are stripped
 *   server-side by `prepareDocumentForViewer`.
 * - Stepping through the browser history does nothing. Safari would move the page around the
 *   document, even though the sandbox forbids navigating it. Only the enlarged figure can step back.
 */
const VIEWER_SCRIPT_GUARD = `(function () {
  var defineProp = Object.defineProperty;
  var getOwnDesc = Object.getOwnPropertyDescriptor;
  var apply = Reflect.apply;
  var hasOwn = Object.prototype.hasOwnProperty;
  var strLower = String.prototype.toLowerCase;
  var strIndexOf = String.prototype.indexOf;
  var strSlice = String.prototype.slice;
  var SecErr = typeof DOMException === 'function' ? DOMException : Error;
  var lock = function (target, name, value) {
    if (!target) return;
    try { defineProp(target, name, { value: value, writable: false, configurable: false }); } catch (e) {}
  };
  ['RTCPeerConnection', 'webkitRTCPeerConnection', 'mozRTCPeerConnection', 'RTCDataChannel',
    'RTCSessionDescription', 'RTCIceCandidate', 'RTCRtpSender', 'RTCRtpReceiver', 'RTCRtpTransceiver',
    'RTCDtlsTransport', 'RTCIceTransport', 'RTCSctpTransport', 'RTCCertificate']
    .forEach(function (name) { lock(window, name, undefined); });

  var FRAMES = '${NESTED_CONTEXT_TAGS.join(',')}';
  var FORBIDDEN = Object.create(null);
  FRAMES.split(',').forEach(function (name) { FORBIDDEN[name] = 1; });

  var getNodeType = getOwnDesc(Node.prototype, 'nodeType').get;
  var getAddedNodes = getOwnDesc(MutationRecord.prototype, 'addedNodes').get;
  var getNodeListLength = getOwnDesc(NodeList.prototype, 'length').get;
  var nodeListItem = NodeList.prototype.item;
  var matches = Element.prototype.matches;
  var remove = Element.prototype.remove;
  var qsa = Element.prototype.querySelectorAll;
  var observe = MutationObserver.prototype.observe;
  var attachShadow = Element.prototype.attachShadow;
  var createElement = Document.prototype.createElement;
  var createElementNS = Document.prototype.createElementNS;

  var removeFrames = function (node) {
    if (!node || apply(getNodeType, node, []) !== 1) return;
    if (apply(matches, node, [FRAMES])) { apply(remove, node, []); return; }
    var found = apply(qsa, node, [FRAMES]);
    var len = apply(getNodeListLength, found, []);
    for (var i = 0; i < len; i += 1) {
      var el = apply(nodeListItem, found, [i]);
      if (el) apply(remove, el, []);
    }
  };
  var observer = new MutationObserver(function (records) {
    for (var i = 0; i < records.length; i += 1) {
      var added = apply(getAddedNodes, records[i], []);
      var len = apply(getNodeListLength, added, []);
      for (var j = 0; j < len; j += 1) {
        removeFrames(apply(nodeListItem, added, [j]));
      }
    }
  });
  var watch = function (root) {
    apply(observe, observer, [root, { childList: true, subtree: true }]);
  };
  watch(document);
  lock(Element.prototype, 'attachShadow', function () {
    var root = apply(attachShadow, this, arguments);
    watch(root);
    return root;
  });
  var assertAllowedTag = function (name) {
    if (typeof name === 'string' && apply(hasOwn, FORBIDDEN, [apply(strLower, name, [])])) {
      throw new SecErr('Nested browsing contexts are disabled', 'SecurityError');
    }
  };
  lock(Document.prototype, 'createElement', function (tagName) {
    assertAllowedTag(tagName);
    return apply(createElement, this, arguments);
  });
  lock(Document.prototype, 'createElementNS', function (_ns, qualifiedName) {
    if (typeof qualifiedName === 'string') {
      var colon = apply(strIndexOf, qualifiedName, [':']);
      assertAllowedTag(colon >= 0 ? apply(strSlice, qualifiedName, [colon + 1]) : qualifiedName);
    }
    return apply(createElementNS, this, arguments);
  });
  if (typeof HTMLIFrameElement !== 'undefined') {
    lock(HTMLIFrameElement.prototype, 'srcdoc', undefined);
    lock(HTMLIFrameElement.prototype, 'src', undefined);
  }
  lock(Element.prototype, 'setHTMLUnsafe', undefined);
  if (typeof ShadowRoot !== 'undefined') {
    lock(ShadowRoot.prototype, 'setHTMLUnsafe', undefined);
  }
  lock(Document, 'parseHTMLUnsafe', undefined);
  ['write', 'writeln', 'open'].forEach(function (name) { lock(Document.prototype, name, undefined); });
  // The enlarged figure (web/fig-zoom.js) removes the entry it has just added. Nothing else steps through the
  // history, so a document can never go back further than to where it was.
  var figureAdded = false;
  var push = History.prototype.pushState;
  var back = History.prototype.back;
  History.prototype.pushState = function (state) {
    apply(push, this, arguments);
    figureAdded = Boolean(state && state.mbz);
  };
  // Registered first and for the capture phase, so that no listener of the document can stop it.
  addEventListener('popstate', function () { figureAdded = false; }, true);
  ['back', 'forward', 'go'].forEach(function (name) {
    lock(History.prototype, name, function () {
      if (name !== 'back' || !figureAdded) return;
      figureAdded = false;
      apply(back, this, []);
    });
  });
})();`;

/**
 * For the reading pane, where a document shares the page with the library:
 * - A script does not take the keyboard away from a search. After a press in the document it can move the
 *   focus as usual. The console takes back what gets past this, unless the document reports a press.
 * - Shift+Tab goes back to the console when nothing in the document has the focus. The browser would jump
 *   to its last link.
 * - A document that covers the list on a phone is left with "back". A link to another part of the document
 *   or an entry added by its script must not use that up, not even after the reader went on to the next
 *   document. Only the enlarged figure closes with "back", and by itself once the document is out of sight.
 *   Beside the list "back" keeps undoing the jump. Only the console knows which of the two it is, also after
 *   the phone was turned. Until it has told, a document adds nothing. The answer tells the console that the
 *   document is still there.
 * A document can use names like `parent` or `performance` for its own data, so they are looked up only once.
 */
const EMBEDDED_SCRIPT = `(function () {
  var shell = parent;
  var clock = performance;
  var AwayEvent = Event;
  var pressedAt = -1e4;
  [HTMLElement, SVGElement].forEach(function (type) {
    var focus = type.prototype.focus;
    type.prototype.focus = function () {
      // A press has not brought the focus here yet when its first events run.
      if (document.hasFocus() || clock.now() - pressedAt < 1000) Reflect.apply(focus, this, arguments);
    };
  });
  var covers = true;
  var push = History.prototype.pushState;
  History.prototype.pushState = function (state) {
    Reflect.apply(covers && !(state && state.mbz) ? this.replaceState : push, this, arguments);
  };
  addEventListener('message', function (event) {
    if (event.source !== top) return;
    event.stopImmediatePropagation();
    if (event.data === 'away') {
      // The figure cancels the event while its own Back is in flight. Only acknowledge the close,
      // never ask the console to navigate on behalf of this sandbox.
      var reply = function () { if (event.ports[0]) event.ports[0].postMessage('closed'); };
      if (dispatchEvent(new AwayEvent('my-library:away', { cancelable: true }))) reply();
      else addEventListener('popstate', reply, { capture: true, once: true });
      return;
    }
    covers = event.data === 'covers';
    shell.postMessage('here', '*');
  });
  addEventListener('pointerdown', function (event) {
    if (!event.isTrusted) return;
    pressedAt = clock.now();
    shell.postMessage('pressed', '*');
  }, true);
  addEventListener('blur', function () { pressedAt = -1e4; });
  addEventListener('keydown', function (event) {
    var at = document.activeElement;
    if (event.key !== 'Tab' || !event.shiftKey || event.defaultPrevented || (at && at !== document.body)) return;
    event.preventDefault();
    shell.postMessage('leave', '*');
  });
  addEventListener('click', function (event) {
    if (!covers || event.defaultPrevented || event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    var link = event.target.closest && event.target.closest('a[href^="#"]');
    if (!link) return;
    event.preventDefault();
    location.replace(link.getAttribute('href'));
  });
  shell.postMessage('ready', '*');
})();`;

export interface MobileHelperScripts {
  mobileTables: string;
  mobileCalendar: string;
  figZoom: string;
}

function insertAt(text: string, index: number, insertion: string): string {
  return `${text.slice(0, index)}${insertion}${text.slice(index)}`;
}

/**
 * Locate a tag while skipping HTML comments, so markup quoted in a comment (e.g. a document that
 * explains HTML) is never mistaken for the document's own <head> or </body>.
 */
function findTagOutsideComments(
  html: string,
  tag: RegExp,
  which: 'first' | 'last',
): { start: number; end: number } | null {
  const pattern = new RegExp(`${HTML_COMMENT_SOURCE}|${tag.source}`, 'gi');
  let found: { start: number; end: number } | null = null;
  for (const match of html.matchAll(pattern)) {
    if (match[0].startsWith('<!--')) continue;
    found = { start: match.index, end: match.index + match[0].length };
    if (which === 'first') break;
  }
  return found;
}

const BLOCKED_PREFETCH_RELS = new Set([
  'dns-prefetch',
  'preconnect',
  'prefetch',
  'prerender',
  'preload',
  'modulepreload',
]);

const BLOCKED_META_HTTP_EQUIV = new Set(['refresh', 'x-dns-prefetch-control']);

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isTagNameChar(code: number): boolean {
  return isAsciiLetter(code) || (code >= 48 && code <= 57) || code === 45 || code === 58;
}

function isHtmlSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 12 || code === 13;
}

function isSpaceOrSlash(code: number): boolean {
  return isHtmlSpace(code) || code === 47;
}

interface ParsedHtmlAttr {
  name: string;
  value: string;
  start: number;
  end: number;
}

/**
 * Spec-aware linear-time tag stripper for viewer defense-in-depth.
 * Handles quoted attributes containing `>`, unquoted attribute values, `/` attribute separators,
 * and HTML character references in attribute values, while leaving comments, `<script>`, and
 * `<style>` bodies intact.
 */
function stripUnsafeTagsForViewer(rawHtml: string): string {
  const len = rawHtml.length;
  const out: string[] = [];
  let cursor = 0;
  let i = 0;

  while (i < len) {
    const lt = rawHtml.indexOf('<', i);
    if (lt < 0) break;

    if (rawHtml.startsWith('<!--', lt)) {
      const comment = new RegExp(HTML_COMMENT_SOURCE, 'y');
      comment.lastIndex = lt;
      comment.test(rawHtml);
      i = comment.lastIndex > lt ? comment.lastIndex : len;
      continue;
    }
    const nextCode = rawHtml.charCodeAt(lt + 1);
    if (nextCode === 33 || nextCode === 63) {
      // <!doctype ...>, <![CDATA[...]]>, <?...?>
      const gt = rawHtml.indexOf('>', lt + 2);
      i = gt < 0 ? len : gt + 1;
      continue;
    }

    const isClosing = nextCode === 47; // '/'
    const nameStart = isClosing ? lt + 2 : lt + 1;
    if (nameStart >= len || !isAsciiLetter(rawHtml.charCodeAt(nameStart))) {
      i = lt + 1;
      continue;
    }

    let pos = nameStart + 1;
    while (pos < len && isTagNameChar(rawHtml.charCodeAt(pos))) pos += 1;
    const tagLower = rawHtml.slice(nameStart, pos).toLowerCase();

    const attrs: ParsedHtmlAttr[] = [];
    let tagEnd = -1;
    while (pos < len) {
      while (pos < len && isSpaceOrSlash(rawHtml.charCodeAt(pos))) pos += 1;
      if (pos >= len) break;
      if (rawHtml.charCodeAt(pos) === 62) {
        tagEnd = pos + 1;
        break;
      }
      const attrStart = pos;
      while (
        pos < len
        && !isSpaceOrSlash(rawHtml.charCodeAt(pos))
        && rawHtml.charCodeAt(pos) !== 61
        && rawHtml.charCodeAt(pos) !== 62
      ) {
        pos += 1;
      }
      const attrName = rawHtml.slice(attrStart, pos).toLowerCase();
      while (pos < len && isHtmlSpace(rawHtml.charCodeAt(pos))) pos += 1;
      let attrValue = '';
      if (pos < len && rawHtml.charCodeAt(pos) === 61) {
        pos += 1;
        while (pos < len && isHtmlSpace(rawHtml.charCodeAt(pos))) pos += 1;
        const quote = pos < len ? rawHtml.charCodeAt(pos) : -1;
        if (quote === 34 || quote === 39) {
          pos += 1;
          const valStart = pos;
          const closeQuote = rawHtml.indexOf(quote === 34 ? '"' : "'", pos);
          if (closeQuote < 0) {
            attrValue = rawHtml.slice(valStart);
            pos = len;
          } else {
            attrValue = rawHtml.slice(valStart, closeQuote);
            pos = closeQuote + 1;
          }
        } else {
          const valStart = pos;
          while (pos < len && !isHtmlSpace(rawHtml.charCodeAt(pos)) && rawHtml.charCodeAt(pos) !== 62) pos += 1;
          attrValue = rawHtml.slice(valStart, pos);
        }
      }
      attrs.push({ name: attrName, value: attrValue, start: attrStart, end: pos });
    }

    if (tagEnd < 0) {
      i = len;
      break;
    }

    // Preserve raw text inside <script> and <style> untouched so JS/CSS strings are never altered.
    if (!isClosing && (tagLower === 'script' || tagLower === 'style')) {
      const closePattern = new RegExp(`<\\/${tagLower}[\\s>/]`, 'gi');
      closePattern.lastIndex = tagEnd;
      const closeMatch = closePattern.exec(rawHtml);
      if (!closeMatch) {
        i = len;
      } else {
        const closeGt = rawHtml.indexOf('>', closeMatch.index + tagLower.length + 2);
        i = closeGt < 0 ? len : closeGt + 1;
      }
      continue;
    }

    let dropTag = false;
    let replacement: string | null = null;

    if (tagLower === 'base' || NESTED_CONTEXT_TAG_NAMES.has(tagLower)) {
      dropTag = true;
    } else if (!isClosing && tagLower === 'meta') {
      dropTag = attrs.some(
        (attr) =>
          attr.name === 'http-equiv'
          && BLOCKED_META_HTTP_EQUIV.has(decodeHtmlEntities(attr.value).trim().toLowerCase()),
      );
    } else if (!isClosing && tagLower === 'link') {
      dropTag = attrs.some(
        (attr) =>
          attr.name === 'rel'
          && decodeHtmlEntities(attr.value)
            .toLowerCase()
            .split(/\s+/)
            .some((token) => BLOCKED_PREFETCH_RELS.has(token)),
      );
    } else if (!isClosing && tagLower === 'template') {
      const shadowAttrs = attrs.filter((attr) => attr.name.startsWith('shadowroot'));
      if (shadowAttrs.length > 0) {
        let rebuilt = '';
        let relPos = lt;
        for (const attr of shadowAttrs) {
          rebuilt += rawHtml.slice(relPos, attr.start);
          relPos = attr.end;
        }
        rebuilt += rawHtml.slice(relPos, tagEnd);
        replacement = rebuilt;
      }
    }

    if (dropTag || replacement !== null) {
      out.push(rawHtml.slice(cursor, lt));
      if (replacement !== null) out.push(replacement);
      cursor = tagEnd;
    }

    i = tagEnd;
  }

  if (cursor === 0) return rawHtml;
  out.push(rawHtml.slice(cursor));
  return out.join('');
}

/**
 * Strip tags that can hijack base resolution, trigger prefetch/meta-refresh navigation, or create
 * nested browsing contexts / declarative shadow roots, inject defensive meta tags (CSP / base /
 * dns-prefetch-control / referrer / robots / viewport) plus the script guard ahead of any document
 * script, and inline mobile viewing helpers.
 */
export function prepareDocumentForViewer(
  rawHtml: string,
  innerCsp: string,
  helpers: MobileHelperScripts,
  { embedded = false } = {},
): string {
  let html = stripUnsafeTagsForViewer(rawHtml);

  const metaTags = [
    `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttr(innerCsp)}">`,
    // Without an explicit about:srcdoc base, fragment links (#s1) inside an iframe srcdoc resolve
    // against the parent viewer URL instead of about:srcdoc and get blocked by frame-src 'none'.
    '<base href="about:srcdoc" target="_self">',
    `<script>${VIEWER_SCRIPT_GUARD}${embedded ? `\n${EMBEDDED_SCRIPT}` : ''}</script>`,
    '<meta http-equiv="x-dns-prefetch-control" content="off">',
    '<meta name="referrer" content="no-referrer">',
    '<meta name="robots" content="noindex, nofollow, noarchive">',
  ];
  if (!/<meta\b[^<>]*name\s*=\s*["']viewport["']/i.test(html)) {
    metaTags.push('<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">');
  }
  if (!/<style\b/i.test(html)) {
    metaTags.push('<style>:where(body){padding-top:56px}</style>');
  }

  const headBlock = metaTags.join('\n');
  const hasDocumentShell =
    findTagOutsideComments(html, /<head\b[^<>]*>/i, 'first') ?? findTagOutsideComments(html, /<html\b[^<>]*>/i, 'first');
  if (hasDocumentShell) {
    // Insert at the very start (after a leading doctype, to keep standards mode), never after the
    // document's own <head>: a script placed before <head> would otherwise run before the guard.
    // The parser opens an implied <head> here and merges or ignores the document's later
    // <html> / <head> tags, so the document renders the same.
    const doctype = html.match(new RegExp(`^(?:\ufeff|\\s|${HTML_COMMENT_SOURCE})*<!doctype\\b[^>]*>`, 'i'));
    html = insertAt(html, doctype ? doctype[0].length : 0, `\n${headBlock}\n`);
  } else {
    html = `<!doctype html><html lang="ja"><head>\n${headBlock}\n</head><body>${html}</body></html>`;
  }

  // Safely escape any literal </script sequence in helper text (defensive).
  const safeScript = (code: string) => `<script>${code.replace(/<\/script/gi, '<\\/script')}</script>`;
  const scripts = [safeScript(helpers.mobileTables), safeScript(helpers.mobileCalendar)];
  if (/\sdata-zoom(?=[\s>=/])/i.test(html)) {
    scripts.push(safeScript(helpers.figZoom));
  }
  const helperBlock = scripts.join('\n');

  // The last </body> outside comments is the real one; an earlier one may sit inside a script string.
  const bodyClose = findTagOutsideComments(html, /<\/body\s*>/i, 'last');
  html = bodyClose
    ? insertAt(html, bodyClose.start, `${helperBlock}\n`)
    : `${html}\n${helperBlock}\n`;

  return html;
}

export async function sha256Hex(value: string | Uint8Array<ArrayBuffer>): Promise<string> {
  const encoded = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  const digest = await crypto.subtle.digest('SHA-256', encoded);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

export function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function generateRandomId(length = 16): string {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = '';
  for (const byte of bytes) {
    out += alphabet[byte % alphabet.length];
  }
  return out;
}
