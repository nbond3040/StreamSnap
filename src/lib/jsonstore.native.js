'use strict';
// The phone's version of jsonstore.js (Metro picks this file there): the same small remembered maps, kept in the app's own storage.
// mobile/memory.js connects that storage before anything is read; writes are gathered for two seconds.
const stores = new Map();
let write = null;
function createStore(name, { max = 3000, ttl = 24 * 3600 * 1000 } = {}) {
  let map = new Map(), timer = null;
  const save = () => { if (!write || timer) return; timer = setTimeout(() => { timer = null; write(name, JSON.stringify([...map.entries()])); }, 2000); if (timer.unref) timer.unref(); };
  const api = {
    get(k) { const v = map.get(k); return v && Date.now() - v.at < (v.ttl || ttl) ? v.value : undefined; },
    set(k, value, customTtl) { map.delete(k); map.set(k, { value, at: Date.now(), ttl: customTtl }); while (map.size > max) map.delete(map.keys().next().value); save(); },
    reset() { map = new Map(); },
    flushed: () => Promise.resolve(),
    _load(text) { try { map = new Map([...JSON.parse(text), ...map]); } catch { /* nothing kept yet */ } },
  };
  stores.set(name, api);
  return api;
}
/** @param read  async (name) => text | null   @param save  (name, text) => void */
async function connect(read, save) {
  await Promise.all([...stores].map(async ([name, store]) => { const text = await read(name); if (text) store._load(text); }));
  write = save;
}
module.exports = { createStore, connect };
