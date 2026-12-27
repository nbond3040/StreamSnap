'use strict';
/* When is somebody talking, and which captions fit that? For downloaded captions of a video that has none of its own to compare them with.

   Ear(): takes the sound (mono, 8 kHz) in any order and keeps three things of every 50 ms: how loud it is in the range of voices, how
   much it has a pitch like a voice has, and (worked out when asked) how much it rises and falls, which speech does several times a second
   while music and noise hold on. All against what is usual within 10 s around it, so a quiet scene counts as much as a loud one.

   lineUp(cues): slides the captions over that, 60 s each way, and finds where "a caption is up" and "somebody talks" agree best. A line counts only for
   as long as it takes to say: many stay up for seconds after that. Then the lines' starts say it exactly. `margin` is how far the best place
   stands out from the next best one elsewhere; `agree` of `parts` separate stretches of the sound, each asked by itself, give the same place.

   sure(r): whether that can be trusted. One high score isn't proof: a dozen lines of another film once scored 3.35, all in one corner of the
   sound. Stretches that don't know of each other hardly ever err alike. When it can't be trusted, the captions are left alone. */
const Speech = (() => {
  const SR = 8000, HOP = 400, RATE = SR / HOP, WIN = 480, FAR = 100;   // (50 ms steps; the pitch is looked for in 60 ms, from 80 to 400 Hz)

  /** The range of voices out of sound at `from` Hz (a multiple of 8000), and every so many samples of it: 8 kHz. Keeps its state from piece to piece. */
  function Thin(from) {
    const step = Math.round(from / SR), two = Math.PI * 2;
    const low = (f, q) => { const w = two * f / from, a = Math.sin(w) / (2 * q), c = Math.cos(w), n = 1 + a; return { b0: (1 - c) / 2 / n, b1: (1 - c) / n, b2: (1 - c) / 2 / n, a1: -2 * c / n, a2: (1 - a) / n, x1: 0, x2: 0, y1: 0, y2: 0 }; };
    const high = (f, q) => { const w = two * f / from, a = Math.sin(w) / (2 * q), c = Math.cos(w), n = 1 + a; return { b0: (1 + c) / 2 / n, b1: -(1 + c) / n, b2: (1 + c) / 2 / n, a1: -2 * c / n, a2: (1 - a) / n, x1: 0, x2: 0, y1: 0, y2: 0 }; };
    const chain = [high(200, 0.707), low(3400, 0.541), low(3400, 1.307)]; let at = 0;
    return (x) => {
      const out = new Float32Array(Math.ceil((x.length - at) / step)); let n = 0;
      for (let i = 0; i < x.length; i++) {
        let v = x[i];
        for (const f of chain) { const y = f.b0 * v + f.b1 * f.x1 + f.b2 * f.x2 - f.a1 * f.y1 - f.a2 * f.y2; f.x2 = f.x1; f.x1 = v; f.y2 = f.y1; f.y1 = y; v = y; }
        if (i === at) { out[n++] = v; at += step; }
      }
      at -= x.length; return n === out.length ? out : out.subarray(0, n);
    };
  }

  const letters = (s) => { const t = String(s || '').replace(/<[^>]*>|\{[^}]*\}|\[[^\]]*\]|\([^)]*\)|[♪♫]/g, '').replace(/\s+/g, ' ').trim(); return t.length + 1.6 * (t.match(/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/g) || []).length; };
  /** The lines somebody says, each for as long as it takes to say. */
  const spoken = (cues) => cues.map((c) => ({ start: c.start, end: Math.min(c.end, c.start + 0.35 + letters(c.text) * 0.065), n: letters(c.text) })).filter((c) => c.n > 1 && c.end > c.start);

  function Ear() {
    let loud = new Float32Array(0), voice = new Float32Array(0), heard = 0, tail = new Float32Array(0), tailAt = 0;
    const room = (n) => { if (n <= loud.length) return; const m = Math.max(n, loud.length * 2, RATE * 600); const a = new Float32Array(m).fill(NaN), b = new Float32Array(m); a.set(loud); b.set(voice); loud = a; voice = b; };
    /** Sound from `t` s of the film on (-1 to 1). */
    function add(x, t) {
      if (!tail.length || Math.abs(tailAt + tail.length / SR - t) > 0.03) { tail = new Float32Array(0); tailAt = t; }
      const all = new Float32Array(tail.length + x.length); all.set(tail); all.set(x, tail.length);
      let i = Math.round((Math.ceil(tailAt * RATE - 1e-6) / RATE - tailAt) * SR), slot = Math.ceil(tailAt * RATE - 1e-6);
      for (; i + WIN + FAR + 10 <= all.length; i += HOP, slot++) {
        if (slot < 0) continue;
        let e = 0, e0 = 0, best = 0; for (let k = 0; k < HOP; k++) e += all[i + k] * all[i + k];
        const db = 10 * Math.log10(e / HOP * 1.07e9 + 1);
        if (db > 20) {
          for (let k = 0; k < WIN; k += 2) e0 += all[i + k] * all[i + k];
          for (let lag = 20; lag <= FAR; lag++) { let s = 0, e1 = 0; for (let k = 0; k < WIN; k += 2) { const y = all[i + k + lag]; s += all[i + k] * y; e1 += y * y; } const r = s / Math.sqrt(e0 * e1 + 1e-9); if (r > best) best = r; }
        }
        room(slot + 1); if (Number.isNaN(loud[slot])) heard++;
        loud[slot] = db; voice[slot] = best;
      }
      const cut = Math.min(i, all.length); tail = all.slice(cut); tailAt += cut / SR;
    }
    /** How likely somebody talks, 0 to 1, for [from, to); NaN where nothing was heard. */
    function talk(from, to) {
      const n = to - from, out = new Float32Array(n).fill(NaN);
      for (let s = 0; s < n; s += RATE) {
        const near = []; for (let i = Math.max(0, from + s - 10 * RATE); i < Math.min(loud.length, from + s + 11 * RATE); i++) if (!Number.isNaN(loud[i])) near.push(loud[i]);
        if (near.length < 2 * RATE) continue;
        near.sort((a, b) => a - b); const lo = near[Math.floor(near.length * 0.2)], hi = Math.max(lo + 12, near[Math.floor(near.length * 0.95)]);
        for (let i = from + s; i < Math.min(to, from + s + RATE, loud.length); i++) {
          if (Number.isNaN(loud[i])) continue;
          let a = 0, q = 0, c = 0; for (let j = Math.max(0, i - 8); j <= Math.min(loud.length - 1, i + 8); j++) if (!Number.isNaN(loud[j])) { a += loud[j]; q += loud[j] * loud[j]; c++; }
          const moves = Math.min(1, Math.sqrt(Math.max(0, q / c - (a / c) ** 2)) / 8);
          out[i - from] = Math.max(0, Math.min(1, (loud[i] - lo) / (hi - lo))) * voice[i] * (0.3 + 0.7 * moves);
        }
      }
      return out;
    }
    /** Where these captions belong, by the sound heard from 8 minutes before `near` to 4 after it: { scale, offset, margin, lines, secs }, or null. */
    function lineUp(cues, near, { scales = [1], reach = 60 } = {}) {
      const from = Math.max(0, Math.round((near - 480) * RATE)), to = Math.min(loud.length, Math.round((near + 240) * RATE)); if (to - from < 60 * RATE) return null;
      const v = talk(from, to), idx = []; for (let i = 0; i < v.length; i++) if (!Number.isNaN(v[i])) idx.push(i);
      const n = idx.length; if (n < 60 * RATE) return null;
      const lines = spoken(cues), max = reach * RATE;
      const sum = new Float64Array(v.length + 1); for (let i = 0; i < v.length; i++) sum[i + 1] = sum[i] + (v[i] || 0);
      const av = (a, z) => (sum[Math.min(v.length, z)] - sum[Math.max(0, a)]) / (z - a);
      const upAt = (scale) => { const up = new Uint8Array(v.length + 2 * max); for (const c of lines) for (let i = Math.max(0, Math.round(c.start * scale * RATE) - from + max), e = Math.min(up.length, Math.round(c.end * scale * RATE) - from + max); i < e; i++) up[i] = 1; return up; };
      /** The best place by the heard moments [a, z) alone. */
      const place = (up, scale, a, z) => {
        const n = z - a, val = new Float32Array(n); let mean = 0, sv = 0; for (let i = 0; i < n; i++) mean += v[idx[a + i]]; mean /= n; for (let i = 0; i < n; i++) { val[i] = v[idx[a + i]] - mean; sv += val[i] * val[i]; }
        if (!(sv > 0)) return null;
        const curve = new Float32Array(2 * max + 1); let b = 0, m = 0, q = 0;
        for (let d = 0; d <= 2 * max; d++) {
          let k = 0, s = 0; for (let i = 0; i < n; i++) if (up[idx[a + i] + d]) { k++; s += val[i]; }
          const spread = k - k * k / n; curve[d] = k < n * 0.03 || spread <= 0 ? 0 : s / Math.sqrt(sv * spread);
          if (curve[d] > curve[b]) b = d; m += curve[d]; q += curve[d] * curve[d];
        }
        m /= curve.length; const sd = Math.sqrt(q / curve.length - m * m) || 1; let next = -1; for (let d = 0; d < curve.length; d++) if (Math.abs(d - b) > 2 * RATE && curve[d] > next) next = curve[d];
        const offset = (max - b) / RATE, lo = idx[a], hi = idx[z - 1] + 1;
        // where exactly: talking sets in when the lines start
        let top = null, inside = 0;
        for (let d = -16; d <= 16; d++) {
          let s = 0, c = 0; for (const l of lines) { const i = Math.round((l.start * scale + offset) * RATE) - from + d; if (i < lo + 16 || i > hi - 12 || Number.isNaN(v[i])) continue; s += av(i, i + 10) - av(i - 12, i); c++; }
          const x = c ? s / c : 0; if (!top || x > top.x) top = { d, x }; if (d === 0) inside = c;
        }
        return { offset: offset + top.d / RATE, margin: (curve[b] - next) / sd, lines: inside };
      };
      let win = null, winUp = null;
      for (const scale of scales) {
        const up = upAt(scale), r = place(up, scale, 0, n); if (!r) return null;
        // (another speed only when it says so much more clearly)
        if (!win || r.margin > win.margin + 1) { win = { scale, ...r }; winUp = up; }
      }
      // and what do separate stretches of it say, each by itself?
      const parts = Math.min(3, Math.floor(n / (60 * RATE))); let agree = 0;
      if (parts > 1) for (let i = 0; i < parts; i++) { const r = place(winUp, win.scale, Math.floor(n * i / parts), Math.floor(n * (i + 1) / parts)); if (r && r.lines && Math.abs(r.offset - win.offset) < 0.5) agree++; }
      return { scale: win.scale, offset: Math.round(win.offset * 100) / 100, margin: Math.round(win.margin * 100) / 100, lines: win.lines, parts, agree, secs: Math.round(n / RATE) };
    }
    return { add, lineUp, get secs() { return heard / RATE; } };
  }
  const sure = (r) => !!r && r.lines >= 10 && ((r.margin >= 2.5 && r.agree >= 2) || (r.margin >= 0.6 && r.parts === 3 && r.agree === 3));
  return { Ear, Thin, SR, sure };
})();
if (typeof module !== 'undefined') module.exports = { Speech };
