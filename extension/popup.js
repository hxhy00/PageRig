const daemonInput = document.getElementById('daemon-url');
let daemonLoaded = false;

function displayAddr(url) {
  // Show "host:port": the ws:// scheme and /ext path are implementation detail.
  return String(url || '')
    .replace(/^wss?:\/\//, '')
    .replace(/\/ext\/?$/, '');
}

function hostOf(url) {
  if (!url) return '';
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

function render(status, activeTabId) {
  const connected = Boolean(status?.connected);
  document.body.dataset.ready = connected ? '1' : '0';
  document.getElementById('state').textContent = connected ? '已就绪' : '未连接';

  const title = status?.boundTitle || '';
  const url = status?.boundUrl || '';
  const pageCard = document.getElementById('page-card');
  pageCard.classList.toggle('card-empty', !title && !url);
  document.getElementById('page-title').textContent = title || (url ? hostOf(url) : '尚未连接页面');
  document.getElementById('page-host').textContent = url ? hostOf(url) : '在任意标签页打开扩展即可连接';

  const boundId = status?.boundTabId || null;
  const sameTab = Boolean(boundId && activeTabId && boundId === activeTabId);
  const bind = document.getElementById('bind-active');
  bind.textContent = sameTab ? '已连接此页面' : boundId ? '切换到当前页面' : '连接这个页面';
  bind.disabled = !connected || sameTab;

  const activity = document.getElementById('activity');
  if (!connected) {
    activity.textContent = '本地服务未连接，页面记录暂不可用';
  } else if (!boundId) {
    activity.textContent = '连接页面后即可记录它的请求与控制台输出';
  } else {
    const parts = [];
    if (typeof status.net === 'number') parts.push(`已记录 ${status.net} 个请求`);
    if (typeof status.console === 'number') parts.push(`${status.console} 条控制台消息`);
    activity.innerHTML = parts.map((t) => `<span>${t}</span>`).join('');
  }

  // Fill the field once only: a 2s refresh must not overwrite what is being typed.
  if (!daemonLoaded && status?.daemonUrl) {
    daemonInput.value = displayAddr(status.daemonUrl);
    daemonLoaded = true;
  }
}

async function refresh() {
  const [status, tabs] = await Promise.all([
    chrome.runtime.sendMessage({ type: 'BB_GET_STATUS' }).catch(() => null),
    chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []),
  ]);
  render(status, tabs?.[0]?.id ?? null);
}

document.getElementById('bind-active').addEventListener('click', async () => {
  const button = document.getElementById('bind-active');
  button.disabled = true;
  await chrome.runtime.sendMessage({ type: 'BB_BIND_ACTIVE' }).catch(() => null);
  await refresh();
});

document.getElementById('save-daemon').addEventListener('click', async () => {
  const error = document.getElementById('error');
  error.textContent = '';
  const result = await chrome.runtime
    .sendMessage({ type: 'BB_SET_DAEMON', url: daemonInput.value.trim() })
    .catch(() => null);
  await refresh();
  if (!result?.ok) error.textContent = result?.error || '地址无效，未能保存';
});

refresh();
setInterval(refresh, 2000);
