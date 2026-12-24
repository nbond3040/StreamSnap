'use strict';
/* Keeps pictures the window can't decode out of a stream that is passed on as it is (MPEG-TS with H.264).

   Up to Electron 33 a picture with a part missing, or whose reference pictures were missing, showed as a smear for a moment. The
   decoder in Electron 45 gives up on the whole video at the first one (PIPELINE_ERROR_DECODE): the player is dead from then on,
   whatever arrives after (Dec 23: four times in one evening, one of them for five minutes). Such pictures come from
     - packets lost on the way to the provider, or a segment that broke off partway
     - starting between two keyframes, at a keyframe whose first pictures (shown before it) build on the ones before
   So: a damaged picture isn't passed on, nor those after it up to the next keyframe if others build on it. The last good picture stays
   for that moment (a second or two at most) and the sound goes on.
     - going to a moment within what's loaded (back, the next piece after a hole): the window starts at the keyframe before it, and many
       broadcasts have two kinds. One is whole in itself (an IDR picture, usually where a provider's piece begins); the ones between
       (once a second or so) are followed by pictures that still build on what came before them, and starting there is what the decoder
       dies of (Dec 24: 0.3 s after a rewind, and after going back to live). So only the first kind is passed on marked as a place to
       start from, unless none comes for ANCHOR seconds.

   push(bytes) -> the bytes to hand on; end() -> what was still held (a picture is held until it's whole). Everything that isn't H.264
   video passes untouched. The packets' running numbers are renewed, or the converter would take what's left out for a loss. */
const PACKET = 188;
const ANCHOR = 20;          // seconds without a picture whole in itself, after which the other kind has to do
const GIVE_UP = 900;        // pictures left out in a row (15 s at 60 a second): no keyframe we recognise, so everything passes

class TsGuard {
  constructor({ onDrop = null } = {}) { this.began = null; this.rest = null; this.pids = new Map(); this.onDrop = onDrop; this.dropped = 0; this.times = 0; }

  push(buf) {
    if (this.rest) { buf = Buffer.concat([this.rest, buf]); this.rest = null; }
    this.out = [];
    let i = 0;
    while (i + PACKET <= buf.length) {
      if (buf[i] !== 0x47) {   // out of step (a join, or bytes missing): on to where packets begin again
        let k = i + 1;
        while (k < buf.length && !(buf[k] === 0x47 && (k + PACKET >= buf.length || buf[k + PACKET] === 0x47))) k++;
        i = k; continue;
      }
      this.packet(buf.subarray(i, i + PACKET)); i += PACKET;
    }
    if (i < buf.length) this.rest = Buffer.from(buf.subarray(i));
    return this.flush();
  }
  end() {
    this.out = [];
    for (const v of this.pids.values()) if (v.held.length && whole(v.held)) this.picture(v);
    return this.flush();
  }
  flush() { const b = this.out.length ? Buffer.concat(this.out) : EMPTY; this.out = []; return b; }

  packet(p) {
    const pid = ((p[1] & 0x1f) << 8) | p[2], begins = !!(p[1] & 0x40), afc = (p[3] >> 4) & 3, cc = p[3] & 15;
    let v = this.pids.get(pid);
    if (!v) {
      const s = begins && afc & 1 ? start(p) : PACKET;
      if (!(s + 4 <= PACKET && p[s] === 0 && p[s + 1] === 0 && p[s + 2] === 1 && (p[s + 3] & 0xf0) === 0xe0)) { this.out.push(p); return; }
      this.pids.set(pid, v = { cc: -1, last: null, held: [], broken: false, waiting: true, first: true, lead: null, anchor: null, outCc: (cc - 1) & 15, skipped: 0, seams: [], off: false });
    }
    if (v.off) { this.out.push(p); return; }
    if (!(afc & 1)) { this.pass(v, p, false); return; }                       // (only a clock: no part of a picture)
    if (cc === v.cc && v.last && v.last.equals(p)) return;                    // sent twice, as is allowed
    const jump = !!(afc & 2 && p[4] && p[5] & 0x80);                          // (a break announced by the sender)
    const gap = !!(p[1] & 0x80) || (v.cc >= 0 && cc !== ((v.cc + 1) & 15) && !jump);
    v.cc = cc; v.last = p;
    if (!begins) {
      if (gap) v.broken = true;
      if (v.held.length) v.held.push(p); else if (gap) v.waiting = true;
      return;
    }
    if (v.held.length) {
      if (gap && !whole(v.held)) v.broken = true;
      this.picture(v);
    }
    // The numbers jump between two whole pictures: whole pictures may be missing. A sender that starts counting anew with each segment
    // does the same every few seconds, with nothing missing: known by its regularity.
    if (gap && !v.waiting) {
      const now = Date.now(); v.seams = v.seams.filter((t) => now - t < 120000); v.seams.push(now);
      if (v.seams.length < 4) v.waiting = true;
    }
    v.held = [p]; v.broken = !!(p[1] & 0x80);
  }

  /** The picture held is complete (the next one begins): passed on, or not. */
  picture(v) {
    const x = look(v.held), broken = v.broken || (x.length > 0 && x.got < x.length), held = v.held;
    v.held = []; v.broken = false;
    if (broken) { if (x.ref !== 0) this.wait(v); return this.skip(v); }        // (nothing builds on a picture marked so: only that one goes)
    if (v.waiting) {
      if (!x.key) { this.skip(v); if (v.skipped > GIVE_UP) { v.off = true; this.note({ gaveUp: true }); } return; }
      v.waiting = false; v.lead = x.idr ? null : x.pts;
    } else if (v.lead != null && x.pts != null) {
      if (before(x.pts, v.lead)) return this.skip(v);
      v.lead = null;
    }
    if (v.skipped && !v.first) this.note({ pictures: v.skipped });
    v.skipped = 0; v.first = v.first && v.lead != null;   // (what is left out around the first keyframe is no damage)
    if (x.key) {
      if (this.began == null) this.began = x.idr ? 'whole' : 'between';
      if (x.idr || v.anchor == null || x.pts == null || after(x.pts, v.anchor) > ANCHOR) v.anchor = x.pts; else unmark(held);
    }
    for (const p of held) this.pass(v, p, true);
  }
  wait(v) { v.waiting = true; v.lead = null; }
  skip(v) { v.skipped++; if (!v.first) this.dropped++; }
  note(x) { this.times++; if (this.onDrop) this.onDrop(x); }
  pass(v, p, counts) {
    if (counts) v.outCc = (v.outCc + 1) & 15;
    if ((p[3] & 15) !== v.outCc) { p = Buffer.from(p); p[3] = (p[3] & 0xf0) | v.outCc; }
    this.out.push(p);
  }
}
const EMPTY = Buffer.alloc(0);
/** Where a packet's payload begins. */
const start = (p) => ((p[3] >> 4) & 2 ? 5 + p[4] : 4);
/** A picture rarely fills its last packet: one that ends in a full packet was cut off (or, once in 184 times, wasn't). */
const whole = (held) => { const p = held[held.length - 1]; return !!((p[3] >> 4) & 2) && p[4] > 0; };
/** a comes before b (90 kHz, 33 bits, which start over every 26 hours). */
const after = (a, b) => ((a - b + 2 ** 33) % 2 ** 33) / 90000;                 // (how long after b, in seconds)
const before = (a, b) => { const d = (a - b + 2 ** 33) % 2 ** 33; return d > 2 ** 32; };

/** What a picture is, from its first bytes: { key, idr, ref (0: nothing builds on it; null: not known), pts, length, got } */
function look(held) {
  const r = { key: false, idr: false, ref: null, pts: null, length: 0, got: 0 };
  const parts = held.map((p) => p.subarray(Math.min(PACKET, start(p))));
  for (const x of parts) r.got += x.length;
  let b = Buffer.concat(parts.slice(0, 8));
  if (b.length < 9 || b[0] || b[1] || b[2] !== 1) return r;
  const len = (b[4] << 8) | b[5]; if (len) r.length = len + 6;
  if (b[7] & 0x80 && b.length >= 14) r.pts = ((b[9] >> 1) & 7) * 2 ** 30 + (((b[10] << 8) | b[11]) >> 1) * 2 ** 15 + (((b[12] << 8) | b[13]) >> 1);
  const p0 = held[0], random = !!((p0[3] >> 4) & 2 && p0[4] && p0[5] & 0x40);
  let at = 9 + b[8], sps = false, sei = false, all = parts.length <= 8;
  for (;;) {
    for (; at + 5 < b.length; at++) {
      if (b[at] || b[at + 1] || b[at + 2] !== 1) continue;
      const n = b[at + 3], type = n & 31;
      if (type === 7) sps = true;
      else if (type === 6 && b[at + 4] === 6) sei = true;                      // a place marked to start from
      else if (type === 1 || type === 5) {
        const s = sliceType(b, at + 4);
        r.ref = (n >> 5) & 3; r.idr = type === 5; r.key = r.idr || ((s === 2 || s === 4) && (sps || random || sei));
        return r;
      }
      at += 3;
    }
    if (all) return r;
    b = Buffer.concat(parts); all = true;
  }
}
/** Takes the marks off a picture that say "you can start here": the flag in its first packet, and the note in the stream itself (an SEI
 *  message of type 6, which becomes one of a type that says nothing). The packets are changed as copies. */
function unmark(held) {
  let p = held[0];
  if ((p[3] >> 4) & 2 && p[4] && p[5] & 0x40) { p = held[0] = Buffer.from(p); p[5] &= ~0x40; }
  const parts = held.slice(0, 8).map((q) => q.subarray(Math.min(PACKET, start(q)))), b = Buffer.concat(parts);
  const put = (at, x) => { for (let i = 0; i < parts.length; at -= parts[i++].length) if (at < parts[i].length) { const q = held[i] = Buffer.from(held[i]); q[Math.min(PACKET, start(q)) + at] = x; return; } };
  for (let i = 9 + (b[8] || 0); i + 4 < b.length; i++) {
    if (b[i] || b[i + 1] || b[i + 2] !== 1) continue;
    const type = b[i + 3] & 31;
    if (type === 1 || type === 5) return;
    if (type !== 6) { i += 3; continue; }
    // one after the other: type, length, contents (where a 3 after two zeros is only there to keep them from looking like a beginning)
    let k = i + 4, zeros = 0;
    const next = () => { if (zeros >= 2 && b[k] === 3) { k++; zeros = 0; } const x = b[k++]; zeros = x ? 0 : zeros + 1; return x; };
    while (k + 1 < b.length && !(b[k] === 0x80 && (k + 1 >= b.length || !b[k + 1]))) {
      let t = 0, n = 0, x, at;
      do { at = k + (zeros >= 2 && b[k] === 3 ? 1 : 0); x = next(); t += x || 0; } while (x === 255);
      do { x = next(); n += x || 0; } while (x === 255);
      if (t === 6) put(at, 200);
      for (; n > 0 && k < b.length; n--) next();
      if (!b[k] && !b[k + 1] && b[k + 2] <= 1) break;
    }
    i = k - 1;
  }
}
/** What the slice in these bytes (from a picture's beginning on) says: true: the picture is whole in itself, false: it isn't; null: no
 *  slice in here yet. H.264, and HEVC. */
function says(b, from = 0) {
  for (let i = from; i + 4 < b.length; i++) {
    if (b[i] || b[i + 1] || b[i + 2] !== 1) continue;
    const x = b[i + 3];
    if (b[i + 4] === 1 && !(x & 0x81) && x !== 6) { const t = x >> 1; if (t >= 16 && t <= 20) return true; if (t < 32) return false; i += 3; continue; }   // (HEVC: two bytes, the second a 1)
    const t = x & 31; if (t === 5) return true; if (t >= 1 && t <= 4) return false;
    i += 3;
  }
  return null;
}
/** Where in a piece of a stream the pictures are that can be started from (all: every picture): [{ pos, pts, key, whole }] */
function places(b, all = false) {
  const out = []; let pid = -1, cur = null, l = [];
  const done = () => { if (!cur || !l.length) return; const x = look(l); if (all || x.key) out.push({ pos: cur.pos, pts: x.pts, key: x.key, whole: x.idr }); cur = null; l = []; };
  let i = 0; while (i + PACKET < b.length && !(b[i] === 0x47 && b[i + PACKET] === 0x47)) i++;
  for (; i + PACKET <= b.length; i += PACKET) {
    const p = b.subarray(i, i + PACKET); if (p[0] !== 0x47) continue;
    const id = ((p[1] & 0x1f) << 8) | p[2]; if (!((p[3] >> 4) & 1)) continue;
    if (p[1] & 0x40) {
      const s = start(p);
      if (id === pid || (pid < 0 && s + 4 <= PACKET && !p[s] && !p[s + 1] && p[s + 2] === 1 && (p[s + 3] & 0xf0) === 0xe0)) { pid = id; done(); cur = { pos: i }; l = [p]; }
    } else if (id === pid && cur && l.length < 24) l.push(p);
  }
  done();
  return out;
}
/** The kind of a slice (0 P, 1 B, 2 I, 3 SP, 4 SI), from its header: the second of two Exp-Golomb numbers. */
function sliceType(b, i) {
  let bit = 0;
  const next = () => { const x = i + (bit >> 3) < b.length ? (b[i + (bit >> 3)] >> (7 - (bit & 7))) & 1 : 1; bit++; return x; };
  const ue = () => { let z = 0; while (!next() && z < 24) z++; let x = 1; for (; z > 0; z--) x = x * 2 + next(); return x - 1; };
  ue(); return ue() % 5;
}

module.exports = { TsGuard, says, places, _look: look };
