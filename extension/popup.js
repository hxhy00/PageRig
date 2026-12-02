async function refresh() {
  const status = await chrome.runtime.sendMessage({ type: 'BB_GET_STATUS' }).catch(() => null);
  document.getElementById('connected').textContent = status?.connected ? '已连接' : '未连接';
  document.getElementById('tab').textContent = status?.boundTabId ?? '--';
  document.getElementById('net').textContent = status?.net ?? '--';
  document.getElementById('con').textContent = status?.console ?? '--';
}

document.getElementById('refresh').addEventListener('click', refresh);
refresh();
setInterval(refresh, 2000);
