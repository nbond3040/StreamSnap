'use strict';
// Anime catalog and episode lists from the Stremio Kitsu addon (Kitsu is the largest open anime database; its ids, "kitsu:123" for a show and
// "kitsu:123:5" for episode 5, are what Torrentio's anime providers (Nyaa, TokyoTosho, AniDex) are searched with).
const { imdbOf } = require('./anime');
const { episodesOf } = require('../../public/animeshow');
const { connect, isFilm, isSide, listAt, nextAt } = require('./animeshows');
const BASE = () => process.env.STREAMSNAP_KITSU_URL || 'https://anime-kitsu.strem.fun';
const cache = new Map();
const TTL = 10 * 60 * 1000, MANIFEST_TTL = 6 * 3600 * 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function get(path, ttl = TTL, remember = true) {
  const hit = cache.get(path);
  if (hit && Date.now() - hit.at < ttl) return hit.value;
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await fetch(BASE() + path, { signal: AbortSignal.timeout(12000), headers: { accept: 'application/json' } });
      if (res.ok) {
        const value = await res.json();
        if (remember && ((value.metas && value.metas.length) || value.meta || value.catalogs)) { cache.delete(path); cache.set(path, { at: Date.now(), value }); while (cache.size > 300) cache.delete(cache.keys().next().value); }
        return value;
      }
      lastErr = Object.assign(new Error(`The anime catalog returned HTTP ${res.status}`), { status: res.status });
      if (res.status < 500 && res.status !== 429) break;
    } catch (e) { lastErr = new Error(`Couldn’t reach the anime catalog (${e.name === 'TimeoutError' ? 'timed out' : e.message})`); }
    if (i < 2) await sleep(400 * 2 ** i);
  }
  if (hit) return hit.value;           // stale beats an error page
  throw lastErr;
}

// What the addon offers: catalogs for trending / popular / airing / top rated, and a searchable list with genres.
const FALLBACK = [
  { type: 'anime', id: 'kitsu-anime-trending' }, { type: 'anime', id: 'kitsu-anime-popular' }, { type: 'anime', id: 'kitsu-anime-airing' },
  { type: 'anime', id: 'kitsu-anime-rating' }, { type: 'anime', id: 'kitsu-anime-list', extra: [{ name: 'search' }, { name: 'genre' }] },
];
async function catalogs() {
  try {
    const m = await get('/manifest.json', MANIFEST_TTL);
    const list = (m.catalogs || []).filter((c) => c && c.id);
    if (list.length) return list;
  } catch { /* the built-in names usually still work */ }
  return FALLBACK;
}
const takes = (c, name) => (c.extra || []).some((e) => (typeof e === 'string' ? e : e.name) === name) || (c.extraSupported || []).includes(name);

/** One title of the catalog (one season of a show, a film, an OVA) as it's sent. */
async function entry(id) {
  let body;
  try { body = await get(`/meta/anime/${id}.json`); }
  catch (e) { if (e.status !== 404) throw e; body = await get(`/meta/series/${id}.json`); }
  return body.meta || null;
}
/** Every season of a show, by its IMDb number (up to a megabyte: the short form is kept by animeshows.js instead). */
async function whole(tt) {
  try { return (await get(`/meta/series/${tt}.json`, 0, false)).meta || null; }
  catch (e) { if (e.status === 404) return null; throw e; }
}
const shows = connect({ entry, whole });

/** Cover/list item in the same shape as Cinemeta's, plus anime: true, the show's IMDb number and what it is (TV, OVA, movie...). */
function item(m) {
  const id = m.id || (m.kitsu_id ? `kitsu:${m.kitsu_id}` : '');
  if (!/^kitsu:\d+$/.test(id)) return null;
  return {
    id, type: isFilm(m) ? 'movie' : 'series', anime: true, name: m.name || m.title || id,
    poster: m.poster || '', background: m.background || '', description: m.description || '', genres: m.genres || [],
    releaseInfo: m.releaseInfo || m.year || '', imdbRating: m.imdbRating || '', runtime: m.runtime || '',
    imdb: /^tt\d+$/.test(m.imdb_id || '') ? m.imdb_id : '', kind: String(m.animeType || m.subtype || ''),
  };
}
const listed = new Map();   // the list entries sent lately: with the IMDb number at hand, a show is one request to look up

/** kind: trending | popular | airing | rating. `q` searches, `genre` filters (both use the addon's searchable list). */
async function catalog({ kind = 'trending', genre = '', q = '', skip = 0 } = {}) {
  const at = Number(skip) || 0, from = q || genre ? { kind, skip: at } : listAt(kind, at);
  const all = await catalogs();
  const list = all.find((c) => takes(c, 'search')) || all.find((c) => /list/.test(c.id));
  const byKind = all.find((c) => new RegExp(from.kind, 'i').test(c.id)) || all[0];
  const extra = [];
  let cat = byKind;
  if (q) { cat = list || byKind; extra.push(`search=${encodeURIComponent(q)}`); }
  else if (genre && list) { cat = list; extra.push(`genre=${encodeURIComponent(genre)}`); }
  if (!q && from.skip) extra.push(`skip=${from.skip}`);
  if (!cat) throw new Error('The anime catalog has no lists');
  const tail = extra.length ? `/${extra.join('&')}` : '';
  const body = await get(`/catalog/${cat.type || 'anime'}/${encodeURIComponent(cat.id)}${tail}.json`);
  const out = (body.metas || []).map(item).filter(Boolean);
  for (const m of out) { listed.delete(m.id); listed.set(m.id, { id: m.id, type: m.type, imdb: m.imdb, kind: m.kind }); }
  while (listed.size > 1500) listed.delete(listed.keys().next().value);
  out.next = q ? null : genre ? (out.length ? at + out.length : null) : nextAt(kind, at, out.length);     // (a search is one page)
  return out;
}
/** Find out which shows these entries belong to, for at most `ms`; shows.known() has the answers. */
const ensure = (ids, ms) => shows.ensure(ids.map((id) => listed.get(id) || id), ms);

/** A show or film. An entry that is one of a show's seasons gives the whole show, all its seasons in order: [{ id: 'kitsu:45857:1' (the entry's
 *  own number for it), season: 2, episode: 1, name, released, ... }]; a film has none, and an OVA or special is a title of its own. */
async function meta(id) {
  if (!/^kitsu:\d+$/.test(id)) throw new Error('invalid id');
  const show = await shows.load(id).catch(() => null);   // (the whole show couldn't be had: at least its own episodes)
  if (show) return { ...show, imdb_id: show.id, episodeCount: show.videos.length };
  const m = await entry(id);
  if (!m) return null;
  const videos = episodesOf(m, id), film = isFilm(m) || (videos.length <= 1 && (isSide(m) || !m.animeType));
  return { ...m, ...item({ ...m, id }), id, imdb_id: id, type: film ? 'movie' : 'series', anime: true, videos: film ? [] : videos, episodeCount: videos.length };
}

/** The same episode or film under its IMDb numbers, the likeliest first (anime.js); none when the catalog doesn't know. */
async function imdb(id) {
  const [show] = /^kitsu:\d+/.exec(id || '') || []; if (!show) return [];
  await entry(show);   // (fetched or remembered)
  const hit = cache.get(`/meta/anime/${show}.json`) || cache.get(`/meta/series/${show}.json`);
  return imdbOf(hit && hit.value.meta, id);
}

module.exports = { catalog, meta, imdb, catalogs, ensure, known: shows.known, related: shows.related, _cache: cache, _forget() { cache.clear(); listed.clear(); shows._forget(); } };
