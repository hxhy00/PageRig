/**
 * Isolated world relay.
 *
 * MAIN world hooks cannot call chrome.* APIs, so they postMessage events here
 * and this script forwards them to the service worker.
 */
window.postMessage({ source: 'bb:content', type: 'READY' }, '*');

// Wake the service worker on every page load; MV3 workers are terminated when
// idle and need an event to start again.
try {
  chrome.runtime.sendMessage({ type: 'BB_WAKE' }).catch(() => {});
} catch {}

window.addEventListener('message', (event) => {
  if (event.source !== window) return;
  const data = event.data;
  if (!data || data.source !== 'bb:page') return;
  if (!chrome.runtime?.id) return;
  try {
    chrome.runtime.sendMessage({ type: 'BB_EVENT', event: data }).catch(() => {});
  } catch {
    // Extension was reloaded; this content script is orphaned.
  }
});
