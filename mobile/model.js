'use strict';
const lineup = require('../src/lib/lineup');
const netlogos = require('../src/lib/netlogos');
const events = require('../src/lib/events');
const nba = require('../src/lib/nba');

function indexChannels(rows) {
  const byId = new Map(rows.map(c => [c.id, c]));
  const categories = [...new Map(rows.map(c => [c.cat, { id: c.cat, name: c.category }])).values()];
  return { rows, byId, categories };
}
// A Lineup row: its first copy, the network's own logo where there is a correct one (src/lib/netlogos.js), and its other copies
// (alts), which answer for the programme guide when the first copy's provider has no listings.
function networks(index) {
  return lineup.build(index.categories, index.rows).lineup.map(net => {
    const first = index.byId.get(net.ids[0]);
    const own = netlogos.url(net.name);
    return { ...first, label: net.name, group: net.group, feeds: net.ids, logo: own || first.logo, netLogo: !!own,
      alts: net.ids.slice(1, 4).map(id => index.byId.get(id)).filter(Boolean) };
  });
}
function schedule(index, now) {
  return events.collect(index.categories, index.rows, { now }).map(e =>
    ({ ...index.byId.get(e.feeds[0]), label: e.title, group: e.sportLabel, start: e.start, feeds: e.feeds }));
}
function gameChannels(index, game) {
  const cats = new Map(index.categories.map(c => [c.id, c.name]));
  return nba.matchChannels(game, index.rows, 12, { catName: id => cats.get(id) || '' })
    .map(c => ({ ...index.byId.get(c.id), group: c.why }));
}

// Restrict automatic switches to the same network or event. Never jump
// between unrelated NBA suggestions, country variants or arbitrary search hits.
function feedsFor(index, channel) {
  const name = lineup.normalize(channel.name);
  const region = lineup.regionOf(channel.category);
  const copies = channel.feeds ? channel.feeds.map(id => index.byId.get(id)).filter(Boolean)
    : !name || lineup.categoryKind(channel.category) === 'events' ? [] : index.rows.filter(c =>
      c.slot !== channel.slot && (region ? lineup.regionOf(c.category) === region : c.category === channel.category)
      && lineup.normalize(c.name) === name);
  return [channel, ...copies.filter(c => c.id !== channel.id)
    .sort((a, b) => Number(a.slot === channel.slot) - Number(b.slot === channel.slot)
      || nba.qualityOf(b.name)[0] - nba.qualityOf(a.name)[0])];
}

function liveRoute(attempt, count, android, failover) {
  const switchAt = failover && count > 1 ? 2 : Infinity;
  return { index: attempt >= switchAt ? 1 : 0, ts: android && attempt >= (switchAt === Infinity ? 2 : 3) };
}
const buffers = { quick: [10, 2], balanced: [20, 4], stable: [30, 5] };
function bufferOptions(preset) {
  const [preferredForwardBufferDuration, minBufferForPlayback] = buffers[preset] || buffers.stable;
  return { preferredForwardBufferDuration, minBufferForPlayback, maxBufferBytes: 64 * 1024 * 1024,
    prioritizeTimeOverSizeThreshold: false, waitsToMinimizeStalling: true };
}
const tag = ep => ep ? 'S' + ep.season + ' · E' + ep.episode : '';
const mediaId = (title, episode) => episode?.id || title.id;
function compact(title, episode) {
  const { id, type, name, subtitle, anime, logo } = title;
  const result = { id, type, name, subtitle, anime, logo: /^https:\/\/[^?#]+$/i.test(logo) ? logo : '' };
  if (episode) result.episode = { id: episode.id, season: episode.season, episode: episode.episode, name: episode.name };
  return result;
}
function progress(history, title, episode, position, duration, done = false, release) {
  if (!done && (!Number.isFinite(position) || position < 1)) return history;
  const key = mediaId(title, episode);
  const record = { ...compact(title, episode), key, position: done ? 0 : Math.floor(position),
    duration: Number.isFinite(duration) ? Math.floor(duration) : 0, done };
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
function bestSource(rows, release) {
  if (!rows?.length) return null;
  return (release && rows.find(r => r.subtitle === release)) || rows[0];
}
module.exports = { bestSource, indexChannels, networks, schedule, gameChannels, feedsFor, liveRoute, bufferOptions,
  tag, mediaId, compact, progress, library, changeProvider };
