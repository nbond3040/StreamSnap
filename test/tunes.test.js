'use strict';
// Skip intro: the opening found by its sound (public/tunes.js), the button (public/skipintro.js), and what is kept (src/lib/tunes.js).
// The "episodes" are made here: tunes of random notes over scenes of noise and hum, never the same twice.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Tunes } = require('../public/tunes');

const SR = 8000;
const random = (seed) => () => { seed |= 0; seed = seed + 0x6d2b79f5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
/** Music: three voices, a new chord every third of a second. */
function tune(seed, secs) {
  const r = random(seed), x = new Float32Array(secs * SR), step = Math.round(SR / 3);
  for (let at = 0; at < x.length; at += step) for (let v = 0; v < 3; v++) {
    const f = 330 * 2 ** (Math.floor(r() * 36) / 12) * 2 * Math.PI / SR, loud = 0.08 + 0.1 * r();
    for (let i = at; i < Math.min(x.length, at + step); i++) x[i] += loud * Math.sin(f * i) * (1 - (i - at) / step * 0.6) + loud * 0.4 * Math.sin(2 * f * i);
  }
  return x;
}
/** A scene: wind and hum, louder and softer, with bursts like words. */
function scene(seed, secs) {
  const r = random(seed), x = new Float32Array(secs * SR); let low = 0, loud = 0.1, f = 0.2;
  for (let i = 0; i < x.length; i++) {
    if (i % 1600 === 0) { loud = r() < 0.3 ? 0.01 : 0.05 + 0.2 * r(); f = (110 + 200 * r()) * 2 * Math.PI / SR; }
    low += ((r() - 0.5) - low) * 0.5; x[i] = loud * low + loud * 0.4 * (Math.sin(f * i) + 0.6 * Math.sin(3 * f * i) + 0.4 * Math.sin(7 * f * i));
  }
  return x;
}
const join = (...p) => { const x = new Float32Array(p.reduce((n, a) => n + a.length, 0)); let i = 0; for (const a of p) { x.set(a, i); i += a.length; } return x; };
/** The same as another file would have it: another loudness, and a little noise from the squeezing. */
const copy = (x, seed) => { const r = random(seed), g = 0.3 + r(); return x.map((v) => v * g + (r() - 0.5) * 0.006); };
const D = 700;
/** Listens to `x`, which begins at `from`, a second at a time; `each` hears what is found on the way. */
function listen(show, x, from = 0, each = () => {}) { for (let i = 0; i < x.length; i += SR) { show.add(x.subarray(i, i + SR), from + i / SR); each(show.look(), from + i / SR + 1); } return show.look(); }
const keep = (show) => JSON.parse(JSON.stringify(Tunes.write(show.kept())));
const near = (a, b, by, what) => assert.ok(Math.abs(a - b) <= by, `${what}: ${a}, expected about ${b}`);

const OP = tune(1, 40), ED = tune(2, 35);
const episode = (n, at, op = OP) => copy(join(scene(n * 10, at), op, scene(n * 10 + 1, 90)), n);

test('an opening is found by its sound wherever it comes, from the second episode on', () => {
  let s = Tunes.Show({ vid: 'e1', duration: D, now: 1 }), first = null;
  assert.deepEqual(listen(s, episode(1, 41.3)).intro, [], 'nothing to compare the first one with');
  let state = keep(s); assert.equal(state.heads.length, 1);

  s = Tunes.Show({ vid: 'e2', duration: D, now: 2 }); s.knows(Tunes.read(state));
  let [got] = listen(s, episode(2, 12.6), 0, (l, t) => { if (first == null && l.intro.some((x) => x.sure)) first = t; }).intro;
  near(got.from, 12.6, 0.8, 'its beginning'); near(got.to, 52.6, 0.9, 'its end'); assert.ok(got.sure && got.end); assert.equal(got.how, 'compared');
  assert.ok(first >= 60, 'said once it was heard to end, not in the middle of it: ' + first);
  state = keep(s); assert.equal(state.tunes.length, 1);

  s = Tunes.Show({ vid: 'e3', duration: D, now: 3 }); s.knows(Tunes.read(state)); first = null; let to = 0;
  [got] = listen(s, episode(3, 77), 0, (l, t) => { const x = l.intro.find((y) => y.sure); if (first == null && x) { first = t; to = x.to; } }).intro;
  near(got.from, 77, 0.8, 'its beginning'); near(got.to, 117, 0.9, 'its end'); assert.equal(got.how, 'known');
  assert.ok(first <= 77 + 25, 'a known one is recognized soon: ' + first); near(to, 117, 0.9, 'and where it will end is known then');
});

test('the first episode of a show: found by laying it over the next one, listened to alongside', () => {
  const s = Tunes.Show({ vid: 'e1', duration: D, now: 1 }), o = Tunes.Show({ vid: 'e2', duration: D, now: 1 }), mine = episode(1, 41.3), next = join(episode(2, 70), scene(99, 80)); let first = null, got = [];
  for (let i = 0; i < 230; i++) {                           // (this one plays, loaded 100 s ahead; the next one's sound comes ten times as fast)
    const at = i ? 100 + i : 0, x = mine.subarray(at * SR, (i ? at + 1 : 101) * SR); if (x.length) s.add(x, at);
    if (i * 10 < 280) { o.add(next.subarray(i * 10 * SR, (i + 1) * 10 * SR), i * 10); o.look(); const k = o.kept(); if (k) s.beside(Tunes.read(JSON.parse(JSON.stringify(Tunes.write(k)))).heads[0]); }
    got = s.look().intro.filter((y) => y.sure); if (got.length && first == null) first = i;
  }
  assert.ok(first != null && first <= 41, `known before the viewer gets there: after ${first} s`);
  near(got[0].from, 41.3, 0.8, 'its beginning'); near(got[0].to, 81.3, 0.9, 'its end'); assert.equal(got.length, 1);
  const state = keep(s); assert.deepEqual([state.tunes.length, state.heads.map((h) => h.vid).sort()], [1, ['e1', 'e2']], 'and kept for the ones to come');
});

test('a new opening is learned after one episode, and the old one is still known', () => {
  const NEW = tune(7, 38); let state = { tunes: [], heads: [], tails: [] };
  const watch = (n, at, op) => { const s = Tunes.Show({ vid: 'e' + n, duration: D, now: n }); s.knows(Tunes.read(state)); const r = listen(s, episode(n, at, op)).intro.filter((x) => x.sure); const k = s.kept(); if (k) state = JSON.parse(JSON.stringify(Tunes.write(k))); return r; };
  watch(1, 20, OP); assert.equal(watch(2, 33, OP).length, 1);
  assert.equal(watch(3, 25, NEW).length, 0, 'not known yet: no button, instead of a wrong one');
  const [got] = watch(4, 60, NEW); near(got.from, 60, 0.8, 'the new one'); near(got.to, 98, 0.9, 'its end');
  assert.equal(watch(5, 15, OP).length, 1);
});

test('no opening, no button: different scenes have nothing in common', () => {
  let state = { tunes: [], heads: [], tails: [] };
  for (let n = 1; n <= 4; n++) { const s = Tunes.Show({ vid: 'e' + n, duration: D, now: n }); s.knows(Tunes.read(state)); assert.deepEqual(listen(s, copy(scene(500 + n, 170), n)).intro, []); state = keep(s); }
  assert.equal(state.tunes.length, 0);
});

test('short music heard in two episodes isn’t taken for the opening; the third time it is', () => {
  const JINGLE = tune(9, 20); let state = { tunes: [], heads: [], tails: [] }; const seen = [];
  for (let n = 1; n <= 3; n++) { const s = Tunes.Show({ vid: 'e' + n, duration: D, now: n }); s.knows(Tunes.read(state)); seen.push(listen(s, episode(n, 10 + 13 * n, JINGLE)).intro.filter((x) => x.sure).length); state = keep(s); }
  assert.deepEqual(seen, [0, 0, 1]);
});

test('the same episode again (or a copy of it) is not compared with itself', () => {
  const s = Tunes.Show({ vid: 'e1', duration: D, now: 1 }); listen(s, episode(1, 30)); const state = keep(s);
  const again = Tunes.Show({ vid: 'e1', duration: D, now: 2 }); again.knows(Tunes.read(state)); assert.deepEqual(listen(again, episode(1, 30)).intro, []);
  const twin = Tunes.Show({ vid: 'other', duration: 1500, now: 3 }), long = copy(scene(77, 220), 4), one = Tunes.Show({ vid: 'one', duration: 1500, now: 1 });
  listen(one, long); twin.knows(Tunes.read(keep(one))); assert.deepEqual(listen(twin, copy(long, 9)).intro, [], 'minutes on end the same: a copy, not an opening');
});

test('the ending song is found the same way, also when the sound stops before the picture does', () => {
  const tail = (n, len) => { const x = copy(join(scene(n * 30, 50), ED, scene(n * 30 + 1, 15)), n); return x.subarray(0, x.length - (len || 0) * SR); };
  const one = Tunes.Show({ vid: 'e1', duration: D, now: 1 }); listen(one, tail(1, 2), D - 100); let state = one.kept(); assert.ok(state, 'its last minutes are kept');
  state = JSON.parse(JSON.stringify(Tunes.write(state))); assert.equal(state.tails.length, 1);
  const two = Tunes.Show({ vid: 'e2', duration: D, now: 2 }); two.knows(Tunes.read(state));
  const [got] = listen(two, tail(2, 2), D - 100).ending; assert.ok(got && got.sure); near(got.from, D - 50, 0.8, 'where it begins'); near(got.to, D - 15, 0.9, 'where it ends');
});

test('chapters: an opening by its name, and what is only maybe one says so', () => {
  const c = (...l) => l.map(([title, start, end]) => ({ title, start, end })), pick = (l, d = 1420) => Tunes.chapters(l, d).map((x) => [x.what, x.from, x.to, x.firm]);
  assert.deepEqual(pick(c(['Prologue', 0, 73], ['Opening', 73, 163], ['Part A', 163, 700])), [['intro', 73, 163, true]]);
  assert.deepEqual(pick(c(['Intro', 0, 73], ['OP', 73, 163], ['Episode', 163, 700])), [['intro', 73, 163, true]], '"Intro" is the scene before it here');
  assert.deepEqual(pick(c(['Recap', 0, 45], ['Intro', 45, 80], ['Scene 1', 80, 600])), [['recap', 0, 45, true], ['intro', 45, 80, false]]);
  assert.deepEqual(pick(c(['Intro', 0, 240], ['Part A', 240, 700])), [], 'four minutes of "Intro" are the story');
  assert.deepEqual(pick(c(['Intro', 0, 200], ['Part A', 200, 700])), []);
  assert.deepEqual(pick(c(['Chapter 1', 0, 100], ['Chapter 2', 100, 190], ['Chapter 3', 190, 700])), [['intro', 100, 190, false]], 'a nameless minute and a half');
  assert.deepEqual(pick(c(['Chapter 1', 0, 90], ['Chapter 2', 90, 180], ['Chapter 3', 180, 700])), [], 'two of them: which?');
  assert.deepEqual(pick(c(['The Opening Move', 30, 120])), []);
});

test('the button: there while the opening plays, one press goes to its end, then it is gone', async () => {
  const src = fs.readFileSync(path.join(__dirname, '../public/skipintro.js'), 'utf8'), log = [], sent = [];
  const cls = new Set(), button = { hidden: true, blur() {}, lastChild: { textContent: '' }, classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c) } };
  let t = 0, tell = null, about = null, recalled = null, endings = 0;
  const ears = { follow: (a, f) => { about = a; tell = f; return true; }, recall: (s) => { recalled = s; }, stop() {} };
  const api = async (p, body) => { sent.push([p, body]); return { tunes: [], heads: ['h'], tails: [] }; };
  const { SkipIntro } = new Function('Tunes', 'Diag', 'api', 'module', src + ';return module.exports')(Tunes, { log: (type, f) => log.push([type, f]) }, api, {});
  const s = SkipIntro({ button, cur: () => t, total: () => 1420, seek: (x) => { t = x; }, ears, onEnding: () => endings++ });
  const at = (x) => { t = x; s.tick(); return button.hidden ? '' : button.lastChild.textContent; };

  s.begin({ ref: 'r1', show: 'tt1', vid: 'tt1:1:2', chapters: [] }); s.hear(); await new Promise((q) => setImmediate(q));
  assert.deepEqual([about.vid, about.duration, recalled.heads[0]], ['tt1:1:2', 1420, 'h']);
  assert.equal(at(80), '', 'nothing known: no button');
  tell({ tunes: { intro: [{ from: 73, to: 163, sure: false, end: true, how: 'compared', n: 2 }], ending: [] }, heard: { intro: 100, ending: 0 }, keep: null });
  assert.equal(at(80), '', 'not sure: no button');
  tell({ tunes: { intro: [{ from: 73, to: 163, sure: true, end: true, how: 'known', n: 4 }], ending: [{ from: 1300, to: 1390, sure: true, end: true, how: 'known', n: 3 }] }, heard: { intro: 200, ending: 0 }, keep: { tunes: ['x'] } });
  assert.equal(button.hidden, false, 'there at once, it is in the middle of it'); assert.equal(s.label, 'Skip intro');
  assert.deepEqual(sent.at(-1), ['/tunes?id=tt1', { tunes: ['x'] }]); assert.deepEqual(s.song, { from: 1300, to: 1390 }); assert.ok(endings);
  assert.equal(at(72), ''); assert.equal(at(74), 'Skip intro'); assert.equal(at(161), '', 'not for the last moments of it');
  at(90); assert.equal(s.skip('key'), true); assert.equal(t, 163); assert.equal(button.hidden, true); assert.equal(s.skip('key'), false, 'pressed again: nothing');
  assert.equal(at(100), 'Skip intro', 'gone back into it: there again');
  s.begin({ ref: 'r2', show: 'tt1', vid: 'tt1:1:3', chapters: [{ title: 'Recap', start: 0, end: 40 }, { title: 'Opening', start: 40, end: 130 }] });
  assert.equal(button.hidden, false); assert.equal(at(20), 'Skip recap'); assert.equal(at(50), 'Skip intro'); assert.equal(s.song, null, 'the last episode’s song is not this one’s');
  s.end(); assert.equal(button.hidden, true); assert.ok(log.some(([type, f]) => type === 'skip' && f.by === 'key' && f.to === 163));
});

test('the first episode: when another one is listened to, and when not', async () => {
  const src = fs.readFileSync(path.join(__dirname, '../public/skipintro.js'), 'utf8'), print = (n) => Uint32Array.from({ length: 4000 }, (_, i) => (i < n ? i * 7919 + 5 : 0) >>> 0);
  const button = () => ({ hidden: true, blur() {}, lastChild: { textContent: '' }, classList: { add() {}, remove() {} } }), settle = () => new Promise((q) => setTimeout(q, 5));
  const run = async ({ state = { tunes: [], heads: [], tails: [] }, chapters = [], from = 0, spare = 60, found = { vid: 'e2', refs: ['bad', 'small'] }, play } = {}) => {
    const log = [], asked = [], beside = []; let t = from, tell = null, tellOther = null, gone = 0, looked = 0, hand = spare, done;
    const { SkipIntro } = new Function('Tunes', 'Diag', 'api', 'module', src + ';return module.exports')(Tunes, { log: (type, f) => log.push({ type, ...f }) }, async () => Tunes.write(state), {});
    const s = SkipIntro({ button: button(), cur: () => t, total: () => 1420, seek() {}, ears: { follow: (a, f) => { tell = f; return true; }, recall() {}, beside: (h) => beside.push(h.vid), stop() {} },
      other: { ears: { stream() {}, forget() { gone++; if (done) done(true); }, follow: (a, f) => { tellOther = f; return true; }, fetchFrom: async (ref, at, most, how) => { asked.push([ref, at, most, how]); return ref !== 'bad' && new Promise((ok) => { done = ok; }); } }, find: async () => { looked++; return found; }, spare: () => hand } });
    s.begin({ ref: 'r1', show: 'tt1', vid: 'e1', chapters }); s.hear(); await settle(); s.tick(); await settle();
    if (play) await play({ s, tell: (m) => tell(m), tellOther: (m) => tellOther(m), at: (x) => { t = x; s.tick(); }, hand: (x) => { hand = x; } });
    const now = gone; s.end(); return { log, asked, beside, looked, gone: now };
  };
  let r = await run({ play: async ({ tell, tellOther }) => {
    tellOther({ heard: { intro: 140, ending: 0 }, tunes: { intro: [], ending: [] }, keep: { heads: [{ vid: 'e2', print: 'x' }] } });
    tell({ tunes: { intro: [{ from: 60, to: 150, sure: true, end: true, how: 'compared', n: 2 }], ending: [] }, heard: { intro: 170, ending: 0 }, keep: null });
  } });
  assert.deepEqual(r.asked, [['bad', 0, 600, 'fast'], ['small', 0, 600, 'fast']], 'a copy that can’t be read: the next one'); assert.deepEqual(r.beside, ['e2']);
  assert.equal(r.gone, 3, 'once found, no more of it is fetched'); assert.ok(r.log.some((e) => e.type === 'tunes.other' && e.found && e.heard === 140));
  assert.equal((await run({ state: { tunes: [{ kind: 'intro', print: print(700), n: 2, vid: 'e0', at: 1 }], heads: [], tails: [] } })).looked, 0, 'its opening is known');
  assert.equal((await run({ state: { tunes: [], heads: [{ vid: 'e0', print: print(3000) }], tails: [] } })).looked, 0, 'an earlier episode was heard');
  assert.equal((await run({ state: { tunes: [], heads: [{ vid: 'e0', print: print(1100) }], tails: [] } })).looked, 1, 'one that was gone on with in the middle is no use');
  assert.equal((await run({ chapters: [{ title: 'Opening', start: 60, end: 150 }] })).looked, 0, 'the file says where it is');
  assert.equal((await run({ from: 461 })).looked, 0, 'gone on with past its opening'); assert.equal((await run({ spare: 30 })).looked, 0, 'the video comes first');
  assert.equal((await run({ play: async ({ s, at }) => { s.begin({ ref: 'r2', show: 'tt1', vid: 'e1', chapters: [] }); s.hear(); await settle(); at(1); await settle(); } })).looked, 1, 'opened again (another quality, a restart): once is enough');
  assert.equal((await run({ spare: Infinity, play: async ({ at }) => { at(1400); } })).log.some((e) => /needs the connection/.test(e.why || '')), false, 'loaded to its end, it needs nothing');
  r = await run({ found: null }); assert.ok(r.log.some((e) => e.type === 'tunes.other' && e.why === 'no other episode'));
  const clock = Date.now; try { r = await run({ play: async ({ at, hand }) => { const n = Date.now(); hand(3); at(5); Date.now = () => n + 4000; at(6); } }); } finally { Date.now = clock; }
  assert.ok(r.log.some((e) => e.type === 'tunes.other' && /needs the connection/.test(e.why)));
});

test('what is kept of a show: read back as it was, and nothing that doesn’t belong', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunes-')); const config = require('../src/lib/config'); const was = config.dir;
  Object.defineProperty(config, 'dir', { value: dir, configurable: true, writable: true });
  try {
    const store = require('../src/lib/tunes'), print = Uint32Array.from({ length: 300 }, (_, i) => i * 7919 >>> 0);
    const state = Tunes.write({ tunes: [{ kind: 'intro', print, n: 3, vid: 'a', at: 5 }], heads: [{ vid: 'a', print }], tails: [] });
    assert.deepEqual(await store.get('tt5'), { tunes: [], heads: [], tails: [] });
    assert.equal(await store.set('tt5', state), true); assert.deepEqual(await store.get('tt5'), state);
    assert.deepEqual([...Tunes.read(await store.get('tt5')).tunes[0].print], [...print]);
    await store.set('../../x', { tunes: [{ kind: 'other', print: 'AAAA', vid: 'a' }, null], heads: [{ vid: 'a', print: '<b>' }, { vid: 9, print: 'AAAA' }], tails: 'no', more: 1 });
    assert.deepEqual(await store.get('../../x'), { tunes: [], heads: [], tails: [] }); assert.equal(fs.readdirSync(path.join(dir, 'tunes')).length, 2);
    assert.ok(fs.readdirSync(path.join(dir, 'tunes')).every((n) => /^[0-9a-f]{24}\.json$/.test(n)));
  } finally { Object.defineProperty(config, 'dir', { value: was, configurable: true, writable: true }); fs.rmSync(dir, { recursive: true, force: true }); }
});
