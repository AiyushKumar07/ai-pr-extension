// Provider adapters. Each one can list the chat-capable models for a key and
// generate text. Runs in the background service worker only.

const REQUEST_TIMEOUT_MS = 180_000;
const LIST_TIMEOUT_MS = 20_000;

export const BEDROCK_REGIONS = [
  'us-east-1',
  'us-east-2',
  'us-west-2',
  'ca-central-1',
  'sa-east-1',
  'eu-central-1',
  'eu-west-1',
  'eu-west-2',
  'eu-west-3',
  'eu-north-1',
  'ap-south-1',
  'ap-northeast-1',
  'ap-northeast-2',
  'ap-southeast-1',
  'ap-southeast-2',
];

// Used only when a model list can't be fetched and nothing is cached.
export const FALLBACK_MODELS = {
  openai: ['gpt-5-mini', 'gpt-5', 'gpt-4.1-mini'],
  gemini: ['gemini-2.5-flash', 'gemini-2.5-pro'],
  anthropic: ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'],
  bedrock: [],
};

export class ProviderError extends Error {
  constructor(message, { status, retryable = false, cancelled = false } = {}) {
    super(message);
    this.status = status;
    this.retryable = retryable;
    this.cancelled = cancelled;
  }
}

function isValidRegion(region) {
  return /^[a-z]{2}(-gov)?-[a-z]+-\d$/.test(region || '');
}

async function request(
  url,
  { timeout = REQUEST_TIMEOUT_MS, signal, ...init } = {}
) {
  if (signal?.aborted) throw new ProviderError('Cancelled.', { cancelled: true });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  const onCancel = () => controller.abort();
  signal?.addEventListener('abort', onCancel, { once: true });
  let res;
  try {
    res = await fetch(url, {
      ...init,
      signal: controller.signal,
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
    });
  } catch (err) {
    if (signal?.aborted) {
      throw new ProviderError('Cancelled.', { cancelled: true });
    }
    if (err.name === 'AbortError') {
      throw new ProviderError('The request timed out. Try a faster model.', {
        retryable: true,
      });
    }
    throw new ProviderError('Network error. Check your connection.', {
      retryable: true,
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onCancel);
  }

  let data = null;
  const text = await res.text();
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }

  if (!res.ok) {
    const detail =
      data?.error?.message ||
      data?.message ||
      data?.Message ||
      (typeof data?.error === 'string' ? data.error : '') ||
      res.statusText;
    throw new ProviderError(friendlyHttpError(res.status, detail), {
      status: res.status,
      retryable: res.status === 429 || res.status >= 500,
    });
  }
  return data;
}

function friendlyHttpError(status, detail) {
  const clean = String(detail || '')
    // Providers echo a masked copy of the key ("sk-proj-****…abcd"); never show it.
    .replace(/\S*\*{4,}\S*/g, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
  if (status === 401) {
    return 'Invalid API key. Check that it was copied fully and is still active.';
  }
  // Gemini reports bad keys as 400 "API key not valid".
  if (status === 400 && /api key/i.test(clean)) {
    return 'Invalid API key. Check that it was copied fully and is still active.';
  }
  if (status === 403) {
    return `Access denied. ${clean || 'The key lacks permission for this.'}`;
  }
  if (status === 429) return 'Rate limited or out of credits. Try again shortly.';
  return clean || `Request failed (HTTP ${status}).`;
}

const byNewest = (a, b) => (b.created || 0) - (a.created || 0);
const byIdDesc = (a, b) =>
  b.id.localeCompare(a.id, undefined, { numeric: true });

// ---------------------------------------------------------------- OpenAI ---

const OPENAI_EXCLUDE =
  /(audio|realtime|tts|transcribe|whisper|embedding|moderation|dall-e|image|search|instruct|babbage|davinci|computer-use|sora|diarize)/i;

const openai = {
  id: 'openai',
  name: 'OpenAI',

  async listModels({ key }) {
    const data = await request('https://api.openai.com/v1/models', {
      headers: { Authorization: `Bearer ${key}` },
      timeout: LIST_TIMEOUT_MS,
    });
    let models = (data?.data || [])
      .filter(m => /^(gpt-|o\d|chatgpt-)/.test(m.id))
      .filter(m => !OPENAI_EXCLUDE.test(m.id))
      .map(m => ({ id: m.id, created: m.created }));

    // Hide dated snapshots (gpt-4o-2024-08-06) when the alias is available.
    const ids = new Set(models.map(m => m.id));
    models = models.filter(m => {
      const alias = m.id.replace(/-\d{4}-\d{2}-\d{2}$/, '');
      return alias === m.id || !ids.has(alias);
    });
    return models.sort(byNewest).map(({ id }) => ({ id }));
  },

  // Responses API: works for every current model, including -pro models that
  // chat/completions rejects. store:false keeps the diff out of OpenAI's
  // stored-response history.
  async generate({ key, model, system, prompt, signal }) {
    const data = await request('https://api.openai.com/v1/responses', {
      signal,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model,
        instructions: system,
        input: prompt,
        store: false,
      }),
    });

    let text = typeof data?.output_text === 'string' ? data.output_text : '';
    if (!text) {
      for (const item of data?.output || []) {
        if (item.type !== 'message') continue;
        for (const part of item.content || []) {
          if (part.type === 'output_text') text += part.text;
          if (part.type === 'refusal') {
            throw new ProviderError(`The model declined: ${part.refusal}`);
          }
        }
      }
    }
    if (!text && data?.status === 'incomplete') {
      throw new ProviderError(
        `Response incomplete (${data.incomplete_details?.reason || 'unknown'}).`
      );
    }
    return text;
  },
};

// ---------------------------------------------------------------- Gemini ---

const GEMINI_EXCLUDE =
  /(embedding|tts|image|live|native-audio|aqa|robotics|computer-use|veo|imagen)/i;

const gemini = {
  id: 'gemini',
  name: 'Gemini',

  async listModels({ key }) {
    const models = [];
    let pageToken = '';
    do {
      const url = new URL(
        'https://generativelanguage.googleapis.com/v1beta/models'
      );
      url.searchParams.set('pageSize', '1000');
      if (pageToken) url.searchParams.set('pageToken', pageToken);
      // Key goes in a header, never in the URL (URLs end up in logs/history).
      const data = await request(url.href, {
        headers: { 'x-goog-api-key': key },
        timeout: LIST_TIMEOUT_MS,
      });
      for (const m of data?.models || []) {
        const id = String(m.name || '').replace(/^models\//, '');
        if (!id.startsWith('gemini')) continue;
        if (GEMINI_EXCLUDE.test(id)) continue;
        if (!(m.supportedGenerationMethods || []).includes('generateContent')) {
          continue;
        }
        models.push({ id, maxTokens: m.outputTokenLimit });
      }
      pageToken = data?.nextPageToken || '';
    } while (pageToken);
    return models.sort(byIdDesc);
  },

  async generate({ key, model, system, prompt, modelInfo, signal }) {
    // Thinking models spend output tokens on reasoning, so leave headroom.
    const maxOutputTokens = Math.min(modelInfo?.maxTokens || 16384, 16384);
    const data = await request(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { maxOutputTokens },
        }),
      }
    );

    if (data?.promptFeedback?.blockReason) {
      throw new ProviderError(
        `Gemini blocked the request (${data.promptFeedback.blockReason}).`
      );
    }
    const candidate = data?.candidates?.[0];
    const text = (candidate?.content?.parts || [])
      .filter(p => !p.thought && typeof p.text === 'string')
      .map(p => p.text)
      .join('');
    if (!text && candidate?.finishReason) {
      throw new ProviderError(
        `Gemini returned no text (finish reason: ${candidate.finishReason}).`
      );
    }
    return text;
  },
};

// ------------------------------------------------------ Anthropic (Claude) ---

const ANTHROPIC_VERSION = '2026-10-21';

function anthropicHeaders(key) {
  return {
    'x-api-key': key,
    'anthropic-version': ANTHROPIC_VERSION,
    // Requests from an extension carry a chrome-extension:// Origin; the API
    // requires this opt-in for browser-originated calls. The key never leaves
    // the user's machine except to api.anthropic.com.
    'anthropic-dangerous-direct-browser-access': 'true',
  };
}

const anthropic = {
  id: 'anthropic',
  name: 'Claude',

  async listModels({ key }) {
    const models = [];
    let afterId = '';
    do {
      const url = new URL('https://api.anthropic.com/v1/models');
      url.searchParams.set('limit', '1000');
      if (afterId) url.searchParams.set('after_id', afterId);
      const data = await request(url.href, {
        headers: anthropicHeaders(key),
        timeout: LIST_TIMEOUT_MS,
      });
      for (const m of data?.data || []) {
        models.push({
          id: m.id,
          label: m.display_name || m.id,
          maxTokens: m.max_tokens,
        });
      }
      afterId = data?.has_more ? data.last_id : '';
    } while (afterId);
    return models; // API returns newest first
  },

  async generate({ key, model, system, prompt, modelInfo, signal }) {
    const data = await request('https://api.anthropic.com/v1/messages', {
      signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...anthropicHeaders(key) },
      body: JSON.stringify({
        model,
        max_tokens: Math.min(modelInfo?.maxTokens || 16000, 16000),
        system,
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    if (data?.stop_reason === 'refusal') {
      throw new ProviderError(
        data.stop_details?.explanation
          ? `Claude declined: ${data.stop_details.explanation}`
          : 'Claude declined this request.'
      );
    }
    return (data?.content || [])
      .filter(b => b.type === 'text')
      .map(b => b.text)
      .join('');
  },
};

// ---------------------------------------------------------- Amazon Bedrock ---

const BEDROCK_EXCLUDE = /(embed|rerank|image|canvas|reel|sonic|titan-tg1)/i;

function bedrockHosts(region) {
  if (!isValidRegion(region)) {
    throw new ProviderError('Choose a valid AWS region for Bedrock.');
  }
  return {
    control: `https://bedrock.${region}.amazonaws.com`,
    runtime: `https://bedrock-runtime.${region}.amazonaws.com`,
  };
}

const bedrock = {
  id: 'bedrock',
  name: 'Amazon Bedrock',

  async listModels({ key, region }) {
    const { control } = bedrockHosts(region);
    const headers = { Authorization: `Bearer ${key}` };

    const listProfiles = async () => {
      const out = [];
      let nextToken = '';
      do {
        const url = new URL(`${control}/inference-profiles`);
        url.searchParams.set('type', 'SYSTEM_DEFINED');
        url.searchParams.set('maxResults', '1000');
        if (nextToken) url.searchParams.set('nextToken', nextToken);
        const data = await request(url.href, {
          headers,
          timeout: LIST_TIMEOUT_MS,
        });
        for (const p of data?.inferenceProfileSummaries || []) {
          if (p.status && p.status !== 'ACTIVE') continue;
          if (BEDROCK_EXCLUDE.test(p.inferenceProfileId)) continue;
          out.push({
            id: p.inferenceProfileId,
            label: p.inferenceProfileName || p.inferenceProfileId,
          });
        }
        nextToken = data?.nextToken || '';
      } while (nextToken);
      return out;
    };

    const listFoundation = async () => {
      const url = new URL(`${control}/foundation-models`);
      url.searchParams.set('byOutputModality', 'TEXT');
      url.searchParams.set('byInferenceType', 'ON_DEMAND');
      const data = await request(url.href, {
        headers,
        timeout: LIST_TIMEOUT_MS,
      });
      return (data?.modelSummaries || [])
        .filter(m => (m.inputModalities || []).includes('TEXT'))
        .filter(m => m.modelLifecycle?.status !== 'LEGACY')
        .filter(m => !BEDROCK_EXCLUDE.test(m.modelId))
        .map(m => ({
          id: m.modelId,
          label: `${m.providerName ? m.providerName + ' ' : ''}${m.modelName || m.modelId}`,
        }));
    };

    const [profiles, foundation] = await Promise.allSettled([
      listProfiles(),
      listFoundation(),
    ]);
    if (profiles.status === 'rejected' && foundation.status === 'rejected') {
      throw profiles.reason;
    }
    const seen = new Set();
    const merged = [];
    for (const list of [profiles, foundation]) {
      if (list.status !== 'fulfilled') continue;
      for (const m of list.value) {
        if (seen.has(m.id)) continue;
        seen.add(m.id);
        merged.push(m);
      }
    }
    return merged.sort((a, b) => a.label.localeCompare(b.label));
  },

  async generate({ key, region, model, system, prompt, signal }) {
    const { runtime } = bedrockHosts(region);
    const call = maxTokens =>
      request(`${runtime}/model/${encodeURIComponent(model)}/converse`, {
        signal,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({
          system: [{ text: system }],
          messages: [{ role: 'user', content: [{ text: prompt }] }],
          inferenceConfig: { maxTokens },
        }),
      });

    let data;
    try {
      data = await call(8192);
    } catch (err) {
      // Older/smaller models cap output lower; retry once with a smaller cap.
      if (err.status === 400 && /max(imum)?.?tokens/i.test(err.message)) {
        data = await call(2048);
      } else {
        throw err;
      }
    }
    return (data?.output?.message?.content || [])
      .filter(c => typeof c.text === 'string')
      .map(c => c.text)
      .join('');
  },
};

export const PROVIDERS = { openai, gemini, anthropic, bedrock };

export function getProvider(id) {
  const provider = PROVIDERS[id];
  if (!provider) throw new ProviderError(`Unknown provider: ${id}`);
  return provider;
}
