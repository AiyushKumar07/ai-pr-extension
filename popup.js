import { BEDROCK_REGIONS } from './lib/providers.js';
import {
  BUILT_IN_TEMPLATES,
  TEMPLATE_NAME_MAX,
  TEMPLATE_NAME_MIN,
  parseTemplateFields,
  resolveTemplate,
  templateToText,
} from './lib/templates.js';

// Display order and copy for each provider.
const PROVIDER_UI = [
  {
    id: 'openai',
    name: 'OpenAI',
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
  },
  {
    id: 'bedrock',
    name: 'Amazon Bedrock',
    sub: 'API key',
    placeholder: 'Bedrock API key',
    keyUrl: 'https://console.aws.amazon.com/bedrock/home#/api-keys',
    origins: ['https://*.amazonaws.com/*'],
  },
];
const providerName = id => PROVIDER_UI.find(p => p.id === id)?.name || id;

const $ = id => document.getElementById(id);
const el = (tag, props = {}, children = []) => {
  const node = Object.assign(document.createElement(tag), props);
  for (const child of [].concat(children)) {
    if (child != null) node.append(child);
  }
  return node;
};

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
let activeTab = null;
let generating = false;
const replacing = new Set(); // provider ids whose key form is open
const saving = new Set(); // provider ids with a save in flight
const cardErrors = {}; // provider id -> last save error
const drafts = {}; // provider id -> typed (unsaved) key, survives re-renders

// ---------------------------------------------------------------- theme --

function applyTheme(theme) {
  const dark =
    theme === 'dark' ||
    (!theme && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}

$('themeBtn').addEventListener('click', () => {
  const next =
    document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
  chrome.storage.local.set({ theme: next });
  applyTheme(next);
});

// ---------------------------------------------------------------- views --

function showView(id) {
  for (const view of document.querySelectorAll('.view')) {
    view.hidden = view.id !== id;
  }
  setStatus('');
}

$('openSettingsBtn').addEventListener('click', () => showView('settingsView'));
$('emptySetupBtn').addEventListener('click', () => showView('settingsView'));
$('openTemplatesBtn').addEventListener('click', () => {
  closeEditor();
  showView('templatesView');
});
for (const btn of document.querySelectorAll('[data-back]')) {
  btn.addEventListener('click', () => showView('mainView'));
}

function setStatus(text, kind = '') {
  const node = $('status');
  node.textContent = text;
  node.className = `status${kind ? ` ${kind}` : ''}`;
}

// ------------------------------------------------------------ main view --

const configuredProviders = () =>
  PROVIDER_UI.map(p => p.id).filter(id => state.keyHints[id]);

function renderMain() {
  const configured = configuredProviders();
  $('emptyState').hidden = configured.length > 0;
  $('readyState').hidden = configured.length === 0;
  if (!configured.length) return;
  renderModelSelect(configured);
  renderTemplateSelect();
}

function renderModelSelect(configured) {
  const select = $('modelSelect');
  select.replaceChildren();

  // Fall back to a configured provider if the selected one has no key.
  if (!configured.includes(state.selectedProvider)) {
    const fallback = configured[0];
    const firstModel = state.modelCache[fallback]?.models?.[0]?.id || '';
    state.selectedProvider = fallback;
    state.selectedModel = firstModel;
    chrome.storage.local.set({
      selectedProvider: fallback,
      selectedModel: firstModel,
    });
  }

  const selectedModels = state.modelCache[state.selectedProvider]?.models || [];
  if (!state.selectedModel && selectedModels.length) {
    state.selectedModel = selectedModels[0].id;
    chrome.storage.local.set({ selectedModel: state.selectedModel });
  }

  for (const id of configured) {
    const group = el('optgroup', { label: providerName(id) });
    const models = state.modelCache[id]?.models || [];
    for (const m of models) {
      group.append(
        el('option', { value: `${id}::${m.id}`, textContent: m.label || m.id })
      );
    }
    const isSelectedGroup = id === state.selectedProvider;
    if (
      isSelectedGroup &&
      state.selectedModel &&
      !models.some(m => m.id === state.selectedModel)
    ) {
      group.prepend(
        el('option', {
          value: `${id}::${state.selectedModel}`,
          textContent: `${state.selectedModel} (not found)`,
        })
      );
    }
    if (!group.children.length) {
      group.append(
        el('option', {
          value: '',
          disabled: true,
          textContent: 'No models loaded. Press Refresh',
        })
      );
    }
    select.append(group);
  }
  select.value = `${state.selectedProvider}::${state.selectedModel}`;

  const cache = state.modelCache[state.selectedProvider];
  $('modelHint').textContent = cache?.error
    ? `Couldn't refresh ${providerName(state.selectedProvider)} models: ${cache.error}`
    : '';
}

$('modelSelect').addEventListener('change', e => {
  const [provider, ...rest] = e.target.value.split('::');
  const model = rest.join('::');
  if (!provider || !model) return;
  state.selectedProvider = provider;
  state.selectedModel = model;
  chrome.storage.local.set({ selectedProvider: provider, selectedModel: model });
});

$('refreshModelsBtn').addEventListener('click', async () => {
  const btn = $('refreshModelsBtn');
  btn.disabled = true;
  btn.textContent = '↻ Refreshing…';
  const res = await sendToBackground({ type: 'models:refresh' });
  btn.disabled = false;
  btn.textContent = '↻ Refresh';
  setStatus(
    res.ok ? 'Model lists updated.' : res.error,
    res.ok ? 'success' : 'error'
  );
});

function allTemplates() {
  return [
    ...Object.entries(BUILT_IN_TEMPLATES).map(([id, t]) => ({
      id,
      ...t,
      builtIn: true,
    })),
    ...Object.entries(state.customTemplates).map(([id, t]) => ({ id, ...t })),
  ];
}

function renderTemplateSelect() {
  const select = $('templateSelect');
  select.replaceChildren(
    ...allTemplates().map(t =>
      el('option', { value: t.id, textContent: t.name })
    )
  );
  select.value = resolveSelectedTemplateId();
}

function resolveSelectedTemplateId() {
  const id = state.selectedTemplate;
  return BUILT_IN_TEMPLATES[id] || state.customTemplates[id] ? id : 'default';
}

$('templateSelect').addEventListener('change', e => {
  chrome.storage.local.set({ selectedTemplate: e.target.value });
});

// -------------------------------------------------------------- page pill --

const COMPARE_RE = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/compare\//;

async function detectPage() {
  [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const match = activeTab?.url?.match(COMPARE_RE);
  const pill = $('pagePill');
  pill.classList.toggle('ready', !!match);
  $('pageText').textContent = match
    ? `Ready on ${match[1]}/${match[2]}`
    : 'Open a GitHub "Compare & pull request" page';
  $('generateBtn').disabled = !match || generating;
}

// --------------------------------------------------------------- generate --

async function sendToTab(tabId, message) {
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch {
    // Tab was open before the extension was installed/updated: inject now.
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content.js'],
    });
    return await chrome.tabs.sendMessage(tabId, message);
  }
}

$('generateBtn').addEventListener('click', async () => {
  if (generating || !activeTab) return;
  generating = true;
  const btn = $('generateBtn');
  const label = btn.innerHTML;
  btn.disabled = true;
  btn.textContent = 'Generating…';
  setStatus(`Asking ${providerName(state.selectedProvider)}…`);
  try {
    const res = await sendToTab(activeTab.id, {
      type: 'pr-scribe:run',
      target: 'both',
    });
    if (!res?.ok) throw new Error(res?.error || 'No response from the page.');
    setStatus(
      res.truncated
        ? `Done with ${res.model}. Large diff: only the first part was used.`
        : `Done with ${res.model}. Review it on the page.`,
      'success'
    );
  } catch (err) {
    setStatus(err.message || 'Could not reach the page. Refresh it.', 'error');
  } finally {
    generating = false;
    btn.disabled = false;
    btn.innerHTML = label;
  }
});

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (
    msg?.type === 'pr-scribe:status' &&
    generating &&
    sender.tab?.id === activeTab?.id
  ) {
    setStatus(String(msg.text || ''));
  }
});

// ---------------------------------------------------------- settings view --

async function sendToBackground(message) {
  try {
    return (await chrome.runtime.sendMessage(message)) || {
      ok: false,
      error: 'No response.',
    };
  } catch {
    return { ok: false, error: 'Extension is restarting. Try again.' };
  }
}

function renderProviderCards() {
  // Re-rendering must not lose focus or what the user is typing.
  const focusedId = document.activeElement?.dataset?.provider;
  const container = $('providerCards');
  container.replaceChildren(...PROVIDER_UI.map(renderProviderCard));
  if (focusedId) {
    container.querySelector(`input[data-provider="${focusedId}"]`)?.focus();
  }
}

function renderProviderCard(p) {
  const configured = !!state.keyHints[p.id];
  const cache = state.modelCache[p.id];
  const showForm = !configured || replacing.has(p.id);

  let badge;
  if (!configured) {
    badge = el('span', { className: 'badge', textContent: 'Not set' });
  } else if (cache?.error) {
    badge = el('span', {
      className: 'badge warn',
      textContent: 'Check key',
      title: cache.error,
    });
  } else {
    const n = cache?.models?.length || 0;
    badge = el('span', {
      className: 'badge on',
      textContent: `● Connected · ${n} model${n === 1 ? '' : 's'}`,
    });
  }

  const head = el('div', { className: 'provider-head' }, [
    el('div', { className: 'provider-name', textContent: p.name }, [
      p.sub ? el('span', { className: 'provider-sub', textContent: p.sub }) : null,
    ]),
    badge,
  ]);

  const card = el('div', { className: 'card' }, [head]);

  if (configured && !showForm) {
    const region =
      p.id === 'bedrock' ? ` · ${state.bedrockRegion || 'us-east-1'}` : '';
    const removeBtn = el('button', {
      className: 'btn danger',
      textContent: 'Remove',
    });
    armConfirm(removeBtn, 'Confirm', async () => {
      const res = await sendToBackground({ type: 'key:remove', provider: p.id });
      if (!res.ok) setStatus(res.error, 'error');
    });
    card.append(
      el('div', { className: 'key-line' }, [
        el('span', {
          className: 'key-hint',
          textContent: `${state.keyHints[p.id]}${region}`,
        }),
        el('button', {
          className: 'btn',
          textContent: 'Replace',
          onclick: () => {
            replacing.add(p.id);
            renderProviderCards();
          },
        }),
        removeBtn,
      ])
    );
    if (cache?.error) {
      card.append(el('p', { className: 'error-text', textContent: cache.error }));
    }
    return card;
  }

  // Key entry form
  const input = el('input', {
    type: 'password',
    placeholder: p.placeholder,
    autocomplete: 'off',
    spellcheck: false,
    value: drafts[p.id] || '',
  });
  input.dataset.provider = p.id;
  input.setAttribute('aria-label', `${p.name} API key`);
  input.addEventListener('input', () => {
    drafts[p.id] = input.value;
  });

  let regionSelect = null;
  if (p.id === 'bedrock') {
    regionSelect = el(
      'select',
      {},
      BEDROCK_REGIONS.map(r => el('option', { value: r, textContent: r }))
    );
    regionSelect.setAttribute('aria-label', 'AWS region');
    regionSelect.value = state.bedrockRegion || 'us-east-1';
  }

  const saveBtn = el('button', {
    className: 'btn primary',
    textContent: saving.has(p.id) ? 'Checking…' : 'Save',
    disabled: saving.has(p.id),
  });
  const errorText = el('p', {
    className: 'error-text',
    textContent: cardErrors[p.id] || '',
  });

  const save = async () => {
    const key = input.value.trim();
    if (!key || saving.has(p.id)) {
      input.focus();
      return;
    }
    saving.add(p.id);
    saveBtn.disabled = true;
    saveBtn.textContent = 'Checking…';
    errorText.textContent = '';
    try {
      // Claude/Bedrock hosts are optional permissions, asked for on first use.
      if (p.origins) {
        const granted = await chrome.permissions.request({ origins: p.origins });
        if (!granted) {
          throw new Error(
            `Permission is needed to reach ${p.name}. Please allow it to continue.`
          );
        }
      }
      const res = await sendToBackground({
        type: 'key:save',
        provider: p.id,
        key,
        region: regionSelect?.value,
      });
      if (!res.ok) throw new Error(res.error);
      saving.delete(p.id);
      input.value = '';
      delete drafts[p.id];
      delete cardErrors[p.id];
      replacing.delete(p.id);
      renderProviderCards();
      setStatus(
        `${p.name} connected. ${res.count} models available.`,
        'success'
      );
      // storage.onChanged re-renders the card.
    } catch (err) {
      saving.delete(p.id);
      cardErrors[p.id] = err.message;
      // The card may have been re-rendered meanwhile; render fresh state.
      renderProviderCards();
    }
  };
  saveBtn.addEventListener('click', save);
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') save();
  });

  const row = el('div', { className: 'row' }, [input, saveBtn]);
  if (configured) {
    row.append(
      el('button', {
        className: 'btn',
        textContent: 'Cancel',
        onclick: () => {
          replacing.delete(p.id);
          delete drafts[p.id];
          delete cardErrors[p.id];
          renderProviderCards();
        },
      })
    );
  }

  card.append(
    el('div', { className: 'key-form' }, [
      regionSelect,
      row,
      errorText,
    ]),
    el('div', { className: 'card-foot' }, [
      el('span', {
        className: 'muted',
        textContent: configured ? 'Replacing saved key' : '',
      }),
      el('a', {
        href: p.keyUrl,
        target: '_blank',
        rel: 'noopener noreferrer',
        textContent: 'Get a key ↗',
      }),
    ])
  );
  return card;
}

/** Two-step button: first click arms it, second click within 3s confirms. */
function armConfirm(btn, confirmText, onConfirm) {
  const original = btn.textContent;
  let timer = null;
  btn.addEventListener('click', () => {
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

// --------------------------------------------------------- templates view --

let editingId = null;

function fieldCount(t) {
  const parts = [];
  if (t.mandatory.length) parts.push(`${t.mandatory.length} required`);
  if (t.optional.length) parts.push(`${t.optional.length} optional`);
  return parts.join(' · ') || 'No sections';
}

function renderTemplates() {
  const selectedId = resolveSelectedTemplateId();
  $('templateList').replaceChildren(
    ...allTemplates().map(t => {
      const radio = el('input', {
        type: 'radio',
        name: 'template',
        value: t.id,
        checked: t.id === selectedId,
      });
      radio.setAttribute('aria-label', t.name);
      const item = el(
        'label',
        { className: `template-item${t.id === selectedId ? ' selected' : ''}` },
        [
          radio,
          el('div', { className: 'template-meta' }, [
            el('div', { className: 'template-name', textContent: t.name }),
            el('div', {
              className: 'template-count',
              textContent: `${t.builtIn ? 'Built-in · ' : ''}${fieldCount(t)}`,
            }),
          ]),
        ]
      );
      radio.addEventListener('change', () =>
        chrome.storage.local.set({ selectedTemplate: t.id })
      );

      if (!t.builtIn) {
        const editBtn = el('button', {
          type: 'button',
          className: 'icon-btn',
          textContent: '✎',
          title: 'Edit',
          onclick: e => {
            e.preventDefault();
            openEditor(t.id);
          },
        });
        const deleteBtn = el('button', {
          type: 'button',
          className: 'icon-btn',
          textContent: '🗑',
          title: 'Delete',
        });
        deleteBtn.addEventListener('click', e => e.preventDefault());
        armConfirm(deleteBtn, 'Delete?', () => deleteTemplate(t.id));
        item.append(
          el('div', { className: 'template-actions' }, [editBtn, deleteBtn])
        );
      }
      return item;
    })
  );
  renderPreview(selectedId);
}

function renderPreview(id) {
  const t = resolveTemplate(id, state.customTemplates);
  const chips = (fields, cls) =>
    el(
      'div',
      { className: 'chips' },
      fields.map(f => el('span', { className: `chip ${cls}`, textContent: f }))
    );
  const children = [];
  if (t.mandatory.length) {
    children.push(
      el('p', { className: 'preview-label', textContent: 'Always included' }),
      chips(t.mandatory, 'required')
    );
  }
  if (t.optional.length) {
    children.push(
      el('p', { className: 'preview-label', textContent: 'When relevant' }),
      chips(t.optional, '')
    );
  }
  $('templatePreview').replaceChildren(...children);
}

function openEditor(id = null) {
  editingId = id;
  const t = id ? state.customTemplates[id] : null;
  $('editorTitle').textContent = t ? 'Edit template' : 'New template';
  $('templateName').value = t?.name || '';
  $('templateFields').value = t ? templateToText(t) : '';
  $('editorError').textContent = '';
  updateNameCount();
  $('templateEditor').hidden = false;
  $('newTemplateBtn').hidden = true;
  $('templateName').focus();
}

function closeEditor() {
  editingId = null;
  $('templateEditor').hidden = true;
  $('newTemplateBtn').hidden = false;
}

function updateNameCount() {
  $('nameCount').textContent =
    `${$('templateName').value.length}/${TEMPLATE_NAME_MAX}`;
}

async function deleteTemplate(id) {
  const customTemplates = { ...state.customTemplates };
  delete customTemplates[id];
  const update = { customTemplates };
  if (state.selectedTemplate === id) update.selectedTemplate = 'default';
  await chrome.storage.local.set(update);
}

$('newTemplateBtn').addEventListener('click', () => openEditor());
$('cancelTemplateBtn').addEventListener('click', closeEditor);
$('templateName').addEventListener('input', updateNameCount);

$('templateEditor').addEventListener('submit', async e => {
  e.preventDefault();
  const name = $('templateName').value.trim();
  const { mandatory, optional } = parseTemplateFields($('templateFields').value);
  let error = '';
  if (name.length < TEMPLATE_NAME_MIN) {
    error = `Name needs at least ${TEMPLATE_NAME_MIN} characters.`;
  } else if (name.length > TEMPLATE_NAME_MAX) {
    error = `Name can be at most ${TEMPLATE_NAME_MAX} characters.`;
  } else if (!mandatory.length && !optional.length) {
    error = 'Add at least one section, e.g. **Summary';
  }
  if (error) {
    $('editorError').textContent = error;
    return;
  }
  const id = editingId || `custom_${Date.now()}`;
  await chrome.storage.local.set({
    customTemplates: {
      ...state.customTemplates,
      [id]: { name, mandatory, optional },
    },
    selectedTemplate: id,
  });
  closeEditor();
  setStatus(`Template "${name}" saved and selected.`, 'success');
});

// ------------------------------------------------------------------ state --

const STATE_KEYS = Object.keys(state);

function renderAll() {
  applyTheme(state.theme);
  renderMain();
  renderProviderCards();
  renderTemplates();
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  let relevant = false;
  for (const [key, { newValue }] of Object.entries(changes)) {
    if (!STATE_KEYS.includes(key)) continue;
    relevant = true;
    state[key] = newValue ?? (key === 'keyHints' || key === 'modelCache' || key === 'customTemplates' ? {} : '');
  }
  if (relevant) renderAll();
});

async function init() {
  const stored = await chrome.storage.local.get(STATE_KEYS);
  state = { ...state, ...stored };
  renderAll();
  await detectPage();
  // Keep model lists fresh without blocking the UI.
  sendToBackground({ type: 'models:refresh', staleOnly: true });
}

init();
