// Runs on chatgpt.com and claude.ai. When you send a message it asks the
// extension's service worker for hub context and appends it to the message
// before it goes out. If anything goes wrong (hub off or down, no topic,
// timeout), the message is sent exactly as typed.
(() => {
  const SITES = {
    'chatgpt.com': {
      editor: ['#prompt-textarea', 'div.ProseMirror[contenteditable="true"]', 'textarea'],
      send: ['button[data-testid="send-button"]', '#composer-submit-button', 'button[aria-label="Send prompt"]'],
    },
    'claude.ai': {
      editor: ['div.ProseMirror[contenteditable="true"]', 'div[contenteditable="true"]', 'textarea'],
      send: ['button[aria-label="Send message"]', 'button[aria-label="Send Message"]', 'button[aria-label="Send"]'],
    },
  };
  const site = SITES[location.hostname] ?? SITES[location.hostname.replace(/^www\./, '')];
  if (!site) return;

  const MARK = '[context from my hub';
  const WAIT_MS = 3000;
  let bypass = false; // set while we re-send, so our own send isn't intercepted again
  let busy = false;
  let active = false; // on, with a hub URL and key: otherwise sends are never touched
  const refresh = () =>
    chrome.storage.local.get(['enabled', 'hubUrl', 'key']).then((s) => (active = s.enabled !== false && !!s.hubUrl && !!s.key), () => (active = false));
  refresh();
  chrome.storage.onChanged.addListener(refresh);

  const first = (selectors, root = document) => {
    for (const s of selectors) {
      const el = root.querySelector(s);
      if (el) return el;
    }
    return null;
  };
  const editor = () => first(site.editor);
  const sendButton = () => first(site.send);
  const textOf = (el) => (el ? ('value' in el && el.tagName === 'TEXTAREA' ? el.value : el.innerText) : '').trim();
  const inEditor = (node) => {
    const ed = editor();
    return !!ed && !!node && (ed === node || ed.contains(node));
  };

  function askContext(text) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), WAIT_MS);
      try {
        chrome.runtime.sendMessage({ type: 'hub-context', text }, (res) => {
          clearTimeout(timer);
          resolve(chrome.runtime.lastError ? null : (res?.context ?? null));
        });
      } catch {
        clearTimeout(timer); // extension reloaded: page script is orphaned
        resolve(null);
      }
    });
  }

  /** Append text at the end of the editor in a way the site's editor state notices. */
  function append(ed, text) {
    ed.focus();
    if (ed.tagName === 'TEXTAREA') {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ed, `${ed.value}\n\n${text}`);
      ed.dispatchEvent(new Event('input', { bubbles: true }));
      return;
    }
    const sel = getSelection();
    const range = document.createRange();
    range.selectNodeContents(ed);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
    // ProseMirror (both sites) handles paste reliably, including newlines.
    const dt = new DataTransfer();
    dt.setData('text/plain', `\n\n${text}`);
    const pasted = ed.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    if (pasted && !textOf(ed).includes(MARK)) document.execCommand('insertText', false, `\n\n${text}`);
  }

  function resend() {
    bypass = true;
    setTimeout(() => {
      const btn = sendButton();
      if (btn && !btn.disabled) btn.click();
      else editor()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      setTimeout(() => (bypass = false), 300);
    }, 60);
  }

  async function intercept(e) {
    if (bypass || busy || !active) return;
    const ed = editor();
    const text = textOf(ed);
    if (!text || text.includes(MARK)) return; // empty, or context already added
    e.preventDefault();
    e.stopImmediatePropagation();
    busy = true;
    try {
      const context = await askContext(text);
      if (context) append(ed, context);
    } finally {
      busy = false;
      resend();
    }
  }

  // Capture phase on window: runs before the sites' own handlers.
  window.addEventListener(
    'keydown',
    (e) => {
      if (e.key !== 'Enter' || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey || e.isComposing) return;
      if (!inEditor(e.target)) return;
      intercept(e);
    },
    true,
  );
  window.addEventListener(
    'click',
    (e) => {
      const btn = e.target instanceof Element ? e.target.closest('button') : null;
      if (!btn || btn !== sendButton()) return;
      intercept(e);
    },
    true,
  );
})();
