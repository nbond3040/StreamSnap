'use strict';
/* Stretches a provider's copy lacks (MPEG-TS).

   Providers pass on what they get from others in pieces of a few seconds, and some of those never reach them: the stream then goes on
   with its clock some seconds further, picture and sound alike, and nothing else says so. Passed on as it is, the last picture stood
   still for that long, with silence under it, while the player saw nothing wrong: no wait, no picture dropped, the reserve full (Dec 24:
   a stuttering game, by all signs missing up to a third on both providers, and not a line about it in the report).
   So: such holes are counted, for every copy that comes in; and where the viewer has enough in hand they are closed up: the picture goes
   straight on with what comes next, as if cut.

   Only a stretch that everything lacks is a hole. With the picture missing and the sound going on, closing it up would put the sound out
   of step for good: that is left alone.

   push(bytes) -> the bytes to hand on (whole packets), end() -> what was still held.
   onHole({ gap, skipped, out })   each hole: its length (s), whether it was closed up, and how far into what is handed on it lies (s)
   skip(gap, out) -> whether to close this one up. Without it the stream is only watched. */
const PACKET = 188, HZ = 90000, WRAP = 2 ** 33;
const LEAST = 0.5, MOST = 60;     // a hole (s): shorter is a picture or two; longer, the clock has begun anew
const HELD = 25000;               // packets held at most while finding out (4.7 MB)
const PER_LOOK = 120;             // `rate()` looks at the last two minutes

/** a - b on the stream's clock, which starts over every 26 hours. */
const since = (a, b) => { const d = (((a - b) % WRAP) + WRAP) % WRAP; return d > WRAP / 2 ? d - WRAP : d; };
const readTs = (b, i) => ((b[i] >> 1) & 7) * 2 ** 30 + (((b[i + 1] << 8) | b[i + 2]) >> 1) * 2 ** 15 + (((b[i + 3] << 8) | b[i + 4]) >> 1);
function writeTs(b, i, t) {
  b[i] = (b[i] & 0xf1) | (Math.floor(t / 2 ** 30) & 7) << 1;
  const mid = Math.floor(t / 2 ** 15) & 0x7fff, low = t % 2 ** 15;
  b[i + 1] = mid >> 7; b[i + 2] = ((mid & 0x7f) << 1) | 1; b[i + 3] = low >> 7; b[i + 4] = ((low & 0x7f) << 1) | 1;
}

class TsHoles {
  constructor({ onHole = null, skip = null } = {}) {
    this.onHole = onHole; this.skip = skip; this.rest = null; this.pids = new Map(); this.freed = [];
    this.wait = null;                         // finding out about a hole: { from (the clock before it), jumps: stream -> gap, held }
    this.cut = 0; this.before = 0; this.shift = 0;   // clocks past `cut` are handed on `shift` earlier, the ones up to it `before`
    this.span = 0; this.found = []; this.first = null; this.lost = 0;
  }
  /** Seconds missing of the last two minutes' worth, 0 to 1. */
  rate() { const w = Math.min(this.span, PER_LOOK); return w ? this.found.reduce((s, x) => s + (x.at > this.span - PER_LOOK ? x.gap : 0), 0) / w : 0; }

  push(buf) {
    if (this.rest) { buf = Buffer.concat([this.rest, buf]); this.rest = null; }
    const out = this.skip ? [] : null; let i = 0, from = 0;           // (from: what isn't handed on or held yet)
    const upTo = (k) => { if (out && k > from) out.push(buf.subarray(from, k)); from = k; };
    const free = () => { for (const p of this.freed) out.push(this.moved(p)); this.freed = []; };
    while (i + PACKET <= buf.length) {
      if (buf[i] !== 0x47) {   // out of step: on to where packets begin again (what's in between is no use to anyone)
        upTo(i); let k = i + 1;
        while (k < buf.length && !(buf[k] === 0x47 && (k + PACKET >= buf.length || buf[k + PACKET] === 0x47))) k++;
        i = from = k; continue;
      }
      const clock = this.look(buf, i), p = out && buf.subarray(i, i + PACKET);
      if (out && this.freed.length) free();                          // (while waiting, everything before this packet is held)
      if (out && this.wait) {
        upTo(i); this.wait.held.push(p); from = i + PACKET;
        if (this.wait.held.length > HELD) { this.settle(false); free(); }
      } else if (out && clock && (this.shift || this.before)) { upTo(i); out.push(this.moved(p)); from = i + PACKET; }
      i += PACKET;
    }
    upTo(i);
    if (i < buf.length) this.rest = Buffer.from(buf.subarray(i));
    return out ? (out.length === 1 ? out[0] : Buffer.concat(out)) : null;
  }
  end() {
    if (this.wait) this.settle(false);
    const f = this.freed.map((p) => this.moved(p)); this.freed = [];
    return Buffer.concat(f);
  }

  /** One packet: does it carry a clock (true), and what does that say? */
  look(b, i) {
    const pid = ((b[i + 1] & 0x1f) << 8) | b[i + 2], afc = (b[i + 3] >> 4) & 3;
    const pcr = !!(afc & 2 && b[i + 4] >= 7 && b[i + 5] & 0x10);
    if (!(b[i + 1] & 0x40) || !(afc & 1)) return pcr;
    const s = i + (afc & 2 ? 5 + b[i + 4] : 4);
    if (s + 14 > i + PACKET || b[s] || b[s + 1] || b[s + 2] !== 1 || !(b[s + 7] & 0x80)) return pcr;
    const id = b[s + 3], v = (id & 0xf0) === 0xe0;
    if (!v && (id & 0xe0) !== 0xc0) return true;                       // (subtitles, sound of another kind: they go along)
    const t = b[s + 7] & 0x40 && s + 19 <= i + PACKET ? readTs(b, s + 14) : readTs(b, s + 9);
    this.time(pid, v, t);
    return true;
  }

  time(pid, v, t) {
    let x = this.pids.get(pid);
    if (!x) this.pids.set(pid, x = { v, last: null, step: 0, steps: [] });
    if (this.first == null && (v || this.pids.size > 1)) this.first = t;
    const d = x.last == null ? 0 : since(t, x.last) / HZ, lead = this.lead() === x;
    if (x.last == null || d < -1 || d > MOST) {                         // (begins, or the clock begins anew: nothing can be said of it)
      if (x.last != null && this.wait) this.settle(false);
      if (x.last != null) for (const y of this.pids.values()) if (y !== x) y.last = null;
      x.last = t; return;
    }
    if (d <= 0) return;                                                 // (sent twice, or a picture shown before the one it follows)
    if (d > LEAST + x.step) {
      if (this.wait && this.wait.jumps.has(x)) this.settle(false);       // (a second one before the first was understood)
      if (!this.wait) this.wait = { from: x.last, jumps: new Map(), held: [] };
      this.wait.jumps.set(x, d - x.step);
      if (lead) this.span += d;
      x.last = t;
    } else {
      if (lead) this.span += d;
      if (v) {
        const usual = x.steps.length > 8 ? [...x.steps].sort((p, q) => p - q)[x.steps.length >> 1] : 0;
        if (usual && d > usual * 1.6) this.lost += Math.round(d / usual) - 1;   // (a few pictures, not a stretch)
        if (x.steps.push(d) > 15) x.steps.shift();
        x.step = usual || d;
      } else x.step = Math.min(x.step || d, d);
      x.last = t;
      // it goes on through what the other lacks: not a hole of the whole stream
      if (this.wait && !this.wait.jumps.has(x) && since(t, this.wait.from) / HZ > LEAST + 0.2) return this.settle(false);
    }
    if (!this.wait) return;
    // everything that was sending has jumped (one that had stopped well before isn't waited for)
    for (const y of this.pids.values()) if (y.last != null && !this.wait.jumps.has(y) && since(this.wait.from, y.last) / HZ < 2) return;
    this.settle(true);
  }
  /** What that clock says: the last picture (or sound) that came in, on the stream's own clock (90,000 a second); null: nothing yet. */
  get clock() { const x = this.lead(); return x ? x.last : null; }
  /** The stream whose clock counts: the picture, or the sound where there's none. */
  lead() { let a = null; for (const x of this.pids.values()) { if (x.v) return x; a = a || x; } return a; }

  settle(hole) {
    const w = this.wait; this.wait = null; this.freed.push(...w.held);
    if (!hole) return;
    const x = this.lead(), gap = w.jumps.get(x) ?? Math.min(...w.jumps.values());
    this.found.push({ at: this.span, gap }); if (this.found.length > 200) this.found.shift();
    const out = Math.max(0, since(w.from, this.first ?? w.from) - this.shift) / HZ, closed = !!this.skip && !!this.skip(gap, out);
    if (closed) {
      this.before = this.shift; this.shift = (this.shift + Math.round(gap * HZ)) % WRAP;
      this.cut = (w.from + Math.round(gap * HZ / 2)) % WRAP;
    }
    if (this.onHole) this.onHole({ gap, skipped: closed, out });
  }

  /** A packet with its clocks put as much earlier as was closed up before it. */
  moved(p) {
    if (!this.shift && !this.before) return p;
    const by = (t) => (since(t, this.cut) > 0 ? this.shift : this.before), less = (t, n) => (((t - n) % WRAP) + WRAP) % WRAP;
    const afc = (p[3] >> 4) & 3, pcr = !!(afc & 2 && p[4] >= 7 && p[5] & 0x10), s = afc & 2 ? 5 + p[4] : 4;
    const pes = !!(p[1] & 0x40) && !!(afc & 1) && s + 14 <= PACKET && !p[s] && !p[s + 1] && p[s + 2] === 1 && p[s + 3] >= 0xbd && p[s + 3] !== 0xbe && p[s + 3] !== 0xbf && !!(p[s + 7] & 0x80);
    if (!pcr && !pes) return p;
    p = Buffer.from(p);
    if (pcr) {
      const t = ((p[6] << 24) >>> 0) * 2 + ((p[7] << 17) | (p[8] << 9) | (p[9] << 1) | (p[10] >> 7)), n = less(t, by(t));
      p[6] = Math.floor(n / 2 ** 25) & 255; p[7] = Math.floor(n / 2 ** 17) & 255; p[8] = Math.floor(n / 2 ** 9) & 255; p[9] = Math.floor(n / 2) & 255; p[10] = (p[10] & 0x7f) | (n % 2) << 7;
    }
    if (pes) {
      const both = !!(p[s + 7] & 0x40) && s + 19 <= PACKET, pts = readTs(p, s + 9), dts = both ? readTs(p, s + 14) : pts, m = by(dts);
      writeTs(p, s + 9, less(pts, m)); if (both) writeTs(p, s + 14, less(dts, m));
    }
    return p;
  }
}

module.exports = { TsHoles, since };
