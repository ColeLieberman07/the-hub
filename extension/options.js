const $ = (id) => document.getElementById(id);

chrome.storage.local.get(['hubUrl', 'key', 'enabled']).then((s) => {
  $('hubUrl').value = s.hubUrl ?? '';
  $('key').value = s.key ?? '';
  $('enabled').checked = s.enabled !== false;
});

$('form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const hubUrl = $('hubUrl').value.trim().replace(/\/+$/, '');
  const key = $('key').value.trim();
  if (!/^https:\/\//.test(hubUrl) && !/^http:\/\/localhost(:\d+)?$/.test(hubUrl)) {
    $('result').textContent = 'Use an https:// URL.';
    return;
  }
  await chrome.storage.local.set({ hubUrl, key, enabled: $('enabled').checked });
  $('result').textContent = 'Testing…';
  chrome.runtime.sendMessage({ type: 'hub-ping' }, (s) => {
    $('result').textContent = s?.status === 'ok' ? 'Saved. Connected.' : s?.status === 'bad_key' ? 'Saved, but the hub rejected this key.' : 'Saved, but the hub is unreachable.';
  });
});
