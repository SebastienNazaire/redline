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
  Typo: 'Spelling',
  WordChoice: 'Word choice',
  WordOrder: 'Word order',
  Nonstandard: 'Nonstandard usage',
};

const OPTS = { language: 'plaintext' };
const SINGLE_WORD = /^[\p{L}\p{M}'’]+$/u;

// Short words that make sense on their own. Used to tell a real split ("alot" → "a lot",
// "noone" → "no one") from a nonsense one ("suprising" → "sup rising", "mispelled" → "mi spelled").
const COMMON_SHORT = new Set(`a i an am as at be by do go he hi if in is it me my no of oh ok on or so to up us we
  ago all and any are ask bad big bit but buy can day did die dog due eat end far few for fun get god got guy had has
  her hey him his hit hot how its job let lie lot low man may men new nor not now odd off old one our out own pay per
  put ran red run sad saw say see set she sit six son sun ten the tie too top try two use war was way who why win
  yes yet you`.split(/\s+/));

function editDistance(a, b) {
  a = a.toLowerCase();
  b = b.toLowerCase();
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

const isOddSplit = (s) => {
  const parts = s.text.trim().split(/\s+/);
  return parts.length > 1 && parts.some((p) => p.length <= 3 && !COMMON_SHORT.has(p.toLowerCase()));
};

// How far a suggestion is from what was typed. Lower is more likely what the writer meant.
function fixCost(problem, s) {
  if (!s || s.kind !== 0 || !s.text) return Infinity;
  return editDistance(problem, s.text) + (isOddSplit(s) ? 0.5 : 0);
}

function serialize(lint) {
  const span = lint.span();
  const kind = lint.lint_kind();
  const out = {
    start: span.start,
    end: span.end,
    kind,
    label: LABELS[kind] || lint.lint_kind_pretty(),
    group: STYLE_KINDS.has(kind) ? 'style' : 'correctness',
    message: lint.message(),
    problem: lint.get_problem_text(),
    suggestions: lint.suggestions().slice(0, 4).map((s) => ({ kind: s.kind(), text: s.get_replacement_text() })),
  };
  span.free();
  return out;
}

// Harper keeps one lint per word. When another rule beat the spell checker to an unknown word,
// weigh both: the spell checker's fix leads if it's the smaller change ("untill" → "until",
// not "distill"), the other rule's fix leads otherwise ("alot" → "a lot"). Both stay on the card.
function mergeSpelling(kept, spell) {
  const keptCost = fixCost(kept.problem, kept.suggestions[0]);
  const spellCost = fixCost(kept.problem, spell.suggestions[0]);
  const [lead, rest] = spellCost < keptCost ? [spell, kept] : [kept, spell];
  const seen = new Set(lead.suggestions.map((s) => `${s.kind}:${s.text}`));
  const all = [...lead.suggestions, ...rest.suggestions.filter((s) => !seen.has(`${s.kind}:${s.text}`))];
  const sensible = all.filter((s) => !isOddSplit(s));
  return {
    ...lead,
    spelling: true, // the word isn't in the dictionary, so "Add to dictionary" makes sense
    suggestions: (sensible.length ? sensible : all).slice(0, 4),
  };
}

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
    const out = (await l.lint(source, OPTS)).map((x) => { const s = serialize(x); x.free(); return s; });

    // Second opinion from the spell checker, only for single words another rule claimed (rare, so cheap).
    const contested = out.filter((x) => x.kind !== 'Spelling' && SINGLE_WORD.test(x.problem));
    if (!contested.length) return out;
    const spelling = new Map();
    for (const x of await l.lint(source, { ...OPTS, dedup: false })) {
      if (x.lint_kind() === 'Spelling') {
        const s = serialize(x);
        spelling.set(`${s.start}:${s.end}`, s);
      }
      x.free();
    }
    return out.map((x) => {
      const spell = contested.includes(x) && spelling.get(`${x.start}:${x.end}`);
      return spell ? mergeSpelling(x, spell) : x;
    });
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
    // Every rule that flagged this exact span is ignored, since a card can merge several of them.
    'rl:ignore': async ({ text, start, end }) => {
      const l = await linter();
      const source = String(text ?? '').slice(0, MAX_CHARS);
      const lints = await l.lint(source, { ...OPTS, dedup: false });
      const matches = lints.filter((x) => {
        const s = x.span();
        return s.start === start && s.end === end;
      });
      if (!matches.length) return false;
      await l.ignoreLints(source, matches);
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
