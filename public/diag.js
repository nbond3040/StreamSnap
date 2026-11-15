'use strict';
/* Diagnostics from the player side: stalls, skips, re-syncs and errors go to the app's diagnostics log (Settings > Diagnostics),
   batched every few seconds. The server adds what it knew at the time (provider speed, background work) to each stall. */
const Diag = (() => {
  let queue = [], timer = null;
  function flush() {
    timer = null;
    if (!queue.length) return;
    const events = queue; queue = [];
    fetch('/api/diag', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ events }), keepalive: true }).catch(() => {});
  }
  function log(type, fields = {}) {
    queue.push({ type, ...fields });
    if (queue.length > 300) queue.shift();
    if (!timer) timer = setTimeout(flush, 5000);
  }
  addEventListener('pagehide', flush);
  return { log, flush };
})();
