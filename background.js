// Background service worker: the only place API keys are decrypted and the
// only place requests to AI providers are made. Content scripts (running on
// github.com) send page context here and get back text; they never see keys.

import {
  getApiKey,
  saveApiKey,
  removeApiKey,
  migrateLegacyKeys,
} from './lib/secure-store.js';
import {
  PROVIDERS,
  FALLBACK_MODELS,
  getProvider,
  ProviderError,
} from './lib/providers.js';
import { buildPrompt, parseOutput } from './lib/prompt.js';
import { resolveTemplate } from './lib/templates.js';

const MODEL_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_KEY_LENGTH = 4096;

// Hosts for providers that are granted at runtime (optional_host_permissions).
const OPTIONAL_ORIGINS = {
  anthropic: ['https://api.anthropic.com/*'],
  bedrock: ['https://*.amazonaws.com/*'],
};

// Sensible default per provider when the user hasn't picked a model yet.
const PREFERRED_MODELS = {
  openai: [/^gpt-5-mini$/, /^gpt-5-nano$/, /^gpt-4\.1-mini$/],
  gemini: [/^gemini-2\.5-flash$/, /^gemini-flash-latest$/, /flash/],
  anthropic: [/^claude-opus-5-5$/, /^claude-sonnet-5-5$/, /claude/],
  bedrock: [/claude-opus-5-5/, /claude-sonnet/, /claude/],
};

// ------------------------------------------------------------- helpers ---

async function getSettings() {
  return chrome.storage.local.get([
    'selectedProvider',
    'selectedModel',
    'selectedTemplate',
    'customTemplates',
    'bedrockRegion',
    'modelCache',
    'keyHints',
  ]);
}

async function ensurePermission(providerId) {
  const origins = OPTIONAL_ORIGINS[providerId];
  if (!origins) return;
  const granted = await chrome.permissions.contains({ origins });
  if (!granted) {
    throw new ProviderError(
      `Access to ${PROVIDERS[providerId].name} was not granted. Open the extension settings and save the key again.`
    );
  }
}

async function providerArgs(providerId) {
  const key = await getApiKey(providerId);
  if (!key) {
    throw new ProviderError(
      `No ${PROVIDERS[providerId].name} API key. Add one in the extension settings.`
    );
  }
  const { bedrockRegion } = await chrome.storage.local.get('bedrockRegion');
  return { key, region: bedrockRegion };
}

function pickPreferredModel(providerId, models) {
  for (const pattern of PREFERRED_MODELS[providerId] || []) {
    const match = models.find(m => pattern.test(m.id));
    if (match) return match.id;
  }
  return models[0]?.id || '';
}

async function writeModelCache(providerId, entry) {
  const { modelCache = {} } = await chrome.storage.local.get('modelCache');
  modelCache[providerId] = entry;
  await chrome.storage.local.set({ modelCache });
}

async function fetchModels(providerId, args) {
  await ensurePermission(providerId);
  const models = await getProvider(providerId).listModels(args);
  if (!models.length) {
    throw new ProviderError('The key works but no chat models are available.');
  }
  return models;
}

/** Refreshes one provider's model list. Keeps the old list if the fetch fails. */
async function refreshModels(providerId) {
  const args = await providerArgs(providerId);
  try {
    const models = await fetchModels(providerId, args);
    await writeModelCache(providerId, { models, fetchedAt: Date.now() });
    return { ok: true, count: models.length };
  } catch (err) {
    const { modelCache = {} } = await chrome.storage.local.get('modelCache');
    const previous = modelCache[providerId];
    await writeModelCache(providerId, {
      models:
        previous?.models ||
        FALLBACK_MODELS[providerId].map(id => ({ id })),
      fetchedAt: previous?.fetchedAt || 0,
      error: err.message,
    });
    throw err;
  }
}

async function refreshAll({ staleOnly = false } = {}) {
  const { keyHints = {}, modelCache = {} } = await chrome.storage.local.get([
    'keyHints',
    'modelCache',
  ]);
  const now = Date.now();
  const jobs = Object.keys(keyHints)
    .filter(id => PROVIDERS[id])
    .filter(
      id =>
        !staleOnly ||
        !modelCache[id]?.fetchedAt ||
        now - modelCache[id].fetchedAt > MODEL_CACHE_TTL_MS
    )
    .map(id => refreshModels(id).catch(() => null));
  await Promise.all(jobs);
}

// ------------------------------------------------------------ handlers ---

async function handleSaveKey({ provider, key, region }) {
  const providerId = String(provider || '');
  getProvider(providerId);
  const cleanKey = String(key || '').trim();
  if (!cleanKey || cleanKey.length > MAX_KEY_LENGTH || /\s/.test(cleanKey)) {
    throw new ProviderError('That does not look like a valid API key.');
  }

  const args = { key: cleanKey };
  if (providerId === 'bedrock') {
    args.region = String(region || '');
  }

  // Validate before saving: a key is only stored if it can list models.
  const models = await fetchModels(providerId, args);

  await saveApiKey(providerId, cleanKey);
  if (providerId === 'bedrock') {
    await chrome.storage.local.set({ bedrockRegion: args.region });
  }
  await writeModelCache(providerId, { models, fetchedAt: Date.now() });

  // Select this provider unless a usable selection already exists.
  const { selectedProvider, selectedModel, keyHints = {} } =
    await getSettings();
  const keepCurrent =
    selectedProvider &&
    keyHints[selectedProvider] &&
    (selectedProvider !== providerId ||
      models.some(m => m.id === selectedModel));
  if (!keepCurrent) {
    await chrome.storage.local.set({
      selectedProvider: providerId,
      selectedModel: pickPreferredModel(providerId, models),
    });
  }
  return { count: models.length };
}

async function handleRemoveKey({ provider }) {
  const providerId = String(provider || '');
  getProvider(providerId);
  await removeApiKey(providerId);
  const { modelCache = {}, selectedProvider } = await getSettings();
  delete modelCache[providerId];
  await chrome.storage.local.set({ modelCache });
  if (selectedProvider === providerId) {
    await chrome.storage.local.remove(['selectedProvider', 'selectedModel']);
  }
  const origins = OPTIONAL_ORIGINS[providerId];
  if (origins) await chrome.permissions.remove({ origins }).catch(() => {});
  return {};
}

// In-flight generations, so the page or popup can cancel one.
const running = new Map(); // runId -> { controller, tabId }

async function handleGenerate({ target, context, runId }, sender) {
  const id = typeof runId === 'string' ? runId.slice(0, 64) : '';
  const controller = new AbortController();
  if (id) running.set(id, { controller, tabId: sender.tab?.id });
  try {
    return await generate({ target, context, signal: controller.signal });
  } finally {
    if (id) running.delete(id);
  }
}

function handleCancel({ runId }, sender) {
  const entry = running.get(String(runId || ''));
  // A tab may only cancel its own run; our own pages may cancel any.
  if (entry && (isExtensionPage(sender) || entry.tabId === sender.tab?.id)) {
    entry.controller.abort();
  }
  return {};
}

async function generate({ target, context, signal }) {
  if (!['both', 'title', 'body'].includes(target)) {
    throw new ProviderError('Invalid request.');
  }
  if (!context || typeof context.diff !== 'string' || !context.diff.trim()) {
    throw new ProviderError(
      'No code changes found on this page. Make sure the compare view shows a diff.'
    );
  }

  const settings = await getSettings();
  const providerId = settings.selectedProvider;
  const model = settings.selectedModel;
  if (!providerId || !PROVIDERS[providerId] || !model) {
    throw new ProviderError(
      'Pick a model first: open the extension and add an API key.'
    );
  }

  await ensurePermission(providerId);
  const args = await providerArgs(providerId);
  const modelInfo = settings.modelCache?.[providerId]?.models?.find(
    m => m.id === model
  );
  const template = resolveTemplate(
    settings.selectedTemplate,
    settings.customTemplates
  );
  const { system, prompt, truncated } = buildPrompt({
    target,
    context,
    template,
  });

  const text = await getProvider(providerId).generate({
    ...args,
    model,
    modelInfo,
    system,
    prompt,
    signal,
  });
  const result = parseOutput(text, target);
  if (!result.title && !result.body) {
    throw new ProviderError('The model returned an empty response. Try again.');
  }
  return {
    ...result,
    truncated,
    provider: PROVIDERS[providerId].name,
    model,
  };
}

// ------------------------------------------------------ message router ---

// Our own pages (popup) have a chrome-extension://<our id>/ URL; content
// scripts always report the web page's URL, so they can never match this.
function isExtensionPage(sender) {
  return (
    sender.id === chrome.runtime.id &&
    typeof sender.url === 'string' &&
    sender.url.startsWith(chrome.runtime.getURL(''))
  );
}

function isGitHubTab(sender) {
  if (sender.id !== chrome.runtime.id || !sender.tab || !sender.url) {
    return false;
  }
  try {
    return new URL(sender.url).origin === 'https://github.com';
  } catch {
    return false;
  }
}

const ROUTES = {
  // Key management: the extension's own pages only. Content scripts can't
  // read, change or remove keys.
  'key:save': { allow: isExtensionPage, run: handleSaveKey },
  'key:remove': { allow: isExtensionPage, run: handleRemoveKey },
  'models:refresh': {
    allow: isExtensionPage,
    run: async ({ provider, staleOnly }) => {
      if (provider) return refreshModels(String(provider));
      await refreshAll({ staleOnly: !!staleOnly });
      return {};
    },
  },
  // Generation: GitHub tabs (inline buttons, popup-triggered runs).
  generate: {
    allow: sender => isGitHubTab(sender) || isExtensionPage(sender),
    run: handleGenerate,
  },
  'generate:cancel': {
    allow: sender => isGitHubTab(sender) || isExtensionPage(sender),
    run: handleCancel,
  },
};

// Move plaintext keys from older versions into the vault as soon as the
// worker starts; every request waits for it.
const ready = migrateLegacyKeys().catch(() => {});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const route = msg && typeof msg.type === 'string' && ROUTES[msg.type];
  if (!route) return false; // e.g. status broadcasts meant for the popup
  if (!route.allow(sender)) {
    sendResponse({ ok: false, error: 'Not allowed.' });
    return false;
  }
  ready
    .then(() => route.run(msg, sender))
    .then(data => sendResponse({ ok: true, ...data }))
    .catch(err =>
      sendResponse({
        ok: false,
        cancelled: !!err?.cancelled,
        error:
          err instanceof ProviderError
            ? err.message
            : 'Something went wrong. Please try again.',
      })
    );
  return true; // async response
});

// ----------------------------------------------------------- lifecycle ---

async function injectIntoOpenGitHubTabs() {
  // Content scripts aren't added to tabs that were open before install/update.
  const tabs = await chrome.tabs.query({ url: 'https://github.com/*' });
  await Promise.all(
    tabs.map(tab =>
      chrome.scripting
        .executeScript({ target: { tabId: tab.id }, files: ['content.js'] })
        .catch(() => {})
    )
  );
}

chrome.runtime.onInstalled.addListener(async () => {
  await ready;
  await injectIntoOpenGitHubTabs().catch(() => {});
  await refreshAll().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  refreshAll({ staleOnly: true }).catch(() => {});
});
