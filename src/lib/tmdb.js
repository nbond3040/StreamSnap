'use strict';
// TMDB lookups (tmdb-core.js) with the TMDB -> IMDb id map remembered on disk: the second visit to anyone's
// page is nearly free.
const fs = require('fs');
const path = require('path');
const config = require('./config');
const core = require('./tmdb-core');

let idMap = null;
const idFile = () => path.join(config.dir, 'tmdb-ids.json');
function load() {
  if (idMap) return idMap;
  idMap = new Map();
  try { for (const [k, v] of JSON.parse(fs.readFileSync(idFile(), 'utf8'))) idMap.set(k, v); } catch { /* first run */ }
  return idMap;
}
function saved() {
  require('./idle').whenIdle('tmdb-ids', () => {
    try {
      fs.mkdirSync(config.dir, { recursive: true, mode: 0o700 });
      const tmp = idFile() + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify([...load().entries()].slice(-20000)), { mode: 0o600 });
      fs.renameSync(tmp, idFile());
    } catch { /* read-only home: just don't remember */ }
  });
}
core.useStore({ get map() { return load(); }, saved });

module.exports = { collectionFor: core.collectionFor, filmography: core.filmography, castOf: core.castOf,
  _cache: core._cache, _ids: () => load() };
