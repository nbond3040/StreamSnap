'use strict';
// What went wrong on 28 December, replayed: a copy left running unseen after two moves at once, moves onto a copy that had nothing more to
// show, parts of a game skipped or shown twice at a move, and a message that named the wrong provider
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os'), fs = require('fs'), path = require('path'), vm = require('node:vm');
process.env.STREAMSNAP_HOME = process.env.STREAMSNAP_HOME || fs.mkdtempSync(path.join(os.tmpdir(), 'ssmoves-'));
const providers = require('../src/lib/providers');
const livecopies = require('../src/lib/livecopies');
const livesession = require('../src/lib/livesession');
const livehistory = require('../src/lib/livehistory');
const align = require('../src/lib/align');
const live = require('../src/lib/live');
const diag = require('../src/lib/diag');
const P2 = providers.OFFSET, A = 501, B = P2 + 501, C = P2 + 502, HZ = 90000, WRAP = 2 ** 33;
const cfg = { xtreamUrl: 'http://a.example', xtreamUser: 'u', xtreamPass: 'p', xtreamName: 'Alpha', xtream2Url: 'http://b.example', xtream2User: 'u', xtream2Pass: 'p', xtream2Name: 'Beta' };
const source = (id, state = 'live') => { const s = new livesession.Source(cfg, id); s.state = state; s.lastData = s.firstData = Date.now(); s.via = 'hls'; s.target = 10; s.release = () => {}; return s; };
function session(t, alts = [B, C]) {
  t.mock.method(providers, 'maxConnections', async () => 1); t.mock.method(providers, 'holding', () => 0);
  const s = new livesession.Session(`moves${Math.random().toString(36).slice(2)}`, cfg, A, { alts });
  clearInterval(s.timer); t.after(() => s.close());
  s.active = source(A); s.all.add(s.active);
  s.pipe = { src: s.active, finishing: false, finish() { this.finishing = true; }, kill() {}, tailBytes: () => null, lastC: 1000 * HZ, lastMt: Date.now(), epoch: 0, cursor: { n: 0, off: 0 } };
  s.lastPipe = { ...s.pipe, firstAt: Date.now() - 60000 };
  s.lineUp(B, A, true); s.lineUp(C, A, true);
  return s;
}
/** What a copy has received: a piece a second, up to `to` on its own clock (s). */
function holds(s, from, to, now = Date.now()) {
  s.ring = []; s.n = 0; s.pushed = 0;
  for (let c = from; c <= to; c++) { s.pushed += 1000; s.ring.push({ n: s.n++, t: now - (to - c) * 500, mt: now - (to - c) * 1000, c: ((c * HZ) % WRAP + WRAP) % WRAP, buf: Buffer.alloc(1000, c & 255), epoch: s.epoch, end: s.pushed }); }
  return s;
}
const events = (t) => { const l = []; t.mock.method(diag, 'log', (type, f) => { l.push({ type, ...f }); }); return l; };
test.beforeEach(() => { livecopies._answers.clear(); livesession._pairs.clear(); livesession._livedAt.clear(); livehistory._reset(); live.hlsState.bad.clear(); live.hlsState.quiet.clear(); });

test('the player asks to move while its copy is being reconnected: one move, and nothing is left running', async (t) => {
  const log = events(t), s = session(t), a = s.active, b = s.standby = source(B); s.all.add(b);
  a.state = 'ended'; let answer; t.mock.method(a, 'open', () => new Promise((ok) => { a.state = 'connecting'; answer = ok; }));
  const connected = s.connect(0);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(s.switchTo('stalls', true), true);          // (POST /api/live/switch)
  answer(false);                                            // (hung up by the move)
  assert.equal(await connected, true);
  assert.equal(s.active, b, 'the copy moved to stands'); assert.equal(b.closed, false); assert.equal(a.closed, true);
  assert.equal(log.some((e) => e.type === 'live.failover'), false);
  assert.deepEqual([...s.all].filter((x) => !x.closed), [b], 'one connection');
});

test('the same with the copy moved to not up yet: it is waited for', async (t) => {
  events(t); const s = session(t), a = s.active, b = source(B, 'connecting'); s.all.add(b);
  a.state = 'ended'; let answer; t.mock.method(a, 'open', () => new Promise((ok) => { answer = ok; })); let opened = 0; t.mock.method(b, 'open', async () => { opened++; return true; });
  const connected = s.connect(0); await new Promise((r) => setTimeout(r, 20));
  s.active = b; a.close(); answer(false);
  await new Promise((r) => setTimeout(r, 20)); b.state = 'live'; b.wake();
  assert.equal(await connected, true); assert.equal(s.active, b); assert.equal(opened, 0, 'not opened a second time');
});

test('a connection that is neither played nor standing by is hung up, and all of them with the tune', (t) => {
  const log = events(t), s = session(t), stray = source(C); s.all.add(stray);
  const now = Date.now(); s.sweep(now); assert.equal(stray.closed, false, 'one just being swapped in or out is given a moment');
  s.sweep(now + 4000); assert.equal(stray.closed, true); assert.equal(s.active.closed, false);
  assert.equal(log.filter((e) => e.type === 'live.stray').length, 1);
  const late = source(C); s.all.add(late); s.close(); assert.equal(late.closed, true);
});

test('how much further on the other copy is, by the two streams’ own clocks (which start over now and then)', (t) => {
  const s = session(t), b = s.standby = holds(source(B), 5000, 5100);
  assert.equal(s.reach(b), null, 'not compared yet');
  s.noteClocks(B, A, 4060);                                 // (at the same moment B's clock says 4060 s more: A's 1000 is B's 5060)
  assert.equal(s.reach(b), 40);
  s.pipe.lastC = 1050 * HZ; assert.equal(s.reach(b), -10, 'it isn’t there yet');
  const end = WRAP / HZ; s.pipe.lastC = (end - 5) * HZ; s.noteClocks(B, A, 0); holds(b, end - 30, end + 10);
  assert.equal(Math.round(s.reach(b)), 15, 'over the turn of the clock');
  holds(b, 90000, 90100); assert.equal(s.reach(b), null, 'its clock began anew: nothing to go by');
  s.noteClocks(B, A, 20000); s.pipe.lastC = 1000 * HZ; holds(b, 20900, 21030); assert.equal(s.reach(b), 30, 'two providers’ clocks stand hours apart');
  s.noteClocks(A, B, 7); assert.equal(s.clockGap(B, A), -7); assert.equal(s.clockGap(A, A), 0);
});

test('comparing the two by their sound says how their clocks stand to each other', async (t) => {
  events(t); const s = session(t), b = s.standby = holds(source(B), 30000, 30100); b.firstData = Date.now() - 60000; s.pipe.tailBytes = () => Buffer.alloc(1_100_000);
  t.mock.method(align, 'lineup', async () => { s.pipe.lastC = 1003 * HZ; return { same: true, score: 0.9, aheadBy: 40 }; }); t.mock.method(s, 'measureSync', async () => {});   // (3 s go by meanwhile)
  await s.checkLineup();
  assert.equal(s.clockGap(B, A), 29060); assert.equal(s.reach(b), 37);
});

test('a slow copy is left only for one that has more to show', (t) => {
  const s = session(t), a = s.active, b = s.standby = holds(source(B), 5000, 5100);
  const at = (more) => { s.clocks.clear(); s.noteClocks(B, A, 4100 - more); };
  a.lag = 30; b.lag = 30;
  at(30); assert.equal(s.staying(a, b), '', 'further on, whatever its line did in the last two minutes'); assert.equal(s.useful(b), true);
  at(-20); assert.match(s.staying(a, b, true), /not ahead/, 'behind, and late itself: a move showed 15 s again and won nothing');
  at(4); assert.match(s.staying(a, b), /behind too/); b.lag = 0; assert.equal(s.staying(a, b), '', 'a little further, and keeping up');
  at(-10); assert.match(s.staying(a, b), /not ahead/);
  t.mock.method(a, 'pace', () => 0.4); assert.equal(s.staying(a, b, true), '', 'about to stop here, on time there: better a little twice than a stop');
  t.mock.method(a, 'pace', () => 0.95); assert.match(s.staying(a, b, true), /not ahead/);
  s.clocks.clear(); assert.equal(s.staying(a, b), ''); b.lag = 9; assert.notEqual(s.staying(a, b), '', 'nothing known of it: only one that keeps up');
});

test('with plenty in hand a copy that is merely slow is left alone; once that gets short, it moves', async (t) => {
  const log = events(t), s = session(t), a = s.active, b = s.standby = holds(source(B), 5000, 5100); s.noteClocks(B, A, 4060);
  t.mock.method(a, 'slow', () => true); a.lag = 12.9; let have = 63; t.mock.method(s, 'playerBuffer', () => have);
  await s.tick(); assert.equal(s.active, a); assert.match(log.find((e) => e.type === 'live.slow').why, /63 s buffered/);
  s.slowLook = Date.now() - 6000; have = 18; await s.tick(); assert.equal(s.active, b); assert.equal(s.standby, a, 'the slow one stands by');
});

test('the one standing by keeps what the viewer hasn’t been sent yet for longer than a minute', (t) => {
  let now = 1_800_000_000_000; t.mock.method(Date, 'now', () => now);
  const run = (need) => { const b = source(B); t.mock.method(b, 'watchHoles', function () { this.holes = { clock: Math.round((now - 1_800_000_000_000) / 1000) * HZ }; }); b.need = need; for (let i = 0; i < 100; i++) { b.push(Buffer.alloc(1000)); now += 1000; } now -= 100000; return b.ring; };
  assert.equal(run(null).length, 61);
  const l = run(20 * HZ); assert.equal(l[0].c, 0, 'the viewer is at 20 s: all of it, from 20 s before that'); assert.equal(l.length, 100);
  assert.equal(run(60 * HZ)[0].c, 39 * HZ);
});

test('a join looks for the place where it is, however far the other copy is ahead; without a match, the clocks say where', async (t) => {
  const log = events(t), s = session(t), b = holds(source(B), 5000, 5100); s.noteClocks(B, A, 4030);   // (71 s ahead)
  s.lastPipe.tailBytes = () => Buffer.alloc(300000); s.active = b;
  for (const e of b.ring) e.buf = Buffer.alloc(20000, 1); let k = 0; for (const e of b.ring) e.end = (k += 20000);
  const asked = []; t.mock.method(align, 'joinPoint', async (tail, buf) => { asked.push(buf.length / 20000); return { pos: 0, overlap: 2, score: 0.9, aheadBy: 11 }; });
  const at = await s.joinAt(b, 20);
  assert.equal(at.how, 'sound'); assert.equal(b.ring[at.n].c, 5011 * HZ, 'from 20 s before the spot'); assert.deepEqual(asked, [31]);
  s.clocks.clear(); s.noteClocks(B, A, 4030); asked.length = 0;                                  // (one clock began anew: the sound isn't where it should be)
  align.joinPoint.mock.mockImplementation(async (tail, buf) => { asked.push(buf.length / 20000); return asked.length > 1 ? { pos: 0, overlap: 2, score: 0.9, aheadBy: 4 } : null; });
  assert.equal((await s.joinAt(b, 20)).how, 'sound'); assert.deepEqual(asked, [31, 64]); assert.equal(s.clockGap(B, A), 4096, 'and the clocks are known again');
  s.clocks.clear(); s.noteClocks(B, A, 4030);
  align.joinPoint.mock.mockImplementation(async () => null);
  const by = await s.joinAt(b, 20);
  assert.equal(by.how, 'clock'); assert.equal(b.ring[by.n].c, 5030 * HZ); assert.equal(log.filter((e) => e.type === 'live.join').pop().gapS, 0);
});

test('a continuous stream that falls behind is noticed too, by its clock', (t) => {
  let now = 1_800_000_000_000; t.mock.method(Date, 'now', () => now);
  const s = source(A); s.via = 'ts'; s.target = 0; let span = 0;
  const second = (got) => { now += 1000; span += got; s.holes = Object.assign(s.holes || {}, { epoch: s.epoch, push() {}, span, told: { n: 0 }, clock: span * HZ }); s.push(Buffer.alloc(100)); };
  second(20); for (let i = 0; i < 60; i++) second(1);
  assert.ok(s.lag < 2, `on time: ${s.lag}`); assert.ok(s.pace() > 0.95 && s.pace() < 1.05, `${s.pace()}`); assert.equal(s.lastSegDur, undefined);
  for (let i = 0; i < 60; i++) second(0.5);
  assert.ok(s.lag > 25, `half as fast for a minute: ${s.lag}`); assert.equal(s.slow(), true); assert.ok(s.pace() < 0.6, `${s.pace()}`);
});

test('a lot arrives at once (the other copy was further on): nothing of the game is skipped, it plays a little faster', async (t) => {
  let source, end = 0, now = 1_000_000, tick = null, give = null; const logs = [];
  const video = Object.assign(new EventTarget(), { paused: false, readyState: 4, playbackRate: 1, async play() { this.paused = false; }, pause() {} });
  let at = 0, most = 0; Object.defineProperty(video, 'currentTime', { get: () => at, set(v) { most = Math.max(most, v - at); at = v; } });
  const sb = { updating: false, buffered: { get length() { return end ? 1 : 0; }, start: () => 0, end: () => end }, appendBuffer() {}, remove() {}, abort() {}, addEventListener() {} };
  class MediaSource extends EventTarget { static isTypeSupported() { return true; } addSourceBuffer() { return sb; } }
  const box = { MediaSource, window: { MediaSource }, AbortController, clearInterval() {}, clearTimeout() {}, setTimeout, setInterval: (f, ms) => { if (ms === 1000) tick = f; return 1; },
    Date: class extends Date { static now() { return now; } }, Diag: { log: (type, f) => logs.push({ type, ...f }) }, URL: { createObjectURL(ms) { source = ms; return 'blob:x'; }, revokeObjectURL() {} },
    fetch: async () => ({ ok: true, headers: { get: (k) => (k === 'x-segment-seconds' ? '10' : null) }, body: { getReader: () => ({ read: () => new Promise((ok) => { give = () => ok({ value: new Uint8Array(70000), done: false }); }), cancel: async () => {} }) } }) };
  vm.runInNewContext(fs.readFileSync(require.resolve('../public/msefeed'), 'utf8'), box); box.LiveFeed.mimeOf = () => 'video/mp4';
  const feed = box.LiveFeed(video, { url: () => '/t', cushion: 45, onFatal: () => {} }); t.after(() => feed.stop());
  source.dispatchEvent(new Event('sourceopen'));
  const settle = () => new Promise((r) => setImmediate(() => setImmediate(r))); await settle();
  const second = async (secs) => { now += 1000; end += secs; if (secs) { give && give(); await settle(); } at = Math.min(end, at + video.playbackRate); tick(); };
  end = 50; give(); await settle(); for (let i = 0; i < 30; i++) await second(1);
  most = 0; await second(90); assert.ok(end - at > 100, `${end - at} s in hand`);
  for (let i = 0; i < 60; i++) await second(1);
  assert.ok(most < 2, `never moved on by more than it played: ${most} s`); assert.equal(video.playbackRate, 1.04);
  assert.equal(logs.some((e) => e.type === 'live.catchup'), false);
});

test('the message at a move names the provider that was on screen, not the one the server is on by then', () => {
  const src = fs.readFileSync(require.resolve('../public/live.js'), 'utf8');
  const info = src.slice(src.indexOf('onInfo: (i) =>'), src.indexOf('onLow: async'));
  assert.match(info, /const was = srcInfo\.provider;/); assert.ok(info.indexOf('const was') < info.indexOf('srcInfo = i'), 'read before it is replaced');
});
