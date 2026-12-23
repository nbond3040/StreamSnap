'use strict';
/* Which copies carry the same broadcast, as found by sound while two of them played side by side (lib/align.js), kept past the tune.

   Every comparison is a fact about two copies: the same broadcast, or not. What two copies that were never compared have to do with
   each other follows from the facts between them: the same as the same is the same, the same as a different one is different, and
   two that each differ from a third say nothing about each other. (They used to be sorted into two bins, "like the first" and "not":
   any two in the second bin passed for the same broadcast.)

   Comparing two copies again replaces what was found before. Where the facts between two copies disagree, "the same" counts: two sounds
   that match are no accident, while two that don't may only have been too far apart in time to be compared. And a channel can join a
   broadcast it wasn't on before (a local station half an hour ahead of the game), so "different" is only believed for a while; "the
   same" for the evening. */
const SAME_MS = 3 * 3600000, DIFFERENT_MS = 20 * 60000, MOST = 500;
const facts = new Map();   // "x|y" (x < y) -> { same, at }

const keyOf = (x, y) => (x < y ? `${x}|${y}` : `${y}|${x}`);
function note(x, y, same) {
  x = Number(x); y = Number(y); if (x === y) return;
  const k = keyOf(x, y); facts.delete(k); facts.set(k, { same: !!same, at: Date.now() });
  if (facts.size > MOST) facts.delete(facts.keys().next().value);
}
/** true, false, or null when nothing says so. */
function same(x, y) {
  x = Number(x); y = Number(y); if (x === y) return true;
  const now = Date.now(), next = new Map();
  for (const [k, f] of facts) {
    if (now - f.at > (f.same ? SAME_MS : DIFFERENT_MS)) continue;
    const [a, b] = k.split('|').map(Number);
    if ((a === x && b === y) || (a === y && b === x)) return f.same;   // (compared with each other: that settles it)
    for (const [p, q] of [[a, b], [b, a]]) { if (!next.has(p)) next.set(p, []); next.get(p).push({ to: q, same: f.same }); }
  }
  // everything that is the same as x, step by step; then whether one of those was found to differ from something the same as y
  const reach = (from) => { const all = new Set([from]); for (const id of all) for (const f of next.get(id) || []) if (f.same) all.add(f.to); return all; };
  const mine = reach(x); if (mine.has(y)) return true;
  const theirs = reach(y);
  for (const id of mine) for (const f of next.get(id) || []) if (!f.same && theirs.has(f.to)) return false;
  return null;
}
module.exports = { note, same, _facts: facts };
