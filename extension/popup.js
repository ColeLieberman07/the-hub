const $ = (id) => document.getElementById(id);
const COPY = {
  ok: ['Connected', 'ok'],
  down: ['Hub unreachable: messages are sent unchanged', 'warn'],
  bad_key: ['Key rejected: update it in Options', 'warn'],
};

async function render() {
  const s = await chrome.storage.local.get(['enabled', 'hubUrl', 'key', 'status']);
  $('enabled').checked = s.enabled !== false;
  const [text, cls] = !s.hubUrl || !s.key ? ['Not set up yet: open Options', 'warn'] : s.enabled === false ? ['Off', 'muted'] : (COPY[s.status] ?? ['Checking…', 'muted']);
  $('status').textContent = text;
  $('status').className = cls;
}

$('enabled').addEventListener('change', async (e) => {
  await chrome.storage.local.set({ enabled: e.target.checked });
  render();
});
$('options').addEventListener('click', (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});
chrome.storage.onChanged.addListener(render);
render();
chrome.runtime.sendMessage({ type: 'hub-ping' }, () => render());
