const daemonInput = document.getElementById('daemon-url');
let daemonLoaded = false;

async function refresh() {
  const status = await chrome.runtime.sendMessage({ type: 'BB_GET_STATUS' }).catch(() => null);
  document.getElementById('connected').textContent = status?.connected ? '已连接' : '未连接';
  document.getElementById('tab').textContent = status?.boundTabId ?? '--';
  const boundUrl = status?.boundUrl || status?.boundTitle || '';
  document.getElementById('bound-url').textContent = boundUrl.length > 60 ? `${boundUrl.slice(0, 60)}...` : boundUrl || '--';
  // Fill the field once only: a 2s refresh must not overwrite what is being typed.
  if (!daemonLoaded && status?.daemonUrl) {
    daemonInput.value = status.daemonUrl;
    daemonLoaded = true;
  }
  document.getElementById('net').textContent = status?.net ?? '--';
  document.getElementById('con').textContent = status?.console ?? '--';
}

document.getElementById('refresh').addEventListener('click', refresh);
document.getElementById('save-daemon').addEventListener('click', async () => {
  const url = document.getElementById('daemon-url').value.trim();
  const result = await chrome.runtime.sendMessage({ type: 'BB_SET_DAEMON', url }).catch(() => null);
  await refresh();
  if (!result?.ok) alert(result?.error || '保存失败');
});
document.getElementById('bind-active').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'BB_BIND_ACTIVE' }).catch(() => null);
  await refresh();
});
refresh();
setInterval(refresh, 2000);
