// Encrypted API-key storage. Used ONLY by the background service worker.
//
// Keys are encrypted with AES-GCM using a non-extractable CryptoKey that lives
// in the extension origin's IndexedDB. chrome.storage.local only ever holds
// ciphertext, so:
//   - content scripts (which can read chrome.storage.local) never see a key,
//   - keys are not sitting in plain text in the profile's LevelDB files,
//   - the raw AES key can't be exported through JavaScript.
// This is defense in depth, not protection against malware running as the
// user: anything that fully controls the browser profile can still use it.

const DB_NAME = 'pr-scribe-vault';
const DB_STORE = 'keys';
const MASTER_KEY_ID = 'master-v1';
const SECRETS_KEY = 'secrets';
const HINTS_KEY = 'keyHints';

// Plaintext keys written by versions <= 1.7.x.
const LEGACY_KEYS = { openai: 'openaiKey', gemini: 'geminiKey' };

let masterKeyPromise = null;

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(DB_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbRequest(db, mode, fn) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(DB_STORE, mode);
    const req = fn(tx.objectStore(DB_STORE));
    tx.oncomplete = () => resolve(req.result);
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

async function loadOrCreateMasterKey() {
  const db = await openDb();
  try {
    const existing = await idbRequest(db, 'readonly', s =>
      s.get(MASTER_KEY_ID)
    );
    if (existing) return existing;
    const key = await crypto.subtle.generateKey(
      { name: 'AES-GCM', length: 256 },
      false, // non-extractable
      ['encrypt', 'decrypt']
    );
    // add() fails if another writer won the race; re-read in that case.
    try {
      await idbRequest(db, 'readwrite', s => s.add(key, MASTER_KEY_ID));
      return key;
    } catch {
      return await idbRequest(db, 'readonly', s => s.get(MASTER_KEY_ID));
    }
  } finally {
    db.close();
  }
}

function getMasterKey() {
  if (!masterKeyPromise) {
    masterKeyPromise = loadOrCreateMasterKey().catch(err => {
      masterKeyPromise = null;
      throw err;
    });
  }
  return masterKeyPromise;
}

const toB64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
const fromB64 = b64 => Uint8Array.from(atob(b64), c => c.charCodeAt(0));

async function encrypt(plaintext, provider) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    // Binding the provider name stops a ciphertext being swapped between slots.
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(provider) },
    await getMasterKey(),
    new TextEncoder().encode(plaintext)
  );
  return { v: 1, iv: toB64(iv), data: toB64(data) };
}

async function decrypt(blob, provider) {
  const plain = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: fromB64(blob.iv),
      additionalData: new TextEncoder().encode(provider),
    },
    await getMasterKey(),
    fromB64(blob.data)
  );
  return new TextDecoder().decode(plain);
}

export function keyHint(key) {
  return key.length <= 8 ? '••••' : `••••${key.slice(-4)}`;
}

export async function saveApiKey(provider, key) {
  const blob = await encrypt(key, provider);
  const { [SECRETS_KEY]: secrets = {}, [HINTS_KEY]: hints = {} } =
    await chrome.storage.local.get([SECRETS_KEY, HINTS_KEY]);
  secrets[provider] = blob;
  hints[provider] = keyHint(key);
  await chrome.storage.local.set({ [SECRETS_KEY]: secrets, [HINTS_KEY]: hints });
}

export async function removeApiKey(provider) {
  const { [SECRETS_KEY]: secrets = {}, [HINTS_KEY]: hints = {} } =
    await chrome.storage.local.get([SECRETS_KEY, HINTS_KEY]);
  delete secrets[provider];
  delete hints[provider];
  await chrome.storage.local.set({ [SECRETS_KEY]: secrets, [HINTS_KEY]: hints });
  if (LEGACY_KEYS[provider]) {
    await chrome.storage.local.remove(LEGACY_KEYS[provider]);
  }
}

/** Returns the decrypted key, or '' if none is stored / it can't be read. */
export async function getApiKey(provider) {
  const { [SECRETS_KEY]: secrets = {} } =
    await chrome.storage.local.get(SECRETS_KEY);
  if (!secrets[provider]) return '';
  try {
    return await decrypt(secrets[provider], provider);
  } catch {
    // Vault was cleared (e.g. extension data wiped). The user must re-enter it.
    return '';
  }
}

/** Moves plaintext keys from older versions into the encrypted store. */
export async function migrateLegacyKeys() {
  const legacy = await chrome.storage.local.get(Object.values(LEGACY_KEYS));
  for (const [provider, storageKey] of Object.entries(LEGACY_KEYS)) {
    const value = legacy[storageKey];
    if (typeof value !== 'string') continue;
    // Only delete the plaintext copy once the encrypted one is safely stored.
    if (value.trim()) await saveApiKey(provider, value.trim());
    await chrome.storage.local.remove(storageKey);
  }
}
