'use strict';
const lineup = require('../src/lib/lineup');
const netlogos = require('../src/lib/netlogos');
const events = require('../src/lib/events');
const AnimeShow = require('../public/animeshow');

function indexChannels(rows) {
  const byId = new Map(rows.map(c => [c.id, c]));
  const categories = [...new Map(rows.map(c => [c.cat, { id: c.cat, name: c.category }])).values()];
  return { rows, byId, categories };
}
const built = new WeakMap();
const build = index => { if (!built.has(index)) built.set(index, lineup.build(index.categories, index.rows)); return built.get(index); };
const netRows = new WeakMap();
// The Lineup, numbered from the top as on the desktop. A row: its first copy, the network's own logo where there is a correct one
// (src/lib/netlogos.js), and its other copies (alts), which answer for the program guide when the first copy's provider has no listings.
function networks(index) {
  if (!netRows.has(index)) netRows.set(index, build(index).lineup.map((net, i) => {
    const first = index.byId.get(net.ids[0]);
    const own = netlogos.url(net.name);
    return { ...first, num: i + 1, label: net.name, group: net.group, feeds: net.ids, logo: own || first.logo, netLogo: !!own,
      alts: net.ids.slice(1, 4).map(id => index.byId.get(id)).filter(Boolean) };
  }));
  return netRows.get(index);
}
/** Channel ids as rows of the guide: a saved copy of a network stands for the network. */
function rowsOf(index, ids) {
  const net = new Map(networks(index).flatMap(r => r.feeds.map(id => [id, r])));
  return [...new Map(ids.map(id => net.get(id) || index.byId.get(id)).filter(Boolean).map(r => [r.id, r])).values()];
}
/** Is a channel (or any copy of its network) in the saved ids? */
const isSaved = (channel, saved) => (channel.feeds && !channel.start ? channel.feeds : [channel.id]).some(id => saved.has(id));

const SEPARATOR = /^\s*#{2,}|^[#=*~_\-\s]{2,}.*[#=*~_\-\s]{2,}$/;
/** The provider's groups: "US| SPORTS" is SPORTS in US. */
function groups(index) {
  const kinds = build(index).kinds, count = new Map();
  for (const c of index.rows) count.set(c.cat, (count.get(c.cat) || 0) + 1);
  // (a provider that isn't American, or names no countries, has no "other countries": its groups are the plain ones)
  const home = index.categories.some(c => (kinds[c.id] || 'standard') === 'standard');
  return index.categories.map(c => {
    const m = /^\s*([^|]{1,12}?)\s*\|\s*(.+)$/.exec(c.name);
    return { id: c.id, name: c.name, region: m ? m[1].trim().toUpperCase() : 'Other', label: m ? m[2].trim() : c.name, count: count.get(c.id),
      kind: !home && kinds[c.id] === 'foreign' ? 'standard' : kinds[c.id] || 'standard' };
  });
}
/** Every plain TV channel; with `every`, also local stations, event slots, 24/7 channels and other countries. */
function channels(index, { hidden = new Set(), every = false } = {}) {
  const off = new Set(groups(index).filter(g => hidden.has(g.name) || (!every && g.kind !== 'standard')).map(g => g.id));
  return index.rows.filter(c => !off.has(c.cat) && !SEPARATOR.test(c.name));
}
/** The Lineup's rows first, then other channels (not the Lineup's own copies). */
function find(index, query, options = {}) {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const hit = c => (c.label || c.name).toLowerCase().includes(q) || String(c.num) === q;
  const nets = networks(index).filter(hit), copies = new Set(options.every ? [] : networks(index).flatMap(r => r.feeds));
  return [...nets, ...channels(index, options).filter(c => !copies.has(c.id) && hit(c))];
}
const breath = () => new Promise(resolve => setTimeout(resolve, 0));
/** Runs `each` over a long list a slice at a time and lets the screen breathe every 25 ms: lists run to a hundred thousand channels. */
async function slices(list, each, size = 100) {
  let since = Date.now();
  for (let i = 0; i < list.length; i += size) {
    each(list.slice(i, i + size));
    if (Date.now() - since > 25) { await breath(); since = Date.now(); }
  }
}
// Games and shows on the provider's event slots, one row per event however many slots carry it (src/lib/events.js).
// Most slots are empty or over: those are left out first.
async function schedule(index, now, { schedules = {}, hidden = [], all = false } = {}) {
  const kinds = build(index).kinds, slots = [];
  await slices(index.rows.filter(c => kinds[c.cat] === 'events'), part => slots.push(...part.filter(c => {
    const p = events.parse(c.name, now), ok = p && p.status !== 'end' && p.country === 'US';
    if (ok) events.teamsOf(p.title, events.leagueOfCategory(c.category));   // (worked out here, a slice at a time, and remembered)
    return ok;
  })));
  // (each group's clock is checked against the games the leagues' own schedules list)
  const off = events.calibrate(index.categories, slots, schedules, now);
  await breath();
  const offsets = Object.fromEntries(Object.entries(off).map(([cat, v]) => [cat, v.min]));
  return events.collect(index.categories, slots, { now, hidden, all, offsets, schedules }).map(e =>
    ({ ...index.byId.get(e.feeds[0]), id: 'event:' + e.id, title: e.title, label: e.title, group: e.sportLabel, sport: e.sport, major: e.major,
      start: e.start, end: e.end, timed: e.timeKnown, feeds: e.feeds }));
}

// Restrict automatic switches to the same network or event. Never jump
// between unrelated NBA suggestions, country variants or arbitrary search hits.
function feedsFor(index, channel) {
  if (channel.copies) return channel.copies;
  const name = lineup.normalize(channel.name);
  const region = lineup.regionOf(channel.category);
  const copies = channel.feeds ? channel.feeds.map(id => index.byId.get(id)).filter(Boolean)
    : !name || lineup.categoryKind(channel.category) === 'events' ? [] : index.rows.filter(c =>
      c.slot !== channel.slot && (region ? lineup.regionOf(c.category) === region : c.category === channel.category)
      && lineup.normalize(c.name) === name);
  const own = index.byId.get(channel.id) || (channel.feeds ? null : channel);
  return [own, ...copies.filter(c => c.id !== own?.id)].filter(Boolean)
    .map(c => ({ ...c, label: channel.start || channel.title ? c.name : channel.label || c.name }));
}
// seconds: to load ahead, to have before playing on, and behind live (that much is in hand when the Wi-Fi or a provider drops out)
const buffers = { quick: [40, 2, 30], balanced: [55, 4, 45], stable: [65, 5, 55] };
function bufferOptions(preset) {
  const [preferredForwardBufferDuration, minBufferForPlayback] = buffers[preset] || buffers.stable;
  return { preferredForwardBufferDuration, minBufferForPlayback, maxBufferBytes: 96 * 1024 * 1024,
    prioritizeTimeOverSizeThreshold: false, waitsToMinimizeStalling: true };
}
/** How far behind live a channel plays (s). */
const behindLive = preset => (buffers[preset] || buffers.stable)[2];
/** Until the first picture: play as soon as a second and a half is in, rather than the preset's five (it fills up while playing). */
const startOptions = preset => ({ ...bufferOptions(preset), minBufferForPlayback: 1.5 });
const tag = ep => ep ? 'S' + ep.season + ' E' + ep.episode : '';
const mediaId = (title, episode) => episode?.id || title.id;
/** A record or saved title as it's shown. An anime's seasons are kept as the catalog has them, a title each: shown as their show, with the
 *  season's real number. `showOf`: catalog.js (null: it's shown as it is). */
function shown(r, showOf) {
  const show = r.anime && showOf ? showOf(r.id) : null; if (!show) return r;
  return { ...r, id: show.id, type: 'series', name: show.name || r.name, logo: show.poster || r.logo, ...(r.episode ? { episode: { ...r.episode, ...AnimeShow.locate(show, r.episode.id) } } : {}) };
}
/** Titles with each show in them once, where it stood first. */
const once = list => { const seen = new Set(); return list.filter(r => !seen.has(r.id) && seen.add(r.id)); };
function compact(title, episode) {
  const { id, type, name, subtitle, anime, logo } = title;
  const result = { id, type, name, subtitle, anime, logo: /^https:\/\/[^?#]+$/i.test(logo) ? logo : '' };
  if (episode) result.episode = { id: episode.id, season: episode.season, episode: episode.episode, name: episode.name };
  return result;
}
function progress(history, title, episode, position, duration, done = false, release) {
  if (!done && (!Number.isFinite(position) || position < 1)) return history;
  const key = mediaId(title, episode);
  // (an anime episode is kept under its season's own entry: the desktop app and older versions know it by that)
  const record = { ...compact(title, episode), ...(AnimeShow.entryOf(key) ? { id: AnimeShow.entryOf(key) } : {}), key, position: done ? 0 : Math.floor(position),
    duration: Number.isFinite(duration) ? Math.floor(duration) : 0, done, at: Date.now() };
  // The release that was playing, so resuming picks the same file (its timing and subtitles match).
  if (release && !done) record.release = String(release).slice(0, 300);
  return [record, ...history.filter(r => r.key !== key)].slice(0, 500);
}
function library(value = {}, favorites = []) {
  return { saved: [], history: [], recent: [], downloads: [], favorites: favorites.map(id => '0:' + id), ...value };
}
function changeProvider(data, cfg, next) {
  const changed = (a, b) => a.base !== b.base || a.user !== b.user;
  const reset = [changed(cfg, next), changed(cfg.backup, next.backup)];
  const keep = id => !reset[Number(id[0])];
  return { ...data, favorites: data.favorites.filter(keep), recent: data.recent.filter(keep) };
}
// The source Play starts: the release you were watching when resuming, else
// the top of the ranked list (already limited to your maximum resolution).
// `most` (mobile data): nothing sharper than that, and when there's no such source, the smallest picture there is.
function bestSource(rows, release, most) {
  if (!rows?.length) return null;
  const px = r => parseInt(r.id, 10) || 0, some = most ? rows.filter(r => px(r) <= parseInt(most, 10)) : rows;
  const from = some.length ? some : rows.filter(r => px(r) === Math.min(...rows.map(px)));
  return (release && from.find(r => r.subtitle === release)) || from[0];
}
module.exports = { bestSource, slices, indexChannels, networks, rowsOf, isSaved, groups, channels, find, schedule, feedsFor, bufferOptions, startOptions, behindLive,
  tag, mediaId, shown, once, compact, progress, library, changeProvider };
