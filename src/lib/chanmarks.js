'use strict';
// What is known about each live channel: what it was measured to send (kept a month), and for a couple of hours whether it failed to
// play or was only showing a "coming up" card. The desktop app measures channels itself (lib/chanquality.js); the phone notes what
// its player reports while watching.
const store = require('./jsonstore').createStore('channel-quality', { max: 6000, ttl: 30 * 86400000 });   // (a month: with one-connection accounts only watching measures them again)
let log = () => {};

const placeholders = new Map();   // id -> when it was last seen showing a "coming up" card
/** Was channel `id` showing a placeholder card within `ms`? */
const placeholderSince = (id, ms) => Date.now() - (placeholders.get(String(id)) || 0) < ms;
/** When channel `id` was last seen showing a placeholder card (0: never). */
const placeholderAt = (id) => placeholders.get(String(id)) || 0;
const markPlaceholder = (id) => { placeholders.set(String(id), Date.now()); if (placeholders.size > 2000) placeholders.delete(placeholders.keys().next().value); };

/** Keep what a channel was measured at (from watching it or from a quick check). */
function record(id, info, how) {
  if (!info || !info.height) return;
  // a "coming up" card before an event: a still picture at a couple of hundred kbit/s, sized like a real feed (one was stored as
  // "1080p30" and ranked like one): not what the channel will send, so nothing is kept
  if (info.kbps && info.kbps < 400 && info.height >= 540) { markPlaceholder(id); log('channel.placeholder', { key: String(id), height: info.height, kbps: info.kbps, how }); return; }
  const prev = store.get(String(id));
  const v = { height: info.height, fps: info.fps || 0, interlaced: !!info.interlaced, kbps: info.kbps || (prev && prev.kbps) || 0, video: info.video || '', at: Date.now(), how };
  store.set(String(id), v);
  log('channel.quality', { key: String(id), ...v, how });
}
const get = (id) => store.get(String(id)) || null;

/** Ranking points for a measured channel, on the same scale as the name-based guess in nba.js (SD 0 … 4K 40). */
function points(q) {
  const h = q.interlaced ? q.height * 0.8 : q.height;     // 1080i has 1080 lines but shows about 900 lines' worth of detail
  let p = h >= 2000 ? 40 : h >= 1000 ? 30 : h >= 840 ? 24 : h >= 700 ? 18 : h >= 540 ? 8 : 0;
  if (q.fps >= 48) p += 6;                                // sport at 50/60 frames a second against 25/30
  if (q.kbps) p += Math.min(10, q.kbps / 1500);            // more bits: fewer smears and blocks at the same size
  return Math.round(p * 10) / 10;
}
/** "1080p60 · 10 Mbit/s" */
const label = (q) => `${q.height}${q.interlaced ? 'i' : 'p'}${q.fps ? q.fps : ''}${q.kbps ? ` · ${q.kbps >= 1000 ? (q.kbps / 1000).toFixed(q.kbps >= 10000 ? 0 : 1) : (q.kbps / 1000).toFixed(1)} Mbit/s` : ''}`;

// ---- channels that just failed to play: kept for two hours, so the game card stops suggesting them first ----
const failures = new Map();   // id -> { at, reason }
function failed(id, reason) { failures.set(String(id), { at: Date.now(), reason: String(reason || '').slice(0, 120) }); if (failures.size > 500) failures.delete(failures.keys().next().value); }
const failedRecently = (id) => { const f = failures.get(String(id)); return f && Date.now() - f.at < 2 * 3600 * 1000 ? f : null; };
const played = (id) => failures.delete(String(id));

module.exports = { record, get, placeholderSince, placeholderAt, markPlaceholder, points, label, failed, failedRecently, played, _store: store,
  logTo(fn) { log = fn; }, _reset() { placeholders.clear(); failures.clear(); } };
