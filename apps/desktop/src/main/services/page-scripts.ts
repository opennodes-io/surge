// Page scripts for the embedded browser's page tools: the markdown reader, the element snapshot and
// the ref lookup the element tools use.
//
// They are plain JavaScript source that BrowserService runs with executeJavaScriptInIsolatedWorld:
// the page's own scripts can't see them or the refs they keep, and a page that breaks its globals
// (Array.prototype.map, JSON) doesn't break them. The DOM is shared, so clicks and typing land on the
// page as usual.
//
// No Electron imports here: packages/core/test/verify-page-tools.ts runs the same source against a
// small fake DOM. The source is written with String.raw so its regexes keep their backslashes; only
// numbers and JSON strings are interpolated, and it uses no template literals or backticks itself
// ('\x60' where markdown needs one).

/** The isolated world the page scripts run in: not 0 (the page's own) or 999 (Electron's preload world). */
export const PAGE_WORLD_ID = 1077;

/** A ref from browser__snapshot: "e" and a number, unique within the page until it navigates. */
export const REF_PATTERN = /^e\d{1,7}$/;

/** Helpers both scripts share: tree walking through open shadow roots, visibility, names and roles. */
const HELPERS = String.raw`
  var ELEMENT = 1, TEXT = 3, FRAGMENT = 11;
  var tagOf = function (n) { return String(n.nodeName || '').toUpperCase(); };
  var attr = function (el, name) { return el && el.getAttribute ? el.getAttribute(name) : null; };
  var squash = function (s) { return String(s == null ? '' : s).replace(/\s+/g, ' '); };
  var clip = function (s, n) { s = String(s); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
  // An element with an open shadow root renders that root; a <slot> renders what is assigned to it.
  var kids = function (n) {
    if (n.shadowRoot) return Array.prototype.slice.call(n.shadowRoot.childNodes);
    if (tagOf(n) === 'SLOT' && typeof n.assignedNodes === 'function') {
      var assigned = n.assignedNodes();
      if (assigned && assigned.length) return Array.prototype.slice.call(assigned);
    }
    return Array.prototype.slice.call(n.childNodes || []);
  };
  // Rendered and not hidden from assistive tech. A display: contents element has no box of its own,
  // so checkVisibility says no, but its children render.
  var shown = function (el) {
    if (attr(el, 'aria-hidden') === 'true' || attr(el, 'hidden') !== null) return false;
    if (typeof el.checkVisibility !== 'function') return true;
    if (el.checkVisibility({ visibilityProperty: true })) return true;
    try { return getComputedStyle(el).display === 'contents'; } catch (e) { return false; }
  };
  var hrefOf = function (el) {
    var raw = attr(el, 'href');
    if (!raw || /^\s*javascript:/i.test(raw)) return '';
    try {
      var u = new URL(raw, document.baseURI);
      var same = u.origin === location.origin;
      // A link within this page is just its fragment: Wikipedia's citations would otherwise repeat the path.
      if (same && u.hash && u.pathname === location.pathname && u.search === location.search) return clip(u.hash, 160);
      return clip(same ? u.pathname + u.search + u.hash : u.href, 160);
    } catch (e) { return ''; }
  };
  var INPUT_ROLES = { button: 'button', submit: 'button', reset: 'button', image: 'button', checkbox: 'checkbox',
    radio: 'radio', range: 'slider', number: 'spinbutton', search: 'searchbox', file: 'file upload',
    color: 'color picker', date: 'date', 'datetime-local': 'date and time', month: 'month', week: 'week', time: 'time' };
  var inputType = function (el) { return String(el.type || attr(el, 'type') || 'text').toLowerCase(); };
  var editable = function (el) {
    var ce = attr(el, 'contenteditable');
    return ce === '' || ce === 'true' || ce === 'plaintext-only';
  };
  var roleOf = function (el) {
    var explicit = String(attr(el, 'role') || '').trim().split(/\s+/)[0];
    if (explicit && explicit !== 'presentation' && explicit !== 'none' && explicit !== 'generic') return explicit;
    var t = tagOf(el);
    if (t === 'A' || t === 'AREA') return attr(el, 'href') !== null ? 'link' : '';
    if (t === 'BUTTON' || t === 'SUMMARY') return 'button';
    if (t === 'SELECT') return el.multiple || el.size > 1 ? 'listbox' : 'combobox';
    if (t === 'TEXTAREA') return 'textbox';
    if (t === 'INPUT') { var ty = inputType(el); return ty === 'hidden' ? '' : INPUT_ROLES[ty] || 'textbox'; }
    if (/^H[1-6]$/.test(t)) return 'heading';
    if (editable(el)) return 'textbox';
    return '';
  };
  var SILENT = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, HEAD: 1 };
  // Text a person would read for this element: its visible text, image alt text, and the labels of
  // icon-only children (aria-label, an svg <title>).
  var textOf = function (n) {
    var s = '';
    var walk = function (x, depth) {
      if (depth > 40 || s.length > 400) return;
      if (x.nodeType === TEXT) { s += x.nodeValue || ''; return; }
      if (x.nodeType !== ELEMENT && x.nodeType !== FRAGMENT) return;
      if (x.nodeType === ELEMENT) {
        var t = tagOf(x);
        if (SILENT[t] || attr(x, 'aria-hidden') === 'true') return;
        if (x !== n && attr(x, 'aria-label')) { s += ' ' + attr(x, 'aria-label') + ' '; return; }
        if (t === 'IMG') { s += ' ' + (attr(x, 'alt') || '') + ' '; return; }
        if (t === 'SVG') {
          var titles = Array.prototype.slice.call(x.childNodes || []).filter(function (c) { return tagOf(c) === 'TITLE'; });
          if (titles.length) s += ' ' + (titles[0].textContent || '') + ' ';
          return;
        }
      }
      var children = kids(x);
      for (var i = 0; i < children.length; i++) walk(children[i], depth + 1);
      s += ' ';
    };
    walk(n, 0);
    return squash(s).trim();
  };
  var byId = function (el, id) {
    var root = el.getRootNode ? el.getRootNode() : null;
    return (root && root.getElementById && root.getElementById(id)) || document.getElementById(id);
  };
  var TEXTBOXES = { textbox: 1, searchbox: 1, combobox: 1, spinbutton: 1 };
  var nameOf = function (el, role) {
    var by = attr(el, 'aria-labelledby');
    if (by) {
      var parts = by.split(/\s+/).map(function (id) { var x = byId(el, id); return x ? textOf(x) : ''; });
      var joined = squash(parts.join(' ')).trim();
      if (joined) return joined;
    }
    var label = squash(attr(el, 'aria-label')).trim();
    if (label) return label;
    var t = tagOf(el);
    if (t === 'INPUT' || t === 'TEXTAREA' || t === 'SELECT') {
      var ty = inputType(el);
      if (t === 'INPUT' && (ty === 'button' || ty === 'submit' || ty === 'reset')) {
        return el.value || attr(el, 'value') || (ty === 'submit' ? 'Submit' : ty === 'reset' ? 'Reset' : '');
      }
      if (t === 'INPUT' && ty === 'image') return attr(el, 'alt') || 'Submit';
      var labels = el.labels ? Array.prototype.slice.call(el.labels).map(textOf).join(' ') : '';
      labels = squash(labels).trim();
      if (labels) return labels;
      return squash(attr(el, 'placeholder') || attr(el, 'title') || attr(el, 'name') || '').trim();
    }
    // A text field's content is its value, not its name.
    if (TEXTBOXES[role]) return squash(attr(el, 'aria-placeholder') || attr(el, 'title') || attr(el, 'data-placeholder') || '').trim();
    var own = textOf(el) || squash(attr(el, 'title') || '').trim();
    if (own) return own;
    // An icon link or button: the title on its icon, as on Hacker News's vote arrows.
    var titled = el.querySelector ? el.querySelector('[title]') : null;
    return titled ? squash(attr(titled, 'title')).trim() : '';
  };
  // "button \"Place order\"": what the snapshot lists and the approval card shows.
  var describe = function (el, role) {
    role = role || roleOf(el) || 'clickable';
    var name = clip(nameOf(el, role), 80);
    return role + (name ? ' ' + JSON.stringify(name) : '');
  };
`;

/**
 * Markdown of the page's main content: headings, paragraphs, lists, links, tables, quotes and code.
 * Same-site links keep only their path. Navigation, page headers and footers, hidden elements and
 * form controls are left out; the main element is used when it holds the content.
 */
export function markdownScript(maxLength: number): string {
  const max = Math.trunc(maxLength);
  return String.raw`(function () {
  ${HELPERS}
  var MAX = ${max};
  var BUDGET = MAX + 4000;
  var emitted = 0;
  var IND = '\u0001';         // list indentation, made spaces at the end so line trimming keeps it
  var CODE = '\u0002';        // marks a stashed code block, restored after trimming
  var FENCE = '\x60\x60\x60';
  var codeBlocks = [];
  var SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, HEAD: 1, SVG: 1, CANVAS: 1, IFRAME: 1, FRAME: 1,
    OBJECT: 1, EMBED: 1, INPUT: 1, SELECT: 1, TEXTAREA: 1, OPTION: 1, DATALIST: 1, AUDIO: 1, VIDEO: 1, MAP: 1 };
  var BLOCK = { P: 1, DIV: 1, SECTION: 1, ARTICLE: 1, MAIN: 1, ASIDE: 1, FIGURE: 1, FIGCAPTION: 1, FORM: 1,
    FIELDSET: 1, LEGEND: 1, DETAILS: 1, SUMMARY: 1, ADDRESS: 1, HEADER: 1, FOOTER: 1, DL: 1, CENTER: 1,
    HGROUP: 1, SEARCH: 1, BODY: 1, HTML: 1, DIALOG: 1, CAPTION: 1, TR: 1, TBODY: 1, THEAD: 1, TFOOT: 1 };
  var extend = function (ctx, more) { var c = {}; var k; for (k in ctx) c[k] = ctx[k]; for (k in more) c[k] = more[k]; return c; };
  // Wraps text in markers, keeping its outer spaces outside them: " bold " -> " **bold** ".
  var wrap = function (s, open, close) {
    var m = /^(\s*)([\s\S]*?)(\s*)$/.exec(s);
    if (!m[2]) return s;
    return (m[1] ? ' ' : '') + open + m[2] + close + (m[3] ? ' ' : '');
  };
  var tidy = function (s) {
    return s.split('\n').map(function (l) { return l.replace(/[ \t]+/g, ' ').trim(); }).join('\n')
      .replace(/\n{3,}/g, '\n\n').trim();
  };
  var block = function (s, ctx) { return ctx.inline ? ' ' + s + ' ' : '\n\n' + s + '\n\n'; };
  var isBlockish = function (el) {
    try { var d = getComputedStyle(el).display; return d === 'block' || d === 'flex' || d === 'grid' || d === 'list-item' || d === 'table'; }
    catch (e) { return false; }
  };

  var children = function (n, ctx) {
    var out = '';
    var list = kids(n);
    for (var i = 0; i < list.length; i++) { if (emitted > BUDGET) break; out += render(list[i], ctx); }
    return out;
  };

  var heading = function (n, level, ctx) {
    var text = squash(children(n, extend(ctx, { inline: true }))).trim();
    if (!text) return '';
    if (ctx.inline) return ' ' + text + ' ';
    return '\n\n' + '######'.slice(0, Math.min(6, Math.max(1, level))) + ' ' + text + '\n\n';
  };

  var list = function (n, ordered, ctx) {
    var items = kids(n).filter(function (k) { return k.nodeType === ELEMENT && tagOf(k) === 'LI' && shown(k); });
    if (!items.length) return block(children(n, ctx), ctx);
    var start = parseInt(attr(n, 'start') || '1', 10);
    var i = isNaN(start) ? 1 : start;
    var out = [];
    for (var j = 0; j < items.length; j++) {
      if (emitted > BUDGET) break;
      if (ctx.inline) { var flat = squash(children(items[j], ctx)).trim(); if (flat) out.push(flat); continue; }
      var body = tidy(children(items[j], extend(ctx, { inline: false })));
      // A nested list sits right under its item's text, without a blank line.
      body = body.replace(/\n{2,}(?=\u0001*(?:- |\d+\. ))/g, '\n');
      if (!body) continue;
      var marker = ordered ? i++ + '. ' : '- ';
      var pad = new Array(marker.length + 1).join(IND);
      var lines = body.split('\n');
      out.push(marker + lines[0] + lines.slice(1).map(function (l) { return '\n' + (l ? pad + l : ''); }).join(''));
    }
    if (!out.length) return '';
    return ctx.inline ? ' ' + out.join('; ') + ' ' : '\n\n' + out.join('\n') + '\n\n';
  };

  var table = function (n, ctx) {
    var rows = [];
    var collect = function (x) {
      var ks = kids(x);
      for (var i = 0; i < ks.length; i++) {
        var k = ks[i];
        if (k.nodeType !== ELEMENT || !shown(k)) continue;
        var t = tagOf(k);
        if (t === 'TR') rows.push(k);
        else if (t === 'THEAD' || t === 'TBODY' || t === 'TFOOT') collect(k);
      }
    };
    collect(n);
    var cells = rows.map(function (tr) {
      return kids(tr).filter(function (c) { return c.nodeType === ELEMENT && (tagOf(c) === 'TD' || tagOf(c) === 'TH') && shown(c); });
    }).filter(function (r) { return r.length; });
    var width = 0;
    for (var i = 0; i < cells.length; i++) width = Math.max(width, cells[i].length);
    var captions = kids(n).filter(function (k) { return tagOf(k) === 'CAPTION'; });
    var inner = extend(ctx, { inTable: true });
    // A layout table, read row by row as text: one column, inside a link, role=presentation, or with no
    // headers and either a single row or tables nested in or around it (Hacker News, old sites, emails).
    var tableRole = String(attr(n, 'role') || '').toLowerCase();
    var headed = captions.length > 0 || cells.some(function (r) { return r.some(function (c) { return tagOf(c) === 'TH'; }); });
    var layout = width < 2 || ctx.inline || tableRole === 'presentation' || tableRole === 'none'
      || (!headed && (cells.length < 2 || ctx.inTable || !!(n.querySelector && n.querySelector('table'))));
    if (layout) {
      var flow = captions.length ? block(children(captions[0], inner), ctx) : '';
      for (var f = 0; f < cells.length; f++) {
        if (emitted > BUDGET) break;
        // Cells sit side by side: an empty block in one (HN's vote arrow) mustn't break the row's line.
        flow += block(cells[f].map(function (c) { return children(c, inner).trim(); }).filter(Boolean).join(' '), ctx);
      }
      return flow;
    }
    var cellText = function (c) {
      return squash(children(c, extend(inner, { inline: true }))).trim().replace(/\|/g, '\\|');
    };
    var grid = [];
    for (var r = 0; r < cells.length; r++) {
      if (emitted > BUDGET) break;
      var row = cells[r].map(cellText);
      // Rows with nothing to read (an infobox's image row) are left out.
      if (!row.join('')) continue;
      while (row.length < width) row.push('');
      grid.push('| ' + row.join(' | ') + ' |');
    }
    if (!grid.length) return '';
    var sep = [];
    for (var s = 0; s < width; s++) sep.push('---');
    grid.splice(1, 0, '| ' + sep.join(' | ') + ' |');
    var caption = captions.length ? squash(children(captions[0], extend(ctx, { inline: true }))).trim() : '';
    return '\n\n' + (caption ? '**' + caption + '**\n\n' : '') + grid.join('\n') + '\n\n';
  };

  var render = function (n, ctx) {
    if (emitted > BUDGET) return '';
    if (n.nodeType === TEXT) {
      var v = n.nodeValue || '';
      if (!ctx.pre) v = v.replace(/\s+/g, ' ');
      emitted += v.length;
      return v;
    }
    if (n.nodeType === FRAGMENT) return children(n, ctx);
    if (n.nodeType !== ELEMENT) return '';
    var t = tagOf(n);
    if (SKIP[t] || !shown(n)) return '';
    var role = attr(n, 'role');
    if (t === 'NAV' || role === 'navigation') return '';
    // Page chrome: a page's header and footer, but not an article's own.
    if ((t === 'HEADER' || t === 'FOOTER' || role === 'banner' || role === 'contentinfo') && !ctx.content) return '';
    if (t === 'ARTICLE' || t === 'MAIN' || role === 'main' || role === 'article') ctx = extend(ctx, { content: true });
    if (t === 'BR') return ctx.pre ? '\n' : ctx.inline ? ' ' : '\n';
    if (ctx.pre) return children(n, ctx);
    if (/^H[1-6]$/.test(t)) return heading(n, Number(t.charAt(1)), ctx);
    if (role === 'heading') return heading(n, Number(attr(n, 'aria-level')) || 2, ctx);
    switch (t) {
      case 'HR': return ctx.inline ? ' ' : '\n\n---\n\n';
      case 'A': {
        var text = squash(children(n, extend(ctx, { inline: true, inLink: true })));
        var href = hrefOf(n);
        if (!href || ctx.inLink) return text;
        if (!text.trim()) return '';
        return wrap(text.replace(/([\[\]])/g, '\\$1'), '[', '](' + href.replace(/ /g, '%20').replace(/\)/g, '%29') + ')');
      }
      case 'STRONG': case 'B': return wrap(children(n, ctx), '**', '**');
      case 'EM': case 'I': return wrap(children(n, ctx), '*', '*');
      case 'DEL': case 'S': case 'STRIKE': return wrap(children(n, ctx), '~~', '~~');
      case 'CODE': case 'KBD': case 'SAMP': {
        var code = squash(children(n, ctx));
        var tick = code.indexOf('\x60') >= 0 ? '\x60\x60' : '\x60';
        return wrap(code, tick, tick);
      }
      case 'PRE': {
        var body = children(n, extend(ctx, { pre: true })).replace(/^\n/, '').replace(/\s+$/, '');
        if (!body) return '';
        if (ctx.inline) return ' ' + squash(body) + ' ';
        codeBlocks.push(FENCE + '\n' + body + '\n' + FENCE);
        return '\n\n' + CODE + (codeBlocks.length - 1) + CODE + '\n\n';
      }
      case 'BLOCKQUOTE': {
        if (ctx.inline) return children(n, ctx);
        var quoted = tidy(children(n, ctx));
        if (!quoted) return '';
        return '\n\n' + quoted.split('\n').map(function (l) { return l ? '> ' + l : '>'; }).join('\n') + '\n\n';
      }
      case 'UL': case 'MENU': return list(n, false, ctx);
      case 'OL': return list(n, true, ctx);
      case 'LI': return ctx.inline ? children(n, ctx) : '\n\n- ' + tidy(children(n, ctx)) + '\n\n';
      case 'TABLE': return table(n, ctx);
      case 'TD': case 'TH': return block(children(n, ctx), ctx);
      case 'DT': return ctx.inline ? children(n, ctx) : '\n\n' + wrap(squash(children(n, extend(ctx, { inline: true }))), '**', '**') + '\n';
      case 'DD': return block(children(n, ctx), ctx);
      case 'IMG': {
        var alt = squash(attr(n, 'alt')).trim();
        if (!alt) return '';
        return ctx.inLink ? ' ' + alt + ' ' : ' [Image: ' + alt + '] ';
      }
    }
    if (BLOCK[t] || role === 'paragraph' || (t.indexOf('-') > 0 && isBlockish(n))) return block(children(n, ctx), ctx);
    return children(n, ctx);
  };

  var main = document.querySelector('main, [role="main"]');
  var useMain = main && shown(main) && squash(main.textContent).trim().length >= 200;
  var root = useMain ? main : document.body || document.documentElement;
  if (!root) return '';
  var md = tidy(render(root, { inline: false, pre: false, inLink: false, content: !!useMain }));
  md = md.replace(/\u0001/g, ' ');
  md = md.replace(/\u0002(\d+)\u0002/g, function (_, i) { return codeBlocks[Number(i)] || ''; });
  if (md.length > MAX || emitted > BUDGET) {
    md = md.slice(0, MAX).replace(/\s+\S*$/, '');
    md += '\n\n[Cut at ' + MAX + ' characters. Call again with a larger maxLength to read more.]';
  }
  return md;
})()`;
}

/**
 * The page's interactive elements in document order, with headings for context, as `{ text, seq }`.
 * Each element gets a ref ("e12") that stays the same for as long as the element is on the page. Refs
 * are kept in the isolated world, so the page can't read or move them, and a new document has none.
 * New numbers start above `firstSeq`, the highest handed out on any page; `seq` is the new highest.
 */
export function snapshotScript(maxItems: number, firstSeq = 0): string {
  const max = Math.trunc(maxItems);
  const first = Math.max(0, Math.trunc(firstSeq) || 0);
  return String.raw`(function () {
  ${HELPERS}
  var MAX = ${max};
  var FIRST = ${first};
  var store = globalThis.__surgeRefs;
  if (!store) store = globalThis.__surgeRefs = { seq: 0, byEl: new WeakMap(), byRef: new Map() };
  // Numbers continue from the highest handed out on any page (a new page, or one back from the cache),
  // so a ref from another page never names an element here.
  if (store.seq < FIRST) store.seq = FIRST;
  // Forget refs whose element has left the page.
  store.byRef.forEach(function (w, ref) { var el = w.deref(); if (!el || !el.isConnected) store.byRef.delete(ref); });
  var INTERACTIVE = { button: 1, link: 1, checkbox: 1, radio: 1, 'switch': 1, tab: 1, menuitem: 1, menuitemcheckbox: 1,
    menuitemradio: 1, option: 1, combobox: 1, listbox: 1, textbox: 1, searchbox: 1, slider: 1, spinbutton: 1, treeitem: 1,
    'file upload': 1, 'color picker': 1, date: 1, 'date and time': 1, month: 1, week: 1, time: 1 };
  var CHECKABLE = { checkbox: 1, radio: 1, 'switch': 1, menuitemcheckbox: 1, menuitemradio: 1 };
  var NO_VALUE = { button: 1, submit: 1, reset: 1, image: 1, file: 1, checkbox: 1, radio: 1 };
  var stateOf = function (el, role) {
    var out = [];
    var t = tagOf(el);
    if (CHECKABLE[role]) {
      var on = t === 'INPUT' ? !!el.checked : attr(el, 'aria-checked') === 'true';
      out.push(attr(el, 'aria-checked') === 'mixed' ? 'mixed' : on ? 'checked' : 'unchecked');
    } else if (t === 'SELECT') {
      var opts = Array.prototype.slice.call(el.options || []);
      var optText = function (o) { return clip(squash(o.text != null ? o.text : o.textContent).trim(), 40); };
      var picked = opts.filter(function (o) { return o.selected; }).map(optText);
      out.push('value=' + JSON.stringify(clip(picked.join(', '), 80)));
      if (opts.length) out.push('options: ' + opts.slice(0, 8).map(optText).join(' | ') + (opts.length > 8 ? ' | … (' + opts.length + ' in all)' : ''));
    } else if (t === 'INPUT' || t === 'TEXTAREA') {
      var ty = inputType(el);
      // A password is never shown, only whether one is typed.
      if (t === 'INPUT' && ty === 'password') out.push(el.value ? 'value=(hidden)' : 'value=""');
      else if (t === 'TEXTAREA' || !NO_VALUE[ty]) out.push('value=' + JSON.stringify(clip(String(el.value == null ? '' : el.value), 80)));
    } else if (TEXTBOXES[role] && editable(el)) {
      out.push('value=' + JSON.stringify(clip(squash(el.textContent).trim(), 80)));
    }
    if (role === 'link') { var h = hrefOf(el); if (h) out.push('-> ' + h); }
    if (el.disabled || attr(el, 'aria-disabled') === 'true') out.push('disabled');
    var ex = attr(el, 'aria-expanded');
    if (ex === 'true') out.push('expanded'); else if (ex === 'false') out.push('collapsed');
    if (attr(el, 'aria-selected') === 'true') out.push('selected');
    if (attr(el, 'aria-pressed') === 'true') out.push('pressed');
    if (el.required || attr(el, 'aria-required') === 'true') out.push('required');
    return out.join(' ');
  };
  var lines = [];
  var listed = 0, total = 0, headings = 0;
  var refFor = function (el) {
    var ref = store.byEl.get(el);
    if (!ref) { ref = 'e' + ++store.seq; store.byEl.set(el, ref); }
    store.byRef.set(ref, new WeakRef(el));
    return ref;
  };
  var visit = function (n, depth) {
    if (depth > 400) return;
    if (n.nodeType === ELEMENT) {
      var t = tagOf(n);
      if (SILENT[t] || !shown(n) || attr(n, 'inert') !== null) return;
      if (t === 'IFRAME' || t === 'FRAME') {
        var what = attr(n, 'title') || attr(n, 'name') || attr(n, 'src') || '';
        lines.push('[frame] ' + JSON.stringify(clip(what, 80)) + " (its contents aren't listed)");
        return;
      }
      var role = roleOf(n);
      if (role === 'heading') {
        var text = clip(textOf(n), 100);
        var level = /^H[1-6]$/.test(t) ? Number(t.charAt(1)) : Number(attr(n, 'aria-level')) || 2;
        if (text && headings < 80) { lines.push('######'.slice(0, level) + ' ' + text); headings++; }
      } else {
        var tabbable = attr(n, 'tabindex') !== null && Number(attr(n, 'tabindex')) >= 0;
        var clickable = attr(n, 'onclick') !== null || (tabbable && textOf(n));
        if (INTERACTIVE[role] || clickable) {
          total++;
          if (listed < MAX) {
            var ref = refFor(n);
            var st = stateOf(n, role);
            lines.push('[' + ref + '] ' + describe(n, role || 'clickable') + (st ? ' ' + st : ''));
            listed++;
          }
          // A field's options and text aren't controls of their own.
          if (t === 'SELECT' || t === 'TEXTAREA' || editable(n)) return;
        }
      }
    } else if (n.nodeType !== FRAGMENT && n.nodeType !== 9) return;
    var ks = kids(n);
    for (var i = 0; i < ks.length; i++) visit(ks[i], depth + 1);
  };
  visit(document.body || document.documentElement, 0);
  var head = 'Page: ' + JSON.stringify(clip(document.title || '', 100)) + ' ' + location.href + '\n'
    + (total > listed ? 'The first ' + listed + ' of ' + total + ' interactive elements (raise maxItems for more).' : total + ' interactive elements.')
    + ' Pass a ref (like "e3") as ref to clickElement, fillInput, selectOption, checkElement, hoverElement, pressKey, scrollPage, getElementText or getElementAttribute.';
  return { text: head + '\n\n' + lines.join('\n'), seq: store.seq };
})()`;
}

/** The element a ref names, described as the snapshot lists it ("button \"Buy\" [e12]"), or null when it's gone. */
export function describeRefScript(ref: string): string {
  const r = JSON.stringify(ref);
  return String.raw`(function () {
  ${HELPERS}
  var store = globalThis.__surgeRefs;
  var w = store && store.byRef.get(${r});
  var el = w && w.deref();
  return el && el.isConnected ? describe(el) + ' [' + ${r} + ']' : null;
})()`;
}

/**
 * Runs `body` on the element a ref names, in the isolated world where the refs live. `body` sees
 * `el` and `who` (the element's description and ref) and returns the tool's answer. A ref whose
 * element is gone answers so, rather than acting on something else.
 */
export function refScript(ref: string, body: string): string {
  const r = JSON.stringify(ref);
  return String.raw`(function () {
  ${HELPERS}
  var store = globalThis.__surgeRefs;
  var w = store && store.byRef.get(${r});
  var el = w && w.deref();
  if (!el || !el.isConnected) {
    return 'Error: ref ' + ${r} + " isn't on the page any more (the page changed or navigated). Call browser__snapshot for fresh refs.";
  }
  var who = describe(el) + ' [' + ${r} + ']';
  ${body}
})()`;
}
