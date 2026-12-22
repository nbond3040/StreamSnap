'use strict';
/* What Live TV has learned from watching, kept between runs.

   Providers   how often each one lets the viewer down: a connection that fails, goes silent, falls behind real time, or stalls the
               picture until the player switches away, per hour watched. Recent hours count most (half weight after 3 days). Where
               two copies of a channel or game are otherwise close, the provider that has been more dependable lately goes first
               (penalty(), a few ranking points: never enough to put a 720p copy over a 1080p one).
   Channels    real stalls while watching (1.5 s or more, not at the start and not after a seek). A channel that has stalled again
               and again this week starts with a deeper cushion (cushion(): 10 or 20 s more behind live), which rides out the hiccups
               it keeps having. It goes back to normal once a week passes without them. */
const store = require('./jsonstore').createStore('live-history', { max: 3000, ttl: 14 * 86400000 });

const { providerOf, keyOf } = require('./live-ids');

const HALF_LIFE = 3 * 86400000, DAY = 86400000, WEEK = 7 * DAY;
const weight = (age) => Math.pow(0.5, age / HALF_LIFE);
const pending = new Map();   // provider -> watched ms not yet saved (saved once a minute: not on every tick)
let lastSave = 0;

function provRec(p) { return store.get(`p:${p}`) || { days: [], incidents: [] }; }
function saveProv(p, rec) {
  const now = Date.now();
  rec.days = rec.days.filter((d) => now - d.day < 14 * DAY).slice(-15);
  rec.incidents = rec.incidents.filter((i) => now - i.t < 14 * DAY).slice(-300);
  store.set(`p:${p}`, rec);
}
function flush() {
  lastSave = Date.now();
  for (const [p, ms] of pending) {
    const rec = provRec(p), day = Math.floor(Date.now() / DAY) * DAY;
    const d = rec.days.find((x) => x.day === day);
    if (d) { d.ms += ms; d.at = Date.now(); } else rec.days.push({ day, ms, at: Date.now() });   // (at: when it was last added to)
    saveProv(p, rec);
  }
  pending.clear();
}

/** `ms` more of watching provider `p` (provider index). */
function watched(p, ms) {
  pending.set(p, (pending.get(p) || 0) + ms);
  if (Date.now() - lastSave > 60000) flush();
}
/** Provider `p` let the viewer down: kind is 'fail' | 'silent' | 'slow' | 'stalls'. */
function incident(p, kind) {
  if (pending.size) flush();
  const rec = provRec(p);
  rec.incidents.push({ t: Date.now(), kind });
  saveProv(p, rec);
}
/** { hours, incidents, perHour } with recent ones weighted more. */
function reliability(p) {
  const now = Date.now(), rec = provRec(p);
  // aged from when each day's watching was last added to (from its noon, an hour just watched at 11 pm counted as 11 hours old)
  const ms = rec.days.reduce((s, d) => s + d.ms * weight(Math.max(0, now - (d.at || d.day + DAY / 2))), 0) + (pending.get(p) || 0);
  const n = rec.incidents.reduce((s, i) => s + weight(now - i.t), 0);
  const hours = ms / 3600000;
  return { hours: Math.round(hours * 10) / 10, incidents: Math.round(n * 10) / 10, perHour: hours > 0 ? Math.round((n / hours) * 10) / 10 : null };
}
/** How long provider `p` took to hand over a channel (its playlist), ms: the last 40, kept two weeks. */
function answered(p, ms) {
  const k = `a:${p}`, list = (store.get(k) || []).slice(-39);
  list.push(Math.round(ms));
  store.set(k, list);
}
/** The slow end of it (three answers in four are faster): null until there are eight. A provider that usually takes 1 s and now and
 *  then 4 is the one that feels slow, so not the average. */
function answerMs(p) {
  const list = [...(store.get(`a:${p}`) || [])].sort((a, b) => a - b);
  return list.length >= 8 ? list[Math.floor(list.length * 0.75)] : null;
}
/** Ranking points to take off copies on provider `p`: 0 for the most dependable one, up to 14 for one with clearly more trouble per
 *  hour watched (2 points for each one more an hour: enough, at the far end, to put the other provider's 720p copy first: a sharper
 *  picture that keeps stopping isn't the better one), and up to 3 for one that is slower to answer (1 per 0.4 s). Trouble counts once
 *  each has half an hour of watching behind it. */
function penalty(p, all = [0, 1]) {
  let pts = 0;
  const mine = reliability(p), rates = all.map(reliability).filter((r) => r.hours >= 0.5).map((r) => r.perHour);
  if (mine.hours >= 0.5 && rates.length >= 2) pts += Math.max(0, Math.min(14, Math.round((mine.perHour - Math.min(...rates)) * 2)));
  const slow = all.map(answerMs), me = answerMs(p);
  if (me != null && slow.every((x) => x != null)) pts += Math.max(0, Math.min(3, Math.floor((me - Math.min(...slow)) / 400)));
  return pts;
}

/** The penalty() of the provider channel `id` is on (worked out once a minute: rankings ask for thousands of channels). */
let cached = { at: 0, by: new Map() };
function penaltyFor(id) {
  const p = providerOf(id);
  if (Date.now() - cached.at > 60000) cached = { at: Date.now(), by: new Map() };
  if (!cached.by.has(p)) cached.by.set(p, penalty(p));
  return cached.by.get(p);
}

/** A real stall on channel `id`. */
function stall(id) {
  const k = `c:${keyOf(id)}`, now = Date.now();
  const list = (store.get(k) || []).filter((t) => now - t < WEEK);
  if (list.length && now - list[list.length - 1] < 20000) return;   // the same hiccup reported twice
  list.push(now);
  store.set(k, list.slice(-50));
}
/** Ranking points off channel `id` for stalling while watched this week: 3 a stall, at most 15. */
function stallPenalty(id) {
  const now = Date.now(), n = (store.get(`c:${keyOf(id)}`) || []).filter((t) => now - t < WEEK).length;
  return Math.min(15, n * 3);
}
/** Extra seconds of cushion for channel `id`: 0, 10 (stalled 3+ times this week) or 20 (6+). */
function cushion(id) {
  const now = Date.now(), n = (store.get(`c:${keyOf(id)}`) || []).filter((t) => now - t < WEEK).length;
  return n >= 6 ? 20 : n >= 3 ? 10 : 0;
}

/** The viewer's audio delay for channel `id`, ms (positive: the sound later). Copies of a channel carry the sound at their own offset,
 *  so it's kept per channel, and a switch to another copy uses that copy's own. */
const audioDelay = (id) => Number(store.get(`ad:${keyOf(id)}`)) || 0;
function setAudioDelay(id, ms) { store.set(`ad:${keyOf(id)}`, ms == null ? null : Math.max(-3000, Math.min(3000, Math.round(ms) || 0)), 365 * DAY); }
/** Set by the viewer for this channel (null: cleared, back to automatic). */
const hasAudioDelay = (id) => store.get(`ad:${keyOf(id)}`) != null;

module.exports = { answered, answerMs, audioDelay, setAudioDelay, hasAudioDelay, watched, incident, reliability, penalty, penaltyFor, stall, stallPenalty, cushion, flush, _store: store, _reset() { pending.clear(); lastSave = 0; cached = { at: 0, by: new Map() }; } };
