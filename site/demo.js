// Runs Redline's real content script on this page, wired to an in-page copy of the engine
// instead of the extension's background worker. Same underlines, cards and badge as the extension.
//
// index.html loads this file as demo.js?v=<version>. The same ?v= is passed on to the engine and
// content script, so after a release browsers fetch the new code instead of reusing cached copies.
const version = new URL(import.meta.url).search;
const { createEngine } = await import(`../extension/engine.js${version}`);

const store = {
  async get(key) {
    try { return JSON.parse(localStorage.getItem(`redline-demo:${key}`)); } catch { return null; }
  },
  async set(key, value) {
    try { localStorage.setItem(`redline-demo:${key}`, JSON.stringify(value)); } catch {}
  },
};

const engine = createEngine({
  wasmUrl: new URL('../extension/vendor/harper/harper_wasm_slim_bg.wasm', import.meta.url).href,
  store,
});

const status = document.getElementById('demo-status');
const setStatus = (text) => { if (status) status.textContent = text; };

window.__redlineApi = {
  send: (msg) => engine.handle(msg),
  loadSettings: async () => ({ enabled: true, hideNative: true }),
  onSettings: () => {},
};

setStatus('Loading the checker (about 20 MB, first visit only)…');
engine.handle({ type: 'rl:warm' }).then(
  () => {
    setStatus('Ready. Hover an underline to see the fix, or type your own text.');
    // Underlines show for the box you're in, so step into the first box once it's on screen.
    const box = document.querySelector('[data-autofocus]');
    if (!box) return;
    const io = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      io.disconnect();
      if (!document.activeElement || document.activeElement === document.body) box.focus({ preventScroll: true });
    }, { threshold: 0.6 });
    io.observe(box);
  },
  (err) => setStatus(`The checker couldn't load in this browser: ${err.message || err}`),
);

const script = document.createElement('script');
script.src = new URL(`../extension/content.js${version}`, import.meta.url).href;
document.head.append(script);
