// Content script for github.com.
// - Reads the PR context (commits + diff) from the compare page.
// - Adds small ✨ buttons inside the title and description fields to
//   generate/regenerate just that field.
// - Fills fields with the result and offers Undo.
// It never sees API keys: generation happens in the background worker.

(() => {
  const MAX_DIFF_CHARS = 120_000;
  const BTN_SIZE = 28;

  // An older copy of this script (from before an extension update) may still
  // be running in this tab. Tell it to remove its UI, then take over.
  window.dispatchEvent(new Event('pr-scribe:takeover'));

  const TITLE_SELECTORS = [
    '#pull_request_title',
    'input[name="pull_request[title]"]',
  ];
  const BODY_SELECTORS = [
    '#pull_request_body',
    'textarea[name="pull_request[body]"]',
  ];

  const IGNORED_EXTENSIONS = new Set([
    '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.svg', '.ico', '.webp',
    '.woff', '.woff2', '.ttf', '.eot', '.otf',
    '.mp4', '.mov', '.avi', '.wmv', '.mp3', '.wav', '.ogg',
    '.zip', '.rar', '.tar', '.gz', '.pdf',
    '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  ]);

  let busy = false;
  let alive = true;

  // ------------------------------------------------------------ page data --

  const isComparePage = () => /^\/[^/]+\/[^/]+\/compare\//.test(location.pathname);

  function firstMatch(selectors, tag) {
    for (const sel of selectors) {
      const el = document.querySelector(sel);
      if (el && el.tagName === tag) return el;
    }
    return null;
  }

  function findFields() {
    return {
      title: firstMatch(TITLE_SELECTORS, 'INPUT'),
      body: firstMatch(BODY_SELECTORS, 'TEXTAREA'),
    };
  }

  const text = el => (el ? el.textContent.trim() : '');

  function parseCommits() {
    const commits = [];
    const push = (title, body) => {
      if (title) commits.push({ title, body });
    };

    const rows = document.querySelectorAll('.Box-row.js-commits-list-item');
    if (rows.length) {
      rows.forEach(row =>
        push(
          text(row.querySelector('.Link--primary.text-bold.js-navigation-open')),
          text(row.querySelector('.Details-content--hidden pre'))
        )
      );
      return commits;
    }

    const items = document.querySelectorAll(
      '[data-testid="commit-row"], .TimelineItem-body'
    );
    items.forEach(item =>
      push(
        text(
          item.querySelector(
            '[data-testid="commit-title"], .commit-title, .message'
          )
        ),
        text(
          item.querySelector(
            '[data-testid="commit-message"], .commit-desc, pre'
          )
        )
      )
    );
    return commits;
  }

  function parseDiffFromDom() {
    return [...document.querySelectorAll('.file-header')]
      .map(header => {
        const filename = header.querySelector('.file-info a')?.title?.trim();
        if (!filename) return null;
        const dot = filename.lastIndexOf('.');
        if (dot > -1 && IGNORED_EXTENSIONS.has(filename.slice(dot).toLowerCase())) {
          return null;
        }
        const table = header.nextElementSibling?.querySelector('.js-diff-table');
        if (!table) return null;
        return `File: ${filename}\n${table.innerText}`;
      })
      .filter(Boolean)
      .join('\n\n');
  }

  // If GitHub's markup changes, fall back to the raw .diff for this compare.
  async function fetchRawDiff() {
    const m = location.pathname.match(/^\/([^/]+)\/([^/]+)\/compare\/(.+)$/);
    if (!m) return '';
    try {
      const res = await fetch(`/${m[1]}/${m[2]}/compare/${m[3]}.diff`, {
        credentials: 'same-origin',
      });
      const type = res.headers.get('content-type') || '';
      if (!res.ok || type.includes('text/html')) return '';
      return await res.text();
    } catch {
      return '';
    }
  }

  async function collectContext(fields) {
    let diff = parseDiffFromDom();
    if (!diff.trim()) diff = await fetchRawDiff();
    const diffTruncated = diff.length > MAX_DIFF_CHARS;
    return {
      commits: parseCommits(),
      diff: diffTruncated ? diff.slice(0, MAX_DIFF_CHARS) : diff,
      diffTruncated,
      currentTitle: fields.title?.value || '',
      currentBody: fields.body?.value || '',
    };
  }

  // Works for plain inputs and for React-controlled ones.
  function setFieldValue(el, value) {
    const proto =
      el.tagName === 'TEXTAREA'
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // ----------------------------------------------------------- messaging --

  async function askBackground(message) {
    if (!chrome.runtime?.id) {
      throw new Error('The extension was updated. Refresh this page.');
    }
    let res;
    try {
      res = await chrome.runtime.sendMessage(message);
    } catch {
      throw new Error('The extension was updated. Refresh this page.');
    }
    if (!res) throw new Error('No response from the extension.');
    if (!res.ok) throw new Error(res.error || 'Generation failed.');
    return res;
  }

  function reportStatus(message) {
    try {
      chrome.runtime.sendMessage({ type: 'pr-scribe:status', text: message })
        .catch(() => {});
    } catch {
      // Popup closed or extension reloaded; nothing to update.
    }
  }

  // ------------------------------------------------------------ generate --

  const LABELS = { both: 'title and description', title: 'title', body: 'description' };

  async function run(target, onStatus = () => {}) {
    if (busy) throw new Error('Already generating. Please wait.');
    const fields = findFields();
    if ((target === 'both' || target === 'title') && !fields.title) {
      throw new Error('Open "Create pull request" on a compare page first.');
    }
    if ((target === 'both' || target === 'body') && !fields.body) {
      throw new Error('Open "Create pull request" on a compare page first.');
    }

    setBusy(true, target);
    try {
      onStatus('Reading commits and diff…');
      const context = await collectContext(fields);
      if (!context.diff.trim()) {
        throw new Error('No code changes found. Make sure the diff is visible.');
      }
      onStatus(`Writing the ${LABELS[target]}…`);
      const res = await askBackground({ type: 'generate', target, context });

      const previous = [];
      if (res.title && fields.title && target !== 'body') {
        previous.push([fields.title, fields.title.value]);
        setFieldValue(fields.title, res.title);
      }
      if (res.body && fields.body && target !== 'title') {
        previous.push([fields.body, fields.body.value]);
        setFieldValue(fields.body, res.body);
      }
      const undo = () => previous.forEach(([el, v]) => setFieldValue(el, v));
      return { ...res, undo };
    } finally {
      setBusy(false);
    }
  }

  // ---------------------------------------------------------- inline UI --

  const SPARKLE =
    '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M7.53 1.28a.5.5 0 0 1 .94 0l1.1 3.05a2 2 0 0 0 1.2 1.2l3.05 1.1a.5.5 0 0 1 0 .94l-3.05 1.1a2 2 0 0 0-1.2 1.2l-1.1 3.05a.5.5 0 0 1-.94 0l-1.1-3.05a2 2 0 0 0-1.2-1.2l-3.05-1.1a.5.5 0 0 1 0-.94l3.05-1.1a2 2 0 0 0 1.2-1.2z"/></svg>';
  const SPINNER =
    '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" class="spin"><circle cx="8" cy="8" r="6" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="28" stroke-dashoffset="10" stroke-linecap="round"/></svg>';

  const STYLES = `
    :host { all: initial; }
    .btn {
      position: absolute; width: ${BTN_SIZE}px; height: ${BTN_SIZE}px; padding: 0;
      display: none; align-items: center; justify-content: center;
      border-radius: 6px; cursor: pointer;
      border: 1px solid var(--borderColor-default, #d0d7de);
      background: var(--bgColor-default, #ffffff);
      color: var(--fgColor-done, #8250df);
      box-shadow: 0 1px 2px rgba(31, 35, 40, 0.08);
      transition: background 120ms, transform 120ms;
    }
    .btn.show { display: flex; }
    .btn:hover { background: var(--bgColor-muted, #f6f8fa); transform: scale(1.06); }
    .btn:focus-visible { outline: 2px solid var(--focus-outlineColor, #0969da); outline-offset: 1px; }
    .btn[disabled] { cursor: progress; transform: none; }
    .spin { animation: spin 0.8s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
    .toast {
      position: absolute; transform: translate(-100%, -100%); max-width: 460px; white-space: nowrap;
      display: flex; align-items: center; gap: 12px; padding: 8px 12px; border-radius: 8px;
      font: 500 12px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif;
      color: #ffffff; background: #1f2328; box-shadow: 0 8px 24px rgba(31, 35, 40, 0.24);
    }
    .toast.error { background: #cf222e; }
    .toast .msg { flex: 1; overflow: hidden; text-overflow: ellipsis; }
    .toast.error { white-space: normal; min-width: 240px; }
    .toast button {
      all: unset; cursor: pointer; font-weight: 700; text-decoration: underline;
      text-underline-offset: 2px; white-space: nowrap;
    }
  `;

  const host = document.createElement('div');
  host.style.cssText =
    'position:absolute;top:0;left:0;width:0;height:0;z-index:2147483000;';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = `<style>${STYLES}</style>`;

  function makeButton(target, label) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn';
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.innerHTML = SPARKLE;
    btn.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      runInline(target, btn);
    });
    root.appendChild(btn);
    return btn;
  }

  const buttons = {
    title: makeButton('title', 'Generate title with AI'),
    body: makeButton('body', 'Generate description with AI'),
  };
  let toastEl = null;
  let toastTimer = null;
  let toastAnchor = null;

  function setBusy(value, target) {
    busy = value;
    for (const [key, btn] of Object.entries(buttons)) {
      btn.disabled = value;
      const spinning = value && (target === 'both' || target === key);
      btn.innerHTML = spinning ? SPINNER : SPARKLE;
    }
  }

  function hideToast() {
    clearTimeout(toastTimer);
    toastEl?.remove();
    toastEl = null;
    toastAnchor = null;
  }

  function showToast(anchor, message, { error = false, undo } = {}) {
    hideToast();
    toastEl = document.createElement('div');
    toastEl.className = `toast${error ? ' error' : ''}`;
    toastEl.setAttribute('role', error ? 'alert' : 'status');
    const msg = document.createElement('span');
    msg.className = 'msg';
    msg.textContent = message;
    toastEl.appendChild(msg);
    if (undo) {
      const undoBtn = document.createElement('button');
      undoBtn.type = 'button';
      undoBtn.textContent = 'Undo';
      undoBtn.addEventListener('click', () => {
        undo();
        hideToast();
      });
      toastEl.appendChild(undoBtn);
    }
    const close = document.createElement('button');
    close.type = 'button';
    close.textContent = '✕';
    close.setAttribute('aria-label', 'Dismiss');
    close.addEventListener('click', hideToast);
    toastEl.appendChild(close);
    root.appendChild(toastEl);
    toastAnchor = anchor;
    position();
    toastTimer = setTimeout(hideToast, error ? 10000 : 8000);
  }

  function successMessage(res, target) {
    let msg = `${LABELS[target][0].toUpperCase()}${LABELS[target].slice(1)} updated · ${res.model}`;
    if (res.truncated) msg += ' (large diff: only the first part was used)';
    return msg;
  }

  async function runInline(target, btn) {
    hideToast();
    try {
      const res = await run(target);
      showToast(btn, successMessage(res, target), { undo: res.undo });
    } catch (err) {
      showToast(btn, err.message, { error: true });
    }
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 40 && rect.height > 10;
  }

  function reservePadding(el) {
    if (el.dataset.prScribePadded) return;
    const current = parseFloat(getComputedStyle(el).paddingRight) || 0;
    if (current < BTN_SIZE + 10) {
      el.style.paddingRight = `${BTN_SIZE + 12}px`;
    }
    el.dataset.prScribePadded = '1';
  }

  function placeButton(btn, field, kind) {
    if (!isComparePage() || !isVisible(field)) {
      btn.classList.remove('show');
      return;
    }
    reservePadding(field);
    const rect = field.getBoundingClientRect();
    const top =
      kind === 'title'
        ? rect.top + (rect.height - BTN_SIZE) / 2
        : rect.top + 8;
    btn.style.top = `${top + window.scrollY}px`;
    btn.style.left = `${rect.right - BTN_SIZE - 6 + window.scrollX}px`;
    btn.classList.add('show');
  }

  function position() {
    if (!alive) return;
    if (!host.isConnected && document.body) document.body.appendChild(host);
    const fields = findFields();
    placeButton(buttons.title, fields.title, 'title');
    placeButton(buttons.body, fields.body, 'body');

    if (toastEl && toastAnchor) {
      if (!toastAnchor.classList.contains('show')) {
        // Anchor hidden (e.g. Preview tab): pin the toast near the top-right.
        toastEl.style.position = 'fixed';
        toastEl.style.top = `${16 + toastEl.offsetHeight}px`;
        toastEl.style.left = `${window.innerWidth - 16}px`;
      } else {
        // Sit just above the button, right-aligned, so it never covers a
        // field or the other button.
        toastEl.style.position = 'absolute';
        toastEl.style.top = `${parseFloat(toastAnchor.style.top) - 6}px`;
        toastEl.style.left = `${parseFloat(toastAnchor.style.left) + BTN_SIZE}px`;
      }
    }
  }

  let frame = 0;
  const schedule = () => {
    if (!frame) {
      frame = requestAnimationFrame(() => {
        frame = 0;
        position();
      });
    }
  };

  // Cheap periodic check covers GitHub's in-app navigation and the form
  // opening/closing; scroll/resize keep the buttons glued to the fields.
  const interval = setInterval(position, 500);
  window.addEventListener('scroll', schedule, { capture: true, passive: true });
  window.addEventListener('resize', schedule, { passive: true });

  // ------------------------------------------------- popup-triggered runs --

  function onMessage(msg, sender, sendResponse) {
    if (sender.id !== chrome.runtime.id || msg?.type !== 'pr-scribe:run') {
      return false;
    }
    const target = ['both', 'title', 'body'].includes(msg.target)
      ? msg.target
      : 'both';
    hideToast();
    run(target, reportStatus)
      .then(res => {
        const anchor =
          target === 'title' ? buttons.title : buttons.body;
        showToast(anchor, successMessage(res, target), { undo: res.undo });
        sendResponse({ ok: true, model: res.model, truncated: res.truncated });
      })
      .catch(err => sendResponse({ ok: false, error: err.message }));
    return true;
  }
  chrome.runtime.onMessage.addListener(onMessage);

  // ------------------------------------------------------------- teardown --

  function teardown() {
    alive = false;
    clearInterval(interval);
    window.removeEventListener('scroll', schedule, { capture: true });
    window.removeEventListener('resize', schedule);
    window.removeEventListener('pr-scribe:takeover', teardown);
    try {
      chrome.runtime.onMessage.removeListener(onMessage);
    } catch {
      // Context already invalidated.
    }
    host.remove();
  }
  window.addEventListener('pr-scribe:takeover', teardown);

  position();
})();
