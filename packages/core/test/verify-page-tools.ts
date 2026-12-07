// The embedded browser's page tools, run for real against a small fake DOM: the markdown reader, the
// snapshot and its refs, the element tools by ref and by selector, the approval card's element, and
// that no argument reaches page JavaScript as code. BrowserService runs unchanged; a fake webContents
// evaluates its scripts in two vm contexts that share one document, like the page and the isolated
// world. No Electron, no network. Run via tsx (pnpm test).
import vm from 'node:vm';
import { BrowserService } from '../../../apps/desktop/src/main/services/browser-service';
import { toolRisk, hubToolRisk, READ_ONLY_TOOLS } from '@surge/core/orchestrator';

const checks: Array<[string, boolean, string?]> = [];
const check = (name: string, ok: boolean, extra?: string) => checks.push([name, ok, extra]);

// ── A small DOM: enough of the API the page scripts use ─────────────────────────────

const VOID = new Set(['AREA', 'BASE', 'BR', 'COL', 'EMBED', 'HR', 'IMG', 'INPUT', 'LINK', 'META', 'SOURCE', 'TRACK', 'WBR']);
const BLOCK_TAGS = new Set(['DIV', 'P', 'SECTION', 'ARTICLE', 'MAIN', 'HEADER', 'FOOTER', 'NAV', 'UL', 'OL', 'LI', 'TABLE', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE', 'BLOCKQUOTE', 'BODY', 'HTML']);
const squash = (s: string) => s.replace(/\s+/g, ' ');

class FNode {
  parentNode: FNode | null = null;
  childNodes: FNode[] = [];
  events: string[] = [];
  constructor(public nodeType: number, public nodeName: string, public doc: FDocument | null) {}
  get ownerDocument() { return this.doc; }
  get textContent(): string { return this.childNodes.map((c) => c.textContent).join(''); }
  set textContent(v: string) { this.childNodes = []; this.appendChild(new FText(String(v), this.doc)); }
  appendChild(c: FNode) { c.parentNode = this; this.childNodes.push(c); return c; }
  remove() { const p = this.parentNode; if (p) { p.childNodes = p.childNodes.filter((c) => c !== this); this.parentNode = null; } }
  // Up through shadow roots to their hosts.
  composedParent(): FNode | null { return this.parentNode instanceof FFragment ? this.parentNode.host : this.parentNode; }
  get isConnected(): boolean { let n: FNode | null = this; while (n && !(n instanceof FDocument)) n = n.composedParent(); return !!n; }
  getRootNode(): FNode { let n: FNode = this; while (n.parentNode) n = n.parentNode; return n; }
  dispatchEvent(ev: { type: string }) { this.events.push(ev.type); return true; }
  descendants(): FElement[] {
    const out: FElement[] = [];
    const walk = (n: FNode) => { for (const c of n.childNodes) { if (c instanceof FElement) { out.push(c); walk(c); } } };
    walk(this);
    return out;
  }
  querySelectorAll(sel: string) { return this.descendants().filter((e) => matches(e, sel)); }
  querySelector(sel: string) { return this.querySelectorAll(sel)[0] ?? null; }
  getElementById(id: string) { return this.descendants().find((e) => e.getAttribute('id') === id) ?? null; }
}

class FText extends FNode {
  constructor(public nodeValue: string, doc: FDocument | null) { super(3, '#text', doc); }
  get textContent() { return this.nodeValue; }
  set textContent(v: string) { this.nodeValue = v; }
  cloneNode() { return new FText(this.nodeValue, this.doc); }
}

class FFragment extends FNode {
  host: FElement | null = null;
  constructor(doc: FDocument | null) { super(11, '#document-fragment', doc); }
}

class FElement extends FNode {
  attrs = new Map<string, string>();
  shadowRoot: FFragment | null = null;
  _value: string | undefined;
  _checked: boolean | undefined;
  _selected: boolean | undefined;
  constructor(tag: string, doc: FDocument | null) { super(1, tag.toUpperCase(), doc); }
  get tagName() { return this.nodeName; }
  getAttribute(n: string) { return this.attrs.has(n) ? this.attrs.get(n)! : null; }
  setAttribute(n: string, v: string) { this.attrs.set(n, String(v)); }
  hasAttribute(n: string) { return this.attrs.has(n); }
  get id() { return this.getAttribute('id') || ''; }
  get name() { return this.getAttribute('name') || ''; }
  get placeholder() { return this.getAttribute('placeholder') || ''; }
  get type() { return this.tagName === 'INPUT' ? (this.getAttribute('type') || 'text').toLowerCase() : this.tagName === 'BUTTON' ? (this.getAttribute('type') || 'submit') : undefined; }
  get disabled() { return this.hasAttribute('disabled'); }
  get required() { return this.hasAttribute('required'); }
  get multiple() { return this.hasAttribute('multiple'); }
  get size() { return Number(this.getAttribute('size') || 0); }
  get innerText() { return squash(this.textContent).trim(); }
  get href() { try { return new URL(this.getAttribute('href') || '', this.doc!.baseURI).href; } catch { return ''; } }
  get isContentEditable(): boolean {
    for (let e: FNode | null = this; e instanceof FElement; e = e.parentNode) {
      const ce = e.getAttribute('contenteditable');
      if (ce === '' || ce === 'true') return true;
      if (ce === 'false') return false;
    }
    return false;
  }
  get value(): string {
    if (this.tagName === 'SELECT') { const o = this.options.find((x) => x.selected); return o ? o.value : ''; }
    if (this.tagName === 'OPTION') return this.getAttribute('value') ?? squash(this.textContent).trim();
    if (this._value === undefined) this._value = this.tagName === 'TEXTAREA' ? this.textContent : this.getAttribute('value') ?? '';
    return this._value;
  }
  set value(v: string) {
    if (this.tagName === 'SELECT') { for (const o of this.options) o._selected = o.value === v; return; }
    this._value = String(v);
  }
  get checked() { return this._checked ?? this.hasAttribute('checked'); }
  set checked(v: boolean) { this._checked = !!v; }
  get options(): FElement[] { return this.tagName === 'SELECT' ? this.descendants().filter((e) => e.tagName === 'OPTION') : []; }
  get selected(): boolean {
    if (this._selected !== undefined) return this._selected;
    const select = this.parentNode as FElement;
    const opts = select?.options ?? [];
    return this.hasAttribute('selected') || (!opts.some((o) => o.hasAttribute('selected')) && opts[0] === this);
  }
  get text() { return squash(this.textContent).trim(); }
  get labels(): FElement[] {
    const out: FElement[] = [];
    const id = this.id;
    if (id && this.doc) out.push(...this.doc.descendants().filter((e) => e.tagName === 'LABEL' && e.getAttribute('for') === id));
    for (let p = this.parentNode; p instanceof FElement; p = p.parentNode) if (p.tagName === 'LABEL') out.push(p);
    return out;
  }
  style(): Record<string, string> {
    const out: Record<string, string> = {};
    for (const part of (this.getAttribute('style') || '').split(';')) {
      const [k, v] = part.split(':').map((s) => s?.trim());
      if (k && v) out[k] = v;
    }
    return out;
  }
  checkVisibility(opts?: { visibilityProperty?: boolean }): boolean {
    if (this.style().display === 'contents') return false; // no box of its own
    for (let n: FNode | null = this; n; n = n.composedParent()) {
      if (!(n instanceof FElement)) continue;
      const st = n.style();
      if (st.display === 'none' || n.hasAttribute('hidden')) return false;
      if (opts?.visibilityProperty && st.visibility === 'hidden') return false;
    }
    return true;
  }
  assignedNodes(): FNode[] {
    if (this.tagName !== 'SLOT') return [];
    const root = this.getRootNode();
    const host = root instanceof FFragment ? root.host : null;
    if (!host) return [];
    const name = this.getAttribute('name');
    return host.childNodes.filter((c) => (c instanceof FElement ? c.getAttribute('slot') : null) === name || (!name && !(c instanceof FElement && c.getAttribute('slot'))));
  }
  closest(sel: string) { for (let e: FNode | null = this; e instanceof FElement; e = e.parentNode) if (matches(e, sel)) return e; return null; }
  click() {
    this.events.push('click');
    if (this.tagName === 'INPUT' && (this.type === 'checkbox' || this.type === 'radio')) this.checked = !this.checked;
    // A page's own handler for an ARIA checkbox flips its state.
    if (this.getAttribute('role') === 'checkbox') this.setAttribute('aria-checked', this.getAttribute('aria-checked') === 'true' ? 'false' : 'true');
  }
  focus() { if (this.doc) this.doc.activeElement = this; this.events.push('focus'); }
  scrollIntoView() { this.events.push('scrollIntoView'); }
  cloneNode(deep?: boolean): FElement {
    const c = new FElement(this.tagName, this.doc);
    this.attrs.forEach((v, k) => c.attrs.set(k, v));
    if (deep) for (const k of this.childNodes) c.appendChild((k as any).cloneNode(true));
    return c;
  }
}

class FDocument extends FNode {
  documentElement: FElement;
  body: FElement;
  activeElement: FElement | null = null;
  constructor(public title: string, public baseURI: string) {
    super(9, '#document', null);
    this.doc = this;
    this.documentElement = this.appendChild(new FElement('html', this)) as FElement;
    this.body = this.documentElement.appendChild(new FElement('body', this)) as FElement;
  }
  createRange() { return { selectNodeContents() {} }; }
  execCommand(cmd: string, _ui: boolean, value: string) {
    const el = this.activeElement;
    if (cmd !== 'insertText' || !el || !el.isContentEditable) return false;
    el.textContent = value;
    el.events.push('input');
    return true;
  }
}

// Selectors: lists of compounds (tag, #id, .class, [attr], [attr=value]); anything else matches nothing.
function matches(e: FElement, sel: string): boolean {
  return sel.split(',').some((part) => {
    const m = /^\s*([a-zA-Z][\w-]*|\*)?((?:#[\w-]+|\.[\w-]+|\[[^\]]+\])*)\s*$/.exec(part);
    if (!m) return false;
    if (m[1] && m[1] !== '*' && m[1].toUpperCase() !== e.tagName) return false;
    for (const bit of m[2].match(/#[\w-]+|\.[\w-]+|\[[^\]]+\]/g) || []) {
      if (bit[0] === '#' && e.id !== bit.slice(1)) return false;
      if (bit[0] === '.' && !(e.getAttribute('class') || '').split(/\s+/).includes(bit.slice(1))) return false;
      if (bit[0] === '[') {
        const a = /^\[([\w-]+)(?:=["']?([^"'\]]*)["']?)?\]$/.exec(bit);
        if (!a || !e.hasAttribute(a[1]) || (a[2] !== undefined && e.getAttribute(a[1]) !== a[2])) return false;
      }
    }
    return true;
  });
}

const decode = (s: string) => s.replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

/** Parses well-formed fixture HTML into the body of a new document. <template shadowrootmode="open"> becomes its parent's shadow root. */
function parse(html: string, title: string, url: string): FDocument {
  const doc = new FDocument(title, url);
  const stack: FNode[] = [doc.body];
  const re = /<!--[\s\S]*?-->|<\/([a-zA-Z][\w-]*)\s*>|<([a-zA-Z][\w-]*)((?:\s+[^\s=>/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?)*)\s*(\/?)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    const top = stack[stack.length - 1];
    if (m[5] !== undefined) { top.appendChild(new FText(decode(m[5]), doc)); continue; }
    if (m[1]) {
      const closing = m[1].toUpperCase();
      const el = stack.pop() as FElement;
      if (el.tagName !== closing) throw new Error(`fixture: </${m[1]}> closes <${el.tagName}>`);
      if (el.tagName === 'TEMPLATE' && el.getAttribute('shadowrootmode') === 'open') {
        el.remove();
        const host = stack[stack.length - 1] as FElement;
        const root = new FFragment(doc);
        root.host = host;
        for (const c of el.childNodes) root.appendChild(c);
        host.shadowRoot = root;
      }
      continue;
    }
    if (!m[2]) continue; // a comment
    const el = new FElement(m[2], doc);
    for (const a of (m[3] || '').matchAll(/([^\s=>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
      el.setAttribute(a[1].toLowerCase(), decode(a[2] ?? a[3] ?? a[4] ?? ''));
    }
    top.appendChild(el);
    if (!VOID.has(el.tagName) && !m[4]) stack.push(el);
  }
  if (stack.length !== 1) throw new Error('fixture: unclosed elements');
  return doc;
}

// ── A fake webContents: the page's world and the isolated world, over one document ──

class FakeEvent { constructor(public type: string, init: Record<string, unknown> = {}) { Object.assign(this, init); } }
class HTMLInputElement {}
class HTMLTextAreaElement {}
for (const proto of [HTMLInputElement.prototype, HTMLTextAreaElement.prototype]) {
  Object.defineProperty(proto, 'value', {
    get(this: FElement) { return this.value; },
    set(this: FElement, v: string) { this.value = v; this.events.push('native-value'); },
  });
}

let doc: FDocument;
let url: string;
let worlds: Map<number, vm.Context>;
const scripts: string[] = [];
const makeWorld = (): vm.Context => {
  const g: Record<string, unknown> = {
    document: doc,
    location: (({ href, origin, pathname, search, hash }) => ({ href, origin, pathname, search, hash }))(new URL(url)),
    URL,
    getComputedStyle: (el: FElement) => ({ display: el.style().display || (BLOCK_TAGS.has(el.tagName) ? 'block' : 'inline'), visibility: el.style().visibility || 'visible' }),
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
    scrollBy() {}, scrollTo() {},
    Event: FakeEvent, MouseEvent: FakeEvent, KeyboardEvent: FakeEvent, InputEvent: FakeEvent,
    HTMLInputElement, HTMLTextAreaElement,
  };
  g.window = g;
  return vm.createContext(g);
};
const load = (html: string, title: string, at: string) => {
  url = at;
  doc = parse(html, title, at);
  worlds = new Map();
};
const world = (id: number) => { if (!worlds.has(id)) worlds.set(id, makeWorld()); return worlds.get(id)!; };
const wc = {
  getURL: () => url,
  getTitle: () => doc.title,
  async executeJavaScript(code: string) { scripts.push(code); return vm.runInContext(code, world(0)); },
  async executeJavaScriptInIsolatedWorld(id: number, sources: Array<{ code: string }>) {
    if (id === 0) throw new Error('page scripts must not run in the main world');
    let result: unknown;
    for (const s of sources) { scripts.push(s.code); result = vm.runInContext(s.code, world(id)); }
    return result;
  },
};
const browser = new BrowserService(() => ({ webContents: wc }) as any);
const run = (tool: string, args: Record<string, unknown> = {}) => browser.executeTool(tool, args as any);
const byId = (id: string) => doc.getElementById(id) as FElement;

// ── 1) Markdown ─────────────────────────────────────────────────────────────────

const filler = 'These boots are made for walking in snow, slush and rain, and they keep their shape for years. ';
load(`
<header><a href="/">ShopLogo</a><nav><a href="/a">TopMenu</a></nav></header>
<nav><ul><li><a href="/x">SideMenu</a></li></ul></nav>
<main>
  <article>
    <header><h1>Winter boots</h1><p>By <a href="/staff/ann">Ann</a></p></header>
    <p>Warm, <strong>waterproof</strong> and <em>light</em>. See <a href="https://other.example/review?id=1">the review</a> or <a href="javascript:void(0)">this</a>.</p>
    <p>${filler}${filler}</p>
    <h2>Sizes</h2>
    <ul>
      <li>Small
        <ul><li>EU 36</li><li>EU 37</li></ul>
      </li>
      <li>Large</li>
    </ul>
    <ol start="3"><li>Third</li><li>Fourth</li></ol>
    <table>
      <thead><tr><th>Size</th><th>Price</th></tr></thead>
      <tbody><tr><td>S</td><td>$10 | sale</td></tr><tr><td>L</td><td>$12</td></tr></tbody>
    </table>
    <pre><code>npm i boots
  --save</code></pre>
    <blockquote><p>Best boots ever.</p></blockquote>
    <p>Run <code>boots --help</code>. <img alt="Boot photo" src="/b.jpg"> <img src="/spacer.gif"></p>
    <p style="display:none">HiddenPromo</p>
    <p hidden>AlsoHidden</p>
    <div aria-hidden="true">DecorText</div>
    <script>window.x = 1</script>
    <x-card><template shadowrootmode="open"><h3>Shadow title</h3><slot></slot></template><span>Slotted text</span></x-card>
  </article>
</main>
<footer>CopyrightLine</footer>`, 'Winter boots', 'https://shop.example/boots');

const md = await run('getPageContent');
const has = (s: string) => md.includes(s);
check('markdown: the article title and byline, with a same-site link as a path', has('# Winter boots') && has('By [Ann](/staff/ann)'), md);
check('markdown: bold, italic, an outside link in full, a javascript: link as text',
  has('Warm, **waterproof** and *light*. See [the review](https://other.example/review?id=1) or this.'));
check('markdown: nested lists', has('## Sizes') && has('- Small\n  - EU 36\n  - EU 37\n- Large'));
check('markdown: an ordered list keeps its start', has('3. Third\n4. Fourth'));
check('markdown: a table, with | escaped in a cell', has('| Size | Price |\n| --- | --- |\n| S | $10 \\| sale |\n| L | $12 |'));
check('markdown: preformatted code keeps its lines and spaces', has('```\nnpm i boots\n  --save\n```'));
check('markdown: quotes, inline code, image alt text', has('> Best boots ever.') && has('Run `boots --help`. [Image: Boot photo]'));
check('markdown: open shadow DOM and slotted content are read', has('### Shadow title') && has('Slotted text'));
check('markdown: navigation, the page header and footer, hidden content and scripts are left out',
  !['ShopLogo', 'TopMenu', 'SideMenu', 'CopyrightLine', 'HiddenPromo', 'AlsoHidden', 'DecorText', 'window.x'].some(has), md);
check('markdown: runs in the isolated world, so the page sees nothing', vm.runInContext('typeof __surgeRefs', world(0)) === 'undefined');

const cut = await run('getPageContent', { maxLength: 300 });
check('markdown: maxLength cuts the text and says so', cut.length < 420 && /\[Cut at 300 characters\. Call again with a larger maxLength/.test(cut), cut);

const text = await run('getPageContent', { format: 'text' });
check('format "text" is the plain-text reader, in the page as before', text.includes('Warm, waterproof') && !text.includes('**') && !text.includes('CopyrightLine'), text);

load(`<header>SiteBanner</header><p>Body text here.</p><article><header><h2>Post title</h2></header><p>Post body.</p></article><footer>FooterLine</footer>`,
  'No main', 'https://blog.example/');
const md2 = await run('getPageContent');
check('markdown without <main>: the body, minus the page header and footer but with an article\'s own',
  md2.includes('Body text here.') && md2.includes('## Post title') && !md2.includes('SiteBanner') && !md2.includes('FooterLine'), md2);

// Real-page shapes: Wikipedia's citations and infobox, Hacker News's layout tables.
load(`
<p>Fact<sup><a href="#cite-1">[1]</a></sup>, <a href="/wiki/Boots#Care">care</a>, <a href="/wiki/Boots?x=1#q">other query</a>.</p>
<table class="infobox"><tr><th>Boots</th><td></td></tr><tr><td><img src="/logo.png"></td><td></td></tr><tr><th>Maker</th><td>Acme | Co</td></tr></table>
<table><tr><td>a</td><td>b</td></tr><tr><td>c</td><td>d</td></tr></table>
<table role="presentation"><tr><td>Layout</td><td>cells</td></tr><tr><td>by</td><td>role</td></tr></table>
<table id="hnmain"><tr><td><table><tr><td><b><a href="/news">Hacker News</a></b></td><td><a href="/login">login</a></td></tr></table></td></tr>
<tr><td><table>
  <tr><td>1.</td><td><center><a href="/vote?id=1"><div title="upvote"></div></a></center></td><td><a href="https://story.example/">Story one</a></td></tr>
  <tr><td colspan="2"></td><td>239 points | <a href="/item?id=1">48 comments</a></td></tr>
</table></td></tr></table>`, 'Boots', 'https://wiki.example/wiki/Boots');
const md3 = await run('getPageContent');
check('markdown: a link within the page is just its fragment; another query keeps its path',
  md3.includes('Fact[\\[1\\]](#cite-1), [care](#Care), [other query](/wiki/Boots?x=1#q).'), md3);
check('markdown: a table\'s empty rows are left out', md3.includes('| Boots | |\n| --- | --- |\n| Maker | Acme \\| Co |'), md3);
check('markdown: a plain grid without headers is still a table', md3.includes('| a | b |\n| --- | --- |\n| c | d |'));
check('markdown: role=presentation and nested layout tables are read as text, row by row',
  md3.includes('\n\nLayout cells\n\nby role\n\n') && md3.includes('**[Hacker News](/news)** [login](/login)')
  && md3.includes('1. [Story one](https://story.example/)') && md3.includes('239 points | [48 comments](/item?id=1)'), md3);
const snap0 = await run('snapshot');
check('snapshot: an icon link is named by its icon\'s title; a link within the page shows its fragment',
  /\] link "upvote" -> \/vote\?id=1$/m.test(snap0) && /\] link "\[1\]" -> #cite-1$/m.test(snap0), snap0);

// ── 2) Snapshot and refs ──────────────────────────────────────────────────────────

load(`
<h1>Checkout</h1>
<a href="/cart">Back to cart</a>
<form>
  <label for="email">Email</label><input id="email" type="email" value="ann@example.com">
  <label>Password <input id="pw" type="password" value="hunter2"></label>
  <input type="checkbox" id="gift" aria-label="Gift wrap" checked>
  <select id="ship"><option value="std">Standard</option><option value="exp" selected>Express</option></select>
  <div role="checkbox" aria-checked="false" tabindex="0" id="terms">I agree</div>
  <div contenteditable="true" aria-label="Note" id="note">Leave at door</div>
  <button type="submit" id="buy">Place order</button>
  <button disabled>Pay later</button>
  <input type="hidden" name="csrf" value="t0k3n">
</form>
<div style="display:none"><button>HiddenButton</button></div>
<div aria-hidden="true"><a href="/x">HiddenLink</a></div>
<div inert><button>InertButton</button></div>
<button aria-label="Close" id="close"><svg><title>x</title></svg></button>
<iframe title="Payment" src="https://pay.example/frame"></iframe>
<h2>More</h2>
<span onclick="go()" id="span">Clickable span</span>`, 'Checkout page', 'https://shop.example/checkout');

const snap = await run('snapshot');
const lines = snap.split('\n');
const line = (needle: string) => lines.find((l) => l.includes(needle)) ?? '';
const refOf = (needle: string) => /^\[(e\d+)\]/.exec(line(needle))?.[1] ?? '';
check('snapshot: the page and a count of its controls first', lines[0] === 'Page: "Checkout page" https://shop.example/checkout' && /^11 interactive elements\. Pass a ref/.test(lines[1]), snap);
check('snapshot: headings for context, without refs', lines.includes('# Checkout') && lines.includes('## More'));
check('snapshot: a link with its path', /^\[e\d+\] link "Back to cart" -> \/cart$/.test(line('Back to cart')), line('Back to cart'));
check('snapshot: a field named by its <label for>, with its value', /\] textbox "Email" value="ann@example\.com"$/.test(line('"Email"')), line('"Email"'));
check('snapshot: a password is never shown', /\] textbox "Password" value=\(hidden\)$/.test(line('"Password"')) && !snap.includes('hunter2'), line('"Password"'));
check('snapshot: checkbox states, native and ARIA', /\] checkbox "Gift wrap" checked$/.test(line('Gift wrap')) && /\] checkbox "I agree" unchecked$/.test(line('I agree')));
check('snapshot: a dropdown with its value and options', /\] combobox value="Express" options: Standard \| Express$/.test(line('combobox')), line('combobox'));
check('snapshot: an editable element is a text field with its text', /\] textbox "Note" value="Leave at door"$/.test(line('"Note"')), line('"Note"'));
check('snapshot: buttons, disabled ones marked, icon buttons by their label',
  /\] button "Place order"$/.test(line('Place order')) && /\] button "Pay later" disabled$/.test(line('Pay later')) && /\] button "Close"$/.test(line('"Close"')));
check('snapshot: an element with a click handler', /\] clickable "Clickable span"$/.test(line('Clickable span')));
check('snapshot: frames are named, not entered', line('[frame]') === '[frame] "Payment" (its contents aren\'t listed)');
check('snapshot: hidden, aria-hidden and inert elements and hidden inputs are left out',
  !['HiddenButton', 'HiddenLink', 'InertButton', 'csrf', 't0k3n'].some((s) => snap.includes(s)));
const refs = lines.map((l) => /^\[(e\d+)\]/.exec(l)?.[1]).filter(Boolean);
check('snapshot: every element has its own ref', refs.length === 11 && new Set(refs).size === 11, refs.join());

const buy = refOf('Place order');
const back = refOf('Back to cart');
const spare = new FElement('button', doc);
spare.textContent = 'Apply coupon';
doc.body.appendChild(spare);
const snap2 = await run('snapshot');
check('refs are stable: an element keeps its ref in the next snapshot', snap2.includes(`[${buy}] button "Place order"`) && snap2.includes(`[${back}] link "Back to cart"`));
const num = (ref: string) => Number(ref.slice(1));
const coupon = /^\[(e\d+)\] button "Apply coupon"$/m.exec(snap2)?.[1] ?? '';
check('…and a new element gets a new number, above every earlier one', !!coupon && refs.every((x) => num(coupon) > num(x!)), `${coupon} / ${refs.join()}`);
const few = await run('snapshot', { maxItems: 3 });
check('maxItems limits the list and says how many there are', /^The first 3 of 12 interactive elements \(raise maxItems for more\)\./m.test(few) && (few.match(/^\[e\d+\]/gm) || []).length === 3, few);
check('refs live only in the isolated world: the page has none', vm.runInContext('typeof __surgeRefs', world(0)) === 'undefined');

// ── 3) Acting by ref ──────────────────────────────────────────────────────────────

let r = await run('clickElement', { ref: buy });
check('click by ref: clicks that element and names it', r === `Clicked: button "Place order" [${buy}]` && byId('buy').events.includes('click'), r);
r = await run('fillInput', { ref: refOf('"Email"'), value: 'new@example.com' });
check('fill by ref: the native setter, then input and change events', r.startsWith('Filled input: textbox "Email"')
  && byId('email').value === 'new@example.com' && byId('email').events.join() === 'native-value,input,change', r);
r = await run('fillInput', { ref: refOf('"Note"'), value: 'Ring twice' });
check('fill an editable element by ref: typed in as insertText', r.startsWith('Filled input: textbox "Note"') && byId('note').textContent === 'Ring twice' && byId('note').events.includes('input'), r);
r = await run('fillInput', { ref: buy, value: 'x' });
check('fill on a button: refused, nothing typed', r.startsWith('Not a text field: button "Place order"'), r);
r = await run('selectOption', { ref: refOf('combobox'), value: 'Standard' });
check('select by ref, by visible text', r === `Selected: Standard in combobox [${refOf('combobox')}]` && byId('ship').value === 'std' && byId('ship').events.includes('change'), r);
r = await run('selectOption', { ref: buy, value: 'x' });
check('select on something that is not a <select>: says how to handle custom dropdowns', r.startsWith('Not a <select>: button "Place order"') && /take a new snapshot/.test(r), r);
const terms = refOf('I agree');
r = await run('checkElement', { ref: terms, checked: true });
check('an ARIA checkbox is clicked when its state is not as asked', r === `Checked: checkbox "I agree" [${terms}]` && byId('terms').getAttribute('aria-checked') === 'true', r);
r = await run('checkElement', { ref: terms, checked: true });
check('…and left alone when it already is', r.endsWith('(it already was)') && byId('terms').events.filter((e) => e === 'click').length === 1, r);
r = await run('checkElement', { ref: refOf('Gift wrap'), checked: false });
check('a native checkbox by ref', r.startsWith('Unchecked: checkbox "Gift wrap"') && byId('gift').checked === false, r);
r = await run('getElementText', { ref: buy });
check('read an element\'s text by ref', r === 'Place order', r);
r = await run('getElementAttribute', { ref: back, attribute: 'href' });
check('read an attribute by ref', r === '/cart', r);
r = await run('pressKey', { ref: refOf('"Email"'), key: 'Enter' });
check('press a key on an element by ref: focused, then the key events', r === `Pressed key: Enter on textbox "Email" [${refOf('"Email"')}]`
  && doc.activeElement === byId('email') && byId('email').events.slice(-3).join() === 'keydown,keyup,keypress', r);
r = await run('scrollPage', { ref: back });
check('scroll to an element by ref', r.startsWith('Scrolled to element: link "Back to cart"') && doc.querySelector('a')!.events.includes('scrollIntoView'), r);

// The page can't point a ref at another element: its globals aren't the isolated world's.
vm.runInContext(`globalThis.__surgeRefs = { byRef: new Map([[${JSON.stringify(back)}, { deref: () => document.getElementById('buy') }]]) }`, world(0));
const clicksBefore = byId('buy').events.filter((e) => e === 'click').length;
r = await run('clickElement', { ref: back });
check('a page that plants its own ref table changes nothing', r.startsWith('Clicked: link "Back to cart"') && byId('buy').events.filter((e) => e === 'click').length === clicksBefore, r);

r = await browser.approvalTarget({ ref: buy });
check('the approval card names the element as the page has it', r === `button "Place order" [${buy}]`, r);
check('…and nothing for a call by selector', (await browser.approvalTarget({ selector: '#buy' })) === undefined);
check('…and says when a ref names nothing', (await browser.approvalTarget({ ref: 'e999' })) === 'e999 (not on the page any more)'
  && (await browser.approvalTarget({ ref: '#buy' })) === '#buy (not a ref on this page)');

byId('buy').remove();
r = await run('clickElement', { ref: buy });
check('a ref whose element left the page: refused, nothing else clicked', r.startsWith(`Error: ref ${buy} isn't on the page any more`), r);
check('…and the card says so', (await browser.approvalTarget({ ref: buy })) === `${buy} (not on the page any more)`);
r = await run('clickElement', { ref: '#buy' });
check('a selector passed as a ref is refused, with what a ref looks like', r.startsWith('Error: "#buy" isn\'t a ref. Refs look like "e12"'), r);
r = await run('clickElement', {});
check('no ref and no selector: refused', r.startsWith('Error: name the element by its ref'), r);

// ── 4) By selector, as before (in the page's world) ───────────────────────────────

r = await run('clickElement', { selector: '#close' });
check('click by selector still works, in the page', r.startsWith('Clicked: BUTTON') && byId('close').events.includes('click'), r);
r = await run('clickElement', { selector: '#nope' });
check('a selector that matches nothing says so', r === 'Element not found: #nope', r);
r = await run('fillInput', { selector: '#pw', value: 's3cret' });
check('fill by selector still works', r === 'Filled input: pw' && byId('pw').value === 's3cret', r);

const navigatedFrom = refOf('Back to cart');
load('<a href="/home">Home</a>', 'Elsewhere', 'https://shop.example/elsewhere');
r = await run('clickElement', { ref: navigatedFrom });
check('after the page navigates, old refs name nothing', r.startsWith(`Error: ref ${navigatedFrom} isn't on the page any more`), r);

// The next page, once snapshotted, must not hand out the old page's numbers: a model reusing a ref from
// the earlier snapshot would otherwise click whatever this page numbered the same.
const oldRefs = refs as string[];
load(`<a href="/a">One</a><a href="/b">Two</a><a href="/c">Three</a><a href="/d">Four</a><a href="/e">Five</a><a href="/f">Six</a>
<a href="/g">Seven</a><a href="/h">Eight</a><a href="/i">Nine</a><a href="/j">Ten</a><a href="/k">Eleven</a><a href="/l">Twelve</a>`, 'Page B', 'https://shop.example/b');
const snapB = await run('snapshot');
const refsB = (snapB.match(/^\[(e\d+)\]/gm) || []).map((s) => s.slice(1, -1));
check('a new page\'s refs never reuse an earlier page\'s numbers', refsB.length === 12 && refsB.every((x) => oldRefs.every((o) => num(x) > num(o))), `${refsB.join()} vs ${oldRefs.join()}`);
const clicksOnB = () => doc.querySelectorAll('a').reduce((n, a) => n + a.events.filter((e) => e === 'click').length, 0);
let stale = '';
for (const o of oldRefs) { const res = await run('clickElement', { ref: o }); if (!res.startsWith(`Error: ref ${o} isn't on the page any more`)) stale += `${o}: ${res}; `; }
check('…so every ref from the earlier page is refused here, and nothing is clicked', !stale && clicksOnB() === 0, stale);

// ── 5) Arguments never become page code ───────────────────────────────────────────

load('<p>Hello</p><table><tr><td>a</td><td>b</td></tr></table><input type="checkbox" id="c"><input id="t">', 'Inject', 'https://shop.example/inject');
scripts.length = 0;
const evil = 'globalThis.pwned = 1';
await run('getPageContent', { maxLength: `0); ${evil}; (0` });
await run('getPageContent', { maxLength: `0); ${evil}; (0`, format: 'text' });
await run('snapshot', { maxItems: `1; ${evil}` });
await run('getLinks', { maxResults: `1); ${evil}; (1` });
await run('scrollPage', { pixels: `1}); ${evil}; ({` });
await run('checkElement', { selector: '#c', checked: `true; ${evil}` });
await run('fillInput', { selector: '#t', value: 'x', submit: `false) { ${evil} } if (0` });
await run('getTableData', { maxRows: `1; ${evil}` });
await run('collectFeed', { scrolls: `0; ${evil}`, maxItems: `1; ${evil}` });
const pwned = [...worlds.values()].some((g) => vm.runInContext('typeof pwned', g) !== 'undefined');
check('number and boolean arguments are coerced: nothing ran', !pwned);
check('…and none reached a script at all: each became a number or a boolean', scripts.length >= 9 && !scripts.some((s) => s.includes('pwned')));

// String arguments go in as JSON string literals. Payloads that try to close the literal (each quote
// kind, a template, a line separator, a script tag) must leave every script compiling and run nothing.
scripts.length = 0;
const breakouts = ['"); globalThis.pwned = 1; ("', "'); globalThis.pwned = 1; ('", '`); globalThis.pwned = 1; (`', '${globalThis.pwned = 1}',
  ' globalThis.pwned = 1; ', '\\"); globalThis.pwned = 1; //', '</script><script>globalThis.pwned = 1</script>'];
for (const p of breakouts) {
  await run('clickElement', { selector: p });
  await run('fillInput', { selector: p, value: p });
  await run('fillInput', { selector: '#t', value: p });
  await run('selectOption', { selector: p, value: p });
  await run('checkElement', { selector: p });
  await run('hoverElement', { selector: p });
  await run('getElementText', { selector: p });
  await run('getElementAttribute', { selector: p, attribute: p });
  await run('pressKey', { key: p, modifiers: p });
  await run('pressKey', { selector: '#t', key: p, modifiers: p });
  await run('scrollPage', { direction: p });
  await run('scrollPage', { selector: p });
  await run('getLinks', { filter: p });
  await run('waitForSelector', { selector: p, timeoutMs: 0 });
  await run('getTableData', { selector: p });
  await run('callMcpBTool', { toolName: p, args: { q: p } });
  await run('clickElement', { ref: p });
}
const broke = scripts.filter((s) => { try { new vm.Script(s); return false; } catch { return true; } });
const pwnedByString = [...worlds.values()].some((g) => vm.runInContext('typeof pwned', g) !== 'undefined');
check('string arguments: every payload stays inside its string literal (all scripts compile)', scripts.length >= breakouts.length * 14 && !broke.length, broke[0]?.slice(0, 400));
check('…and nothing ran in either world', !pwnedByString);

// ── 6) Tool definitions and approvals ────────────────────────────────────────────

const defs = new Map(browser.getToolDefinitions().map((d) => [d.function.name, d.function.parameters as any]));
check('browser__snapshot is offered', defs.has('browser__snapshot'));
check('getPageContent offers markdown or text', JSON.stringify(defs.get('browser__getPageContent')?.properties?.format?.enum) === '["markdown","text"]');
const elementTools = ['clickElement', 'fillInput', 'selectOption', 'checkElement', 'hoverElement', 'getElementText', 'getElementAttribute', 'scrollPage', 'pressKey'];
check('every element tool takes a ref, and none requires a selector', elementTools.every((t) => {
  const p = defs.get(`browser__${t}`);
  return p?.properties?.ref?.type === 'string' && !(p.required || []).includes('selector');
}));
check('the snapshot reads: free in the chat and through the hub',
  READ_ONLY_TOOLS.has('browser__snapshot') && toolRisk('browser', 'snapshot') === 'read' && hubToolRisk('browser', 'snapshot') === 'read');
check('acting by ref is still an action', ['clickElement', 'fillInput', 'selectOption', 'checkElement', 'pressKey'].every((t) => toolRisk('browser', t) === 'action'));

let failed = 0;
for (const [name, ok, extra] of checks) {
  console.log(`${ok ? '✓' : '✗'} ${name}${!ok && extra ? `\n    ${extra.slice(0, 1200).replace(/\n/g, '\n    ')}` : ''}`);
  if (!ok) failed++;
}
console.log(`\n${checks.length - failed}/${checks.length} page-tool checks passed`);
process.exit(failed ? 1 : 0);
