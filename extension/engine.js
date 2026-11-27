// Redline's checking engine: a thin wrapper around Harper (https://writewithharper.com),
// an open-source grammar checker compiled to WebAssembly. Everything runs locally.
//
// Shared by the extension's background worker and the website's live demo, so it must not
// touch `chrome.*` directly; callers pass in a key/value `store` instead.
import { LocalLinter, createBinaryModuleFromUrl, Dialect } from './vendor/harper/index.js';

export const MAX_CHARS = 60000;
export const DIALECTS = ['American', 'British', 'Canadian', 'Australian', 'Indian'];

// Harper's lint kinds, split into the two colors the overlay draws.
// Red = something is wrong (spelling, grammar). Blue = it could read better (style, clarity).
const STYLE_KINDS = new Set([
  'Enhancement', 'Formatting', 'Readability', 'Redundancy', 'Regionalism', 'Style',
]);
const LABELS = {
  BoundaryError: 'Word spacing',
  Miscellaneous: 'Grammar',
  WordChoice: 'Word choice',
  WordOrder: 'Word order',
  Nonstandard: 'Nonstandard usage',
};

/**
 * @param {{ wasmUrl: string, store: { get(key: string): Promise<any>, set(key: string, value: any): Promise<void> } }} opts
 */
export function createEngine({ wasmUrl, store }) {
  let linterPromise = null;

  async function build() {
    const dialectName = (await store.get('settings'))?.dialect;
    const linter = new LocalLinter({
      binary: createBinaryModuleFromUrl(wasmUrl, 'slim'),
      dialect: Dialect[dialectName] ?? Dialect.American,
    });
    await linter.setup();
    const words = (await store.get('words')) || [];
    if (words.length) await linter.importWords(words);
    const ignored = await store.get('ignored');
    if (ignored) await linter.importIgnoredLints(ignored);
    return linter;
  }

  function linter() {
    if (!linterPromise) {
      linterPromise = build().catch((err) => {
        linterPromise = null; // let the next request try again
        throw err;
      });
    }
    return linterPromise;
  }

  async function lint(text) {
    const l = await linter();
    const source = String(text ?? '').slice(0, MAX_CHARS);
    if (!source.trim()) return [];
    const lints = await l.lint(source, { language: 'plaintext' });
    const out = [];
    for (const lint of lints) {
      const span = lint.span();
      const kind = lint.lint_kind();
      out.push({
        start: span.start,
        end: span.end,
        kind,
        label: LABELS[kind] || lint.lint_kind_pretty(),
        group: STYLE_KINDS.has(kind) ? 'style' : 'correctness',
        message: lint.message(),
        problem: lint.get_problem_text(),
        suggestions: lint.suggestions().slice(0, 4).map((s) => ({ kind: s.kind(), text: s.get_replacement_text() })),
      });
      span.free();
      lint.free();
    }
    return out;
  }

  async function saveWords(words) {
    const sorted = [...new Set(words)].sort((a, b) => a.localeCompare(b));
    await store.set('words', sorted);
    return sorted;
  }

  const handlers = {
    // Load and compile Harper ahead of time so the first real check is instant.
    'rl:warm': async () => { await linter(); return true; },
    'rl:lint': ({ text }) => lint(text),
    'rl:addWord': async ({ word }) => {
      const w = String(word || '').trim();
      if (!w) return store.get('words');
      await (await linter()).importWords([w]);
      return saveWords([...((await store.get('words')) || []), w]);
    },
    'rl:removeWord': async ({ word }) => {
      const words = await saveWords(((await store.get('words')) || []).filter((w) => w !== word));
      const l = await linter();
      await l.clearWords();
      if (words.length) await l.importWords(words);
      return words;
    },
    'rl:getWords': async () => (await store.get('words')) || [],
    // Ignoring is remembered by Harper as a hash of the lint plus its surrounding words, so the same
    // suggestion in the same sentence stays hidden. Hashing is slow, so it only happens on request.
    'rl:ignore': async ({ text, start, end, kind }) => {
      const l = await linter();
      const source = String(text ?? '').slice(0, MAX_CHARS);
      const lints = await l.lint(source, { language: 'plaintext' });
      const match = lints.find((x) => {
        const s = x.span();
        return s.start === start && s.end === end && x.lint_kind() === kind;
      });
      if (!match) return false;
      await l.ignoreLint(source, match);
      await store.set('ignored', await l.exportIgnoredLints());
      return true;
    },
    'rl:clearIgnored': async () => {
      await (await linter()).clearIgnoredLints();
      await store.set('ignored', null);
      return true;
    },
    'rl:setDialect': async ({ dialect }) => {
      if (Dialect[dialect] === undefined) throw new Error(`Unknown dialect: ${dialect}`);
      await (await linter()).setDialect(Dialect[dialect]);
      return true;
    },
  };

  return {
    handle(msg) {
      const fn = msg && handlers[msg.type];
      if (!fn) return Promise.reject(new Error(`Unknown message: ${msg && msg.type}`));
      return fn(msg);
    },
  };
}
