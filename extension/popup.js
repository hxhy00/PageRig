const daemonInput = document.getElementById('daemon-url');
let daemonLoaded = false;
let pinned = false;

function hostOf(url) {
  if (!url) return '';
  try {
    return new URL(url).host || url;
  } catch {
    return url;
  }
}

function displayAddr(url) {
  // Show "host:port": the ws:// scheme and /ext path are implementation detail.
  return String(url || '')
    .replace(/^wss?:\/\//, '')
    .replace(/\/ext\/?$/, '');
}

function setCard(tab) {
  const title = tab?.title || '';
  const url = tab?.url || '';
  const card = document.getElementById('page-card');
  card.classList.toggle('card-empty', !title && !url);
  document.getElementById('page-title').textContent = title || (url ? hostOf(url) : '没有可用的标签页');
  document.getElementById('page-host').textContent = url ? hostOf(url) : '在浏览器里打开任意页面即可';
}

async function render(status, activeTab) {
  const connected = Boolean(status?.connected);
  const ready = document.body;
  ready.dataset.ready = connected ? '1' : '0';
  document.getElementById('state').textContent = connected ? '已就绪' : '未连接';

  const boundId = status?.boundTabId || null;
  pinned = Boolean(boundId);
  let shown = activeTab;
  if (boundId) {
    shown = (await chrome.tabs.get(boundId).catch(() => null)) || activeTab;
  }

  document.getElementById('page-label').textContent = boundId ? '默认目标' : '当前标签页';
  document.getElementById('page-badge').textContent = boundId ? '已固定' : '';
  setCard(shown);

  const pin = document.getElementById('pin');
  pin.textContent = boundId ? '取消固定' : '固定为默认页面';
  pin.disabled = !connected;

  const hint = document.getElementById('hint');
  if (!connected) {
    document.getElementById('page-title').textContent = '本地服务未连接';
    document.getElementById('page-host').textContent = '启动 PageRig 后会自动恢复';
    hint.textContent = '启动本地服务后，这里会显示可操作的标签页。';
  } else {
    hint.textContent = boundId
      ? '已固定：不带 --tab 的命令都作用于这个页面；其它页面仍可用 --tab 直接操作。'
      : '命令默认作用于这个标签页；其它标签页用 --tab 指定即可，无需切换。';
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
    chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []),
  ]);
  await render(status, tabs?.[0] || null);
}

document.getElementById('pin').addEventListener('click', async () => {
  const pin = document.getElementById('pin');
  pin.disabled = true;
  await chrome.runtime
    .sendMessage(pinned ? { type: 'BB_BIND_ACTIVE', clear: true } : { type: 'BB_BIND_ACTIVE' })
    .catch(() => null);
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
