'use strict';
/* Keeps pictures the window can't decode out of a stream that is passed on as it is (MPEG-TS with H.264).

   Up to Electron 33 a picture with a part missing, or whose reference pictures were missing, showed as a smear for a moment. The
   decoder in Electron 45 gives up on the whole video at the first one (PIPELINE_ERROR_DECODE): the player is dead from then on,
   whatever arrives after (Dec 23: four times in one evening, one of them for five minutes). Such pictures come from
     - packets lost on the way to the provider, or a segment that broke off partway
     - starting between two keyframes, at a keyframe whose first pictures (shown before it) build on the ones before
   So: a damaged picture isn't passed on, nor those after it up to the next keyframe if others build on it. The last good picture stays
   for that moment (a second or two at most) and the sound goes on.

   push(bytes) -> the bytes to hand on; end() -> what was still held (a picture is held until it's whole). Everything that isn't H.264
   video passes untouched. The packets' running numbers are renewed, or the converter would take what's left out for a loss. */
const PACKET = 188;
const GIVE_UP = 900;        // pictures left out in a row (15 s at 60 a second): no keyframe we recognise, so everything passes

class TsGuard {
  constructor({ onDrop = null } = {}) { this.rest = null; this.pids = new Map(); this.onDrop = onDrop; this.dropped = 0; this.times = 0; }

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
      this.pids.set(pid, v = { cc: -1, last: null, held: [], broken: false, waiting: true, first: true, lead: null, outCc: (cc - 1) & 15, skipped: 0, seams: [], off: false });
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
/** The kind of a slice (0 P, 1 B, 2 I, 3 SP, 4 SI), from its header: the second of two Exp-Golomb numbers. */
function sliceType(b, i) {
  let bit = 0;
  const next = () => { const x = i + (bit >> 3) < b.length ? (b[i + (bit >> 3)] >> (7 - (bit & 7))) & 1 : 1; bit++; return x; };
  const ue = () => { let z = 0; while (!next() && z < 24) z++; let x = 1; for (; z > 0; z--) x = x * 2 + next(); return x - 1; };
  ue(); return ue() % 5;
}

module.exports = { TsGuard, _look: look };
