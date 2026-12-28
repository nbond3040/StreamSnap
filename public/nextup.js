'use strict';
/* When to offer the next episode. Best first:
   1. the file's own chapters, when one of them is the ending (or a bare 90-second one near the end, an anime ending),
   2. the ending song, recognized by its sound (tunes.js),
   3. where the viewer went on by hand in earlier episodes of the same show,
   4. a modest stretch before the end.
   Only ever an offer: nothing here moves on by itself. No player and no page in here, so it can be tested alone (test/nextup.test.js). */
const NextUp = (() => {
  const ENDING = /^(the )?(ed|ending|outro|end ?credits?|closing|credits?)( ?(theme|song|credits?|titles?|roll|start))*[\s\d]*($|[:(~–-])|\b(end|closing) (credits?|titles?|theme)\b|^(cr[ée]ditos|g[ée]n[ée]rique de fin|abspann|titoli di coda)\b/i;
  const PREVIEW = /\b(preview|next (time|episode)|trailer|coming up)\b/i;
  const BARE = /^((chapter|chapitre|kapitel|cap[ií]tulo|capitolo|part)?\s*\d*|[\d:.,]+)$/i;
  /** Without anything better: the last 20 to 90 seconds, by the length of the episode (58 s of 24 minutes). */
  const usual = (d) => Math.min(d / 4, Math.max(20, Math.min(90, d * 0.04)));

  /**
   * @param chapters [{ start, end, title }] in seconds, @param song { from, to } or null, @param learned seconds before the end, or 0
   * @returns [{ from, to, why }]: the stretches in which the next episode is offered; the last one runs to the end (to: Infinity)
   */
  function plan({ chapters = [], duration: d, song = null, learned = 0 }) {
    if (!(d > 60)) return [];
    const list = (chapters || []).filter((c) => c.end > c.start), late = (c) => c.start >= d * 0.7 && c.start <= d - 5;
    const name = (c) => String(c.title || '').trim();
    let i = list.findIndex((c) => late(c) && ENDING.test(name(c)) && c.start >= d - 15 * 60);
    if (i < 0) i = list.findIndex((c) => late(c) && BARE.test(name(c)) && Math.abs(c.end - c.start - 90) <= 2 && c.start >= d - 300);
    if (i >= 0) {
      // the story can go on after the ending: then the offer goes away with the ending, and comes back for the very end
      const more = list.slice(i + 1).find((c) => !PREVIEW.test(name(c)) && !ENDING.test(name(c)) && c.end - c.start > 20);
      if (!more) return [{ from: list[i].start, to: Infinity, why: 'chapter' }];
      const last = Math.max(more.start + 1, d - 20);
      return [{ from: list[i].start, to: more.start, why: 'chapter' }, { from: last, to: Infinity, why: 'end' }];
    }
    if (song && song.from >= d * 0.6 && song.from < d - 5) {   // (after it: a preview at most, or the story goes on)
      if (d - song.to <= 45) return [{ from: song.from, to: Infinity, why: 'song' }];
      return [{ from: song.from, to: song.to, why: 'song' }, { from: d - 20, to: Infinity, why: 'end' }];
    }
    if (learned >= 5) return [{ from: d - Math.min(learned, most(d)), to: Infinity, why: 'learned' }];
    return [{ from: d - usual(d), to: Infinity, why: 'usual' }];
  }

  /** The furthest from the end a move to the next episode still counts as "the credits were on" (else the episode was given up on). */
  const most = (d) => Math.min(d * 0.2, 480);
  /**
   * The viewer went on `left` seconds before the end. `seen`: the last ones of this show, oldest first; `offered`: how long before the
   * end the offer came up, 0 if it hadn't. Pressing it soon after it comes up says it came at the right moment, and changes nothing
   * (counting the moment of the press would move it later, a few seconds with every episode).
   */
  function learn(seen, { left, duration, offered = 0 }) {
    const old = (Array.isArray(seen) ? seen : []).filter((n) => n >= 5).slice(-3);
    if (!(left >= 5) || left > most(duration)) return old;
    if (offered && left <= offered && offered - left < 20) return old;
    return [...old, Math.round(left)].slice(-3);
  }
  /** What to go by: the middle one of the last three (of two, the later moment), so one odd evening doesn't bring it up early. */
  const learned = (seen) => { const v = (Array.isArray(seen) ? seen : []).filter((n) => n >= 5).sort((a, b) => a - b); return v.length ? v[Math.floor((v.length - 1) / 2)] : 0; };
  const at = (list, t) => list.find((w) => t >= w.from && t < w.to) || null;
  return { plan, learn, learned, at, usual };
})();
if (typeof module !== 'undefined') module.exports = { NextUp };
