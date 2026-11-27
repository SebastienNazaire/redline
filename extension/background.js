// Background service worker: owns the one Harper instance and answers check requests
// from the content scripts running in each tab.
import { createEngine } from './engine.js';

const store = {
  get: async (key) => (await chrome.storage.local.get(key))[key],
  set: (key, value) => chrome.storage.local.set({ [key]: value }),
};

const engine = createEngine({
  wasmUrl: chrome.runtime.getURL('vendor/harper/harper_wasm_slim_bg.wasm'),
  store,
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('rl:')) return false;
  engine.handle(msg).then(
    (result) => sendResponse({ ok: true, result }),
    (err) => sendResponse({ ok: false, error: String((err && err.message) || err) }),
  );
  return true; // keep the channel open for the async reply
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.settings) return;
  const before = changes.settings.oldValue?.dialect;
  const after = changes.settings.newValue?.dialect;
  if (after && after !== before) engine.handle({ type: 'rl:setDialect', dialect: after }).catch(() => {});
});
