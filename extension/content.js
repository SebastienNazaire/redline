// Redline content script: watches the text boxes you type in, asks the engine to check them,
// and draws underlines, suggestion cards and a counter badge on top of the page.
//
// Supports <textarea> and contenteditable editors (Gmail, Reddit, LinkedIn, Slack web, etc.).
// All UI lives in one shadow root so page styles can't break it and it can't break the page.
(() => {
  'use strict';
  if (globalThis.__redlineLoaded) return;
  globalThis.__redlineLoaded = true;

  // The website's live demo runs this same file with an in-page engine (window.__redlineApi).
  // When the real extension visits that page, it stays out of the way.
  const DEMO_API = globalThis.__redlineApi;
  if (!DEMO_API && document.documentElement.hasAttribute('data-redline-demo')) return;
  if (!DEMO_API && !(globalThis.chrome && chrome.runtime && chrome.runtime.id)) return;

  const DEFAULTS = { enabled: true, disabledSites: [], dialect: 'American', hideNative: true };
  const CHECK_DELAY = 350;
  const MAX_LINTS = 300;
  const MAX_FIELDS = 8; // boxes that keep their underlines after you click away
  const WORDISH = /[\s.,;:!?)\]}"'”’]/;

  const api = DEMO_API || {
    async send(msg) {
      let lastErr;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const res = await chrome.runtime.sendMessage(msg);
          if (!res) throw new Error('No response from Redline');
          if (!res.ok) throw new Error(res.error);
          return res.result;
        } catch (err) {
          lastErr = err;
          if (!chrome.runtime || !chrome.runtime.id) break; // extension was reloaded or removed
        }
      }
      throw lastErr;
    },
    async loadSettings() {
      return (await chrome.storage.local.get('settings')).settings || {};
    },
    onSettings(cb) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes.settings) cb(changes.settings.newValue || {});
      });
    },
    // Dictionary words or ignored suggestions changed (e.g. from the toolbar popup).
    onDataChanged(cb) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && (changes.words || changes.ignored)) cb();
      });
    },
    setSettings(patch) {
      return chrome.storage.local.get('settings').then(({ settings }) =>
        chrome.storage.local.set({ settings: { ...DEFAULTS, ...settings, ...patch } }));
    },
  };

  const contextAlive = () => DEMO_API || (chrome.runtime && chrome.runtime.id);

  const siteKey = (() => {
    try { return window.top.location.hostname || location.hostname; } catch {}
    const anc = location.ancestorOrigins;
    if (anc && anc.length) { try { return new URL(anc[anc.length - 1]).hostname; } catch {} }
    return location.hostname;
  })();

  let settings = { ...DEFAULTS };
  const isOn = () => settings.enabled && !(settings.disabledSites || []).includes(siteKey);

  // ---------------------------------------------------------------------------
  // Which elements we check
  // ---------------------------------------------------------------------------
  const SKIP_SELECTOR = [
    '[data-gramm="false"]', '[data-gramm_editor="false"]', '[data-enable-grammarly="false"]',
    '[data-redline="off"]', '.cm-editor', '.CodeMirror', '.monaco-editor', '.ace_editor', 'pre', 'code',
  ].join(',');

  function editableRoot(el) {
    if (!el || el.nodeType !== 1 || el === host) return null;
    let root = null;
    if (el.tagName === 'TEXTAREA') root = el.readOnly || el.disabled ? null : el;
    else if (el.isContentEditable) {
      root = el;
      while (root.parentElement && root.parentElement.isContentEditable) root = root.parentElement;
    }
    if (!root || root.closest(SKIP_SELECTOR)) return null;
    // Respect spellcheck="false" set by the page (but not the one we set ourselves).
    if (root.getAttribute('spellcheck') === 'false' && !root.hasAttribute('data-redline-sc')) return null;
    const r = root.getBoundingClientRect();
    if (r.width < 60 || r.height < 14) return null; // hidden helper textareas (code editors, etc.)
    return root;
  }

  // ---------------------------------------------------------------------------
  // Field adapters: get text, map text offsets to screen rectangles, and replace text.
  // ---------------------------------------------------------------------------
  const MIRROR_PROPS = [
    'direction', 'boxSizing', 'width', 'height', 'borderTopWidth', 'borderRightWidth', 'borderBottomWidth',
    'borderLeftWidth', 'borderStyle', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
    'fontStyle', 'fontVariant', 'fontWeight', 'fontStretch', 'fontSize', 'fontSizeAdjust', 'lineHeight',
    'fontFamily', 'fontFeatureSettings', 'fontKerning', 'fontVariantLigatures', 'textAlign', 'textTransform',
    'textIndent', 'letterSpacing', 'wordSpacing', 'tabSize', 'whiteSpace', 'wordBreak', 'overflowWrap',
  ];

  // <textarea>: text positions are measured on an invisible copy ("mirror") with identical styling.
  class TextareaField {
    constructor(el) {
      this.el = el;
      this.mirror = document.createElement('div');
      this.mirror.className = 'mirror';
      this.node = document.createTextNode('');
      this.mirror.append(this.node);
      layer.append(this.mirror);
      this.mirrorText = null;
    }
    getText() { return this.el.value; }
    sync() {
      const el = this.el;
      const cs = getComputedStyle(el);
      const ms = this.mirror.style;
      for (const p of MIRROR_PROPS) ms[p] = cs[p];
      const r = el.getBoundingClientRect();
      ms.left = `${r.left}px`;
      ms.top = `${r.top}px`;
      ms.width = `${r.width}px`;
      ms.height = `${r.height}px`;
      ms.boxSizing = 'border-box';
      if (cs.whiteSpace === 'normal' || cs.whiteSpace === 'nowrap') ms.whiteSpace = 'pre-wrap';
      const scrolls = cs.overflowY === 'scroll' || (cs.overflowY === 'auto' && el.scrollHeight > el.clientHeight);
      ms.overflowY = scrolls ? 'scroll' : 'hidden';
      ms.overflowX = 'hidden';
      const text = el.value;
      if (text !== this.mirrorText) {
        this.node.data = `${text}​`; // keeps a trailing newline measurable
        this.mirrorText = text;
      }
      this.mirror.scrollTop = el.scrollTop;
      this.mirror.scrollLeft = el.scrollLeft;
    }
    rectsFor(start, end) {
      const len = this.mirrorText.length;
      if (start >= len || end > len) return [];
      const range = document.createRange();
      range.setStart(this.node, start);
      range.setEnd(this.node, end);
      return [...range.getClientRects()].filter((r) => r.width > 0);
    }
    replace(start, end, text) {
      const el = this.el;
      const before = el.value;
      el.focus({ preventScroll: true });
      el.setSelectionRange(start, end);
      // execCommand keeps the browser's undo history (Ctrl+Z) and notifies frameworks like React.
      try { document.execCommand(text ? 'insertText' : 'delete', false, text); } catch {}
      if (el.value === before) {
        el.setRangeText(text, start, end, 'end');
        el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText', data: text }));
      }
    }
    destroy() { this.mirror.remove(); }
  }

  const BLOCK_TAGS = new Set([
    'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DIV', 'DL', 'DT', 'FIELDSET', 'FIGCAPTION', 'FIGURE',
    'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE',
    'SECTION', 'TABLE', 'TD', 'TH', 'TR', 'UL',
  ]);
  const COLLAPSIBLE = /[ \t\n\r\f]/; // HTML whitespace (not the non-breaking space)

  // contenteditable: the editor's DOM is flattened to plain text, remembering where each
  // character came from so underlines and fixes land on the right text node.
  class EditableField {
    constructor(el) {
      this.el = el;
      this.segments = [];
      this.text = '';
      this.dirty = true;
      this.observer = new MutationObserver(() => { this.dirty = true; });
      this.observer.observe(el, { childList: true, subtree: true, characterData: true });
    }
    build() {
      const segments = [];
      let text = '';
      const wsCache = new Map();
      const whiteSpace = (el) => {
        let v = wsCache.get(el);
        if (v === undefined) { v = getComputedStyle(el).whiteSpace; wsCache.set(el, v); }
        return v;
      };
      const newline = () => { if (text && !text.endsWith('\n')) text += '\n'; };
      const addText = (node) => {
        const data = node.data;
        if (!data) return;
        const ws = whiteSpace(node.parentElement);
        if (ws === 'pre' || ws === 'pre-wrap' || ws === 'break-spaces') {
          segments.push({ node, start: text.length, len: data.length, map: null });
          text += data;
          return;
        }
        // The browser collapses runs of spaces/newlines into one space; mirror what's on screen.
        const keepNewlines = ws === 'pre-line';
        let out = '';
        const map = [];
        for (let i = 0; i < data.length; i++) {
          let ch = data[i];
          if (keepNewlines && ch === '\n') ch = '\n';
          else if (COLLAPSIBLE.test(ch)) {
            const prev = out ? out[out.length - 1] : text[text.length - 1];
            if (prev === undefined || prev === ' ' || prev === '\n') continue;
            ch = ' ';
          }
          out += ch;
          map.push(i);
        }
        if (out) {
          segments.push({ node, start: text.length, len: out.length, map });
          text += out;
        }
      };
      const walk = (node) => {
        for (let child = node.firstChild; child; child = child.nextSibling) {
          if (child.nodeType === 3) addText(child);
          else if (child.nodeType === 1) {
            const tag = child.tagName;
            if (tag === 'BR') { text += '\n'; continue; }
            if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'TEMPLATE' || child === host) continue;
            if (child.getAttribute('contenteditable') === 'false') {
              // Mentions, chips, embeds: not editable text. Leave a space so words around them stay apart.
              if (text && !/\s$/.test(text)) text += ' ';
              continue;
            }
            const block = BLOCK_TAGS.has(tag);
            if (block) newline();
            walk(child);
            if (block) newline();
          }
        }
      };
      walk(this.el);
      this.segments = segments;
      this.text = text;
      this.dirty = false;
    }
    getText() { if (this.dirty) this.build(); return this.text; }
    sync() { if (this.dirty) this.build(); }
    // DOM pieces [{node, from, to, len}] covering linear text [start, end).
    pieces(start, end) {
      const out = [];
      for (const seg of this.segments) {
        if (seg.start + seg.len <= start) continue;
        if (seg.start >= end) break;
        const a = Math.max(0, start - seg.start);
        const b = Math.min(seg.len, end - seg.start);
        out.push({
          node: seg.node,
          from: seg.map ? seg.map[a] : a,
          to: seg.map ? seg.map[b - 1] + 1 : b,
          len: b - a,
        });
      }
      return out;
    }
    // True when [start, end) is all real text (no newlines/spaces we made up between blocks).
    covers(start, end) {
      let covered = 0;
      for (const p of this.pieces(start, end)) covered += p.len;
      return covered === end - start;
    }
    rectsFor(start, end) {
      const rects = [];
      for (const p of this.pieces(start, end)) {
        if (!p.node.isConnected || p.to > p.node.data.length) { this.dirty = true; return []; }
        const range = document.createRange();
        range.setStart(p.node, p.from);
        range.setEnd(p.node, p.to);
        for (const r of range.getClientRects()) if (r.width > 0) rects.push(r);
      }
      return rects;
    }
    domRange(start, end) {
      const ps = this.pieces(start, end);
      const range = document.createRange();
      if (ps.length) {
        range.setStart(ps[0].node, ps[0].from);
        const last = ps[ps.length - 1];
        range.setEnd(last.node, last.to);
        return range;
      }
      // Empty range (insert after a word): place the caret at the end of the text before `start`.
      for (const seg of this.segments) {
        if (start > seg.start && start <= seg.start + seg.len) {
          const i = start - seg.start;
          range.setStart(seg.node, seg.map ? seg.map[i - 1] + 1 : i);
          range.collapse(true);
          return range;
        }
      }
      return null;
    }
    replace(start, end, text) {
      this.build();
      const before = this.text;
      const range = this.domRange(start, end);
      if (!range) return;
      this.el.focus({ preventScroll: true });
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      let ok = false;
      try { ok = document.execCommand(text ? 'insertText' : 'delete', false, text); } catch {}
      this.dirty = true;
      if (!ok || this.getText() === before) {
        // The editor ignored execCommand: edit the DOM directly and tell the page.
        range.deleteContents();
        if (text) range.insertNode(document.createTextNode(text));
        this.el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText', data: text }));
        this.dirty = true;
      }
    }
    destroy() { this.observer.disconnect(); }
  }

  // ---------------------------------------------------------------------------
  // Overlay UI (shadow DOM)
  // ---------------------------------------------------------------------------
  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .layer { position: fixed; inset: 0 auto auto 0; width: 0; height: 0; pointer-events: none; }
    .mirror { position: fixed; visibility: hidden; pointer-events: none; overflow: hidden; border-color: transparent !important; margin: 0; }
    .clip { position: fixed; overflow: hidden; pointer-events: none; }
    .mark { position: absolute; pointer-events: none; border-radius: 2px; }
    .mark.correctness { --c: #e5484d; }
    .mark.style { --c: #3e7bfa; }
    .mark::after { content: ""; position: absolute; left: 0; right: 0; bottom: -1px; height: 2px; border-radius: 2px; background: var(--c); opacity: .9; }
    .mark.active { background: color-mix(in srgb, var(--c) 16%, transparent); }

    .card, .panel, .badge {
      --bg: #ffffff; --fg: #1d1d1f; --muted: #6e6e73; --line: #e5e5ea; --chip: #f2f2f7; --shadow: 0 8px 28px rgba(0,0,0,.18), 0 1px 3px rgba(0,0,0,.12);
      font: 14px/1.4 system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: var(--fg);
      pointer-events: auto; -webkit-font-smoothing: antialiased;
    }
    @media (prefers-color-scheme: dark) {
      .card, .panel, .badge { --bg: #2c2c2e; --fg: #f5f5f7; --muted: #a1a1a6; --line: #3a3a3c; --chip: #3a3a3c; --shadow: 0 8px 28px rgba(0,0,0,.5); }
    }
    .card { position: fixed; width: 320px; max-width: calc(100vw - 16px); background: var(--bg); border-radius: 12px; box-shadow: var(--shadow); padding: 12px 14px 10px; }
    .card .head, .panel .head { display: flex; align-items: center; gap: 8px; font-size: 12px; font-weight: 600; color: var(--muted); text-transform: uppercase; letter-spacing: .04em; }
    .dot { width: 8px; height: 8px; border-radius: 50%; flex: none; background: #e5484d; }
    .dot.style { background: #3e7bfa; }
    .msg { margin: 6px 0 10px; }
    code { font: 600 13px/1.3 inherit; font-family: inherit; background: var(--chip); padding: 0 4px; border-radius: 4px; }
    .suggestions { display: flex; flex-wrap: wrap; gap: 6px; }
    button { font: inherit; color: inherit; cursor: pointer; border: 0; background: none; }
    .fix { background: #e5484d; color: #fff; font-weight: 600; padding: 5px 12px; border-radius: 8px; }
    .fix.style { background: #3e7bfa; }
    .fix.alt { background: var(--chip); color: var(--fg); font-weight: 500; }
    .fix:hover { filter: brightness(1.08); }
    .fix s { opacity: .65; font-weight: 400; margin-right: 6px; }
    .actions { display: flex; gap: 14px; margin-top: 10px; padding-top: 8px; border-top: 1px solid var(--line); }
    .link { color: var(--muted); font-size: 13px; padding: 0; }
    .link:hover { color: var(--fg); text-decoration: underline; }

    .badge { position: fixed; width: 26px; height: 26px; border-radius: 50%; display: grid; place-items: center;
      font-size: 12px; font-weight: 700; color: #fff; background: #e5484d; box-shadow: 0 1px 4px rgba(0,0,0,.25); transition: transform .12s; }
    .badge:hover { transform: scale(1.08); }
    .badge.style { background: #3e7bfa; }
    .badge.ok { background: #30a46c; }
    .badge.busy { background: #8e8e93; }
    .badge.busy::before { content: ""; width: 10px; height: 10px; border-radius: 50%; border: 2px solid #fff; border-right-color: transparent; animation: spin .8s linear infinite; }
    .badge.error { background: #8e8e93; }
    @keyframes spin { to { transform: rotate(360deg); } }

    .panel { position: fixed; width: 340px; max-width: calc(100vw - 16px); max-height: min(420px, calc(100vh - 24px)); display: flex; flex-direction: column;
      background: var(--bg); border-radius: 12px; box-shadow: var(--shadow); overflow: hidden; }
    .panel .head { padding: 12px 14px 8px; }
    .panel .list { overflow: auto; padding: 0 6px 6px; }
    .item { display: block; width: 100%; text-align: left; padding: 8px; border-radius: 8px; }
    .item:hover { background: var(--chip); }
    .item .row { display: flex; align-items: center; gap: 8px; font-weight: 600; }
    .item .row s { font-weight: 400; color: var(--muted); }
    .item .sub { color: var(--muted); font-size: 13px; margin: 2px 0 0 16px; }
    .panel .foot { border-top: 1px solid var(--line); padding: 8px 14px; display: flex; justify-content: space-between; }
    .empty { padding: 4px 14px 14px; color: var(--muted); }
  `;

  const host = document.createElement('redline-overlay');
  host.style.cssText = 'all:initial;position:fixed;top:0;left:0;width:0;height:0;z-index:2147483647;';
  const shadow = host.attachShadow({ mode: 'open' });
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS);
    shadow.adoptedStyleSheets = [sheet];
  } catch {
    const style = document.createElement('style');
    style.textContent = CSS;
    shadow.append(style);
  }
  const layer = document.createElement('div');
  layer.className = 'layer';
  shadow.append(layer);

  const ensureHost = () => { if (!host.isConnected) document.documentElement.append(host); };

  const h = (tag, cls, text) => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  };
  // Harper messages use `backticks` for words; render them as <code> without innerHTML.
  const richText = (el, text) => {
    String(text).split('`').forEach((part, i) => el.append(i % 2 ? h('code', null, part) : document.createTextNode(part)));
    return el;
  };
  // Clicking our UI must not steal focus (or the selection) from the text box.
  const keepFocus = (el) => { el.addEventListener('mousedown', (e) => e.preventDefault()); return el; };

  // ---------------------------------------------------------------------------
  // Tracked text boxes
  // ---------------------------------------------------------------------------
  /** @type {Map<Element, Tracked>} */
  const fields = new Map();
  let active = null; // the Tracked box that has focus (or had it last)
  let card = null;   // { el, lint, t }
  let panel = null;
  let hoverTimer = 0;
  let hideTimer = 0;
  let lintIds = 0;
  const lintKey = (l) => `${l.start}:${l.end}:${l.kind}:${l.problem}`;
  const sameLint = (a, b) => a.id === b.id;

  const badge = keepFocus(h('button', 'badge'));
  badge.title = 'Redline';
  badge.addEventListener('click', () => (panel ? closePanel() : openPanel()));

  class Tracked {
    constructor(el) {
      this.el = el;
      this.adapter = el.tagName === 'TEXTAREA' ? new TextareaField(el) : new EditableField(el);
      this.lints = [];         // offsets valid for `lintsText`
      this.lintsText = '';
      this.checkedText = null; // text of the last finished check
      this.status = 'idle';    // idle | busy | ready | error
      this.error = '';
      this.seq = 0;
      this.timer = 0;
      this.used = Date.now();
      this.clip = h('div', 'clip');
      this.marks = [];
      layer.prepend(this.clip);
      if (settings.hideNative && el.getAttribute('spellcheck') !== 'false') {
        el.setAttribute('data-redline-sc', el.getAttribute('spellcheck') ?? '');
        el.setAttribute('spellcheck', 'false');
      }
      this.onInput = () => this.textChanged();
      this.onScroll = () => scheduleRender();
      el.addEventListener('input', this.onInput);
      el.addEventListener('scroll', this.onScroll, { passive: true });
      this.resizeObs = new ResizeObserver(scheduleRender);
      this.resizeObs.observe(el);
    }

    destroy() {
      const el = this.el;
      clearTimeout(this.timer);
      el.removeEventListener('input', this.onInput);
      el.removeEventListener('scroll', this.onScroll);
      this.resizeObs.disconnect();
      if (el.hasAttribute('data-redline-sc')) {
        const orig = el.getAttribute('data-redline-sc');
        if (orig) el.setAttribute('spellcheck', orig); else el.removeAttribute('spellcheck');
        el.removeAttribute('data-redline-sc');
      }
      this.adapter.destroy();
      this.clip.remove();
      if (card && card.t === this) closeCard();
      if (active === this) { active = null; closePanel(); }
    }

    scheduleCheck(delay = CHECK_DELAY) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.check(), delay);
    }

    async check() {
      if (!isOn() || !fields.has(this.el)) return;
      if (!contextAlive()) { teardown(); return; }
      const text = this.adapter.getText();
      if (text === this.checkedText) return;
      const my = ++this.seq;
      const slow = setTimeout(() => { if (my === this.seq) { this.status = 'busy'; scheduleRender(); } }, 250);
      try {
        const result = await api.send({ type: 'rl:lint', text });
        if (my !== this.seq || !fields.has(this.el)) return;
        if (this.adapter.getText() !== text) { this.scheduleCheck(); return; } // typed while checking
        // Keep ids stable for lints that survived the edit, so an open card stays open.
        const prev = new Map(this.lints.map((l) => [lintKey(l), l.id]));
        const editable = this.adapter instanceof EditableField;
        this.lints = result
          .filter((l) => l.end > l.start || l.suggestions.length)
          .filter((l) => !editable || this.adapter.covers(l.start, l.end))
          .slice(0, MAX_LINTS)
          .map((l) => ({ ...l, id: prev.get(lintKey(l)) ?? ++lintIds }));
        this.lintsText = text;
        this.checkedText = text;
        this.status = 'ready';
      } catch (err) {
        if (my !== this.seq) return;
        this.status = 'error';
        this.error = `Redline couldn't check this text: ${(err && err.message) || err}`;
        if (!contextAlive()) { teardown(); return; }
      } finally {
        clearTimeout(slow);
      }
      if (card && card.t === this && !this.lints.some((l) => sameLint(l, card.lint))) closeCard();
      if (panel && active === this) openPanel();
      scheduleRender();
    }

    // Move existing underlines along with an edit so they don't drift while the re-check runs.
    textChanged() {
      const text = this.adapter.getText();
      if (text === this.lintsText) return;
      this.lints = shiftLints(this.lintsText, text, this.lints);
      this.lintsText = text;
      if (card && card.t === this && !this.lints.some((l) => sameLint(l, card.lint))) closeCard();
      scheduleRender();
      this.scheduleCheck();
    }
  }

  function shiftLints(oldT, newT, list) {
    if (oldT === newT) return list;
    const max = Math.min(oldT.length, newT.length);
    let p = 0;
    while (p < max && oldT.charCodeAt(p) === newT.charCodeAt(p)) p++;
    let s = 0;
    while (s < max - p && oldT.charCodeAt(oldT.length - 1 - s) === newT.charCodeAt(newT.length - 1 - s)) s++;
    const oldEnd = oldT.length - s;
    const newEnd = newT.length - s;
    const delta = newT.length - oldT.length;
    const afterOk = newEnd > p && WORDISH.test(newT.charAt(newEnd - 1));
    const beforeOk = WORDISH.test(newT.charAt(p));
    const out = [];
    for (const l of list) {
      if (l.end < p || (l.end === p && beforeOk)) out.push(l);
      else if (l.start > oldEnd || (l.start === oldEnd && afterOk)) out.push({ ...l, start: l.start + delta, end: l.end + delta });
    }
    return out;
  }

  function track(el) {
    if (!isOn()) return null;
    ensureHost();
    let t = fields.get(el);
    if (!t) {
      if (fields.size >= MAX_FIELDS) {
        const oldest = [...fields.values()].filter((x) => x !== active).sort((a, b) => a.used - b.used)[0];
        if (oldest) untrack(oldest);
      }
      t = new Tracked(el);
      fields.set(el, t);
      api.send({ type: 'rl:warm' }).catch(() => {});
      t.scheduleCheck(0);
    }
    t.used = Date.now();
    if (active !== t) { closePanel(); active = t; }
    if (!badge.isConnected) layer.append(badge);
    scheduleRender();
    return t;
  }

  function untrack(t) {
    fields.delete(t.el);
    t.destroy();
    scheduleRender();
  }

  function untrackAll() { for (const t of [...fields.values()]) untrack(t); }

  // Safety net for edits that don't fire `input` (scripts, some editors) and for removed boxes.
  setInterval(() => {
    for (const t of [...fields.values()]) {
      if (!t.el.isConnected) untrack(t);
      else t.textChanged();
    }
    if (fields.size) scheduleRender();
  }, 1000);

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------
  let rafPending = false;
  function scheduleRender() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => { rafPending = false; render(); });
  }

  // The part of `el` that's actually visible: its padding box, cut by scrolling ancestors and the window.
  function visibleBox(el) {
    const r = el.getBoundingClientRect();
    if (!r.width || !r.height) return null;
    let box = { left: r.left + el.clientLeft, top: r.top + el.clientTop, right: 0, bottom: 0 };
    box.right = box.left + (el.clientWidth || r.width);
    box.bottom = box.top + (el.clientHeight || r.height);
    for (let a = el.parentElement; a && a !== document.documentElement; a = a.parentElement) {
      const cs = getComputedStyle(a);
      if (cs.overflowX === 'visible' && cs.overflowY === 'visible') continue;
      const ar = a.getBoundingClientRect();
      const left = ar.left + a.clientLeft;
      const top = ar.top + a.clientTop;
      box = {
        left: Math.max(box.left, left), top: Math.max(box.top, top),
        right: Math.min(box.right, left + a.clientWidth), bottom: Math.min(box.bottom, top + a.clientHeight),
      };
    }
    box = {
      left: Math.max(box.left, 0), top: Math.max(box.top, 0),
      right: Math.min(box.right, innerWidth), bottom: Math.min(box.bottom, innerHeight),
    };
    return box.right - box.left > 1 && box.bottom - box.top > 1 ? box : null;
  }

  function renderField(t) {
    const box = isOn() && t.el.isConnected ? visibleBox(t.el) : null;
    t.box = box;
    if (!box) { t.clip.style.display = 'none'; return; }
    t.adapter.sync();
    Object.assign(t.clip.style, {
      display: '', left: `${box.left}px`, top: `${box.top}px`, width: `${box.right - box.left}px`, height: `${box.bottom - box.top}px`,
    });
    const text = t.adapter.getText();
    let i = 0;
    for (const l of t.lints) {
      const valid = l.start === l.end || text.slice(l.start, l.end) === l.problem;
      l.rects = valid ? t.adapter.rectsFor(l.start, l.end) : [];
      for (const r of l.rects) {
        let m = t.marks[i];
        if (!m) { m = h('div', 'mark'); t.clip.append(m); t.marks.push(m); }
        m.className = `mark ${l.group}${card && sameLint(card.lint, l) ? ' active' : ''}`;
        Object.assign(m.style, {
          display: '', left: `${r.left - box.left}px`, top: `${r.top - box.top}px`, width: `${r.width}px`, height: `${r.height}px`,
        });
        i++;
      }
    }
    for (; i < t.marks.length; i++) t.marks[i].style.display = 'none';
  }

  function render() {
    for (const t of [...fields.values()]) {
      if (!t.el.isConnected) { untrack(t); continue; }
      renderField(t);
    }
    renderBadge();
    if (card) positionCard();
    if (panel) positionPanel();
  }

  function renderBadge() {
    const t = active;
    const focused = t && (document.activeElement === t.el || t.el.contains(document.activeElement));
    if (!t || !t.box || (!focused && !panel)) { badge.style.display = 'none'; return; }
    const box = t.box;
    const r = t.el.getBoundingClientRect();
    const size = 26;
    const tall = r.height >= 56;
    let left = Math.min(r.right, box.right) - size - 6;
    let top = tall ? Math.min(r.bottom, box.bottom) - size - 6 : r.top + (r.height - size) / 2;
    left = Math.max(4, Math.min(left, innerWidth - size - 4));
    top = Math.max(4, Math.min(top, innerHeight - size - 4));
    Object.assign(badge.style, { display: '', left: `${left}px`, top: `${top}px` });
    const count = t.lints.length;
    const busy = t.status === 'busy' && !count;
    const anyRed = t.lints.some((l) => l.group === 'correctness');
    badge.className = `badge ${busy ? 'busy' : t.status === 'error' ? 'error' : count ? (anyRed ? '' : 'style') : 'ok'}`;
    badge.textContent = busy ? '' : t.status === 'error' ? '!' : count ? (count > 99 ? '99+' : String(count)) : '✓';
    badge.title = t.status === 'error' ? t.error
      : count ? `Redline: ${count} suggestion${count === 1 ? '' : 's'}. Click to see them all.` : 'Redline: looking good';
  }

  // ---------------------------------------------------------------------------
  // Suggestion card
  // ---------------------------------------------------------------------------
  const isSpelling = (lint) => lint.kind === 'Spelling' || lint.spelling;

  function suggestionLabel(lint, s) {
    if (s.kind === 1 || (s.kind === 0 && !s.text)) return `Remove “${lint.problem}”`;
    if (s.kind === 2) return `Add “${s.text}”`;
    return s.text;
  }

  function openCard(t, lint) {
    clearTimeout(hideTimer);
    if (card && sameLint(card.lint, lint)) return;
    closeCard();
    closePanel();
    const el = keepFocus(h('div', 'card'));
    el.setAttribute('role', 'dialog');
    const head = h('div', 'head');
    head.append(h('span', `dot ${lint.group}`), h('span', null, lint.label));
    el.append(head, richText(h('div', 'msg'), lint.message));
    if (lint.suggestions.length) {
      const wrap = h('div', 'suggestions');
      lint.suggestions.slice(0, 3).forEach((s, i) => {
        const b = h('button', `fix ${lint.group}${i ? ' alt' : ''}`);
        if (i === 0 && s.kind === 0 && s.text && lint.problem.length <= 30) b.append(h('s', null, lint.problem));
        b.append(document.createTextNode(suggestionLabel(lint, s)));
        b.addEventListener('click', () => applySuggestion(t, lint, s));
        wrap.append(b);
      });
      el.append(wrap);
    }
    const actions = h('div', 'actions');
    const ignore = h('button', 'link', 'Ignore');
    ignore.addEventListener('click', () => ignoreLint(t, lint));
    actions.append(ignore);
    if (isSpelling(lint) && /^[\p{L}\p{M}'’-]+$/u.test(lint.problem)) {
      const add = h('button', 'link', 'Add to dictionary');
      add.addEventListener('click', () => addWord(lint));
      actions.append(add);
    }
    el.append(actions);
    el.addEventListener('mouseenter', () => clearTimeout(hideTimer));
    el.addEventListener('mouseleave', () => scheduleHide());
    layer.append(el);
    card = { el, lint, t };
    render();
  }

  function positionCard() {
    const lint = card.t.lints.find((l) => sameLint(l, card.lint));
    const rect = lint && lint.rects && lint.rects[0];
    if (!rect || !fields.has(card.t.el)) { closeCard(); return; }
    const el = card.el;
    const w = el.offsetWidth;
    const hgt = el.offsetHeight;
    const left = Math.max(8, Math.min(rect.left, innerWidth - w - 8));
    let top = rect.bottom + 6;
    if (top + hgt > innerHeight - 8) top = Math.max(8, rect.top - hgt - 6);
    el.style.left = `${left}px`;
    el.style.top = `${top}px`;
  }

  function closeCard() {
    clearTimeout(hoverTimer);
    clearTimeout(hideTimer);
    if (!card) return;
    card.el.remove();
    card = null;
    scheduleRender();
  }

  function scheduleHide(delay = 300) {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(closeCard, delay);
  }

  function applySuggestion(t, lint, s) {
    const text = t.adapter.getText();
    closeCard();
    if (text.slice(lint.start, lint.end) !== lint.problem) { t.checkedText = null; t.scheduleCheck(0); return; }
    let start = lint.start;
    let end = lint.end;
    let insert = s.text;
    if (s.kind === 2) start = end = lint.end;
    if (s.kind === 1) insert = '';
    t.lints = t.lints.filter((l) => !sameLint(l, lint));
    t.adapter.replace(start, end, insert);
    t.textChanged();
    t.scheduleCheck(60);
  }

  async function ignoreLint(t, lint) {
    const text = t.lintsText;
    t.lints = t.lints.filter((l) => !sameLint(l, lint));
    closeCard();
    if (panel) openPanel();
    scheduleRender();
    try { await api.send({ type: 'rl:ignore', text, start: lint.start, end: lint.end, kind: lint.kind }); } catch {}
  }

  async function addWord(lint) {
    const word = lint.problem;
    for (const t of fields.values()) t.lints = t.lints.filter((l) => !(isSpelling(l) && l.problem === word));
    closeCard();
    scheduleRender();
    try { await api.send({ type: 'rl:addWord', word }); } catch {}
    for (const t of fields.values()) { t.checkedText = null; t.scheduleCheck(0); }
  }

  // ---------------------------------------------------------------------------
  // Badge panel: every suggestion in the active box
  // ---------------------------------------------------------------------------
  function openPanel() {
    const t = active;
    if (!t) return;
    const wasOpen = !!panel;
    panel?.remove();
    if (!wasOpen) closeCard();
    const el = keepFocus(h('div', 'panel'));
    const n = t.lints.length;
    el.append(h('div', 'head', n ? `${n} suggestion${n === 1 ? '' : 's'}` : 'No suggestions'));
    if (n) {
      const list = h('div', 'list');
      for (const lint of t.lints) {
        const item = h('button', 'item');
        const row = h('div', 'row');
        row.append(h('span', `dot ${lint.group}`));
        const top = lint.suggestions[0];
        if (top) {
          if (top.kind === 0 && top.text) row.append(h('s', null, lint.problem));
          row.append(h('span', null, suggestionLabel(lint, top)));
        } else row.append(h('span', null, lint.problem || lint.label));
        item.append(row, richText(h('div', 'sub'), lint.message));
        item.title = top ? 'Click to apply' : 'Click to dismiss';
        item.addEventListener('click', () => {
          if (top) { applySuggestion(t, lint, top); if (panel) openPanel(); } else ignoreLint(t, lint);
        });
        list.append(item);
      }
      el.append(list);
    } else {
      el.append(h('div', 'empty', t.status === 'error' ? t.error : 'Nothing to fix here.'));
    }
    const foot = h('div', 'foot');
    if (!DEMO_API) {
      const off = h('button', 'link', `Turn off on ${siteKey || 'this page'}`);
      off.addEventListener('click', () => {
        api.setSettings({ disabledSites: [...new Set([...(settings.disabledSites || []), siteKey])] });
      });
      foot.append(off);
    }
    const close = h('button', 'link', 'Close');
    close.addEventListener('click', closePanel);
    foot.append(close);
    el.append(foot);
    layer.append(el);
    panel = el;
    positionPanel();
  }

  function positionPanel() {
    const b = badge.getBoundingClientRect();
    if (!b.width) { closePanel(); return; }
    const w = panel.offsetWidth;
    const hgt = panel.offsetHeight;
    const left = Math.max(8, Math.min(b.right - w, innerWidth - w - 8));
    let top = b.top - hgt - 8;
    if (top < 8) top = Math.min(b.bottom + 8, innerHeight - hgt - 8);
    panel.style.left = `${left}px`;
    panel.style.top = `${Math.max(8, top)}px`;
  }

  function closePanel() {
    if (!panel) return;
    panel.remove();
    panel = null;
    scheduleRender();
  }

  // ---------------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------------
  function lintAt(x, y) {
    for (const t of fields.values()) {
      const b = t.box;
      if (!b || x < b.left || x > b.right || y < b.top || y > b.bottom) continue;
      for (const l of t.lints) {
        for (const r of l.rects || []) {
          if (x >= r.left - 1 && x <= r.right + 1 && y >= r.top - 2 && y <= r.bottom + 3) return { t, lint: l };
        }
      }
    }
    return null;
  }

  function onFocusIn(e) {
    if (!isOn()) return;
    const target = e.composedPath ? e.composedPath()[0] : e.target;
    if (target === host) return;
    const root = editableRoot(target);
    if (root) track(root);
    else closePanel();
    scheduleRender();
  }

  function onMouseMove(e) {
    if (!fields.size) return;
    if (card && e.composedPath().includes(card.el)) return;
    const hit = lintAt(e.clientX, e.clientY);
    if (hit) {
      clearTimeout(hideTimer);
      if (card && sameLint(card.lint, hit.lint)) return;
      clearTimeout(hoverTimer);
      hoverTimer = setTimeout(() => openCard(hit.t, hit.lint), card ? 80 : 220);
    } else {
      clearTimeout(hoverTimer);
      if (card) scheduleHide();
    }
  }

  function onMouseDown(e) {
    if (e.composedPath().includes(host)) return;
    if (panel) closePanel();
    const hit = lintAt(e.clientX, e.clientY);
    if (hit) setTimeout(() => openCard(hit.t, hit.lint), 0);
    else closeCard();
  }

  function onKeyDown(e) {
    if (e.key === 'Escape' && (card || panel)) { closeCard(); closePanel(); }
    else if (card && card.t.el.contains(e.target)) closeCard();
  }

  function teardown() {
    untrackAll();
    document.removeEventListener('focusin', onFocusIn, true);
    document.removeEventListener('mousemove', onMouseMove, true);
    document.removeEventListener('mousedown', onMouseDown, true);
    document.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('scroll', scheduleRender, true);
    window.removeEventListener('resize', scheduleRender);
    host.remove();
  }

  function recheckAll(delay = 0) {
    for (const t of fields.values()) { t.checkedText = null; t.scheduleCheck(delay); }
  }

  function applySettings(next) {
    const prev = settings;
    settings = { ...DEFAULTS, ...next };
    if (!isOn() || settings.hideNative !== prev.hideNative) untrackAll();
    if (!isOn()) return;
    if (settings.dialect !== prev.dialect) recheckAll(200); // give the engine a moment to switch
    const el = document.activeElement;
    const root = el && editableRoot(el.shadowRoot?.activeElement || el);
    if (root) track(root);
  }

  document.addEventListener('focusin', onFocusIn, true);
  document.addEventListener('mousemove', onMouseMove, { capture: true, passive: true });
  document.addEventListener('mousedown', onMouseDown, true);
  document.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('scroll', scheduleRender, { capture: true, passive: true });
  window.addEventListener('resize', scheduleRender, { passive: true });

  api.onSettings(applySettings);
  api.onDataChanged?.(() => recheckAll(50));
  api.loadSettings().then(applySettings, () => applySettings({}));
})();
