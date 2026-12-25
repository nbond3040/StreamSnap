'use strict';
/* How fast a live channel comes in against how fast it plays, and which copies would fit. Measured from what the player really received
   (native/LiveLine.kt counts it), one start at a time; what a provider's way brought is remembered per network ("mobile", "wifi"), because the
   same provider can be fast at home and crawl over a carrier's network. Used by liveengine.js, drawn by LivePlayer.js. */
const marks = require('../src/lib/chanmarks');
const { qualityOf } = require('../src/lib/nba');
const store = require('../src/lib/jsonstore').createStore('live-ways', { max: 40, ttl: 14 * 86400000 });

const SPAN_MS = 30000, ENOUGH_MS = 2500, SURE_MS = 6000, FRESH_MS = 30 * 60000, LINES = 4;

/** Measures one start: sample({ at, bytes, ms, need, hand }) once a second.
 *  bytes, ms: received so far, and the time spent asking for it   need: kbit/s the channel takes (its pieces' size against their length)
 *  hand: seconds of picture loaded and not yet played (the player's figure is off by a piece now and then: the middle one of three counts)
 *  → null while too little is known, else { ratio (seconds of picture that come in per second of asking), kbps, need, hand, arriving,
 *    sure (measured long enough to leave a copy for it) } */
function meter() {
  let list = [], hands = [];
  return {
    sample(s) {
      if (![s.at, s.bytes, s.ms].every(Number.isFinite)) return null;
      if (Number.isFinite(s.hand)) hands = [...hands, s.hand].slice(-3);
      list.push(s);
      while (list.length > 2 && s.at - list[1].at >= SPAN_MS) list.shift();
      const a = list[0], b = list[list.length - 1], ms = b.ms - a.ms, bytes = b.bytes - a.bytes, need = Math.round(s.need || 0);
      const lately = list.find((x) => b.at - x.at <= 6000) || a;
      if (ms < ENOUGH_MS || bytes <= 0 || !need) return null;
      const kbps = Math.round((bytes * 8) / ms);
      return { ratio: kbps / need, kbps, need, hand: [...hands].sort((x, y) => x - y)[hands.length >> 1] || 0, arriving: b.bytes > lately.bytes, sure: ms >= SURE_MS };
    },
    /** Something changed (more lines at once): what was measured before no longer counts. */
    again() { list = []; },
  };
}

// ---- what each copy needs, and what each way brings ----
const NAMED = { '4K': [2160, 16000], FHD: [1080, 7500], HD: [0, 5000], '720p': [720, 4500], SD: [480, 1800], '': [0, 5000] };
const named = (c) => NAMED[(qualityOf(c.name || '') || [])[1]] || NAMED[''];
/** kbit/s: as measured, else what its name lets expect. */
const needs = (c) => { const q = marks.get(c.id); return (q && q.kbps) || (q && q.height ? (q.height >= 1000 ? 7500 : q.height >= 700 ? 4500 : 1800) : named(c)[1]); };
/** Lines of picture: as measured, else by its name (0: unknown). */
const height = (c) => { const q = marks.get(c.id); return (q && q.height) || named(c)[0]; };

/** What came in from provider `slot` over network `net`. */
function note(net, slot, kbps, at = Date.now()) { if (net && kbps > 0) store.set(`${net}:${slot}`, { kbps, at }); }
/** kbit/s, if it was measured in the last half hour. */
function brings(net, slot, at = Date.now()) { const v = store.get(`${net}:${slot}`); return v && at - v.at < FRESH_MS ? v.kbps : 0; }
/** Lines at once to start with: one, until a channel once came in too slowly over this network. */
const lines = (net) => (net && store.get(`lines:${net}`)) || 1;
const more = (net) => { if (net) store.set(`lines:${net}`, LINES); return LINES; };

/** How the way stands for a copy: 'wide' (brings half as much again as it needs), 'tight' (not enough), '' (in between, or not known). */
function fits(c, net, at = Date.now()) { const k = brings(net, c.slot, at); return !k ? '' : k >= needs(c) * 1.5 ? 'wide' : k < needs(c) * 1.05 ? 'tight' : ''; }

/** Ranking points for where the phone is: `light` (mobile data, 720p chosen for it): 720p and less first; and never first what a way can't bring. */
function points(c, { net = null, light = false } = {}, at = Date.now()) {
  let p = 0;
  if (light) { const h = height(c); p += h && h <= 720 ? 60 : h ? -needs(c) / 500 : 30; }
  const kbps = brings(net, c.slot, at);
  if (kbps && needs(c) > kbps * 0.9) p -= 40 + Math.min(40, (needs(c) / kbps - 0.9) * 20);   // (of several too heavy ones the lightest)
  return p;
}
/** The copy to go on with when `mine` needs more than comes in: the other provider's, whose way isn't known to be slow; else the best picture
 *  that fits; else one that is much lighter. null: nothing would be better. */
function easier(mine, copies, { net = null, kbps, need }, at = Date.now()) {
  const wants = need || needs(mine);
  const other = copies.find((c) => c.slot !== mine.slot && !brings(net, c.slot, at) && needs(c) <= wants * 1.2);
  if (other) return other;
  const room = (c) => (c.slot === mine.slot ? kbps : brings(net, c.slot, at) || kbps);
  const by = [...copies].sort((a, b) => needs(b) - needs(a));
  return by.find((c) => needs(c) <= room(c) * 0.85 && needs(c) < wants * 0.9 || (c.slot !== mine.slot && needs(c) <= room(c) * 0.85)) || by.reverse().find((c) => needs(c) <= wants * 0.6) || null;
}
/** "2.1", "10" */
const mbit = (kbps) => { const m = kbps / 1000; return m >= 9.95 ? String(Math.round(m)) : m.toFixed(1); };

module.exports = { meter, needs, height, note, brings, lines, more, points, fits, easier, mbit, LINES, _store: store };
