'use strict';
// Run a piece of housekeeping (saving a cache file) when nothing is playing. Saving a big cache blocks the server for tens of
// milliseconds, and every stream passes through the server, so it waits for a quiet moment (at most 10 minutes).
const health = require('./health');
const diag = require('./diag');

const waiting = new Set();
const MAX_WAIT = 10 * 60 * 1000, RETRY = 30 * 1000;

function whenIdle(name, fn, delay = 5000) {
  if (waiting.has(name)) return;
  waiting.add(name);
  const since = Date.now();
  const attempt = () => {
    if (health.active() > 0 && Date.now() - since < MAX_WAIT) { const t = setTimeout(attempt, RETRY); if (t.unref) t.unref(); return; }
    waiting.delete(name);
    diag.timeSync(`save ${name}`, fn, 10);
  };
  const t = setTimeout(attempt, delay);
  if (t.unref) t.unref();
}

module.exports = { whenIdle };
