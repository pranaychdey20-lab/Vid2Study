/**
 * Toolbar popup: enable the extension on the current site, scan the page once, global off switch.
 * Enabled sites are kept in chrome.storage.local ("sites"); background.js registers the content
 * script for exactly those sites.
 */
import { CONTENT_FILES } from './lib/common.js';
import { DEFAULT_SITES } from './lib/settings.js';

const $ = (id) => document.getElementById(id);
const say = (t) => { $('msg').textContent = t || ''; };

const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
let host = null;
try { const u = new URL(tab.url); if (/^https?:$/.test(u.protocol)) host = u.hostname; } catch { /* chrome:// pages etc. */ }
const store = await chrome.storage.local.get({ sites: DEFAULT_SITES, enabled: true });

$('site').textContent = host || 'This page cannot be used (browser page).';
$('siteOn').checked = !!host && store.sites.includes(host);
$('siteOn').disabled = !host;
$('scan').disabled = !host;
$('globalOn').checked = store.enabled;

/** Inject the content script into the open tab (registered scripts only apply to the next page load). */
async function inject() {
  await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: CONTENT_FILES });
}

$('siteOn').addEventListener('change', async () => {
  const sites = new Set((await chrome.storage.local.get({ sites: DEFAULT_SITES })).sites);
  if ($('siteOn').checked) sites.add(host); else sites.delete(host);
  await chrome.storage.local.set({ sites: [...sites] });
  if ($('siteOn').checked) { await inject().catch(() => {}); say('Enabled. Videos on this site will show a Notes button.'); }
  else say('Disabled. Reload the page to remove the button.');
});

$('scan').addEventListener('click', async () => {
  say('Scanning...');
  const r = await chrome.tabs.sendMessage(tab.id, { type: 'RESCAN' }).catch(() => null);
  if (!r) {
    try { await inject(); } catch (e) { return say(`Cannot scan this page: ${e.message}`); }
  }
  say('Scanned. If a video was found, a Notes button appears on the page.');
});

$('bullets').checked = (await chrome.storage.local.get({ noteForm: 'prose' })).noteForm === 'bullets';
$('bullets').addEventListener('change', async () => {
  await chrome.storage.local.set({ noteForm: $('bullets').checked ? 'bullets' : 'prose' });
  say($('bullets').checked ? 'New notes will use bullet points and sub-bullets.' : 'New notes will use sentences.');
});

$('globalOn').addEventListener('change', async () => {
  await chrome.storage.local.set({ enabled: $('globalOn').checked });
  say($('globalOn').checked ? 'On.' : 'Off. Reload open tabs to remove the button.');
});

$('lib').addEventListener('click', () => { chrome.tabs.create({ url: chrome.runtime.getURL('library.html') }); window.close(); });
$('shelf').addEventListener('click', () => { chrome.tabs.create({ url: chrome.runtime.getURL('library-open.html') }); window.close(); });
$('allOpen').addEventListener('click', () => { chrome.tabs.create({ url: chrome.runtime.getURL('library.html?tab=unfinished') }); window.close(); });
$('logs').addEventListener('click', () => { chrome.tabs.create({ url: chrome.runtime.getURL('logs.html') }); window.close(); });
$('opts').addEventListener('click', () => { chrome.runtime.openOptionsPage(); window.close(); });

// ---- unfinished notes: everything stopped, interrupted, failed or paused can be resumed from here ----
const LABEL = { paused: '', stopped: '', error: 'Failed. ', running: 'Running: ', queued: 'Waiting to start. ' };
async function drawUnfinished() {
  const { items = [] } = await chrome.runtime.sendMessage({ type: 'GET_RESUMABLE' }).catch(() => ({}));
  $('unfinished').hidden = !items.length;
  const waiting = items.filter((i) => !['running', 'queued'].includes(i.status));
  $('resumeAll').hidden = waiting.filter((i) => i.status !== 'paused').length < 2;
  const act = async (type, id) => {
    const r = await chrome.runtime.sendMessage({ type, id });
    say(r?.error || '');
    await drawUnfinished();
  };
  const button = (label, run) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = label; b.addEventListener('click', run); return b; };
  $('ulist').replaceChildren(...items.reverse().map((item) => {
    const box = document.createElement('div'), title = document.createElement('div'), why = document.createElement('small'), row = document.createElement('div');
    box.className = 'uitem'; row.className = 'row';
    title.textContent = item.title || item.url;
    why.textContent = `${LABEL[item.status]}${item.live || item.message || ''}`;
    if (['running', 'queued'].includes(item.status)) { box.append(title, why); return box; }
    if (item.status === 'paused') row.append(button('Change model', () => act('OPEN_MODEL_FIX', item.id)));
    row.append(button('Resume', () => act('RESUME_JOB', item.id)), button('Discard', () => { if (confirm('Remove this job from the list?')) act('DISCARD_ITEM', item.id); }));
    box.append(title, why, row);
    return box;
  }));
  $('resumeAll').onclick = async () => {
    for (const item of waiting.filter((i) => i.status !== 'paused').reverse()) await chrome.runtime.sendMessage({ type: 'RESUME_JOB', id: item.id });
    await drawUnfinished();
  };
}
drawUnfinished();
setInterval(drawUnfinished, 3000);
