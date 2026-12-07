import { BEDROCK_REGIONS } from './lib/providers.js';
import {
  BUILT_IN_TEMPLATES,
  TEMPLATE_NAME_MAX,
  TEMPLATE_NAME_MIN,
  resolveTemplate,
} from './lib/templates.js';

// ------------------------------------------------------------- constants --

const PROVIDER_UI = [
  {
    id: 'openai',
    name: 'OpenAI',
    sub: 'GPT and o-series',
    placeholder: 'sk-…',
    keyUrl: 'https://platform.openai.com/api-keys',
  },
  {
    id: 'gemini',
    name: 'Gemini',
    sub: 'Google AI Studio',
    placeholder: 'AIza…',
    keyUrl: 'https://aistudio.google.com/apikey',
  },
  {
    id: 'anthropic',
    name: 'Claude',
    sub: 'Anthropic',
    placeholder: 'sk-ant-…',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    origins: ['https://api.anthropic.com/*'],
    host: 'api.anthropic.com',
  },
  {
    id: 'bedrock',
    name: 'Amazon Bedrock',
    sub: 'API key and region',
    placeholder: 'Bedrock API key',
    keyUrl: 'https://console.aws.amazon.com/bedrock/home#/api-keys',
    origins: ['https://*.amazonaws.com/*'],
    host: 'amazonaws.com',
  },
];
const providerName = id => PROVIDER_UI.find(p => p.id === id)?.name || id;

const SECTION_MAX = 40;
const SECTIONS_MAX = 12;

// Icons: 24-grid, round caps. Static strings only.
const ICONS = {
  logo: '<circle cx="6" cy="5" r="2.5"/><circle cx="6" cy="19" r="2.5"/><circle cx="18" cy="12" r="2.5"/><path d="M6 7.5v9M8.2 6.2C11 8 13 10 15.6 11.3"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
  moon: '<path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/>',
  spark: '<path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6"/>',
  chevR: '<path d="m9 6 6 6-6 6"/>',
  back: '<path d="m15 18-6-6 6-6"/>',
  check: '<path d="m5 12 5 5L20 7"/>',
  x: '<path d="M7 7l10 10M17 7 7 17"/>',
  alert: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5M12 16.5v.01"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/>',
  search: '<circle cx="11" cy="11" r="6"/><path d="m20 20-4.5-4.5"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.3-5.6M20 4v4h-4"/>',
  ext: '<path d="M14 5h5v5M19 5l-8 8M18 14v5H5V6h5"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  pr: '<circle cx="6" cy="6" r="2.5"/><circle cx="6" cy="18" r="2.5"/><circle cx="18" cy="18" r="2.5"/><path d="M6 8.5v7M18 15.5V9a3 3 0 0 0-3-3h-4M13 3.5 10.5 6 13 8.5"/>',
  edit: '<path d="M4 20h4L19 9l-4-4L4 16z"/>',
  spin: '<path d="M12 3a9 9 0 1 0 9 9"/>',
  dot: '<circle cx="12" cy="12" r="8"/>',
};

function icon(name, size = 16, stroke = 2) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('width', size);
  svg.setAttribute('height', size);
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', stroke);
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.innerHTML = ICONS[name];
  if (name === 'spin') svg.classList.add('spin');
  return svg;
}

// ---------------------------------------------------------------- helpers --

const $ = id => document.getElementById(id);

/** h('div.a.b', {props}, ...children). Strings become text nodes. */
function h(spec, props = {}, ...children) {
  const [tag, ...classes] = spec.split('.');
  const node = document.createElement(tag || 'div');
  if (classes.length) node.className = classes.join(' ');
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'dataset') Object.assign(node.dataset, v);
    else if (k in node && !k.includes('-')) node[k] = v;
    else node.setAttribute(k, v === true ? '' : v);
  }
  for (const child of children.flat()) {
    if (child == null || child === false) continue;
    node.append(child);
  }
  return node;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const fmt = n => Number(n || 0).toLocaleString('en-US');

async function sendToBackground(message) {
  try {
    return (
      (await chrome.runtime.sendMessage(message)) || {
        ok: false,
        error: 'No response.',
      }
    );
  } catch {
    return { ok: false, error: 'Extension is restarting. Try again.' };
  }
}

async function sendToTab(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch {
    // Tab was open before the extension was installed or updated.
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content.js'],
    });
    return chrome.tabs.sendMessage(tabId, message);
  }
}

/** Two-step button: the first click arms it, a second within 3s confirms. */
function armConfirm(btn, confirmText, onConfirm) {
  const original = btn.textContent;
  let timer = null;
  btn.addEventListener('click', e => {
    e.preventDefault();
    if (btn.classList.contains('confirm')) {
      clearTimeout(timer);
      onConfirm();
      return;
    }
    btn.classList.add('confirm');
    btn.textContent = confirmText;
    timer = setTimeout(() => {
      btn.classList.remove('confirm');
      btn.textContent = original;
    }, 3000);
  });
}

// ------------------------------------------------------------------ state --

let state = {
  keyHints: {},
  modelCache: {},
  selectedProvider: '',
  selectedModel: '',
  selectedTemplate: 'default',
  customTemplates: {},
  bedrockRegion: 'us-east-1',
  theme: '',
};
const STATE_KEYS = Object.keys(state);
const OBJECT_KEYS = new Set(['keyHints', 'modelCache', 'customTemplates']);

const ui = {
  tab: 'write',
  screen: 'main',
  page: null, // compare page info + stats, or null when not on one
  pageLoading: true,
  activeTab: null,
  run: null, // { phase: 'reading'|'writing'|'done'|'error', runId, read, ... }
  // Keys tab
  openForms: new Set(),
  saving: new Set(),
  keyErrors: {},
  drafts: {},
  regions: {},
  // Model picker
  query: '',
  filter: 'all',
  refreshing: false,
  refreshNote: '',
  // Template editor
  editingId: null,
  draft: null,
};

const configured = () => PROVIDER_UI.map(p => p.id).filter(id => state.keyHints[id]);

// ------------------------------------------------------------------ theme --

function isDark() {
  return (
    state.theme === 'dark' ||
    (!state.theme && matchMedia('(prefers-color-scheme: dark)').matches)
  );
}

function renderTheme() {
  const dark = isDark();
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  const btn = $('themeBtn');
  btn.replaceChildren(icon(dark ? 'sun' : 'moon', 17, 1.75));
  btn.setAttribute('aria-label', dark ? 'Switch to light theme' : 'Switch to dark theme');
  btn.title = btn.getAttribute('aria-label');
}

$('themeBtn').addEventListener('click', () => {
  const next = isDark() ? 'light' : 'dark';
  state.theme = next;
  chrome.storage.local.set({ theme: next });
  renderTheme();
});

// -------------------------------------------------------------- navigation --

const TABS = ['write', 'keys', 'templates'];

function setTab(tab, { focus = false } = {}) {
  ui.tab = tab;
  for (const name of TABS) {
    const btn = $(`tab-${name}`);
    const on = name === tab;
    btn.setAttribute('aria-selected', on);
    btn.tabIndex = on ? 0 : -1;
    $(`panel-${name}`).hidden = !on;
  }
  if (focus) $(`tab-${tab}`).focus();
  renderPanel(tab);
}

for (const name of TABS) {
  $(`tab-${name}`).addEventListener('click', () => setTab(name));
}
document.querySelector('.tabs').addEventListener('keydown', e => {
  const i = TABS.indexOf(ui.tab);
  let next = null;
  if (e.key === 'ArrowRight') next = TABS[(i + 1) % TABS.length];
  if (e.key === 'ArrowLeft') next = TABS[(i + TABS.length - 1) % TABS.length];
  if (e.key === 'Home') next = TABS[0];
  if (e.key === 'End') next = TABS[TABS.length - 1];
  if (next) {
    e.preventDefault();
    setTab(next, { focus: true });
  }
});

function showScreen(screen) {
  ui.screen = screen;
  $('mainScreen').hidden = screen !== 'main';
  $('modelScreen').hidden = screen !== 'models';
  $('editorScreen').hidden = screen !== 'editor';
}

for (const btn of document.querySelectorAll('[data-back]')) {
  btn.addEventListener('click', goBack);
}
function goBack() {
  const from = ui.screen;
  showScreen('main');
  if (from === 'editor') setTab('templates');
  else renderPanel(ui.tab);
}
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && ui.screen !== 'main') {
    e.preventDefault();
    goBack();
  }
});

function renderPanel(tab = ui.tab) {
  if (tab === 'write') renderWrite();
  if (tab === 'keys') renderKeys();
  if (tab === 'templates') renderTemplates();
}

function renderAll() {
  renderTheme();
  renderPanel();
  if (ui.screen === 'models') renderPicker();
}

// ------------------------------------------------------------- write tab --

function repoCard() {
  const p = ui.page;
  if (!p) return null;
  const branch = p.base ? `${p.head} into ${p.base}` : p.head;
  const line = h('div.repo-line', { title: `${p.repo}  ${branch}` },
    h('strong', {}, p.repo), `  ${branch}`);

  if (ui.pageLoading) {
    return h('div.repo', {}, line,
      h('div.skeleton', { style: 'height: 26px; width: 120px' }),
      h('div.skeleton', { style: 'height: 6px' }),
      h('div.hint', {}, 'Reading the page…'));
  }

  const add = p.additions || 0;
  const del = p.deletions || 0;
  const meta = [];
  if (p.files) meta.push(plural(p.files, 'file'));
  if (p.commits) meta.push(plural(p.commits, 'commit'));
  return h('div.repo', {}, line,
    h('div.lines.mono', { 'aria-label': `${fmt(add)} lines added, ${fmt(del)} removed` },
      h('span.add', {}, `+${fmt(add)}`), h('span.del', {}, `−${fmt(del)}`)),
    add + del > 0
      ? h('div.bar', { 'aria-hidden': 'true' },
          add ? h('div.add', { style: `flex: ${add}` }) : null,
          del ? h('div.del', { style: `flex: ${del}` }) : null)
      : null,
    h('div.hint', {}, meta.length ? `${meta.join(' and ')} on this page` : 'Changes on this page'));
}

function fieldButton(label, value, onclick, extra = {}) {
  return h('button.field-btn', { type: 'button', onclick, ...extra },
    h('span.stack', {}, h('span.label', {}, label), value),
    icon('chevR', 16, 2));
}

function modelField() {
  const cache = state.modelCache[state.selectedProvider];
  const value = state.selectedModel
    ? h('span.value', {},
        h('span.muted', {}, providerName(state.selectedProvider)), '  ',
        h('span.mono', {}, state.selectedModel))
    : h('span.value.warn', {}, 'Choose a model');
  return fieldButton('Model', value, openPicker, {
    'aria-label': `Model: ${state.selectedModel || 'none chosen'}. Change`,
    title: cache?.error ? `Last refresh failed: ${cache.error}` : null,
  });
}

function templateField() {
  const t = resolveTemplate(selectedTemplateId(), state.customTemplates);
  return fieldButton('Template', h('span.value', {}, t.name), () => setTab('templates'), {
    'aria-label': `Template: ${t.name}. Change`,
  });
}

function renderWrite() {
  const panel = $('panel-write');
  panel.replaceChildren(...writeContent().filter(Boolean));
}

function writeContent() {
  if (!configured().length) return firstRun();
  if (!ui.page && !ui.pageLoading) return notOnPage();
  const run = ui.run;
  if (run && (run.phase === 'reading' || run.phase === 'writing')) return generating(run);
  if (run?.phase === 'done') return done(run);
  if (run?.phase === 'error') return failed(run);
  return ready();
}

function ready() {
  const canRun = !!ui.page && !!state.selectedModel;
  return [
    repoCard() || h('div.repo', {}, h('div.skeleton', { style: 'height: 80px' })),
    modelField(),
    templateField(),
    h('div.bottom', {},
      h('button.btn.primary.full', { type: 'button', id: 'generateBtn', disabled: !canRun, onclick: () => generate() },
        icon('spark', 16, 2.25), 'Generate title and description'),
      h('p.hint.center', {}, 'Refine one field with Rewrite on the page.')),
  ];
}

function notOnPage() {
  return [
    h('div.empty-page', {},
      h('span.badge', {}, icon('pr', 18, 1.75)),
      h('h2', {}, 'Open a pull request page'),
      h('p', {}, 'On GitHub, push a branch and choose Compare and pull request. PR Scribe reads the diff from that page.')),
    modelField(),
    templateField(),
    h('div.bottom', {},
      h('button.btn.primary.full', { type: 'button', disabled: true },
        icon('spark', 16, 2.25), 'Generate title and description'),
      h('p.hint.center', {}, 'Available on github.com compare pages.')),
  ];
}

function firstRun() {
  return [
    h('div.intro', {},
      h('h2', {}, 'Connect a model provider'),
      h('p', {}, 'Paste an API key from any one of these. PR Scribe checks it and loads every model it can use.')),
    h('div.provider-list', {},
      PROVIDER_UI.map(p =>
        h('button', { type: 'button', onclick: () => openKeyForm(p.id) },
          h('span.stack', {}, h('span.name', {}, p.name), h('span.sub', {}, p.sub)),
          h('span.cta', {}, 'Add key'),
          icon('chevR', 16, 2)))),
    h('div.bottom', {}, lockNote('Keys are encrypted on this device and only sent to their own provider.')),
  ];
}

function lockNote(text) {
  return h('div.note', {}, icon('lock', 15, 1.75), h('span', {}, text));
}

function generating(run) {
  const writingNow = run.phase === 'writing';
  const step = (cls, iconName, content) =>
    h(`li.${cls}`, {}, icon(iconName, 18, cls === 'todo' ? 2 : 2.25), content);
  return [
    repoCard(),
    h('ol.steps', { 'aria-live': 'polite' },
      writingNow
        ? step('done', 'check', h('span', {}, `Read ${run.read || 'the diff and commits'}`))
        : step('now', 'spin', h('span', {}, 'Reading the diff and commits')),
      writingNow
        ? step('now', 'spin', h('span', { style: 'display: flex; min-width: 0' }, 'Writing with ',
            h('span.mono', {}, state.selectedModel)))
        : step('todo', 'dot', h('span', {}, 'Write with the model')),
      step('todo', 'dot', h('span', {}, run.target === 'both' || !run.target ? 'Fill title and description' : 'Fill the field'))),
    h('div.progress', { role: 'progressbar', 'aria-label': 'Writing' }),
    h('div.bottom', {},
      h('button.btn.full', { type: 'button', onclick: cancelRun }, 'Cancel'),
      h('p.hint.center', {}, 'You can close this popup. The page shows Undo when it is done.')),
  ];
}

function done(run) {
  return [
    repoCard(),
    h('div.result', { role: 'status' },
      h('div.head', {}, icon('check', 18, 2.25), 'Title and description filled'),
      run.title ? h('div.title-text', {}, run.title) : null,
      h('p.hint', {}, 'Review both on the page before you create the pull request. Undo is under the description.')),
    run.truncated
      ? h('div.note', {}, icon('alert', 15, 1.75),
          h('span', {}, 'Large diff: the first 120,000 characters were used.'))
      : null,
    h('div.bottom', {},
      h('button.btn.full', { type: 'button', onclick: () => generate() }, icon('refresh', 16, 2), 'Generate again')),
  ];
}

function failed(run) {
  const who = run.providerFailed ? `${providerName(state.selectedProvider)} could not finish` : 'Could not finish';
  return [
    repoCard(),
    h('div.result.error', { role: 'alert' },
      h('div.head', {}, icon('alert', 18, 2), who),
      h('p.msg-text', { style: 'margin: 0' }, run.error)),
    modelField(),
    h('div.bottom', {},
      h('button.btn.primary.full', { type: 'button', onclick: () => generate() }, icon('refresh', 16, 2.25), 'Try again')),
  ];
}

const PAGE_ERRORS = /create pull request|no code changes|refresh this page|already writing|reach the page|no response/i;

async function generate() {
  if (!ui.activeTab || !ui.page) return;
  if (ui.run && (ui.run.phase === 'reading' || ui.run.phase === 'writing')) return;
  const runId = `popup-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  ui.run = { phase: 'reading', runId, target: 'both' };
  renderWrite();
  let res;
  try {
    res = await sendToTab(ui.activeTab.id, { type: 'pr-scribe:run', target: 'both', runId });
  } catch {
    res = { ok: false, error: 'Could not reach the page. Refresh it and try again.' };
  }
  applyRunResult(runId, res);
}

function applyRunResult(runId, res) {
  if (!ui.run || ui.run.runId !== runId) return;
  if (res?.ok) {
    ui.run = { phase: 'done', runId, title: res.title, truncated: res.truncated, model: res.model };
  } else if (res?.cancelled) {
    ui.run = null;
  } else {
    const error = res?.error || 'No response from the page.';
    ui.run = { phase: 'error', runId, error, providerFailed: !PAGE_ERRORS.test(error) };
  }
  if (ui.tab === 'write' && ui.screen === 'main') renderWrite();
}

async function cancelRun() {
  if (!ui.activeTab) return;
  const runId = ui.run?.runId;
  await sendToTab(ui.activeTab.id, { type: 'pr-scribe:cancel' }).catch(() => {});
  // The run's own reply (cancelled) clears the state; this covers a lost reply.
  setTimeout(() => {
    if (ui.run?.runId === runId && ui.run.phase !== 'done') {
      ui.run = null;
      renderWrite();
    }
  }, 1500);
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type !== 'pr-scribe:status' || sender.tab?.id !== ui.activeTab?.id) return;
  if (!ui.run || (msg.runId && msg.runId !== ui.run.runId)) return;
  if (msg.phase === 'reading' || msg.phase === 'writing') {
    ui.run = { ...ui.run, phase: msg.phase, read: msg.read || ui.run.read };
    if (ui.tab === 'write' && ui.screen === 'main') renderWrite();
  } else if (['done', 'error', 'cancelled'].includes(msg.phase)) {
    applyRunResult(ui.run.runId, msg);
  }
});

const COMPARE_RE = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/compare\/(.+)$/;

async function detectPage() {
  [ui.activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = ui.activeTab?.url || '';
  const m = url.split(/[?#]/)[0].match(COMPARE_RE);
  if (!m) {
    ui.page = null;
    ui.pageLoading = false;
    renderWrite();
    return;
  }
  // Show the repo line at once; line counts follow from the page.
  let spec = m[3];
  try {
    spec = decodeURIComponent(spec);
  } catch {
    // keep as is
  }
  const [base, head] = spec.includes('...') ? spec.split('...') : ['', spec];
  ui.page = { repo: `${m[1]}/${m[2]}`, base, head };
  ui.pageLoading = true;
  renderWrite();

  let stats = null;
  try {
    stats = await sendToTab(ui.activeTab.id, { type: 'pr-scribe:stats' });
  } catch {
    stats = null;
  }
  if (stats?.ok) {
    ui.page = { ...ui.page, ...stats };
    if (stats.running && !ui.run) {
      // A run started earlier (or from the page) is still going.
      ui.run = { phase: 'writing', runId: stats.running.runId, target: stats.running.target };
    }
  }
  ui.pageLoading = false;
  renderWrite();
}

// ---------------------------------------------------------- model picker --

function openPicker() {
  ui.query = '';
  ui.filter = 'all';
  ui.refreshNote = '';
  $('modelSearch').value = '';
  showScreen('models');
  renderPicker();
  $('modelSearch').focus();
}

function renderPicker() {
  const ids = configured();
  const total = ids.reduce((n, id) => n + (state.modelCache[id]?.models?.length || 0), 0);
  $('modelSearch').placeholder = `Search ${plural(total, 'model')}`;

  if (ui.filter !== 'all' && !ids.includes(ui.filter)) ui.filter = 'all';
  const chips = ids.length > 1 ? ['all', ...ids] : [];
  $('providerChips').replaceChildren(
    ...chips.map(id =>
      h('button.filter', {
        type: 'button',
        'aria-pressed': String(ui.filter === id),
        onclick: () => {
          ui.filter = id;
          renderPicker();
        },
      }, id === 'all' ? 'All' : providerName(id)))
  );

  const q = ui.query.trim().toLowerCase();
  const groups = [];
  for (const id of ids) {
    if (ui.filter !== 'all' && ui.filter !== id) continue;
    const cache = state.modelCache[id];
    let models = cache?.models || [];
    // Keep a chosen model visible even if it vanished from the list.
    if (id === state.selectedProvider && state.selectedModel && !models.some(m => m.id === state.selectedModel)) {
      models = [{ id: state.selectedModel, label: 'Not in the latest list' }, ...models];
    }
    const shown = q
      ? models.filter(m => `${m.id} ${m.label || ''}`.toLowerCase().includes(q))
      : models;
    if (!shown.length && q) continue;

    const rows = shown.map(m => {
      const selected = id === state.selectedProvider && m.id === state.selectedModel;
      const sub = m.label && m.label !== m.id ? m.label : '';
      return h('button.model-row', {
        type: 'button',
        role: 'menuitemradio',
        'aria-checked': String(selected),
        title: m.id,
        onclick: () => pickModel(id, m.id),
      },
      h('span.stack', {}, h('span.mono', {}, m.id), sub ? h('span.sub', {}, sub) : null),
      selected ? icon('check', 16, 2.5) : null);
    });

    groups.push(
      h('div.group-name', {},
        h('span', {}, providerName(id)),
        cache?.error ? h('span.warn', {}, 'Refresh failed. Showing the last list.') : null),
      rows.length
        ? h('div.group', { role: 'menu', 'aria-label': `${providerName(id)} models` }, rows)
        : h('div.no-match', {}, 'No models loaded. Press Refresh.'));
  }
  if (!groups.length) {
    groups.push(h('div.no-match', {}, q ? `No models match “${ui.query.trim()}”.` : 'No models yet.'));
  }
  $('modelList').replaceChildren(...groups);

  const btn = $('refreshBtn');
  btn.disabled = ui.refreshing;
  btn.replaceChildren(icon(ui.refreshing ? 'spin' : 'refresh', 14, 2), h('span', {}, ui.refreshing ? 'Refreshing' : 'Refresh'));
  $('pickerHint').textContent = ui.refreshNote || 'Lists come from your keys and refresh every 24 hours.';
}

function pickModel(provider, model) {
  state.selectedProvider = provider;
  state.selectedModel = model;
  chrome.storage.local.set({ selectedProvider: provider, selectedModel: model });
  goBack();
}

$('modelSearch').addEventListener('input', e => {
  ui.query = e.target.value;
  renderPicker();
});
$('modelSearch').addEventListener('keydown', e => {
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    $('modelList').querySelector('.model-row')?.focus();
  }
});
$('modelList').addEventListener('keydown', e => {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  const rows = [...$('modelList').querySelectorAll('.model-row')];
  const i = rows.indexOf(document.activeElement);
  if (i < 0) return;
  e.preventDefault();
  if (e.key === 'ArrowUp' && i === 0) $('modelSearch').focus();
  else rows[Math.min(rows.length - 1, Math.max(0, i + (e.key === 'ArrowDown' ? 1 : -1)))].focus();
});

$('refreshBtn').addEventListener('click', async () => {
  ui.refreshing = true;
  ui.refreshNote = '';
  renderPicker();
  const res = await sendToBackground({ type: 'models:refresh' });
  ui.refreshing = false;
  const failedIds = configured().filter(id => state.modelCache[id]?.error);
  ui.refreshNote = !res.ok
    ? res.error
    : failedIds.length
      ? `Updated. ${failedIds.map(providerName).join(' and ')} could not refresh; check the key.`
      : 'Updated just now.';
  renderPicker();
});

// --------------------------------------------------------------- keys tab --

function openKeyForm(id) {
  ui.openForms.add(id);
  setTab('keys');
  $('panel-keys').querySelector(`input[data-provider="${id}"]`)?.focus();
}

function renderKeys() {
  const panel = $('panel-keys');
  const focusedId = document.activeElement?.dataset?.provider;
  panel.replaceChildren(
    h('div.list', {}, PROVIDER_UI.map(keyRow)),
    h('div.bottom', {}, lockNote('Encrypted on this device. A saved key is never shown again and only goes to its own provider.')));
  if (focusedId) panel.querySelector(`input[data-provider="${focusedId}"]`)?.focus();
}

function keyRow(p) {
  const hasKey = !!state.keyHints[p.id];
  if (ui.openForms.has(p.id) || ui.saving.has(p.id)) return keyForm(p, hasKey);
  if (!hasKey) {
    return h('div.krow', {},
      h('div.krow-head', {},
        h('span.stack', {}, h('span.name', {}, p.name), h('span.sub', {}, p.sub)),
        h('button.pill-btn', { type: 'button', onclick: () => openKeyForm(p.id), 'aria-label': `Add ${p.name} key` },
          icon('plus', 13, 2.25), 'Add key')));
  }

  const cache = state.modelCache[p.id];
  const n = cache?.models?.length || 0;
  const removeBtn = h('button.btn.sm.ghost-danger', { type: 'button', 'aria-label': `Remove ${p.name} key` }, 'Remove');
  armConfirm(removeBtn, 'Confirm', async () => {
    const res = await sendToBackground({ type: 'key:remove', provider: p.id });
    if (!res.ok) {
      ui.keyErrors[p.id] = res.error;
      renderKeys();
    }
  });
  const replaceBtn = h(cache?.error ? 'button.btn.sm.primary' : 'button.btn.sm', {
    type: 'button',
    'aria-label': `Replace ${p.name} key`,
    onclick: () => openKeyForm(p.id),
  }, 'Replace');
  const region = p.id === 'bedrock' ? `  ${state.bedrockRegion || 'us-east-1'}` : '';

  return h('div.krow', {},
    h('div.krow-head', {},
      h('span.name', {}, p.name),
      cache?.error
        ? h('span.state.warn', {}, 'Needs attention')
        : h('span.state', {}, `Connected, ${plural(n, 'model')}`)),
    cache?.error
      ? h('p.hint', {}, `${cache.error} Showing the last list.`)
      : null,
    h('div.krow-foot', {},
      h('span.mono', {}, `${state.keyHints[p.id]}${region}`),
      h('span.actions', {}, replaceBtn, removeBtn)),
    ui.keyErrors[p.id] ? h('p.error-text', { role: 'alert' }, ui.keyErrors[p.id]) : null);
}

function keyForm(p, hasKey) {
  const busy = ui.saving.has(p.id);
  const error = ui.keyErrors[p.id] || '';
  const errId = `key-err-${p.id}`;

  const input = h('input.input', {
    type: 'password',
    placeholder: p.placeholder,
    autocomplete: 'off',
    spellcheck: false,
    value: ui.drafts[p.id] || '',
    disabled: busy,
    'aria-label': `${p.name} API key`,
    'aria-invalid': error ? 'true' : null,
    'aria-describedby': error ? errId : null,
    dataset: { provider: p.id },
    oninput: e => {
      ui.drafts[p.id] = e.target.value;
    },
    onkeydown: e => {
      if (e.key === 'Enter') save();
      if (e.key === 'Escape') {
        e.preventDefault();
        closeForm();
      }
    },
  });
  if (error) input.classList.add('invalid');

  let regionSelect = null;
  if (p.id === 'bedrock') {
    regionSelect = h('select.select', {
      'aria-label': 'AWS region',
      disabled: busy,
      onchange: e => {
        ui.regions[p.id] = e.target.value;
      },
    }, BEDROCK_REGIONS.map(r => h('option', { value: r }, r)));
    regionSelect.value = ui.regions[p.id] || state.bedrockRegion || 'us-east-1';
  }

  const saveBtn = h(busy ? 'button.btn.primary.busy' : 'button.btn.primary', {
    type: 'button',
    disabled: busy,
    onclick: () => save(),
  }, busy ? [icon('spin', 14, 2.25), 'Checking'] : 'Save');

  function closeForm() {
    ui.openForms.delete(p.id);
    delete ui.drafts[p.id];
    delete ui.keyErrors[p.id];
    renderKeys();
  }

  async function save() {
    const key = input.value.trim();
    if (!key || ui.saving.has(p.id)) {
      input.focus();
      return;
    }
    ui.saving.add(p.id);
    delete ui.keyErrors[p.id];
    renderKeys();
    try {
      // Claude and Bedrock hosts are optional permissions, asked on first use.
      if (p.origins) {
        const granted = await chrome.permissions.request({ origins: p.origins });
        if (!granted) throw new Error(`Chrome needs permission to reach ${p.host}. Allow it to continue.`);
      }
      const res = await sendToBackground({
        type: 'key:save',
        provider: p.id,
        key,
        region: regionSelect?.value,
      });
      if (!res.ok) throw new Error(res.error);
      ui.openForms.delete(p.id);
      delete ui.drafts[p.id];
    } catch (err) {
      ui.keyErrors[p.id] = err.message;
    } finally {
      ui.saving.delete(p.id);
      renderKeys();
      if (ui.keyErrors[p.id]) $('panel-keys').querySelector(`input[data-provider="${p.id}"]`)?.focus();
    }
  }

  const tail = [];
  if (error) tail.push(h('p.error-text', { id: errId, role: 'alert' }, error));
  else if (p.host) tail.push(h('p.hint', {}, `Chrome asks once to let PR Scribe reach ${p.host}.`));

  return h('div.krow', {},
    h('div.krow-head', {},
      h('span.name', {}, p.name),
      h('a.ext', { href: p.keyUrl, target: '_blank', rel: 'noopener noreferrer' }, 'Get a key', icon('ext', 12, 2))),
    regionSelect ? h('label.field-label', {}, h('span.label-row', {}, h('span', {}, 'Region')), regionSelect) : null,
    h('div.key-entry', {}, input, saveBtn),
    h('div.krow-tail', {},
      h('div', { style: 'flex: 1; min-width: 0' }, tail),
      busy ? null : h('button.text-btn.quiet', { type: 'button', onclick: closeForm }, hasKey ? 'Keep current key' : 'Cancel')));
}

// ---------------------------------------------------------- templates tab --

function allTemplates() {
  return [
    ...Object.entries(BUILT_IN_TEMPLATES).map(([id, t]) => ({ id, ...t, builtIn: true })),
    ...Object.entries(state.customTemplates).map(([id, t]) => ({ id, ...t })),
  ];
}

function selectedTemplateId() {
  const id = state.selectedTemplate;
  return BUILT_IN_TEMPLATES[id] || state.customTemplates[id] ? id : 'default';
}

function templateMeta(t) {
  const parts = [];
  if (t.mandatory.length) parts.push(`${t.mandatory.length} always`);
  if (t.optional.length) parts.push(`${t.optional.length} when relevant`);
  return `${t.builtIn ? 'Built in' : 'Yours'}, ${parts.join(' and ') || 'no sections'}`;
}

function renderTemplates() {
  const selectedId = selectedTemplateId();
  const rows = allTemplates().map(t => {
    const selected = t.id === selectedId;
    const radio = h('input', {
      type: 'radio',
      name: 'template',
      value: t.id,
      checked: selected,
      onchange: () => {
        state.selectedTemplate = t.id;
        chrome.storage.local.set({ selectedTemplate: t.id });
        renderTemplates();
        $('panel-templates').querySelector(`input[value="${CSS.escape(t.id)}"]`)?.focus();
      },
    });
    return h(selected ? 'label.trow.selected' : 'label.trow', {},
      radio,
      h('span.radio', { 'aria-hidden': 'true' }),
      h('span.stack', {}, h('span.name', {}, t.name), h('span.meta', {}, templateMeta(t))),
      t.builtIn
        ? null
        : h('button.icon-btn', {
            type: 'button',
            'aria-label': `Edit ${t.name}`,
            title: 'Edit',
            onclick: e => {
              e.preventDefault();
              openEditor(t.id);
            },
          }, icon('edit', 15, 1.75)));
  });

  const t = resolveTemplate(selectedId, state.customTemplates);
  const chipList = (items, cls) => h('div.chips', {}, items.map(f => h(`span.chip${cls}`, { title: f }, h('span', {}, f))));
  const preview = h('div.preview', {},
    t.mandatory.length ? [h('div.label', {}, 'Always included'), chipList(t.mandatory, '.req')] : null,
    t.optional.length ? [h('div.label', {}, 'Only when relevant'), chipList(t.optional, '')] : null);

  $('panel-templates').replaceChildren(
    h('div.list', { role: 'radiogroup', 'aria-label': 'Template' }, rows),
    preview,
    h('div.bottom', {},
      h('button.btn.full', { type: 'button', onclick: () => openEditor() }, icon('plus', 16, 2), 'New template')));
}

// ---------------------------------------------------------------- editor --

function openEditor(id = null) {
  const t = id ? state.customTemplates[id] : null;
  ui.editingId = id;
  ui.draft = {
    mandatory: t ? [...t.mandatory] : ['Summary'],
    optional: t ? [...t.optional] : ['Testing'],
  };
  $('editorTitle').textContent = t ? 'Edit template' : 'New template';
  $('templateName').value = t?.name || '';
  $('templateName').classList.remove('invalid');
  $('editorError').textContent = '';
  $('deleteTemplateBtn').hidden = !t;
  updateNameCount();
  renderChips();
  showScreen('editor');
  $('templateName').focus();
}

function updateNameCount() {
  $('nameCount').textContent = `${$('templateName').value.length}/${TEMPLATE_NAME_MAX}`;
}
$('templateName').addEventListener('input', () => {
  updateNameCount();
  $('templateName').classList.remove('invalid');
});

function addSection(kind, raw) {
  const name = raw.replace(/[*#\n\r]/g, '').trim().slice(0, SECTION_MAX);
  if (!name) return false;
  const all = [...ui.draft.mandatory, ...ui.draft.optional].map(s => s.toLowerCase());
  if (all.includes(name.toLowerCase())) {
    $('editorError').textContent = `"${name}" is already in this template.`;
    return false;
  }
  if (all.length >= SECTIONS_MAX) {
    $('editorError').textContent = `A template can have up to ${SECTIONS_MAX} sections.`;
    return false;
  }
  ui.draft[kind].push(name);
  $('editorError').textContent = '';
  return true;
}

function renderChips() {
  for (const [boxId, kind, label] of [
    ['alwaysChips', 'mandatory', 'Add a section that is always included'],
    ['relevantChips', 'optional', 'Add a section included when relevant'],
  ]) {
    const box = $(boxId);
    const hadFocus = box.contains(document.activeElement);
    const chips = ui.draft[kind].map((name, i) =>
      h(`span.chip.removable${kind === 'mandatory' ? '.req' : ''}`, { title: name },
        h('span', {}, name),
        h('button', {
          type: 'button',
          'aria-label': `Remove ${name}`,
          onclick: () => {
            ui.draft[kind].splice(i, 1);
            renderChips();
            box.querySelector('input')?.focus();
          },
        }, icon('x', 13, 2))));
    const input = h('input', {
      placeholder: 'Add section',
      oninput: () => {
        $('editorError').textContent = '';
      },
      maxLength: SECTION_MAX,
      'aria-label': label,
      onkeydown: e => {
        if (e.key === 'Enter') {
          e.preventDefault();
          if (addSection(kind, input.value)) {
            renderChips();
            box.querySelector('input')?.focus();
          }
        } else if (e.key === 'Backspace' && !input.value && ui.draft[kind].length) {
          ui.draft[kind].pop();
          renderChips();
          box.querySelector('input')?.focus();
        }
      },
    });
    box.replaceChildren(...chips, h('label.chip-add', {}, icon('plus', 13, 2), input));
    if (hadFocus && !box.contains(document.activeElement)) box.querySelector('input')?.focus();
  }
}

$('editorScreen').addEventListener('submit', async e => {
  e.preventDefault();
  // Text typed in an add box but not yet entered still counts.
  for (const [boxId, kind] of [['alwaysChips', 'mandatory'], ['relevantChips', 'optional']]) {
    const input = $(boxId).querySelector('input');
    if (input?.value.trim()) addSection(kind, input.value);
  }
  renderChips();

  const name = $('templateName').value.trim();
  const { mandatory, optional } = ui.draft;
  let error = '';
  if (name.length < TEMPLATE_NAME_MIN) error = `Give the template a name of at least ${TEMPLATE_NAME_MIN} characters.`;
  else if (allTemplates().some(t => t.id !== ui.editingId && t.name.toLowerCase() === name.toLowerCase())) {
    error = `A template called "${name}" already exists.`;
  } else if (!mandatory.length && !optional.length) error = 'Add at least one section.';
  if (error) {
    $('editorError').textContent = error;
    if (name.length < TEMPLATE_NAME_MIN) {
      $('templateName').classList.add('invalid');
      $('templateName').focus();
    }
    return;
  }
  const id = ui.editingId || `custom_${Date.now()}`;
  await chrome.storage.local.set({
    customTemplates: { ...state.customTemplates, [id]: { name, mandatory: [...mandatory], optional: [...optional] } },
    selectedTemplate: id,
  });
  goBack();
});

armConfirm($('deleteTemplateBtn'), 'Confirm delete', async () => {
  const id = ui.editingId;
  if (!id) return;
  const customTemplates = { ...state.customTemplates };
  delete customTemplates[id];
  const update = { customTemplates };
  if (state.selectedTemplate === id) update.selectedTemplate = 'default';
  await chrome.storage.local.set(update);
  goBack();
});

// ------------------------------------------------------------------ boot --

for (const node of document.querySelectorAll('[data-icon]')) {
  const name = node.dataset.icon;
  node.replaceWith(icon(name, name === 'logo' ? 18 : name === 'back' ? 18 : 16, 2));
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  let relevant = false;
  for (const [key, { newValue }] of Object.entries(changes)) {
    if (!STATE_KEYS.includes(key)) continue;
    relevant = true;
    state[key] = newValue ?? (OBJECT_KEYS.has(key) ? {} : '');
  }
  if (relevant) {
    ensureSelection();
    renderAll();
  }
});

/** Falls back to a configured provider when the selected one has no key. */
function ensureSelection() {
  const ids = configured();
  if (!ids.length || ids.includes(state.selectedProvider)) return;
  const fallback = ids[0];
  state.selectedProvider = fallback;
  state.selectedModel = state.modelCache[fallback]?.models?.[0]?.id || '';
  chrome.storage.local.set({ selectedProvider: fallback, selectedModel: state.selectedModel });
}

async function init() {
  const stored = await chrome.storage.local.get(STATE_KEYS);
  state = { ...state, ...stored };
  for (const key of OBJECT_KEYS) state[key] = state[key] || {};
  ensureSelection();
  renderTheme();
  setTab('write');
  await detectPage();
  // Keep model lists fresh without blocking the UI.
  sendToBackground({ type: 'models:refresh', staleOnly: true });
}

init();
