'use strict';
/* The opening of a show, found by its sound. When it comes differs from episode to episode, by minutes; what it sounds like doesn't.

   Prints: 8 fingerprints a second, 32 bits each: does a band of the sound get louder against the next one, compared with half a second ago?
   The same music gives nearly the same bits whatever the file was made with, and however loud (1 to 5 of 32 differ); other sound differs in 16.

   Show: listens to the beginning and the end of an episode (hearworker.js) and says where the opening and the ending song are:
   - a tune known from earlier episodes is found within its first seconds, long before the viewer gets there, as the video loads ahead;
   - otherwise the episode is laid over the last ones watched (or, with none yet, over the next one: see skipintro.js). What two of them have in common for 15 seconds or more is the opening (at the
     end: the ending song), and is known from then on.
   Its end counts as known only when it was heard to end, or when the tune was followed for long enough. Not found is said as not found:
   there is no guess in here, so the button is there when it's right and not there otherwise.

   chapters(): the same from the names a file gives its chapters, which need no listening. */
const Tunes = (() => {
  const SR = 8000, RATE = 8, HOP = SR / RATE, N = 4096, BANDS = 33, BACK = 4, SAME = 9.5;   // (SAME: bits that differ on average, halfway between "the same" and "chance")
  const UNHEARD = 0, QUIET = 1;

  // ---- fingerprints ----
  const LOG = Math.log2(N), hann = new Float32Array(N), rev = new Uint16Array(N), cos = new Float32Array(N / 2), sin = new Float32Array(N / 2);
  for (let i = 0; i < N; i++) { hann[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / N); let r = 0; for (let b = 0; b < LOG; b++) if (i >> b & 1) r |= 1 << (LOG - 1 - b); rev[i] = r; }
  for (let i = 0; i < N / 2; i++) { cos[i] = Math.cos(2 * Math.PI * i / N); sin[i] = -Math.sin(2 * Math.PI * i / N); }
  const edge = Array.from({ length: BANDS + 1 }, (_, i) => Math.round(300 * Math.pow(3400 / 300, i / BANDS) * N / SR));
  const re = new Float32Array(N), im = new Float32Array(N);
  function bands(x, at) {
    let power = 0;
    for (let i = 0; i < N; i++) { const v = x[at + i]; power += v * v; re[rev[i]] = v * hann[i]; }
    if (power / N < 1e-7) return null;                      // (nothing to hear: below -70 dB)
    im.fill(0);
    for (let s = 2; s <= N; s *= 2) for (let h = s / 2, st = N / s, i = 0; i < N; i += s) for (let j = 0, k = 0; j < h; j++, k += st) {
      const a = i + j, b = a + h, tr = re[b] * cos[k] - im[b] * sin[k], ti = re[b] * sin[k] + im[b] * cos[k]; re[b] = re[a] - tr; im[b] = im[a] - ti; re[a] += tr; im[a] += ti;
    }
    const e = new Float32Array(BANDS);
    for (let b = 0; b < BANDS; b++) { let s = 1e-9; for (let k = edge[b]; k < edge[b + 1]; k++) s += re[k] * re[k] + im[k] * im[k]; e[b] = Math.log(s / (edge[b + 1] - edge[b])); }
    return e;
  }
  /** Of sound (mono, 8 kHz) that comes in any order. `at[i]`: the fingerprint of i / 8 seconds into the film. */
  function Prints(seconds) {
    const at = new Uint32Array(Math.ceil(seconds * RATE) + RATE); let tail = new Float32Array(0), tailAt = 0, past = new Map();
    function add(x, t) {
      if (!tail.length || Math.abs(tailAt + tail.length / SR - t) > 0.03) { tail = new Float32Array(0); tailAt = t; past = new Map(); }
      const all = new Float32Array(tail.length + x.length); all.set(tail); all.set(x, tail.length);
      let slot = Math.ceil(tailAt * RATE - 1e-6), i = Math.round((slot / RATE - tailAt) * SR);
      for (; i + N <= all.length; i += HOP, slot++) {
        if (slot < 0 || slot >= at.length) continue;
        const e = bands(all, i), old = past.get(slot - BACK); past.set(slot, e); past.delete(slot - BACK - 1);
        if (!e) { at[slot] = QUIET; continue; }
        if (!old) { if (!at[slot]) at[slot] = QUIET; continue; }
        let v = 0; for (let b = 0; b < 32; b++) if (e[b] - e[b + 1] > old[b] - old[b + 1]) v |= 1 << b;
        at[slot] = (v >>> 0) > QUIET ? v >>> 0 : 2;
      }
      const cut = Math.min(Math.max(0, i), all.length); tail = all.slice(cut); tailAt += cut / SR;
    }
    return { at, add };
  }

  // ---- comparing ----
  function bits(v) { v -= v >>> 1 & 0x55555555; v = (v & 0x33333333) + (v >>> 2 & 0x33333333); return ((v + (v >>> 4) & 0x0f0f0f0f) * 0x01010101) >>> 24; }
  const apart = (x, y) => (x > QUIET && y > QUIET ? bits((x ^ y) >>> 0) : 16);
  /** Where a run of agreement begins and ends, going outward from its middle: up to where "the same" outweighs "chance" the most. A few seconds of
   *  talking over it, or of silence in both, don't end it. */
  function edges(a, b, lag, from, to, lo, hi) {
    const mid = (from + to) >> 1, more = (i) => (a[i] === QUIET && b[i - lag] === QUIET ? 0 : SAME - apart(a[i], b[i - lag])); let s = mid, e = mid, sum = 0, best = 0;
    for (let i = mid; i >= lo; i--) { sum += more(i); if (sum > best) { best = sum; s = i; } }
    sum = best = 0; for (let i = mid; i < hi; i++) { sum += more(i); if (sum > best) { best = sum; e = i; } }
    return [s, e + 1];
  }
  const mean = (a, b, lag, from, to) => { let sum = 0; for (let i = from; i < to; i++) sum += apart(a[i], b[i - lag]); return sum / (to - from); };
  /** Everything `a` and `b` have in common for `min` or more, the longest first: [{ from, to, lag }] in a's steps. */
  function common(a, b, min) {
    const W = 24, runs = [], q = new Uint8Array(W), P = 12, EVERY = 36; let a0 = 0, a1 = a.length, b0 = 0, b1 = b.length;
    while (a0 < a1 && !a[a0]) a0++; while (a1 > a0 && !a[a1 - 1]) a1--; while (b0 < b1 && !b[b0]) b0++; while (b1 > b0 && !b[b1 - 1]) b1--;
    for (let lag = a0 - b1 + min; lag <= a1 - b0 - min; lag++) {
      const i0 = Math.max(a0, b0 + lag), i1 = Math.min(a1, b1 + lag); let sum = 0, run = -1, err = 0;
      // most places have nothing: a short look every 4.5 s tells (what is looked for is three times as long, at least)
      let any = false; for (let i = i0; i + P <= i1 && !any; i += EVERY) { let d = 0; for (let k = 0; k < P && d < P * 12; k++) d += apart(a[i + k], b[i + k - lag]); any = d < P * 12; }
      if (!any) continue; q.fill(0);
      for (let i = i0; i <= i1; i++) {
        let on = false;
        if (i < i1) { const d = apart(a[i], b[i - lag]), k = (i - i0) % W; sum += d - q[k]; q[k] = d; if (i - i0 + 1 < W) continue; on = sum < W * 10.5; }
        if (on) { if (run < 0) { run = i - W + 1; err = 0; } err += sum / W; } else if (run >= 0) { const len = i - run; if (len >= min * 0.8) runs.push({ from: run, to: i, lag, score: len * (16 - err / Math.max(1, len - W + 1)) }); run = -1; }
      }
    }
    runs.sort((x, y) => y.score - x.score);
    const out = [];
    for (const r of runs) {
      if (out.some((o) => r.from < o.to && r.to > o.from)) continue;
      const [from, to] = edges(a, b, r.lag, r.from, r.to, Math.max(0, r.lag), Math.min(a.length, b.length + r.lag));
      if (to - from >= min && !out.some((o) => from < o.to && to > o.from)) out.push({ from, to, lag: r.lag });
    }
    return out;
  }
  /** Is the tune in there? By 8 seconds of it that agree clearly. -> { lag } | null */
  function spot(a, tune) {
    const W = Math.min(64, tune.length), QUICK = 16; let best = null;
    for (let i = 0; i + W <= a.length; i += 4) {
      if (!a[i] || !a[i + W - 1]) continue;
      for (let j = 0; j + W <= tune.length; j++) {
        let sum = 0, k = 0; for (; k < QUICK; k++) sum += apart(a[i + k], tune[j + k]); if (sum > QUICK * 12) continue;
        const most = best ? best.sum : W * 8.5; for (; k < W && sum < most; k++) sum += apart(a[i + k], tune[j + k]);
        if (k === W && sum < most) best = { sum, lag: i - j, from: i, to: i + W };
      }
    }
    return best;
  }

  // ---- one episode of a show ----
  const HEAD = 600, TAIL = 360;                             // (seconds listened to at the beginning and at the end)
  const spans = (d) => ({ intro: [0, Math.min(HEAD, d * 0.45)], ending: [Math.max(d * 0.7, d - TAIL), d] });
  const LIMITS = { intro: { min: 15, max: 180, least: 120, step: 20 }, ending: { min: 20, max: 240, least: 45, step: 20 } }, SETTLED = 12 * RATE, EPISODES = 3, KNOWN = 4;
  const LATE = 0.35;                                        // (how late the last bits that agree run on past the real end, and a little more: a moment early is better than late)

  // Shows use the same background music again and again, and a stretch of it without a word can be in two episodes too. An opening is longer
  // than that, or it comes a third time; and next to one that is known, something much shorter isn't another.
  const LONG = 30 * RATE, enough = (t) => t.print.length >= LONG || t.n >= 3;

  /** `tunes` [{ kind, print, n, vid, at }], `heads` and `tails` [{ vid, print }] are what is kept of the show (see kept()); `now`: for the order they're forgotten in. */
  function Show({ vid, duration, now = 0, ...state }) {
    const prints = Prints(duration), span = spans(duration), looked = { intro: 0, ending: 0 }, against = { intro: 0, ending: 0 }, stored = { intro: 0, ending: 0 };
    const others = { intro: [], ending: [] }; let changed = false, known = [], last = {};
    /** What earlier episodes left behind (it may come a moment after the first sound does). */
    function knows({ tunes = [], heads = [], tails = [] }) { known = tunes.slice(); others.intro = heads; others.ending = tails; for (const k of ['intro', 'ending']) looked[k] = against[k] = 0; }
    knows(state);
    /** The beginning of another episode, listened to next to this one, as far as it has come. */
    function beside({ vid: v, print }) { if (v === vid) return; others.intro = [{ vid: v, print }, ...others.intro.filter((o) => o.vid !== v)]; looked.intro = against.intro = 0; }
    const range = (kind) => span[kind].map((s) => Math.round(s * RATE)), heard = (a) => { let n = 0; for (let i = 0; i < a.length; i++) if (a[i]) n++; return n; };
    const wants = (t) => Object.values(span).some(([from, to]) => t > from - 1.5 && t < to + 1.5);
    /** The last seconds of it are in: what comes now is looked at and kept as it is, nothing more will follow. */
    const last8 = (a) => a.subarray(-8 * RATE).some((v) => v);
    /** Heard for a while after step `i`, so what ended there really ended. */
    const settled = (a, i) => { let n = 0; for (let k = i; k < Math.min(a.length, i + SETTLED); k++) if (a[k]) n++; return n >= Math.min(SETTLED - 2, a.length - i - 3 * RATE); };   // (the sound may stop a moment before the picture)

    function find(kind) {
      const [lo, hi] = range(kind), a = prints.at.subarray(lo, hi), n = heard(a), { min, max } = LIMITS[kind], out = [];
      if (n <= looked[kind] || (n < looked[kind] + 5 * RATE && !last8(a))) return last[kind] || [];
      looked[kind] = n;
      for (const t of known.filter((x) => x.kind === kind)) {
        const m = spot(a, t.print); if (!m) continue;
        const len = t.print.length, [from, e] = edges(a, t.print, m.lag, m.from, m.to, Math.max(0, m.lag), Math.min(a.length, m.lag + len)); let to = e, end = true;
        if (e < m.lag + len - RATE) { if (!settled(a, e)) { to = m.lag + len; end = false; } }   // (still loading: it will go on as it always does. Heard on, and it didn't: a shorter one)
        const followed = e - from, heardIt = end ? followed >= min * RATE : followed >= Math.min(15 * RATE, len * 0.6);
        if (heardIt && end && t.vid !== vid) { t.n++; t.vid = vid; t.at = now; changed = true; }
        out.push({ kind, how: t.fresh ? 'compared' : 'known', from, to, end, sure: heardIt && enough(t), tune: t, n: t.n });
      }
      // Laid over the last episodes: for a tune not known yet, or one that is really longer than it was taken for
      if (n >= against[kind] + 10 * RATE || last8(a)) {
        against[kind] = n;
        for (const o of others[kind]) {
          if (o.vid === vid) continue;
          const both = common(a, o.print, min * RATE);
          if (both.some((r) => r.to - r.from > max * RATE)) continue;   // (minutes on end: the same episode under another name, or one made of old scenes)
          for (const r of both) {
            if (!settled(a, r.to) || !settled(o.print, r.to - r.lag) || mean(a, o.print, r.lag, r.from, r.to) > 8.5) continue;
            const was = out.find((x) => r.from < x.to && r.to > x.from), print = a.slice(r.from, r.to);
            if (!was) { const t = { kind, print, n: 2, vid, at: now, fresh: true }; known.push(t); changed = true; out.push({ kind, how: 'compared', from: r.from, to: r.to, end: true, sure: enough(t), tune: t, n: 2 }); }
            else if (was.end && print.length > was.tune.print.length + 1.5 * RATE) { was.tune.print = print; was.from = r.from; was.to = r.to; changed = true; }
          }
        }
        const of = known.filter((x) => x.kind === kind); if (of.length > KNOWN) { of.sort((x, y) => y.at - x.at || y.n - x.n); known = known.filter((x) => x.kind !== kind || of.indexOf(x) < KNOWN); }
      }
      // One opening an episode: the longest. (Two parts of one, with a scene in between, are both said.)
      const most = Math.max(0, ...out.filter((x) => x.sure).map((x) => x.to - x.from)); for (const x of out) if (x.to - x.from < most * 0.4) x.sure = false;
      return last[kind] = out.sort((x, y) => x.from - y.from).map((x) => ({ ...x, start: (lo + x.from) / RATE, stop: (lo + x.to) / RATE - LATE }));
    }
    /** -> { intro: [{ from, to, sure, how, n }], ending: [...] } in seconds */
    const look = () => Object.fromEntries(['intro', 'ending'].map((kind) => [kind, find(kind).map((x) => ({ from: Math.round(x.start * 100) / 100, to: Math.round(x.stop * 100) / 100, sure: x.sure, end: x.end, how: x.how, n: x.n }))]));
    /** What to keep of the show, when there is something new worth keeping; else null. (An episode can be left at any moment, and the sound may end
     *  a little before the picture: so it's now and then, not once at the end.) */
    function kept() {
      let fresh = changed; changed = false;
      for (const kind of ['intro', 'ending']) {
        const [lo, hi] = range(kind), a = prints.at.subarray(lo, hi), n = heard(a);
        if (n < Math.min(LIMITS[kind].least * RATE, a.length * 0.6) || n <= stored[kind] || (stored[kind] && n < stored[kind] + LIMITS[kind].step * RATE && !last8(a))) continue;
        const list = others[kind], old = list.find((o) => o.vid === vid); if (old && heard(old.print) > n) continue;
        stored[kind] = n; fresh = true; others[kind] = [{ vid, print: a.slice() }, ...list.filter((o) => o.vid !== vid)].slice(0, known.some((t) => t.kind === kind && t.n >= 3) ? 2 : EPISODES + 1);   // (once the tune is known, the last two are enough to notice a new one)
      }
      return fresh ? { tunes: known.map(({ kind, print, n, vid: v, at }) => ({ kind, print, n, vid: v, at })), heads: others.intro, tails: others.ending } : null;
    }
    return { add: prints.add, knows, beside, wants, look, kept, get heard() { return { intro: heard(prints.at.subarray(...range('intro'))) / RATE, ending: heard(prints.at.subarray(...range('ending'))) / RATE }; } };
  }

  // ---- by name ----
  const OPENING = /^(the )?(op|opening|title sequence|main titles?|theme song|opening theme)( ?(theme|song|credits?|titles?|sequence|start))*[\s\d]*($|[:(~–-])|\b(opening|intro) (credits?|titles?|theme|sequence)\b|^(g[ée]n[ée]rique( de d[ée]but)?|vorspann|sigla( iniziale)?)\b/i;
  const INTRO = /^(intro|introduction)( start)?[\s\d]*$/i, RECAP = /^(recap|previously|last time|the story so far)\b/i;
  const BARE = /^((chapter|chapitre|kapitel|cap[ií]tulo|capitolo|part)?\s*\d*|[\d:.,]+)$/i, SERVICE = /^(recap|(end )?credits?( start)?|title sequence)\b/i;
  /** [{ from, to, what: 'intro' | 'recap', firm }] of [{ start, end, title }]. "Intro" can also be the scene before the opening: it's taken for one only
   *  if the list is of the kind streaming services make (recap, credits), or if it lasts a minute and a half to the second, as many openings do. The same goes for
   *  a chapter without a name. Those are not `firm`: what is heard goes before them. */
  function chapters(list, d) {
    const all = (list || []).filter((c) => c.end - c.start >= 8 && c.end - c.start <= 240 && (!d || c.start < d * 0.4)), name = (c) => String(c.title || '').trim();
    const op = all.filter((c) => OPENING.test(name(c))), service = (list || []).some((c) => SERVICE.test(name(c))), ninety = (c) => Math.abs(c.end - c.start - 90) <= 1.6;
    const by = op.length ? op : all.filter((c) => INTRO.test(name(c)) && (service || ninety(c))), bare = by.length ? [] : all.filter((c) => BARE.test(name(c)) && ninety(c) && c.start < HEAD);
    const found = by.length ? by : bare.length === 1 ? bare : [];
    return [...found.slice(0, 1).map((c) => ({ from: c.start, to: c.end, what: 'intro', firm: op.length > 0 })), ...all.filter((c) => RECAP.test(name(c))).slice(0, 1).map((c) => ({ from: c.start, to: c.end, what: 'recap', firm: true }))].sort((a, b) => a.from - b.from);
  }

  // ---- as text, for keeping ----
  const pack = (p) => { const b = new Uint8Array(p.buffer, p.byteOffset, p.byteLength); let s = ''; for (let i = 0; i < b.length; i += 8192) s += String.fromCharCode(...b.subarray(i, i + 8192)); return btoa(s); };
  const unpack = (s) => { const t = atob(String(s)), b = new Uint8Array(t.length & ~3); for (let i = 0; i < b.length; i++) b[i] = t.charCodeAt(i); return new Uint32Array(b.buffer); };
  const both = (state, f) => Object.fromEntries(['tunes', 'heads', 'tails'].map((k) => [k, ((state || {})[k] || []).map((x) => ({ ...x, print: f(x.print) }))]));
  return { Show, Prints, common, spot, chapters, spans, write: (s) => both(s, pack), read: (s) => both(s, unpack) };
})();
if (typeof module !== 'undefined') module.exports = { Tunes };
