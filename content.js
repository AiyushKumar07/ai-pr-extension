// Content script for github.com.
// - Reads the PR context (commits + diff) from the compare page.
// - Adds a small Write / Rewrite pill inside the title and description fields
//   to generate just that field.
// - Shows progress, errors and Undo in a status line at the foot of the
//   description field.
// It never sees API keys: generation happens in the background worker.

(() => {
  const MAX_DIFF_CHARS = 120_000;
  const PILL_H = 26;
  const FOOT_H = 36; // space reserved at the bottom of the description field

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

  let alive = true;
  let current = null; // { target, runId, cancelled }
  let status = null; // { kind: 'info'|'success'|'error', text, model?, undo?, errorTarget? }

  // ------------------------------------------------------------ page data --

  const COMPARE_RE = /^\/([^/]+)\/([^/]+)\/compare\/(.+)$/;
  const isComparePage = () => COMPARE_RE.test(location.pathname);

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

  function diffFiles() {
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
        return { filename, table };
      })
      .filter(Boolean);
  }

  function parseDiffFromDom() {
    return diffFiles()
      .map(f => `File: ${f.filename}\n${f.table.innerText}`)
      .join('\n\n');
  }

  // If GitHub's markup changes, fall back to the raw .diff for this compare.
  const rawDiffCache = new Map();
  function fetchRawDiff() {
    const m = location.pathname.match(COMPARE_RE);
    if (!m) return Promise.resolve('');
    const url = `/${m[1]}/${m[2]}/compare/${m[3]}.diff`;
    if (!rawDiffCache.has(url)) {
      rawDiffCache.set(
        url,
        fetch(url, { credentials: 'same-origin' })
          .then(async res => {
            const type = res.headers.get('content-type') || '';
            if (!res.ok || type.includes('text/html')) return '';
            return res.text();
          })
          .catch(() => '')
      );
    }
    return rawDiffCache.get(url);
  }

  const toInt = s => parseInt(String(s).replace(/[^\d]/g, ''), 10) || 0;

  /** Line and file counts for the popup's summary. */
  async function diffStats() {
    // 1. GitHub's own summary ("Showing 7 changed files with 214 additions
    //    and 38 deletions.") is exact even when big files are collapsed.
    const summary = [
      ...document.querySelectorAll('.toc-diff-stats, #toc, .diffstat'),
    ]
      .map(n => n.textContent.replace(/\s+/g, ' '))
      .join(' ');
    const add = summary.match(/([\d,]+)\s+additions?/i);
    const del = summary.match(/([\d,]+)\s+deletions?/i);
    const files = summary.match(/([\d,]+)\s+changed\s+files?/i);
    if (add || del) {
      return {
        additions: add ? toInt(add[1]) : 0,
        deletions: del ? toInt(del[1]) : 0,
        files: files ? toInt(files[1]) : diffFiles().length,
      };
    }
    // 2. Count lines in the raw diff.
    const raw = await fetchRawDiff();
    if (raw) {
      let additions = 0;
      let deletions = 0;
      let fileCount = 0;
      for (const line of raw.split('\n')) {
        if (line.startsWith('diff --git ')) fileCount++;
        else if (line.startsWith('+') && !line.startsWith('+++')) additions++;
        else if (line.startsWith('-') && !line.startsWith('---')) deletions++;
      }
      return { additions, deletions, files: fileCount };
    }
    // 3. Count rendered cells (may undercount lazy-loaded files).
    return {
      additions: document.querySelectorAll('td.blob-code-addition').length,
      deletions: document.querySelectorAll('td.blob-code-deletion').length,
      files: diffFiles().length,
    };
  }

  function compareInfo() {
    const m = location.pathname.match(COMPARE_RE);
    if (!m) return null;
    let spec = m[3];
    try {
      spec = decodeURIComponent(spec);
    } catch {
      // keep as is
    }
    const [base, head] = spec.includes('...') ? spec.split('...') : ['', spec];
    return { repo: `${m[1]}/${m[2]}`, base, head };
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
    if (!res.ok) {
      const err = new Error(res.error || 'Generation failed.');
      err.cancelled = !!res.cancelled;
      throw err;
    }
    return res;
  }

  /** Progress for an open popup; ignored when it is closed. */
  function broadcast(update) {
    try {
      chrome.runtime
        .sendMessage({ type: 'pr-scribe:status', ...update })
        .catch(() => {});
    } catch {
      // Extension reloaded; nothing to update.
    }
  }

  // ------------------------------------------------------------ generate --

  const LABELS = { both: 'title and description', title: 'title', body: 'description' };
  const cap = s => s[0].toUpperCase() + s.slice(1);
  const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

  const newRunId = () =>
    `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  async function run(target, runId = newRunId()) {
    if (current) throw new Error('Already writing. Please wait.');
    const fields = findFields();
    if ((target === 'both' || target === 'title') && !fields.title) {
      throw new Error('Press "Create pull request" on the page first.');
    }
    if ((target === 'both' || target === 'body') && !fields.body) {
      throw new Error('Press "Create pull request" on the page first.');
    }

    const me = { target, runId, cancelled: false };
    current = me;
    setStatus({ kind: 'info', text: 'Reading the diff and commits' });
    broadcast({ phase: 'reading', runId });
    render();
    try {
      const context = await collectContext(fields);
      if (!context.diff.trim()) {
        throw new Error('No code changes found. Make sure the diff is visible.');
      }
      const files = (context.diff.match(/^(File: |diff --git )/gm) || []).length;
      const read = `${plural(files, 'file')} and ${plural(context.commits.length, 'commit')}`;
      setStatus({ kind: 'info', text: `Writing from ${read}` });
      broadcast({ phase: 'writing', runId, read });
      render();

      const res = await askBackground({ type: 'generate', target, context, runId });
      if (me.cancelled) throw Object.assign(new Error('Cancelled.'), { cancelled: true });

      const changes = [];
      if (res.title && fields.title && target !== 'body') {
        changes.push({ el: fields.title, before: fields.title.value, after: res.title });
      }
      if (res.body && fields.body && target !== 'title') {
        changes.push({ el: fields.body, before: fields.body.value, after: res.body });
      }
      for (const c of changes) setFieldValue(c.el, c.after);
      // Undo only while the fields still hold what we wrote.
      const undo = () => {
        for (const c of changes) {
          if (c.el.value === c.after) setFieldValue(c.el, c.before);
        }
      };
      const rewrote = changes.some(c => c.before.trim());
      setStatus({
        kind: 'success',
        text: `${target === 'both' ? '' : `${cap(LABELS[target])} `}${
          rewrote ? (target === 'both' ? 'Rewritten' : 'rewritten') : target === 'both' ? 'Written' : 'written'
        } with`,
        model: res.model,
        note: res.truncated ? 'Large diff, the first part was used.' : '',
        undo,
        changes,
      });
      return { ...res, read };
    } catch (err) {
      if (err.cancelled || me.cancelled) {
        setStatus(null);
        err.cancelled = true;
      } else {
        setStatus({
          kind: 'error',
          text: `Could not write: ${err.message}`,
          errorTarget: target,
        });
      }
      throw err;
    } finally {
      current = null;
      render();
    }
  }

  function cancel() {
    if (!current) return;
    current.cancelled = true;
    askBackground({ type: 'generate:cancel', runId: current.runId }).catch(() => {});
  }

  // ---------------------------------------------------------- inline UI --

  const ICON = {
    spark:
      '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v4M12 17v4M3 12h4M17 12h4M6 6l2.5 2.5M15.5 15.5 18 18M6 18l2.5-2.5M15.5 8.5 18 6"/></svg>',
    spin:
      '<svg class="spin" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" aria-hidden="true"><path d="M12 3a9 9 0 1 0 9 9"/></svg>',
  };

  const STYLES = `
    :host { all: initial; }
    .wrap {
      --acc-soft: #DAFBE1; --acc-line: #ACEEBB; --acc-text: #116329;
      --rule: #D0D7DE; --faint: #818B98; --muted: #59636E; --dan: #CF222E;
      --bg: #FFFFFF; --focus: #0969DA;
      font: 400 12px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif;
    }
    .wrap.dark {
      --acc-soft: #12261A; --acc-line: #2E4A36; --acc-text: #7EE2A0;
      --rule: #3D444D; --faint: #6E7887; --muted: #9198A1; --dan: #F47067;
      --bg: #0D1117; --focus: #4493F8;
    }
    .pill {
      position: absolute; height: ${PILL_H}px; padding: 0 10px; box-sizing: border-box;
      display: none; align-items: center; gap: 5px; white-space: nowrap;
      border-radius: ${PILL_H / 2}px; border: 1px solid var(--acc-line);
      background: var(--acc-soft); color: var(--acc-text);
      font: inherit; font-weight: 500; cursor: pointer;
      transition: filter 120ms;
    }
    .pill.show { display: inline-flex; }
    .pill:hover:not([disabled]) { filter: brightness(0.97) saturate(1.1); }
    .wrap.dark .pill:hover:not([disabled]) { filter: brightness(1.15); }
    .pill:focus-visible, .foot button:focus-visible {
      outline: 2px solid var(--focus); outline-offset: 2px;
    }
    .pill[disabled] { cursor: not-allowed; background: transparent; border-color: var(--rule); color: var(--faint); }
    .pill.busy { cursor: progress; background: var(--acc-soft); border-color: var(--acc-line); color: var(--acc-text); }
    .spin { animation: spin 0.8s linear infinite; }
    @keyframes spin { to { transform: rotate(360deg); } }
    @media (prefers-reduced-motion: reduce) { .spin { animation-duration: 2.4s; } }
    .foot {
      position: absolute; display: none; align-items: center; gap: 8px;
      height: ${PILL_H}px; box-sizing: border-box; padding: 0 8px 0 6px;
      color: var(--muted); background: var(--bg); border-radius: 6px;
      white-space: nowrap; overflow: hidden;
    }
    .foot.show { display: flex; }
    .foot.fixed {
      position: fixed; height: auto; padding: 8px 12px; border: 1px solid var(--rule);
      box-shadow: 0 8px 24px rgba(1, 4, 9, 0.18); max-width: 420px; white-space: normal;
    }
    .foot .msg { overflow: hidden; text-overflow: ellipsis; min-width: 0; }
    .foot.fixed .msg { white-space: normal; }
    .foot .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11.5px; }
    .foot.error { color: var(--dan); }
    .foot button {
      all: unset; cursor: pointer; font-weight: 600; color: var(--acc-text);
      white-space: nowrap; border-radius: 3px;
    }
    .foot button:hover { text-decoration: underline; text-underline-offset: 2px; }
    .foot button.quiet { color: var(--muted); font-weight: 500; }
  `;

  const host = document.createElement('div');
  host.style.cssText =
    'position:absolute;top:0;left:0;width:0;height:0;z-index:2147483000;';
  const root = host.attachShadow({ mode: 'closed' });
  root.innerHTML = `<style>${STYLES}</style><div class="wrap"></div>`;
  const wrap = root.querySelector('.wrap');

  function makePill(target) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pill';
    btn.addEventListener('click', e => {
      e.preventDefault();
      e.stopPropagation();
      run(target).catch(() => {});
    });
    wrap.appendChild(btn);
    return btn;
  }

  const pills = { title: makePill('title'), body: makePill('body') };
  const foot = document.createElement('div');
  foot.className = 'foot';
  wrap.appendChild(foot);

  function setStatus(next) {
    status = next;
    renderFoot();
  }

  function renderFoot() {
    foot.replaceChildren();
    foot.className = 'foot';
    if (!status) return;
    foot.classList.add('show');
    if (status.kind === 'error') foot.classList.add('error');
    foot.setAttribute('role', status.kind === 'error' ? 'alert' : 'status');

    const msg = document.createElement('span');
    msg.className = 'msg';
    msg.textContent = status.text;
    if (status.model) {
      const model = document.createElement('span');
      model.className = 'mono';
      model.textContent = ` ${status.model}`;
      msg.append(model);
      if (status.note) msg.append(`. ${status.note}`);
    }
    msg.title = msg.textContent;
    foot.append(msg);

    if (status.kind === 'info' && current) {
      const stop = document.createElement('button');
      stop.type = 'button';
      stop.className = 'quiet';
      stop.textContent = 'Cancel';
      stop.addEventListener('click', cancel);
      foot.append(stop);
    }
    if (status.undo) {
      const undoBtn = document.createElement('button');
      undoBtn.type = 'button';
      undoBtn.textContent = 'Undo';
      undoBtn.addEventListener('click', () => {
        status.undo();
        setStatus(null);
        render();
      });
      foot.append(undoBtn);
    }
    if (status.kind === 'error') {
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'quiet';
      close.textContent = 'Dismiss';
      close.addEventListener('click', () => {
        setStatus(null);
        render();
      });
      foot.append(close);
    }
  }

  function pillState(target, field) {
    if (current) {
      const mine = current.target === 'both' || current.target === target;
      return mine
        ? { label: 'Writing', icon: 'spin', busy: true }
        : { label: field.value.trim() ? 'Rewrite' : 'Write', disabled: true };
    }
    if (status?.kind === 'error' && status.errorTarget === target) {
      return { label: 'Retry', icon: 'spark' };
    }
    return { label: field.value.trim() ? 'Rewrite' : 'Write', icon: 'spark' };
  }

  function paintPill(btn, target, field) {
    const s = pillState(target, field);
    const key = `${s.label}|${s.busy ? 1 : 0}|${s.disabled ? 1 : 0}`;
    if (btn.dataset.key === key) return;
    btn.dataset.key = key;
    btn.innerHTML = `${ICON[s.icon || 'spark']}<span></span>`;
    btn.lastChild.textContent = s.label;
    btn.disabled = !!(s.busy || s.disabled);
    btn.classList.toggle('busy', !!s.busy);
    const what = LABELS[target];
    btn.setAttribute(
      'aria-label',
      s.busy ? `Writing the ${what}` : `${s.label} the ${what} with PR Scribe`
    );
  }

  function isVisible(el) {
    if (!el || !el.isConnected) return false;
    const rect = el.getBoundingClientRect();
    return rect.width > 40 && rect.height > 10;
  }

  // Keep typed text clear of the pill and the status line.
  function reserve(el, side, px) {
    const prop = side === 'right' ? 'paddingRight' : 'paddingBottom';
    const flag = `prScribe${side}`;
    if (el.dataset[flag] === String(px)) return;
    if (!el.dataset[`${flag}Orig`]) {
      el.dataset[`${flag}Orig`] = getComputedStyle(el)[prop] || '0px';
    }
    const orig = parseFloat(el.dataset[`${flag}Orig`]) || 0;
    if (orig < px) el.style[prop] = `${px}px`;
    el.dataset[flag] = String(px);
  }

  function isDarkBehind(el) {
    let node = el;
    while (node && node.nodeType === 1) {
      const m = getComputedStyle(node).backgroundColor.match(/[\d.]+/g);
      if (m && (m.length < 4 || parseFloat(m[3]) > 0.5)) {
        const [r, g, b] = m.map(Number);
        return 0.2126 * r + 0.7152 * g + 0.0722 * b < 128;
      }
      node = node.parentElement;
    }
    return matchMedia('(prefers-color-scheme: dark)').matches;
  }

  function fieldBg(el) {
    const bg = getComputedStyle(el).backgroundColor;
    return /rgba\(.*,\s*0\)$|transparent/.test(bg) ? '' : bg;
  }

  // Drop Undo once the user edits what we wrote.
  function checkUndoStillValid() {
    if (status?.changes && !status.changes.some(c => c.el.value === c.after)) {
      setStatus(null);
    }
  }

  function render() {
    if (!alive) return;
    if (!host.isConnected && document.body) document.body.appendChild(host);
    const fields = findFields();
    const onPage = isComparePage();
    const anchor = fields.body || fields.title;
    if (anchor) {
      wrap.classList.toggle('dark', isDarkBehind(anchor));
      const bg = fieldBg(anchor);
      if (bg) wrap.style.setProperty('--bg', bg);
    }
    checkUndoStillValid();

    // Title: pill centred at the right end of the input.
    const title = fields.title;
    if (onPage && isVisible(title)) {
      paintPill(pills.title, 'title', title);
      pills.title.classList.add('show');
      reserve(title, 'right', pills.title.offsetWidth + 14);
      const r = title.getBoundingClientRect();
      pills.title.style.top = `${r.top + window.scrollY + (r.height - PILL_H) / 2}px`;
      pills.title.style.left = `${r.right + window.scrollX - pills.title.offsetWidth - 6}px`;
    } else {
      pills.title.classList.remove('show');
    }

    // Description: pill at the bottom right, status line to its left.
    const body = fields.body;
    const bodyShown = onPage && isVisible(body);
    if (bodyShown) {
      paintPill(pills.body, 'body', body);
      pills.body.classList.add('show');
      reserve(body, 'bottom', FOOT_H);
      const r = body.getBoundingClientRect();
      const top = r.bottom + window.scrollY - PILL_H - 6;
      pills.body.style.top = `${top}px`;
      pills.body.style.left = `${r.right + window.scrollX - pills.body.offsetWidth - 6}px`;
      foot.classList.remove('fixed');
      foot.style.top = `${top}px`;
      foot.style.left = `${r.left + window.scrollX + 6}px`;
      foot.style.right = 'auto';
      foot.style.maxWidth = `${Math.max(0, r.width - pills.body.offsetWidth - 24)}px`;
    } else {
      pills.body.classList.remove('show');
    }

    // No description field in view (e.g. the Preview tab): pin the status
    // to the top right of the window so Undo stays reachable.
    if (status && !bodyShown) {
      foot.classList.add('fixed');
      foot.style.top = '16px';
      foot.style.left = 'auto';
      foot.style.right = '16px';
      foot.style.maxWidth = '420px';
    }
  }

  let frame = 0;
  const schedule = () => {
    if (!frame) {
      frame = requestAnimationFrame(() => {
        frame = 0;
        render();
      });
    }
  };

  // A cheap periodic check covers GitHub's in-app navigation, the form
  // opening and closing, and typing (Write becomes Rewrite). Scroll and
  // resize keep the pills glued to the fields.
  const interval = setInterval(render, 400);
  window.addEventListener('scroll', schedule, { capture: true, passive: true });
  window.addEventListener('resize', schedule, { passive: true });
  document.addEventListener('input', schedule, { capture: true, passive: true });

  // ------------------------------------------------------- popup messages --

  function onMessage(msg, sender, sendResponse) {
    if (sender.id !== chrome.runtime.id || typeof msg?.type !== 'string') {
      return false;
    }
    if (msg.type === 'pr-scribe:stats') {
      const info = compareInfo();
      if (!info) {
        sendResponse({ ok: false });
        return false;
      }
      diffStats()
        .then(stats => {
          const fields = findFields();
          sendResponse({
            ok: true,
            ...info,
            ...stats,
            commits: parseCommits().length,
            hasForm: !!(fields.title && fields.body),
            running: current ? { target: current.target, runId: current.runId } : null,
          });
        })
        .catch(() => sendResponse({ ok: true, ...info, running: null }));
      return true;
    }
    if (msg.type === 'pr-scribe:cancel') {
      cancel();
      sendResponse({ ok: true });
      return false;
    }
    if (msg.type !== 'pr-scribe:run') return false;
    const target = ['both', 'title', 'body'].includes(msg.target)
      ? msg.target
      : 'both';
    const runId = typeof msg.runId === 'string' ? msg.runId.slice(0, 64) : undefined;
    run(target, runId)
      .then(res => {
        const done = {
          ok: true,
          model: res.model,
          provider: res.provider,
          title: res.title || '',
          truncated: !!res.truncated,
          read: res.read,
        };
        broadcast({ phase: 'done', runId, ...done });
        sendResponse(done);
      })
      .catch(err => {
        const failed = { ok: false, cancelled: !!err.cancelled, error: err.message };
        broadcast({ phase: err.cancelled ? 'cancelled' : 'error', runId, ...failed });
        sendResponse(failed);
      });
    return true;
  }
  chrome.runtime.onMessage.addListener(onMessage);

  // ------------------------------------------------------------- teardown --

  function teardown() {
    alive = false;
    clearInterval(interval);
    window.removeEventListener('scroll', schedule, { capture: true });
    window.removeEventListener('resize', schedule);
    document.removeEventListener('input', schedule, { capture: true });
    window.removeEventListener('pr-scribe:takeover', teardown);
    try {
      chrome.runtime.onMessage.removeListener(onMessage);
    } catch {
      // Context already invalidated.
    }
    host.remove();
  }
  window.addEventListener('pr-scribe:takeover', teardown);

  render();
})();
