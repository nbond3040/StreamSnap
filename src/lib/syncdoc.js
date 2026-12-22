'use strict';
/* What the desktop app and the phone app agree on: my list, where you are in everything (and what's watched), favorite channels, and
   the desktop's Home and menu. Used by both (lib/sync.js here, mobile/sync.js there), so it needs nothing of Node's.

   A document: { v: 1, list, seen, favs, prefs }, each a map of items by id. An item is { at, ... } or, once taken away, { at, gone: 1 }:
   without that mark, a title removed on one side would come back from the other. Putting two documents together takes the newer of
   each item, so it doesn't matter who starts, how often it's done, or whether one was away for a month.
   guess: the time isn't known (saved before syncing began): anything known wins, and of two guesses the one that is further on.

   Never in it: logins, keys, addresses. A favorite channel's id only means something with the provider it is from, which is named by
   a fingerprint both sides can work out and nobody else can read (fingerprint below). */
const PARTS = ['list', 'seen', 'favs', 'prefs'];
const FORGET = 120 * 86400000;   // how long a removal is remembered
const MAX = { list: 5000, seen: 20000, favs: 5000, prefs: 20 };   // the most that is taken from outside
const empty = () => ({ v: 1, list: {}, seen: {}, favs: {}, prefs: {} });

const further = (a, b) => (!!a.done !== !!b.done ? (a.done ? a : b) : (a.pos || 0) >= (b.pos || 0) ? a : b);
/** The one of two items that counts. The same whichever way round they come. */
function pick(a, b) {
  if (!a || !b) return a || b;
  if (a.guess || b.guess) {
    if (!(a.guess && b.guess)) {   // one is known: it wins, but a removal only over what was there when it was made
      const known = a.guess ? b : a, guess = a.guess ? a : b;
      return known.gone && known.at < guess.at ? guess : known.pos != null && !known.done && guess.done && guess.at > known.at ? guess : known;
    }
    if (a.pos != null && b.pos != null) { const w = further(a, b); return w === a || w === b ? { ...w, at: Math.max(a.at, b.at) } : w; }
  }
  if (a.at !== b.at) return a.at > b.at ? a : b;
  if (!!a.gone !== !!b.gone) return a.gone ? b : a;
  return JSON.stringify(a) >= JSON.stringify(b) ? a : b;
}
function merge(a, b, now = Date.now()) {
  const out = { v: 1 };
  for (const p of PARTS) {
    const x = (a && a[p]) || {}, y = (b && b[p]) || {}, m = {};
    for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) m[k] = pick(x[k], y[k]);
    for (const k in m) if (m[k].gone && now - m[k].at > FORGET) delete m[k];
    out[p] = m;
  }
  return out;
}

/** What counts as a change of an item: being there, the place in it, watched or not, an order. (Names and pictures differ a little
 *  between the two apps: that's no change.) */
const sig = (x) => (x.v ? JSON.stringify(x.v) : x.done ? 'done' : String(x.pos || 0));
/**
 * What changed on this side since the last look, with the time of it. before: the document's items; now: this side's, { id: item },
 * with `at` where the app knows it; held: the ids this side had at the last look. One it had and has no longer was taken away, unless
 * dropped(id, item) says it only fell off the end of a list with a limit. One it never had (a channel of a provider it doesn't know)
 * was not. first: nothing is known about when any of it happened.
 */
function note(before, now, held, t, { first = false, dropped = () => false } = {}) {
  const out = { ...before }, had = new Set(held);
  let changed = false;
  for (const id in now) {
    const was = before[id], is = now[id].at > t ? { ...now[id], at: t } : now[id];
    if (was && !was.gone && sig(was) === sig(is)) continue;
    // (a time from before the last thing known about it can't be: it changed just now)
    out[id] = { ...is, at: is.at && !(was && is.at <= was.at) ? is.at : t, ...(first && !is.at ? { guess: 1 } : {}) };
    changed = true;
  }
  for (const id of had) if (before[id] && !before[id].gone && !(id in now) && !dropped(id, before[id])) { out[id] = { at: Math.max(t, before[id].at + 1), gone: 1 }; changed = true; }
  return changed ? out : before;
}
/** Another shared key: the favorites named with the old one, under the new one (known: the fingerprints this side can work out). */
function rekey(favs, known) {
  const out = {};
  for (const [id, x] of Object.entries(favs)) { const [fp, n] = id.split(':'), k = known.find((p) => p.old === fp); out[k ? `${k.now}:${n}` : id] = x; }
  return out;
}

// ---- what came from the other side is looked at like anything from outside ----
const str = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '');
const num = (v) => (Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
const TITLE = /^(tt\d{1,12}|kitsu:\d{1,9})$/, VIDEO = /^(tt\d{1,12}(:\d{1,5}:\d{1,5})?|kitsu:\d{1,9}(:\d{1,5})?)$/;
const art = (v) => (/^https:\/\/[^\s"'<>?#]{4,400}$/i.test(v || '') ? v : '');
const titleOf = (t) => (t && TITLE.test(t.id) && (t.type === 'movie' || t.type === 'series')
  ? { id: t.id, type: t.type, name: str(t.name, 200), art: art(t.art), year: str(t.year, 20), ...(t.anime ? { anime: true } : {}), ...(Array.isArray(t.genres) && t.genres.length ? { genres: t.genres.filter((g) => typeof g === 'string').slice(0, 8).map((g) => g.slice(0, 40)) } : {}) } : null);
/** Watched to the end, credits aside: the same on both sides, or one would keep correcting the other. */
const over = (pos, dur) => dur > 0 && pos / dur > 0.9;
const CLEAN = {
  list: (id, x) => { const t = titleOf(x.t); return t && t.id === id ? { t } : null; },
  seen: (id, x) => {
    const t = titleOf(x.t); if (!t || !VIDEO.test(id) || !(id === t.id || id.startsWith(`${t.id}:`))) return null;
    const e = x.ep && { season: num(x.ep.season), episode: num(x.ep.episode), name: str(x.ep.name, 200) };
    const pos = num(x.pos), dur = num(x.dur), done = x.done || over(pos, dur);
    return { t, pos: done ? 0 : pos, dur, ...(done ? { done: 1 } : {}), ...(e ? { ep: e } : {}) };
  },
  favs: (id) => (/^[0-9a-f]{16}:\d{1,12}$/.test(id) ? {} : null),
  prefs: (id, x) => (/^[a-z]{2,20}$/i.test(id) && Array.isArray(x.v) ? { v: x.v.filter((s) => typeof s === 'string').slice(0, 60).map((s) => s.slice(0, 60)) } : null),
};
function clean(doc, now = Date.now()) {
  const out = empty();
  if (!doc || doc.v !== 1) return out;
  for (const p of PARTS) for (const [id, x] of Object.entries((doc[p] && typeof doc[p] === 'object' && doc[p]) || {}).slice(0, MAX[p])) {
    if (!x || !Number.isFinite(x.at) || ['__proto__', 'constructor', 'prototype'].includes(id)) continue;
    const at = Math.min(Math.max(1, Math.floor(x.at)), now + 60000);   // (a clock that is ahead doesn't win for ever)
    if (x.gone) { if (id.length < 80) out[p][id] = { at, gone: 1 }; continue; }
    const c = CLEAN[p](id, x); if (c) out[p][id] = { ...c, at, ...(x.guess ? { guess: 1 } : {}) };
  }
  return out;
}

// ---- which provider a favorite channel is on ----
/** SHA-256 of a text, in hex (React Native has none of its own). */
function sha256(text) {
  const K = sha256.K || (sha256.K = (() => { const k = []; for (let n = 2; k.length < 64; n++) { let p = true; for (let i = 2; i * i <= n; i++) if (n % i === 0) { p = false; break; } if (p) { const r = Math.cbrt(n); k.push(((r - Math.floor(r)) * 4294967296) | 0); } } return k; })());
  const src = unescape(encodeURIComponent(text)), l = src.length, n = ((l + 8) >> 6) + 1, w = new Array(n * 16).fill(0);
  for (let i = 0; i < l; i++) w[i >> 2] |= src.charCodeAt(i) << (24 - (i % 4) * 8);
  w[l >> 2] |= 0x80 << (24 - (l % 4) * 8); w[n * 16 - 1] = l * 8;
  let H = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
  const rot = (x, k) => (x >>> k) | (x << (32 - k));
  for (let b = 0; b < n; b++) {
    const m = w.slice(b * 16, b * 16 + 16); let [a, B, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      if (i > 15) { const x = m[i - 15], y = m[i - 2]; m[i] = (m[i - 16] + (rot(x, 7) ^ rot(x, 18) ^ (x >>> 3)) + m[i - 7] + (rot(y, 17) ^ rot(y, 19) ^ (y >>> 10))) | 0; }
      const t1 = (h + (rot(e, 6) ^ rot(e, 11) ^ rot(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + m[i]) | 0, t2 = ((rot(a, 2) ^ rot(a, 13) ^ rot(a, 22)) + ((a & B) ^ (a & c) ^ (B & c))) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = B; B = a; a = (t1 + t2) | 0;
    }
    H = [a, B, c, d, e, f, g, h].map((x, i) => (x + H[i]) | 0);
  }
  return H.map((x) => (x >>> 0).toString(16).padStart(8, '0')).join('');
}
/** A provider's name for syncing: the same on both devices for the same server and username, and useless without the secret they share. */
function fingerprint(base, user, secret) {
  const host = String(base || '').trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/+$/, '').replace(/:(80|443)$/, '');
  return host ? sha256(`${secret}\n${host}\n${String(user || '').trim()}\n${secret}`).slice(0, 16) : '';
}
module.exports = { over, empty, merge, pick, sig, note, rekey, clean, sha256, fingerprint, PARTS };
