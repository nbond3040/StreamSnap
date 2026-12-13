'use strict';
// A small remembered-on-disk map with an expiry per entry, for lookups that rarely change (relations between anime, availability...).
const fs = require('fs');
const path = require('path');
const config = require('./config');

function createStore(name, { max = 3000, ttl = 24 * 3600 * 1000 } = {}) {
  let map = null;
  const file = () => path.join(config.dir, `${name}.json`);
  const load = () => {
    if (map) return map;
    map = new Map();
    try { for (const [k, v] of JSON.parse(fs.readFileSync(file(), 'utf8'))) map.set(k, v); } catch { /* first run */ }
    return map;
  };
  // Only the copy is made on the spot; writing it goes on in the background. A synchronous write took up to 2.5 s once (the disk
  // busy), and the server runs where the window's main thread does: everything stopped for that long.
  let writing = null, again = false;
  const write = () => {
    if (writing) { again = true; return; }
    let text; try { text = JSON.stringify([...load().entries()]); } catch { return; }
    const tmp = file() + '.tmp', t0 = Date.now();
    writing = fs.promises.mkdir(config.dir, { recursive: true, mode: 0o700 })
      .then(() => fs.promises.writeFile(tmp, text, { mode: 0o600 })).then(() => fs.promises.rename(tmp, file()))
      .then(() => { const ms = Date.now() - t0; if (ms > 1000) require('./diag').log('slow.write', { name, ms, kb: Math.round(text.length / 1024) }); })
      .catch(() => { /* a read-only home: just don't remember */ })
      .finally(() => { writing = null; if (again) { again = false; write(); } });
  };
  const save = () => require('./idle').whenIdle(name, write);
  return {
    get(k) { const v = load().get(k); return v && Date.now() - v.at < (v.ttl || ttl) ? v.value : undefined; },
    set(k, value, customTtl) { const m = load(); m.delete(k); m.set(k, { value, at: Date.now(), ttl: customTtl }); while (m.size > max) m.delete(m.keys().next().value); save(); },
    reset() { map = null; },
    /** (tests) resolves once a background write in progress has finished */
    flushed() { return writing || Promise.resolve(); },
  };
}
module.exports = { createStore };
