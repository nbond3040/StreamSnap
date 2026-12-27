'use strict';
/* Lines a downloaded subtitle up with this video, without listening to it.
   A downloaded subtitle was timed against some release of the title, not necessarily the one playing: it is often off by a few
   seconds throughout (a different intro or studio logo), or drifts further and further off (made for a 25 fps release while this
   one runs at 23.976, or the other way round). Both are one straight-line mapping: new time = old time x scale + offset.

   align(cues, ref): `ref` is a subtitle track inside the file itself, so timed to this very video, in any language: lines start at
   the same moments whatever language they are in. Every pairing of a downloaded line with a nearby reference line votes for the
   offset that would make them start together; the true offset collects a vote from most lines, wrong ones only scattered votes.
   fitToLength(cues, duration): with no reference, the one case that is certain: lines running on past the end of the video, by
   just the 4% a 25 fps speed-up makes.

   Cues are { start, end } in seconds. Both return { scale, offset, ... } or null when nothing clearly fits. */
const SubSync = (() => {
  const SCALES = [1, 23.976 / 25, 25 / 23.976, 24 / 25, 25 / 24, 23.976 / 24, 24 / 23.976];
  const WINDOW = 90;     // the furthest off (in seconds) a release can be that we look for
  const NEAR = 0.4;      // a line counts as matching when it starts within this of a reference line

  /** Index of the first value >= x in sorted `a`. */
  function lowerBound(a, x) { let lo = 0, hi = a.length; while (lo < hi) { const m = (lo + hi) >> 1; if (a[m] < x) lo = m + 1; else hi = m; } return lo; }

  /** How many lines land on a reference line under this mapping, out of how many fall inside the reference's stretch. */
  function score(starts, ref, scale, offset) {
    const from = ref[0] - 2, to = ref[ref.length - 1] + 2;
    let of = 0, hit = 0; const diffs = [];
    for (const c of starts) {
      const x = c * scale + offset;
      if (x < from || x > to) continue;
      of++;
      const i = lowerBound(ref, x - NEAR);
      if (i < ref.length && ref[i] <= x + NEAR) { hit++; diffs.push(ref[i] - x); }
    }
    return { of, hit, diffs };
  }

  function align(cues, refCues, opts = {}) {
    const ref = refCues.map((c) => c.start).filter(Number.isFinite).sort((a, b) => a - b);
    const all = cues.map((c) => c.start).filter(Number.isFinite).sort((a, b) => a - b);
    if (ref.length < 12 || all.length < 12) return null;
    // only lines that could fall in the reference's stretch under some mapping take part (the reference may be a few minutes)
    const lo = (ref[0] - WINDOW) / 1.05, hi = (ref[ref.length - 1] + WINDOW) * 1.05;
    let starts = all.filter((c) => c >= lo && c <= hi);
    if (starts.length > 400) { const k = starts.length / 400; starts = Array.from({ length: 400 }, (_, i) => starts[Math.floor(i * k)]); }
    let best = null;
    for (const scale of SCALES) {
      const votes = new Map();
      for (const c of starts) {
        const x = c * scale;
        for (let i = lowerBound(ref, x - WINDOW); i < ref.length && ref[i] <= x + WINDOW; i++) {
          const bin = Math.round((ref[i] - x) * 10);
          votes.set(bin, (votes.get(bin) || 0) + 1);
        }
      }
      let top = null, topN = 0;
      for (const [bin, n] of votes) { const sum = n + (votes.get(bin - 1) || 0) + (votes.get(bin + 1) || 0); if (sum > topN) { topN = sum; top = bin; } }
      if (top == null) continue;
      // refine: the middle of the gaps between the lines that now land on a reference line
      let offset = top / 10;
      const first = score(starts, ref, scale, offset);
      if (first.diffs.length) { const d = [...first.diffs].sort((a, b) => a - b); offset += d[d.length >> 1]; }
      const s = score(starts, ref, scale, offset);
      if (!best || s.hit > best.hit) best = { scale, offset, hit: s.hit, of: s.of };
    }
    if (!best || !best.of) return null;
    const as = score(starts, ref, 1, 0);   // how well it fits untouched
    const minHit = opts.minHit || 12;
    const ratio = best.hit / best.of;
    // It must explain most lines, and clearly better than leaving it alone. (Lines a reference in another language splits or
    // merges differently miss, so "most" is a little under half; random offsets explain a few percent.)
    if (best.hit < minHit || ratio < 0.35 || best.hit < as.hit * 1.25 + 3) {
      return as.of && as.hit >= minHit && as.hit / as.of >= 0.35 ? { scale: 1, offset: 0, matched: as.hit, of: as.of, already: true } : null;
    }
    if (best.scale === 1 && Math.abs(best.offset) < 0.15) return { scale: 1, offset: 0, matched: best.hit, of: best.of, already: true };
    return { scale: best.scale, offset: Math.round(best.offset * 100) / 100, matched: best.hit, of: best.of };
  }

  function fitToLength(cues, duration) {
    if (!duration || duration < 600 || cues.length < 20) return null;
    const last = Math.max(...cues.map((c) => c.end).filter(Number.isFinite));
    if (!(last > duration + 30 && last < duration * 1.06)) return null;
    // the speed-up that brings the last line just inside the video, out of the ones releases actually differ by
    const fits = SCALES.filter((s) => s < 1 && last * s <= duration + 2).sort((a, b) => b - a);
    return fits.length ? { scale: fits[0], offset: 0, byLength: true } : null;
  }

  /** Whether this is only a scrap of the captions: the lines stop long before the video does (some files hold a dozen lines and end after two minutes). */
  function scrap(cues, duration) {
    if (!duration || duration < 600) return false;
    return cues.reduce((last, c) => (c.end > last ? c.end : last), 0) < duration * 0.6;
  }

  return { align, fitToLength, scrap };
})();
if (typeof module !== 'undefined') module.exports = { SubSync };
