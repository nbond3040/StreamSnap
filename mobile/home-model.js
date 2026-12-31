'use strict';
// What the Home screen shows, from the library and title details. Pure, so
// it is tested in Node (test/mobile.test.js).
const { compact, shown, once } = require('./model');
const AnimeShow = require('../public/animeshow');
const DAY = 86400000;

// Titles whose details Home needs: series you watch or saved (up next, new
// episodes), and the first in-progress titles (artwork for the banner).
function seriesToCheck(data, showOf) {
  const out = new Map();
  for (const r of data.history.slice(0, 60).map(r => shown(r, showOf))) {
    if (out.has(r.id)) continue;
    if (r.type === 'series' || (!r.done && out.size < 2)) out.set(r.id, r);
  }
  for (const t of data.saved.map(t => shown(t, showOf))) if (t.type === 'series' && !out.has(t.id)) out.set(t.id, t);
  return [...out.values()].slice(0, 14).map(r => ({ id: r.id, type: r.type, anime: r.anime, name: r.name }));
}

const words = ep => ep ? `season ${ep.season}, episode ${ep.episode}` : '';
const sentence = text => text.charAt(0).toUpperCase() + text.slice(1);
function left(r) {
  return r.duration && r.position ? Math.max(1, Math.round((r.duration - r.position) / 60)) + ' min left' : '';
}

function rows(data, info, now, showOf) {
  const done = new Set(data.history.filter(r => r.done).map(r => r.key));
  const dismissed = new Set(data.dismissed || []);
  const seen = new Set();
  const cont = [];
  // The most recent record of each title decides: unfinished → resume it;
  // a finished episode → the next released one you haven't watched.
  // (an anime counts as one title, whichever of its seasons that was)
  for (const stored of data.history) {
    if (cont.length >= 20) break;
    const r = shown(stored, showOf);
    if (seen.has(r.id)) continue;
    seen.add(r.id);
    if (!r.done) {
      cont.push({ ...r, note: sentence([words(r.episode), left(r)].filter(Boolean).join(', ')) });
      continue;
    }
    const episodes = info.get(r.id)?.episodes;
    if (r.type !== 'series' || !r.episode || !episodes) continue;
    const i = r.anime ? AnimeShow.indexIn(episodes, r.episode.id) : episodes.findIndex(e => e.id === r.episode.id);
    const next = i < 0 ? null : episodes.slice(i + 1).find(e => !e.upcoming && !done.has(e.id));
    if (!next || dismissed.has(next.id)) continue;
    cont.push({ ...compact(r, next), key: next.id, next: true, note: 'Next up: ' + words(next),
      title: { ...compact(r), episodes } });
  }
  const saved = once(data.saved.map(t => shown(t, showOf))).map(t => {
    const released = (info.get(t.id)?.episodes || []).filter(e => !e.upcoming && e.released);
    const latest = released[released.length - 1];
    const fresh = !!latest && now - Date.parse(latest.released) < 14 * DAY && !done.has(latest.id);
    return fresh ? { ...t, fresh, note: 'New: ' + words(latest) } : t;
  });
  const first = cont.find(c => info.get(c.id)?.background);
  const hero = first ? { ...first, label: first.next ? 'Up next' : 'Keep watching', line: first.note } : null;
  return { cont, saved, hero };
}

module.exports = { home: { seriesToCheck, rows, words, sentence } };
