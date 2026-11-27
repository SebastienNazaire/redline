const DEFAULTS = { enabled: true, disabledSites: [], dialect: 'American', hideNative: true };
const $ = (id) => document.getElementById(id);

async function getSettings() {
  return { ...DEFAULTS, ...(await chrome.storage.local.get('settings')).settings };
}
async function patchSettings(patch) {
  await chrome.storage.local.set({ settings: { ...(await getSettings()), ...patch } });
}
async function send(msg) {
  const res = await chrome.runtime.sendMessage(msg);
  if (!res || !res.ok) throw new Error(res ? res.error : 'No response');
  return res.result;
}

async function currentSite() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const url = new URL(tab.url);
    return /^https?:$/.test(url.protocol) ? url.hostname : null;
  } catch { return null; }
}

function renderWords(words) {
  const list = $('words');
  list.replaceChildren();
  $('wordCount').textContent = words.length;
  if (!words.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'Words you add from a suggestion card show up here.';
    list.append(li);
    return;
  }
  for (const w of words) {
    const li = document.createElement('li');
    const span = document.createElement('span');
    span.textContent = w;
    const rm = document.createElement('button');
    rm.textContent = '×';
    rm.title = `Remove “${w}”`;
    rm.addEventListener('click', async () => renderWords(await send({ type: 'rl:removeWord', word: w })));
    li.append(span, rm);
    list.append(li);
  }
}

async function init() {
  const s = await getSettings();
  const site = await currentSite();

  $('enabled').checked = s.enabled;
  $('hideNative').checked = s.hideNative;
  $('dialect').value = s.dialect;
  $('site').textContent = site || 'this page';
  $('siteEnabled').checked = !site || !s.disabledSites.includes(site);
  $('siteEnabled').disabled = !site || !s.enabled;

  $('enabled').addEventListener('change', async (e) => {
    await patchSettings({ enabled: e.target.checked });
    $('siteEnabled').disabled = !site || !e.target.checked;
  });
  $('hideNative').addEventListener('change', (e) => patchSettings({ hideNative: e.target.checked }));
  $('dialect').addEventListener('change', (e) => patchSettings({ dialect: e.target.value }));
  $('siteEnabled').addEventListener('change', async (e) => {
    const cur = await getSettings();
    const sites = new Set(cur.disabledSites);
    if (e.target.checked) sites.delete(site); else sites.add(site);
    await patchSettings({ disabledSites: [...sites] });
  });

  $('addWord').addEventListener('submit', async (e) => {
    e.preventDefault();
    const word = $('newWord').value.trim();
    if (!word) return;
    renderWords(await send({ type: 'rl:addWord', word }));
    $('newWord').value = '';
  });

  $('resetIgnored').addEventListener('click', async (e) => {
    await send({ type: 'rl:clearIgnored' });
    e.target.textContent = 'Done. Ignored suggestions will show again.';
  });

  try { renderWords(await send({ type: 'rl:getWords' })); } catch { renderWords([]); }
}

init();
