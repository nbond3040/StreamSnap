'use strict';
// Which anime titles can be watched dubbed and/or subbed, learned by looking at what releases exist and remembered on disk for a day.
const { createStore } = require('./jsonstore');

const store = createStore('anime-audio', { max: 3000, ttl: 24 * 3600 * 1000 });

/** { sub, dub } or null when unknown / too old. */
function get(id) { const v = store.get(id); return v ? { sub: v.sub, dub: v.dub } : null; }
function set(id, a) { store.set(id, { sub: !!a.sub, dub: !!a.dub }); }
const reset = () => store.reset();

module.exports = { get, set, reset };
