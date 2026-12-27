'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { SubSync } = require('../public/subsync');

// a made-up film: 90 minutes of lines at irregular moments
let seed = 3; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const film = []; for (let t = 5; t < 5400;) { const d = 1.2 + rnd() * 3.3; film.push({ start: t, end: t + d }); t += d + 0.3 + rnd() * 9; }
const map = (cs, s, o) => cs.map((c) => ({ start: c.start * s + o, end: c.end * s + o }));
// the file's own track in another language: a fifth of the lines missing, the rest a little jittered
const own = film.filter(() => rnd() > 0.2).map((c) => ({ start: c.start + (rnd() - 0.5) * 0.2, end: c.end }));
const stretch = (cs, from, secs) => cs.filter((c) => c.start >= from && c.start < from + secs);
const near = (a, b, d = 0.2) => Math.abs(a - b) <= d;

test('subsync: a constant offset, found from four minutes of the file’s own track', () => {
  for (const [late, at] of [[2.7, 3000], [-11, 120], [40, 1800]]) {
    const r = SubSync.align(map(film, 1, late), stretch(own, at, 240));
    assert.equal(r.scale, 1); assert.ok(near(r.offset, -late), `${late}: ${r.offset}`);
  }
});

test('subsync: a subtitle for a 25 fps release on a 23.976 fps file (and the reverse)', () => {
  let r = SubSync.align(map(film, 25 / 23.976, 1.5), stretch(own, 3000, 240));
  assert.ok(near(r.scale, 23.976 / 25, 1e-6)); assert.ok(near(r.offset, -1.5 * 23.976 / 25));
  r = SubSync.align(map(film, 23.976 / 25, 0), own);
  assert.ok(near(r.scale, 25 / 23.976, 1e-6));
});

test('subsync: already in time, unrelated lines, too little to go on', () => {
  assert.equal(SubSync.align(film, stretch(own, 600, 240)).already, true);
  const other = []; for (let t = 5; t < 5400;) { const d = 1.2 + rnd() * 3.3; other.push({ start: t, end: t + d }); t += d + 0.3 + rnd() * 9; }
  assert.equal(SubSync.align(other, own), null);                         // another episode's subtitles: no fit
  assert.equal(SubSync.align(map(film, 1, 3), stretch(own, 600, 40)), null);   // a handful of reference lines: wait for more
});

test('subsync: lines running past the end of the video by a frame-rate speed-up', () => {
  assert.ok(near(SubSync.fitToLength(map(film, 25 / 23.976, 0), 5400).scale, 23.976 / 25, 1e-6));
  assert.equal(SubSync.fitToLength(film, 5400), null);
  assert.equal(SubSync.fitToLength(map(film, 1.3, 0), 5400), null);       // far longer: a different cut, not a speed-up
});

test('subsync: a file whose lines stop long before the video does is only a scrap', () => {
  assert.equal(SubSync.scrap(film.slice(0, 11), 1440), true);
  assert.equal(SubSync.scrap(film, 5400), false);
  assert.equal(SubSync.scrap(film.slice(0, 11), 0), false);               // length not known yet: can't say
});
