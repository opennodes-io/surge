import type { WebContentsView } from 'electron';
import type { ToolDefinition } from '@surge/core/mcp';
import { PAGE_WORLD_ID, REF_PATTERN, describeRefScript, markdownScript, refScript, snapshotScript } from './page-scripts';

// Tool arguments come from the model, or from another app through the Surge hub, and can be any
// JSON. Numbers and booleans are coerced here and strings go through JSON.stringify, so no argument
// is ever pasted into page JavaScript as code: a "read" with maxLength "0); fetch(…)" would otherwise
// run a script without the approval a script needs.
const int = (v: unknown, fallback: number, min: number, max: number): number => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : fallback;
};
const bool = (v: unknown, fallback: boolean): boolean =>
  typeof v === 'boolean' ? v : v === 'true' ? true : v === 'false' ? false : fallback;
const str = (v: unknown): string => (typeof v === 'string' ? v : v == null ? '' : String(v));

/** The ref parameter the element tools take: an element from browser__snapshot. */
const REF_PARAM = { type: 'string', description: 'Element ref from browser__snapshot (e.g. "e12")' };

/**
 * BrowserService — gives the AI model Playwright-like abilities to interact
 * with conventional web pages loaded in Surge's embedded browser view.
 *
 * Also detects MCP-B (browser-native MCPWeb) tools registered via
 * navigator.modelContext.registerTool() on the current page.
 *
 * Elements are named by a ref from browser__snapshot ("e12") or by a CSS selector. The snapshot, the
 * markdown reader and everything done by ref run in an isolated world (page-scripts.ts).
 *
 * Core tools:
 *   browser__getPageContent     — Read the page as markdown (or plain text)
 *   browser__getPageMetadata    — Get title, URL, meta, headings, counts
 *   browser__snapshot           — List the interactive elements, each with a ref
 *   browser__navigateTo         — Navigate to a URL
 *   browser__clickElement       — Click by CSS selector
 *   browser__fillInput          — Type into a form field
 *   browser__getLinks           — Get all links on the page
 *   browser__getFormFields      — Get all form inputs
 *   browser__evaluateScript     — Run arbitrary JS
 *   browser__scrollPage         — Scroll up/down/to element
 *   browser__getSelectedText    — Get highlighted text
 *
 * Playwright-like tools:
 *   browser__waitForSelector    — Wait for an element to appear
 *   browser__selectOption       — Select dropdown option
 *   browser__checkElement       — Check/uncheck checkbox or radio
 *   browser__hoverElement       — Hover over an element
 *   browser__getElementText     — Get innerText of a specific element
 *   browser__getElementAttribute — Get an attribute of an element
 *   browser__getTableData       — Extract structured table data as JSON
 *   browser__waitForNavigation  — Wait until URL changes
 *   browser__pressKey           — Press a keyboard key
 *
 * MCP-B tools:
 *   browser__detectMcpBTools    — Detect navigator.modelContext tools on page
 *   browser__callMcpBTool       — Call a registered MCP-B tool
 */
export class BrowserService {
  private viewGetter: () => WebContentsView | null;
  /**
   * The highest ref number handed out so far, on any page. Each page's ref table starts above it, so
   * no number is ever reused: a ref from an earlier page can't name an element on this one.
   */
  private refSeq = 0;

  constructor(viewGetter: () => WebContentsView | null) {
    this.viewGetter = viewGetter;
  }

  private get wc() {
    return this.viewGetter()?.webContents ?? null;
  }

  // ── Tool Definitions (OpenAI function-calling format) ───
  getToolDefinitions(): ToolDefinition[] {
    return [
      // ── Core Browser Tools ─────────────────────────────
      {
        type: 'function',
        function: {
          name: 'browser__getPageContent',
          description: '[Browser] Read the page\'s main content as markdown (headings, lists, links, tables), without navigation, headers or footers.',
          parameters: {
            type: 'object',
            properties: {
              maxLength: { type: 'number', description: 'Maximum characters to return (default 8000)' },
              format: { type: 'string', enum: ['markdown', 'text'], description: 'markdown (default) or plain text' },
            },
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'browser__getPageMetadata',
          description: '[Browser] Get metadata about the current page: title, URL, meta description, headings, link/image/form counts.',
          parameters: { type: 'object', properties: {} },
        },
      },
      {
        type: 'function',
        function: {
          name: 'browser__snapshot',
          description: '[Browser] List the page\'s links, buttons, fields and other controls, under its headings. Each has a ref like "e12": pass it as ref to the element tools instead of a CSS selector. A ref lasts while its element stays on the page.',
          parameters: {
            type: 'object',
            properties: {
              maxItems: { type: 'number', description: 'Maximum elements to list (default 150)' },
            },
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'browser__navigateTo',
          description: '[Browser] Navigate the browser to a new URL.',
          parameters: {
            type: 'object',
            properties: {
              url: { type: 'string', description: 'The URL to navigate to' },
            },
            required: ['url'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'browser__clickElement',
          description: '[Browser] Click an element: a button, link or other control.',
          parameters: {
            type: 'object',
            properties: {
              ref: REF_PARAM,
              selector: { type: 'string', description: 'CSS selector (e.g., "button.submit", "#login-btn")' },
            },
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'browser__fillInput',
          description: '[Browser] Type text into an input, textarea or editable element, replacing its text. Fires input/change events for React/Vue compatibility.',
          parameters: {
            type: 'object',
            properties: {
              ref: REF_PARAM,
              selector: { type: 'string', description: 'CSS selector of the input field' },
              value: { type: 'string', description: 'Text to type' },
              submit: { type: 'boolean', description: 'Whether to submit the form after filling (default false)' },
            },
            required: ['value'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'browser__getLinks',
          description: '[Browser] Get all links on the page with their text and href.',
          parameters: {
            type: 'object',
            properties: {
              maxResults: { type: 'number', description: 'Max links to return (default 50)' },
              filter: { type: 'string', description: 'Only return links containing this text' },
            },
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'browser__getFormFields',
          description: '[Browser] Get all form inputs, selects, and textareas with type, name, id, placeholder, value, and CSS selector.',
          parameters: { type: 'object', properties: {} },
        },
      },
      {
        type: 'function',
        function: {
          name: 'browser__evaluateScript',
          description: '[Browser] Execute JavaScript in the page context and return the result.',
          parameters: {
            type: 'object',
            properties: {
              script: { type: 'string', description: 'JavaScript code to execute' },
            },
            required: ['script'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'browser__collectFeed',
          description: '[Browser] Collect the posts of a social feed or timeline on the current page (Instagram, TikTok, X, Facebook, YouTube, LinkedIn, Reddit, …). Scrolls a few times to load more, then returns each post\'s text and link. Read-only: never likes, posts or opens anything.',
          parameters: {
            type: 'object',
            properties: {
              scrolls: { type: 'number', description: 'How many screens to scroll to load more posts (default 4, max 8)' },
              maxItems: { type: 'number', description: 'Maximum posts to return (default 30, max 60)' },
            },
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'browser__scrollPage',
          description: '[Browser] Scroll the page up, down, to top/bottom, or to a specific element.',
          parameters: {
            type: 'object',
            properties: {
              direction: { type: 'string', enum: ['up', 'down', 'top', 'bottom'], description: 'Scroll direction' },
              pixels: { type: 'number', description: 'Pixels to scroll (default 500)' },
              ref: { type: 'string', description: 'Element ref to scroll to instead' },
              selector: { type: 'string', description: 'CSS selector to scroll to instead' },
            },
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'browser__getSelectedText',
          description: '[Browser] Get the text the user has currently selected/highlighted.',
          parameters: { type: 'object', properties: {} },
        },
      },
      // ── Playwright-Like Tools ──────────────────────────
      {
        type: 'function',
        function: {
          name: 'browser__waitForSelector',
          description: '[Browser] Wait for an element matching a CSS selector to appear. Useful after clicking a button that loads content.',
          parameters: {
            type: 'object',
            properties: {
              selector: { type: 'string', description: 'CSS selector to wait for' },
              timeoutMs: { type: 'number', description: 'Max wait time in ms (default 5000)' },
            },
            required: ['selector'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'browser__selectOption',
          description: '[Browser] Select an option in a <select> dropdown by value or visible text.',
          parameters: {
            type: 'object',
            properties: {
              ref: REF_PARAM,
              selector: { type: 'string', description: 'CSS selector of the <select>' },
              value: { type: 'string', description: 'Option value or visible text to select' },
            },
            required: ['value'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'browser__checkElement',
          description: '[Browser] Check or uncheck a checkbox, radio button or switch.',
          parameters: {
            type: 'object',
            properties: {
              ref: REF_PARAM,
              selector: { type: 'string', description: 'CSS selector of the checkbox/radio' },
              checked: { type: 'boolean', description: 'Check (true) or uncheck (false). Default: true' },
            },
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'browser__hoverElement',
          description: '[Browser] Hover over an element to trigger tooltips, menus, or hover effects.',
          parameters: {
            type: 'object',
            properties: {
              ref: REF_PARAM,
              selector: { type: 'string', description: 'CSS selector of the element' },
            },
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'browser__getElementText',
          description: '[Browser] Get the innerText of a specific element.',
          parameters: {
            type: 'object',
            properties: {
              ref: REF_PARAM,
              selector: { type: 'string', description: 'CSS selector' },
            },
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'browser__getElementAttribute',
          description: '[Browser] Get a specific attribute value from an element (href, src, data-*, aria-*).',
          parameters: {
            type: 'object',
            properties: {
              ref: REF_PARAM,
              selector: { type: 'string', description: 'CSS selector' },
              attribute: { type: 'string', description: 'Attribute name (e.g., "href", "src", "data-id")' },
            },
            required: ['attribute'],
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'browser__getTableData',
          description: '[Browser] Extract data from an HTML <table> as structured JSON with headers and rows.',
          parameters: {
            type: 'object',
            properties: {
              selector: { type: 'string', description: 'CSS selector of the table (default: first table)' },
              maxRows: { type: 'number', description: 'Max rows to return (default 100)' },
            },
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'browser__waitForNavigation',
          description: '[Browser] Wait for page navigation to complete (URL change). Use after clicking a link or submitting a form.',
          parameters: {
            type: 'object',
            properties: {
              timeoutMs: { type: 'number', description: 'Max wait time in ms (default 10000)' },
            },
          },
        },
      },
      {
        type: 'function',
        function: {
          name: 'browser__pressKey',
          description: '[Browser] Press a keyboard key (Enter, Escape, Tab, ArrowDown, etc.).',
          parameters: {
            type: 'object',
            properties: {
              key: { type: 'string', description: 'Key to press: "Enter", "Escape", "Tab", "ArrowDown", etc.' },
              ref: { type: 'string', description: 'Optional: element ref to focus before pressing' },
              selector: { type: 'string', description: 'Optional: element to focus before pressing' },
              modifiers: { type: 'string', description: 'Optional: "ctrl", "shift", "alt" (comma-separated)' },
            },
            required: ['key'],
          },
        },
      },
      // ── MCP-B (Browser-Native MCPWeb) Tools ────────────
      {
        type: 'function',
        function: {
          name: 'browser__detectMcpBTools',
          description: '[Browser] Detect MCP-B tools registered via navigator.modelContext on the current page. Returns tool names and schemas.',
          parameters: { type: 'object', properties: {} },
        },
      },
      {
        type: 'function',
        function: {
          name: 'browser__callMcpBTool',
          description: '[Browser] Call an MCP-B tool registered on the current page. Use browser__detectMcpBTools first to discover available tools.',
          parameters: {
            type: 'object',
            properties: {
              toolName: { type: 'string', description: 'Name of the MCP-B tool to call' },
              args: { type: 'object', description: 'Arguments to pass to the tool' },
            },
            required: ['toolName'],
          },
        },
      },
    ];
  }

  /** Whether a web page is loaded in the embedded browser (its page tools have something to act on). */
  hasPage(): boolean {
    const url = this.wc?.getURL() || '';
    return /^https?:/i.test(url);
  }

  /** The open page's origin ("https://example.com"), or null without a web page. */
  pageOrigin(): string | null {
    if (!this.hasPage()) return null;
    try { return new URL(this.wc!.getURL()).origin; } catch { return null; }
  }

  // ── System Prompt Section ──────────────────────────────
  async getContextPrompt(): Promise<string> {
    const wc = this.wc;
    if (!wc || !wc.getURL()) return '';

    const url = wc.getURL();
    const title = wc.getTitle();

    // Check for MCP-B tools on the page
    let mcpbInfo = '';
    try {
      const hasMcpB = await wc.executeJavaScript(`
        typeof navigator !== 'undefined' && navigator.modelContext !== undefined
      `);
      if (hasMcpB) {
        mcpbInfo = '\n- **MCP-B**: This page has browser-native MCP tools. Use `browser__detectMcpBTools` to discover them and `browser__callMcpBTool` to use them.';
      }
    } catch {
      // Ignore
    }

    return [
      '',
      '## Browser Context',
      `The user has a web page open in the browser:`,
      `- **URL**: ${url}`,
      `- **Title**: ${title}`,
      mcpbInfo,
      '',
      'You have Playwright-like browser tools (prefixed with browser__) to read, navigate, and interact with this page.',
      'Key tools: getPageContent (read as markdown), snapshot (list the controls with refs), clickElement (click),',
      'fillInput (type), navigateTo (navigate), getTableData (tables), waitForSelector (wait), selectOption (dropdowns),',
      'pressKey (keyboard). To act on an element, take a snapshot and pass its ref (like "e12") rather than guessing a CSS selector.',
      'For MCP-B pages: detectMcpBTools (discover), callMcpBTool (execute site AI actions).',
      '',
    ].join('\n');
  }

  // ── Tool Execution ─────────────────────────────────────
  async executeTool(toolName: string, rawArgs: Record<string, any>): Promise<string> {
    const args: Record<string, any> = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
    const wc = this.wc;
    if (!wc) return 'Error: No browser view is currently active.';
    // executeJavaScript on a view that never loaded a page never settles: answer instead of hanging the chat.
    if (!wc.getURL() && toolName !== 'navigateTo') {
      return 'Error: No page is open in the browser. Use browser__navigateTo first, or answer without the page.';
    }
    // Every tool answers within its own wait plus a margin, so a stuck page can't stall the tool loop.
    // collectFeed's wait is its own bound: up to 8s for the first post, then ~1.2s per scroll.
    const ownWaitMs = toolName === 'collectFeed' ? 8_000 + int(args.scrolls, 4, 0, 8) * 1_500
      : toolName === 'waitForSelector' ? int(args.timeoutMs, 5_000, 0, 60_000)
        : toolName === 'waitForNavigation' ? int(args.timeoutMs, 10_000, 0, 60_000)
          : 0;
    const limitMs = Math.max(15_000, ownWaitMs + 5_000);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve(`Error: browser__${toolName} did not finish within ${limitMs / 1000}s.`), limitMs);
    });
    return Promise.race([this.dispatchTool(toolName, args), timeout]).finally(() => clearTimeout(timer));
  }

  private async dispatchTool(toolName: string, args: Record<string, any>): Promise<string> {
    switch (toolName) {
      // Core
      case 'getPageContent': return this.getPageContent(int(args.maxLength, 8000, 200, 100_000), args.format === 'text' ? 'text' : 'markdown');
      case 'getPageMetadata': return this.getPageMetadata();
      case 'snapshot': return this.snapshot(int(args.maxItems, 150, 1, 1000));
      case 'navigateTo': return this.navigateTo(str(args.url));
      case 'clickElement': return this.clickElement(args);
      case 'fillInput': return this.fillInput(args, str(args.value), bool(args.submit, false));
      case 'getLinks': return this.getLinks(int(args.maxResults, 50, 1, 500), args.filter == null ? undefined : str(args.filter));
      case 'getFormFields': return this.getFormFields();
      case 'evaluateScript': return this.evaluateScript(str(args.script));
      case 'scrollPage': return this.scrollPage(args, str(args.direction), int(args.pixels, 500, 1, 100_000));
      case 'collectFeed': return this.collectFeed(int(args.scrolls, 4, 0, 8), int(args.maxItems, 30, 1, 60));
      case 'getSelectedText': return this.getSelectedText();
      // Playwright-like
      case 'waitForSelector': return this.waitForSelector(str(args.selector), int(args.timeoutMs, 5_000, 0, 60_000));
      case 'selectOption': return this.selectOption(args, str(args.value));
      case 'checkElement': return this.checkElement(args, bool(args.checked, true));
      case 'hoverElement': return this.hoverElement(args);
      case 'getElementText': return this.getElementText(args);
      case 'getElementAttribute': return this.getElementAttribute(args, str(args.attribute));
      case 'getTableData': return this.getTableData(args.selector == null ? undefined : str(args.selector), int(args.maxRows, 100, 1, 2000));
      case 'waitForNavigation': return this.waitForNavigation(int(args.timeoutMs, 10_000, 0, 60_000));
      case 'pressKey': return this.pressKey(args, str(args.key), str(args.modifiers));
      // MCP-B
      case 'detectMcpBTools': return this.detectMcpBTools();
      case 'callMcpBTool': return this.callMcpBTool(str(args.toolName), args.args ?? {});
      default: return `Error: Unknown browser tool "${toolName}"`;
    }
  }

  // ── Elements: by ref or by selector ─────────────────────

  /** Where an element tool acts: a ref from browser__snapshot if given, else a CSS selector. */
  private elementTarget(args: Record<string, any>): { ref: string } | { selector: string } | { error: string } {
    const ref = str(args.ref).trim();
    if (ref) {
      return REF_PATTERN.test(ref) ? { ref } : { error: `Error: "${ref.slice(0, 40)}" isn't a ref. Refs look like "e12"; get them from browser__snapshot.` };
    }
    const selector = str(args.selector);
    if (selector.trim()) return { selector };
    return { error: 'Error: name the element by its ref from browser__snapshot (like "e12") or by a CSS selector.' };
  }

  /**
   * Runs `body` on one element and returns its answer. `body` sees `el`, and `who` for naming the
   * element in the answer. By ref it runs in the isolated world where the refs live; by selector it
   * runs in the page as before, where `whoBySelector` names the element and `noun` says what wasn't
   * found. `body` is JavaScript source: anything from the arguments goes in through JSON.stringify.
   */
  private async onElement(args: Record<string, any>, noun: string, whoBySelector: string, body: string): Promise<string> {
    const wc = this.wc;
    if (!wc) return 'No browser view active.';
    const target = this.elementTarget(args);
    if ('error' in target) return target.error;
    if ('ref' in target) {
      return await wc.executeJavaScriptInIsolatedWorld(PAGE_WORLD_ID, [{ code: refScript(target.ref, body) }]);
    }
    return await wc.executeJavaScript(`
      (function() {
        const SEL = ${JSON.stringify(target.selector)};
        const el = document.querySelector(SEL);
        if (!el) return ${JSON.stringify(`${noun} not found: `)} + SEL;
        const who = ${whoBySelector};
        ${body}
      })()
    `);
  }

  /** Whether a call names an element, by ref or by selector (scrollPage and pressKey work without one). */
  private static usesElement(args: Record<string, any>): boolean {
    return !!(str(args.ref).trim() || str(args.selector).trim());
  }

  /**
   * How the approval card names the element an action would touch, when the call gives a ref: the
   * element as the page shows it now ("button \"Place order\" [e12]"). Undefined for selector calls.
   */
  async approvalTarget(args: unknown): Promise<string | undefined> {
    const ref = args && typeof args === 'object' ? str((args as Record<string, unknown>).ref).trim() : '';
    if (!ref) return undefined;
    const wc = this.wc;
    if (!wc || !REF_PATTERN.test(ref)) return `${ref.slice(0, 40)} (not a ref on this page)`;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), 2_000); });
    try {
      // A view being torn down throws here; the card then just says the element is gone.
      if (wc.isDestroyed?.() || !wc.getURL()) return `${ref} (not on the page any more)`;
      const found = await Promise.race([wc.executeJavaScriptInIsolatedWorld(PAGE_WORLD_ID, [{ code: describeRefScript(ref) }]), late]);
      return typeof found === 'string' ? found : `${ref} (not on the page any more)`;
    } catch {
      return `${ref} (not on the page any more)`;
    } finally {
      clearTimeout(timer);
    }
  }

  // ── Core Implementation ─────────────────────────────────

  private async getPageContent(maxLength: number, format: 'markdown' | 'text'): Promise<string> {
    const wc = this.wc;
    if (!wc) return 'No page loaded.';
    if (format === 'markdown') {
      try {
        const md = await wc.executeJavaScriptInIsolatedWorld(PAGE_WORLD_ID, [{ code: markdownScript(maxLength) }]);
        return md || 'Page appears empty.';
      } catch (err: any) { return `Error extracting page content: ${err.message}`; }
    }
    try {
      const text = await wc.executeJavaScript(`
        (function() {
          const clone = document.body.cloneNode(true);
          clone.querySelectorAll('script, style, noscript, svg, nav, footer, header, [aria-hidden="true"]').forEach(el => el.remove());
          function extract(node, depth) {
            if (depth > 20) return '';
            let text = '';
            for (const child of node.childNodes) {
              if (child.nodeType === 3) { const t = child.textContent.trim(); if (t) text += t + ' '; }
              else if (child.nodeType === 1) {
                const tag = child.tagName;
                if (['H1','H2','H3','H4','H5','H6'].includes(tag)) text += '\\n\\n## ' + child.textContent.trim() + '\\n';
                else if (['P','DIV','SECTION','ARTICLE'].includes(tag)) text += '\\n' + extract(child, depth+1);
                else if (tag === 'LI') text += '\\n- ' + extract(child, depth+1);
                else if (tag === 'BR') text += '\\n';
                else text += extract(child, depth+1);
              }
            }
            return text;
          }
          return extract(clone, 0).replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, ${maxLength});
        })()
      `);
      return text || 'Page appears empty.';
    } catch (err: any) { return `Error extracting page content: ${err.message}`; }
  }

  private async getPageMetadata(): Promise<string> {
    const wc = this.wc;
    if (!wc) return 'No page loaded.';
    try {
      return await wc.executeJavaScript(`
        (function() {
          const headings = Array.from(document.querySelectorAll('h1, h2, h3')).slice(0, 20).map(h => ({ level: h.tagName, text: h.textContent.trim().slice(0, 100) }));
          return JSON.stringify({ title: document.title, url: location.href,
            description: document.querySelector('meta[name="description"]')?.content || '',
            headings, linkCount: document.querySelectorAll('a[href]').length,
            imageCount: document.querySelectorAll('img').length,
            formCount: document.querySelectorAll('form').length,
            inputCount: document.querySelectorAll('input, textarea, select').length });
        })()
      `);
    } catch (err: any) { return `Error: ${err.message}`; }
  }

  private async snapshot(maxItems: number): Promise<string> {
    const wc = this.wc;
    if (!wc) return 'No page loaded.';
    try {
      const r = await wc.executeJavaScriptInIsolatedWorld(PAGE_WORLD_ID, [{ code: snapshotScript(maxItems, this.refSeq) }]);
      if (Number.isFinite(r?.seq)) this.refSeq = Math.max(this.refSeq, r.seq);
      return (typeof r?.text === 'string' && r.text) || 'Page appears empty.';
    } catch (err: any) { return `Error taking a snapshot: ${err.message}`; }
  }

  private async navigateTo(url: string): Promise<string> {
    const wc = this.wc;
    if (!wc) return 'No browser view active.';
    try {
      const fullUrl = url.startsWith('http') ? url : `https://${url}`;
      await wc.loadURL(fullUrl);
      await new Promise(r => setTimeout(r, 1500));
      return `Navigated to: ${wc.getURL()} — Title: "${wc.getTitle()}"`;
    } catch (err: any) { return `Navigation error: ${err.message}`; }
  }

  private async clickElement(args: Record<string, any>): Promise<string> {
    try {
      return await this.onElement(args, 'Element', `(el.tagName || '') + ' ' + (el.textContent || '').trim().slice(0, 60)`, `
        el.click();
        return 'Clicked: ' + who;
      `);
    } catch (err: any) { return `Error clicking element: ${err.message}`; }
  }

  private async fillInput(args: Record<string, any>, value: string, submit: boolean): Promise<string> {
    try {
      return await this.onElement(args, 'Input', `el.name || el.id || el.placeholder || SEL`, `
        const value = ${JSON.stringify(value)};
        if (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA') {
          const nativeSet = Object.getOwnPropertyDescriptor(
            el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, 'value'
          )?.set;
          if (nativeSet) nativeSet.call(el, value);
          else el.value = value;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        } else if (el.isContentEditable) {
          // Rich editors keep their own model: replace the text the way typing would, so they see it.
          el.focus();
          const range = document.createRange();
          range.selectNodeContents(el);
          const selection = window.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
          if (!document.execCommand('insertText', false, value)) {
            el.textContent = value;
            el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
          }
        } else {
          return 'Not a text field: ' + who + '. Name an input, a textarea or an editable element.';
        }
        if (${submit}) {
          const form = el.closest('form');
          if (form) { form.requestSubmit ? form.requestSubmit() : form.submit(); return 'Filled and submitted form'; }
          return 'Filled input (no parent form to submit)';
        }
        return 'Filled input: ' + who;
      `);
    } catch (err: any) { return `Error filling input: ${err.message}`; }
  }

  private async getLinks(maxResults: number, filter?: string): Promise<string> {
    const wc = this.wc;
    if (!wc) return 'No page loaded.';
    try {
      const filterExpr = filter
        ? `.filter(l => l.text.toLowerCase().includes(${JSON.stringify(filter.toLowerCase())}) || l.href.toLowerCase().includes(${JSON.stringify(filter.toLowerCase())}))`
        : '';
      return await wc.executeJavaScript(`
        (function() {
          return JSON.stringify(Array.from(document.querySelectorAll('a[href]'))
            .map(a => ({ text: a.textContent.trim().slice(0, 80), href: a.href }))
            .filter(l => l.text && l.href && !l.href.startsWith('javascript:'))
            ${filterExpr}.slice(0, ${maxResults}));
        })()
      `);
    } catch (err: any) { return `Error: ${err.message}`; }
  }

  /**
   * Feed posts across the big social sites: the outermost post element of each (article / role=article
   * and the sites' own feed item tags), deduplicated, a bounded number of screens deep. Bounded on
   * purpose (≤ 8 scrolls, ≤ 60 posts): it reads what the user asked about, it isn't a crawler.
   */
  private async collectFeed(scrolls: number, maxItems: number): Promise<string> {
    const wc = this.wc;
    if (!wc) return 'No page loaded.';
    const s = Math.max(0, Math.min(8, Math.trunc(scrolls)));
    const n = Math.max(1, Math.min(60, Math.trunc(maxItems)));
    try {
      return await wc.executeJavaScript(`
        (async function() {
          const SEL = ['article', '[role="article"]', '[data-testid="tweet"]', 'ytd-rich-item-renderer', 'ytd-video-renderer',
            'shreddit-post', 'div.feed-shared-update-v2', '[data-e2e="recommend-list-item-container"]'].join(',');
          const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
          // Feeds render after load: wait up to 8s for the first post.
          for (let t = 0; t < 16 && !document.querySelector(SEL); t++) await sleep(500);
          const seen = new Map();
          const collect = () => {
            for (const el of document.querySelectorAll(SEL)) {
              if (el.parentElement && el.parentElement.closest(SEL)) continue; // outermost post only
              const text = (el.innerText || '').replace(/[ \\t]+\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
              if (text.length < 20) continue;
              const key = text.slice(0, 200);
              if (seen.has(key)) continue;
              const permalink = el.querySelector('a[href*="/status/"], a[href*="/p/"], a[href*="/reel/"], a[href*="/video/"], a[href*="/posts/"], a[href*="/comments/"], a[href*="watch?v="], a[href*="/feed/update/"]');
              seen.set(key, { text: text.slice(0, 700), link: (permalink || el.querySelector('a[href]'))?.href || null });
              if (seen.size >= ${n}) return true;
            }
            return false;
          };
          for (let i = 0; i <= ${s}; i++) {
            if (collect() || i === ${s}) break;
            window.scrollBy(0, Math.round(window.innerHeight * 0.9));
            await sleep(1200);
          }
          if (!seen.size) return JSON.stringify({ url: location.href, count: 0, note: 'No feed posts recognized on this page (maybe a sign-in wall). Try browser__getPageContent.' });
          return JSON.stringify({ url: location.href, count: seen.size, items: [...seen.values()] });
        })()
      `);
    } catch (err: any) { return `Error: ${err.message}`; }
  }

  private async getFormFields(): Promise<string> {
    const wc = this.wc;
    if (!wc) return 'No page loaded.';
    try {
      return await wc.executeJavaScript(`
        (function() {
          return JSON.stringify(Array.from(document.querySelectorAll('input, textarea, select')).map(el => ({
            tag: el.tagName.toLowerCase(), type: el.type || '', name: el.name || '',
            id: el.id || '', placeholder: el.placeholder || '', value: el.value?.slice(0, 50) || '',
            selector: el.id ? '#' + el.id : (el.name ? el.tagName.toLowerCase() + '[name="' + el.name + '"]' : ''),
          })));
        })()
      `);
    } catch (err: any) { return `Error: ${err.message}`; }
  }

  private async evaluateScript(script: string): Promise<string> {
    const wc = this.wc;
    if (!wc) return 'No browser view active.';
    try {
      const result = await wc.executeJavaScript(script);
      if (result === undefined || result === null) return 'undefined';
      if (typeof result === 'object') return JSON.stringify(result, null, 2);
      return String(result);
    } catch (err: any) { return `Script error: ${err.message}`; }
  }

  private async scrollPage(args: Record<string, any>, direction: string, px: number): Promise<string> {
    const wc = this.wc;
    if (!wc) return 'No browser view active.';
    try {
      if (BrowserService.usesElement(args)) {
        return await this.onElement(args, 'Element', 'SEL', `
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          return 'Scrolled to element: ' + who;
        `);
      }
      switch (direction) {
        case 'top': await wc.executeJavaScript('window.scrollTo({ top: 0, behavior: "smooth" })'); return 'Scrolled to top';
        case 'bottom': await wc.executeJavaScript('window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" })'); return 'Scrolled to bottom';
        case 'up': await wc.executeJavaScript(`window.scrollBy({ top: -${px}, behavior: "smooth" })`); return `Scrolled up ${px}px`;
        default: await wc.executeJavaScript(`window.scrollBy({ top: ${px}, behavior: "smooth" })`); return `Scrolled down ${px}px`;
      }
    } catch (err: any) { return `Scroll error: ${err.message}`; }
  }

  private async getSelectedText(): Promise<string> {
    const wc = this.wc;
    if (!wc) return 'No browser view active.';
    try {
      const text = await wc.executeJavaScript('window.getSelection()?.toString() || ""');
      return text || 'No text selected.';
    } catch (err: any) { return `Error: ${err.message}`; }
  }

  // ── Playwright-Like Implementation ──────────────────────

  private async waitForSelector(selector: string, timeoutMs: number): Promise<string> {
    const wc = this.wc;
    if (!wc) return 'No browser view active.';
    try {
      const result = await wc.executeJavaScript(`
        new Promise((resolve) => {
          const existing = document.querySelector(${JSON.stringify(selector)});
          if (existing) { resolve('found'); return; }
          const observer = new MutationObserver(() => {
            if (document.querySelector(${JSON.stringify(selector)})) { observer.disconnect(); resolve('found'); }
          });
          observer.observe(document.body, { childList: true, subtree: true });
          setTimeout(() => { observer.disconnect(); resolve('timeout'); }, ${timeoutMs});
        })
      `);
      if (result === 'found') {
        const text = await wc.executeJavaScript(`(document.querySelector(${JSON.stringify(selector)})?.textContent || '').trim().slice(0, 100)`);
        return `Element found: ${selector} — "${text}"`;
      }
      return `Timeout: element "${selector}" did not appear within ${timeoutMs}ms`;
    } catch (err: any) { return `Error: ${err.message}`; }
  }

  private async selectOption(args: Record<string, any>, value: string): Promise<string> {
    try {
      return await this.onElement(args, 'Select element', `el.name || el.id || SEL`, `
        const value = ${JSON.stringify(value)};
        if (el.tagName !== 'SELECT') {
          return 'Not a <select>: ' + who + '. For a custom dropdown, click it, take a new snapshot, then click the option.';
        }
        let found = false;
        for (const opt of el.options) {
          if (opt.value === value || opt.textContent.trim() === value) { el.value = opt.value; found = true; break; }
        }
        if (!found) return 'Option not found: ' + value + '. Available: ' + Array.from(el.options).map(o => o.textContent.trim()).join(', ');
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return 'Selected: ' + value + ' in ' + who;
      `);
    } catch (err: any) { return `Error: ${err.message}`; }
  }

  private async checkElement(args: Record<string, any>, checked: boolean): Promise<string> {
    try {
      return await this.onElement(args, 'Element', `el.name || el.id || SEL`, `
        const want = ${checked};
        const done = (want ? 'Checked: ' : 'Unchecked: ') + who;
        if (el.type === 'checkbox' || el.type === 'radio') {
          el.checked = want;
          el.dispatchEvent(new Event('change', { bubbles: true }));
          el.dispatchEvent(new Event('input', { bubbles: true }));
          return done;
        }
        // An ARIA checkbox or switch keeps its state itself: click it when it's not as asked.
        if (/^(checkbox|radio|switch|menuitemcheckbox|menuitemradio)$/.test((el.getAttribute('role') || '').trim())) {
          const on = el.getAttribute('aria-checked') === 'true';
          if (on === want) return done + ' (it already was)';
          el.click();
          return done;
        }
        return 'Not a checkbox or radio: ' + (el.type || el.tagName);
      `);
    } catch (err: any) { return `Error: ${err.message}`; }
  }

  private async hoverElement(args: Record<string, any>): Promise<string> {
    try {
      return await this.onElement(args, 'Element', `(el.tagName || '') + ' ' + (el.textContent || '').trim().slice(0, 60)`, `
        el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        return 'Hovered: ' + who;
      `);
    } catch (err: any) { return `Error: ${err.message}`; }
  }

  private async getElementText(args: Record<string, any>): Promise<string> {
    try {
      return await this.onElement(args, 'Element', 'SEL', `return el.innerText || '(The element has no text.)';`);
    } catch (err: any) { return `Error: ${err.message}`; }
  }

  private async getElementAttribute(args: Record<string, any>, attribute: string): Promise<string> {
    try {
      return await this.onElement(args, 'Element', 'SEL', `return el.getAttribute(${JSON.stringify(attribute)}) ?? 'Attribute not found';`);
    } catch (err: any) { return `Error: ${err.message}`; }
  }

  private async getTableData(selector?: string, maxRows: number = 100): Promise<string> {
    const wc = this.wc;
    if (!wc) return 'No browser view active.';
    try {
      return await wc.executeJavaScript(`
        (function() {
          const table = document.querySelector(${JSON.stringify(selector || 'table')});
          if (!table) return JSON.stringify({ error: 'No table found' });
          const headers = Array.from(table.querySelectorAll('thead th, thead td, tr:first-child th, tr:first-child td')).map(th => th.textContent.trim());
          const rows = [];
          const bodyRows = table.querySelectorAll('tbody tr, tr');
          const startIdx = headers.length > 0 && !table.querySelector('thead') ? 1 : 0;
          for (let i = startIdx; i < Math.min(bodyRows.length, ${maxRows} + startIdx); i++) {
            const cells = Array.from(bodyRows[i].querySelectorAll('td, th')).map(td => td.textContent.trim());
            if (cells.length > 0) rows.push(cells);
          }
          return JSON.stringify({ headers, rows, totalRows: bodyRows.length - startIdx });
        })()
      `);
    } catch (err: any) { return `Error: ${err.message}`; }
  }

  private async waitForNavigation(timeoutMs: number): Promise<string> {
    const wc = this.wc;
    if (!wc) return 'No browser view active.';
    const startUrl = wc.getURL();
    try {
      await new Promise<void>((resolve) => {
        const check = setInterval(() => {
          if (wc.getURL() !== startUrl) { clearInterval(check); resolve(); }
        }, 200);
        setTimeout(() => { clearInterval(check); resolve(); }, timeoutMs);
      });
      await new Promise(r => setTimeout(r, 500));
      const newUrl = wc.getURL();
      return newUrl !== startUrl
        ? `Navigation complete: ${newUrl} — Title: "${wc.getTitle()}"`
        : `No navigation occurred within ${timeoutMs}ms. Still on: ${startUrl}`;
    } catch (err: any) { return `Error: ${err.message}`; }
  }

  private async pressKey(args: Record<string, any>, key: string, modifiers: string): Promise<string> {
    const wc = this.wc;
    if (!wc) return 'No browser view active.';
    const dispatch = `
      const mods = ${JSON.stringify(modifiers.toLowerCase().split(',').map(m => m.trim()).filter(Boolean))};
      const opts = { key: ${JSON.stringify(key)}, bubbles: true, ctrlKey: mods.includes('ctrl'), shiftKey: mods.includes('shift'), altKey: mods.includes('alt') };
      target.dispatchEvent(new KeyboardEvent('keydown', opts));
      target.dispatchEvent(new KeyboardEvent('keyup', opts));
      if (${JSON.stringify(key.toLowerCase())} === 'enter') target.dispatchEvent(new KeyboardEvent('keypress', opts));
    `;
    const mods = modifiers ? ` (${modifiers})` : '';
    try {
      if (BrowserService.usesElement(args)) {
        return await this.onElement(args, 'Element', 'SEL', `
          el.focus();
          const target = el;
          ${dispatch}
          return ${JSON.stringify(`Pressed key: ${key} on `)} + who + ${JSON.stringify(mods)};
        `);
      }
      await wc.executeJavaScript(`
        (function() {
          const target = document.activeElement || document.body;
          ${dispatch}
        })()
      `);
      return `Pressed key: ${key}${mods}`;
    } catch (err: any) { return `Error: ${err.message}`; }
  }

  // ── MCP-B (Browser-Native) Implementation ───────────────

  private async detectMcpBTools(): Promise<string> {
    const wc = this.wc;
    if (!wc) return 'No browser view active.';
    try {
      return await wc.executeJavaScript(`
        (function() {
          // Check for navigator.modelContext (MCP-B standard)
          if (typeof navigator === 'undefined' || !navigator.modelContext) {
            return JSON.stringify({ supported: false, message: 'No MCP-B support (navigator.modelContext not available)' });
          }
          const mc = navigator.modelContext;
          const tools = [];
          // mc.tools map
          if (mc.tools && typeof mc.tools === 'object') {
            for (const [name, tool] of Object.entries(mc.tools)) {
              tools.push({ name, description: tool.description || '', schema: tool.schema || tool.inputSchema || null });
            }
          }
          // mc.getTools() fallback
          if (tools.length === 0 && typeof mc.getTools === 'function') {
            try {
              const registered = mc.getTools();
              if (Array.isArray(registered)) {
                for (const tool of registered) {
                  tools.push({ name: tool.name, description: tool.description || '', schema: tool.schema || tool.inputSchema || null });
                }
              }
            } catch(e) {}
          }
          // __MCP_TOOLS__ global fallback (some polyfills)
          if (tools.length === 0 && window.__MCP_TOOLS__) {
            for (const [name, tool] of Object.entries(window.__MCP_TOOLS__)) {
              tools.push({ name, description: tool.description || '', schema: tool.schema || tool.inputSchema || null });
            }
          }
          return JSON.stringify({ supported: true, toolCount: tools.length, tools });
        })()
      `);
    } catch (err: any) { return `Error detecting MCP-B tools: ${err.message}`; }
  }

  private async callMcpBTool(toolName: string, args: Record<string, any>): Promise<string> {
    const wc = this.wc;
    if (!wc) return 'No browser view active.';
    try {
      return await wc.executeJavaScript(`
        (async function() {
          if (!navigator.modelContext) return JSON.stringify({ error: 'navigator.modelContext not available' });
          const mc = navigator.modelContext;
          try {
            // Standard: mc.callTool(name, args)
            if (typeof mc.callTool === 'function') {
              const result = await mc.callTool(${JSON.stringify(toolName)}, ${JSON.stringify(args)});
              return JSON.stringify({ success: true, result });
            }
            // Alternative: mc.tools[name].execute(args)
            if (mc.tools && mc.tools[${JSON.stringify(toolName)}]) {
              const tool = mc.tools[${JSON.stringify(toolName)}];
              if (typeof tool.execute === 'function') {
                const result = await tool.execute(${JSON.stringify(args)});
                return JSON.stringify({ success: true, result });
              }
              if (typeof tool.handler === 'function') {
                const result = await tool.handler(${JSON.stringify(args)});
                return JSON.stringify({ success: true, result });
              }
            }
            return JSON.stringify({ error: 'Tool not found or not callable: ' + ${JSON.stringify(toolName)} });
          } catch(e) {
            return JSON.stringify({ error: 'Tool execution failed: ' + e.message });
          }
        })()
      `);
    } catch (err: any) { return `Error calling MCP-B tool: ${err.message}`; }
  }
}
