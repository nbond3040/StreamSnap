'use strict';
// What went wrong on 23 December, replayed: the wrong broadcast staying on, the viewer's choice undone, no copy left to go to, and
// a player that had given up while the app went on "reconnecting" it
const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('os'), fs = require('fs'), path = require('path'), vm = require('node:vm');
process.env.STREAMSNAP_HOME = process.env.STREAMSNAP_HOME || fs.mkdtempSync(path.join(os.tmpdir(), 'ssright-'));
const providers = require('../src/lib/providers');
const livecopies = require('../src/lib/livecopies');
const livesession = require('../src/lib/livesession');
const livehistory = require('../src/lib/livehistory');
const chanquality = require('../src/lib/chanquality');
const hls = require('../src/lib/hls');
const live = require('../src/lib/live');
const P2 = providers.OFFSET, GAME = 501, GAME2 = P2 + 501, LOCAL = P2 + 601;   // the game on both providers, and a local station
const cfg = { xtreamUrl: 'http://a.example', xtreamUser: 'u', xtreamPass: 'p', xtreamName: 'Alpha', xtream2Url: 'http://b.example', xtream2User: 'u', xtream2Pass: 'p', xtream2Name: 'Beta' };
const source = (id, state = 'live') => { const s = new livesession.Source(cfg, id); s.state = state; s.lastData = s.firstData = Date.now(); s.release = () => {}; return s; };
function session(t, id, alts, more = {}) {
  t.mock.method(providers, 'maxConnections', async () => 1); t.mock.method(providers, 'holding', () => 0);
  const s = new livesession.Session(`right${Math.random().toString(36).slice(2)}`, cfg, id, { alts, ...more });
  clearInterval(s.timer); t.after(() => s.close());
  s.active = source(id);
  s.lastPipe = { src: s.active, firstAt: Date.now() - 60000, tailBytes: () => null, epoch: 0, cursor: { n: 0, off: 0 } };
  s.pipe = { src: s.active, finishing: false, finish() { this.finishing = true; }, kill() {}, tailBytes: () => null };
  return s;
}
test.beforeEach(() => { livecopies._answers.clear(); livesession._pairs.clear(); livesession._livedAt.clear(); livehistory._reset(); live.hlsState.bad.clear(); live.hlsState.quiet.clear(); });

test('the game’s copy fails while a local station stands by: the game on the other provider, not the station that is connected already', async (t) => {
  const s = session(t, GAME, [LOCAL, GAME2]);
  s.standby = source(LOCAL); s.lineUp(LOCAL, GAME, false); s.lineUp(GAME2, GAME, true);
  assert.deepEqual((await s.copies()).map((c) => c.id), [GAME2, LOCAL]);
  assert.deepEqual(await s.nextCopies(s.active, new Map(), 10), [GAME2], 'and the station not at all: it’s known to be something else');
  // the game again, on a new connection, is still what the viewer wants after a move to something else
  s.active = source(LOCAL); s.standby = null;
  assert.equal(s.right(LOCAL), false); assert.equal(s.status().standIn, true); assert.equal(s.status().want, GAME);
});

test('another broadcast stands in: back to the game by itself, over the standby', async (t) => {
  const s = session(t, GAME, [LOCAL]);
  s.lineUp(LOCAL, GAME, false);
  s.active = source(LOCAL); s.pipe.src = s.active;
  s.standby = source(GAME); s.standby.firstData = Date.now() - 2000;
  await s.goBack(s.active, Date.now());
  assert.equal(s.active.id, LOCAL, 'not in its first seconds');
  s.standby.firstData = Date.now() - 5000;
  await s.goBack(s.active, Date.now());
  assert.equal(s.active.id, GAME); assert.equal(s.switchNote.reason, 'right'); assert.equal(s.status().standIn, false);
});

test('back to the right broadcast at once: the half minute of the other one in the player’s hands isn’t played out first', async (t) => {
  const s = session(t, GAME, [LOCAL, GAME2]);
  s.lineUp(LOCAL, GAME, false);
  const old = s.active = source(LOCAL), next = s.standby = source(GAME); s.lastPipe.src = old;
  for (let i = 0; i < 30; i++) { next.push(Buffer.alloc(1000), Date.now() - (30 - i) * 1000); }
  next.via = 'hls'; next.target = 6;
  assert.equal(s.cutTo(old), null, 'nothing has moved');
  s.switchTo('right');
  const at = s.cutTo(next); assert.equal(at.how, 'cut'); assert.ok(at.n > 5 && at.n < 25, `from a cushion before the newest (${at.n})`);
  s.lineUp(GAME2, GAME, true); s.standby = source(GAME2); s.lastPipe.src = next; s.switchTo('manual', true);
  assert.equal(s.cutTo(s.active), null, 'a copy of the same broadcast carries on seamlessly');
});

test('another broadcast stands in, the game’s provider being down: its playlist is looked at, and it’s gone back to once that moves again', async (t) => {
  const s = session(t, GAME, [LOCAL]);
  s.lineUp(LOCAL, GAME, false);
  const a = s.active = source(LOCAL); a.firstData = Date.now() - 60000; s.pipe.src = a;
  let answer = { segments: 5, complete: false, seq: 40 }, looks = 0; t.mock.method(hls, 'inspect', async () => { looks++; return answer; });
  t.mock.method(livesession.Source.prototype, 'open', async function () { this.state = 'live'; this.firstData = this.lastData = Date.now(); return true; });
  s.shun(GAME, 'failed'); s.leftFor.set(GAME, Date.now());
  const at = (secs) => s.goBack(a, Date.now() + secs * 1000);
  await at(0); assert.equal(s.standby, null); assert.equal(looks, 1);
  await at(1); assert.equal(looks, 1, 'every ten seconds, no more');
  await at(11); assert.equal(looks, 2); assert.equal(s.standby, null, 'it answers, but it has stopped: still the same last segment');
  answer = null; await at(22); answer = { ...answer, segments: 5, complete: false, seq: 47 }; await at(33);
  await new Promise((r) => setImmediate(r));
  assert.equal(s.standby.id, GAME, 'connected beside what plays, though it failed a moment ago'); assert.equal(s.active, a);
  s.standby.firstData = Date.now() - 5000; await at(34);
  assert.equal(s.active.id, GAME); assert.equal(s.want, GAME);
});

test('the same, where the provider has no playlist to look at: it’s tried out beside what plays, twice a minute', async (t) => {
  const s = session(t, GAME, [LOCAL]);
  s.lineUp(LOCAL, GAME, false);
  const a = s.active = source(LOCAL); a.firstData = Date.now() - 60000; s.pipe.src = a;
  live.hlsState.bad.set(`live:${GAME}`, Date.now()); let up = false, opened = 0; t.mock.method(hls, 'inspect', async () => assert.fail('nothing to look at'));
  t.mock.method(livesession.Source.prototype, 'open', async function () { opened++; if (up) { this.state = 'live'; this.firstData = this.lastData = Date.now(); } return up; });
  const at = async (secs) => { await s.goBack(a, Date.now() + secs * 1000); await new Promise((r) => setImmediate(r)); };
  await at(0); assert.equal(opened, 1); assert.equal(s.standby, null); await at(11); assert.equal(opened, 1); assert.equal(s.active, a);
  up = true; await at(31); assert.equal(opened, 2); assert.equal(s.standby.id, GAME);
  s.standby.firstData = Date.now() - 5000; await at(32); assert.equal(s.active.id, GAME);
});

test('the same, both on one provider with one connection: playing moves straight to the game, and back should it not start', async (t) => {
  const OTHER = 502, s = session(t, GAME, [OTHER]);
  s.lineUp(OTHER, GAME, false);
  const a = s.active = source(OTHER); a.firstData = Date.now() - 60000; s.pipe.src = a;
  let seq = 40; t.mock.method(hls, 'inspect', async () => ({ segments: 5, complete: false, seq: seq++ }));
  t.mock.method(livesession.Source.prototype, 'open', async function () { this.state = 'connecting'; return true; });
  await s.goBack(a, Date.now()); await s.goBack(a, Date.now() + 11000);
  assert.equal(s.active.id, GAME); assert.equal(a.closed, true);
  assert.equal(s.canTake(OTHER), true, 'if the game doesn’t start after all, back to the other rather than nothing');
});

test('a copy the viewer moved to by hand stays: no move away for two minutes but for a dead one, and it counts as what they want', async (t) => {
  const s = session(t, GAME, [LOCAL]);
  s.lineUp(LOCAL, GAME, false); s.standby = source(LOCAL);
  assert.equal(s.switchTo('manual', true), true);
  assert.equal(s.active.id, LOCAL); assert.equal(s.want, LOCAL); assert.equal(s.byHand(), true); assert.equal(s.status().standIn, false);
  await s.goBack(s.active, Date.now()); assert.equal(s.active.id, LOCAL);
  assert.equal(s.byHand(Date.now() + 121000), false);
  // moving to a copy of the same broadcast changes nothing about what is wanted
  const u = session(t, GAME, [GAME2]); u.lineUp(GAME2, GAME, true); u.standby = source(GAME2);
  u.switchTo('manual', true); assert.equal(u.want, GAME);
});

test('a moment without internet: no copy is written off for it', async (t) => {
  const s = new livesession.Source({ ...cfg, xtreamUrl: 'http://127.0.0.1:9' }, 777); s.patience = 1; t.after(() => s.close());
  assert.equal(await s.open(), false); assert.equal(s.error.kind, 'network');
  assert.ok(!chanquality.failedRecently(777));
});

test('with the picture about to run out, a copy nobody has compared yet beats none; one known to be another broadcast only at the very end', async (t) => {
  const s = session(t, GAME, [LOCAL]);
  assert.deepEqual(await s.nextCopies(s.active, new Map(), 20), []);
  assert.deepEqual(await s.nextCopies(s.active, new Map(), 3), [LOCAL]);
  s.lineUp(LOCAL, GAME, false);
  assert.deepEqual(await s.nextCopies(s.active, new Map(), 3), []);
  assert.deepEqual(await s.nextCopies(s.active, new Map(), 1), [LOCAL], 'a picture that says what it is beats none');
});

test('a playlist that keeps going quiet: the continuous stream for the next hour, and back if that goes quiet too', () => {
  live.noteQuiet('5', 'hls'); live.noteQuiet('5', 'hls'); assert.equal(live.hlsWorth('5'), true);
  live.noteQuiet('5', 'hls'); assert.equal(live.hlsWorth('5'), false);
  live.noteQuiet('5', 'ts'); assert.equal(live.hlsWorth('5'), true);
});

/** The page's live feed with a pretend video element; `second(secs)` lets a second pass in which `secs` of picture arrive. */
function feedWith(opts = {}) {
  let source, end = 0, now = 1_000_000, give = null; const ticks = {}, logs = [], fatal = []; let cancelled = 0, urls = [];
  const video = Object.assign(new EventTarget(), { paused: false, currentTime: 0, readyState: 4, playbackRate: 1, error: null, async play() { this.paused = false; }, pause() { this.paused = true; } });
  const sb = { updating: false, buffered: { get length() { return end ? 1 : 0; }, start: () => 0, end: () => end }, appendBuffer() {}, remove() {}, abort() {}, addEventListener() {} };
  class MediaSource extends EventTarget { static isTypeSupported() { return true; } addSourceBuffer() { return sb; } }
  const box = {
    MediaSource, window: { MediaSource }, AbortController, clearInterval() {}, clearTimeout() {}, setTimeout, setInterval: (f, ms) => { ticks[ms] = f; return ms; },
    Date: class extends Date { static now() { return now; } }, Diag: { log: (type, f) => logs.push({ type, ...f }) },
    URL: { createObjectURL(ms) { source = ms; return 'blob:x'; }, revokeObjectURL() {} },
    fetch: async (u) => { urls.push(u); return { ok: true, headers: { get: (k) => (k === 'x-segment-seconds' ? '10' : k === 'x-at' && opts.at ? String(opts.at) : k === 'x-lead' && opts.lead ? String(opts.lead) : null) }, body: { getReader: () => ({ read: () => new Promise((ok) => { give = () => ok({ value: new Uint8Array(70000), done: false }); }), cancel: async () => { cancelled++; } }) } }; },
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../public/msefeed'), 'utf8'), box);
  box.LiveFeed.mimeOf = () => 'video/mp4';
  const feed = box.LiveFeed(video, { url: () => '/x', cushion: 8, onFatal: (e) => fatal.push(e), ...opts });
  source.dispatchEvent(new Event('sourceopen'));
  const settle = () => new Promise((r) => setImmediate(() => setImmediate(r)));
  return { feed, video, logs, fatal, urls, settle, get cancelled() { return cancelled; },
    async second(secs) { now += 1000; end += secs; video.end = end; if (secs) { if (give) give(); await settle(); } if (!video.paused) video.currentTime = Math.min(end, video.currentTime + 1); for (const f of Object.values(ticks)) f(); } };
}

test('the player keeps a quiet connection while there is picture in hand, and lets go of it when there isn’t', async () => {
  const f = feedWith(); await f.settle(); await f.second(30);
  const left = () => f.video.end - f.video.currentTime, had = left(); assert.ok(had > 20, `${had}`);
  let quiet = 0; while (left() > 4) { await f.second(0); quiet++; }
  assert.ok(quiet > 17); assert.equal(f.cancelled, 0, `${quiet} s of nothing with ${had} s in hand: the server’s to judge`);
  for (let i = 0; i < 9; i++) await f.second(0);
  assert.equal(f.cancelled > 0, true); assert.ok(f.logs.some((l) => l.type === 'live.silent'));
  f.feed.stop();
});

test('a player whose decoder has given up says so at once, with where it was: nothing plays in it any more', async () => {
  const f = feedWith(); await f.settle(); await f.second(30); for (let i = 0; i < 9; i++) await f.second(0);
  f.video.error = { code: 3, message: 'PipelineStatus::PIPELINE_ERROR_DECODE: Failed to send video packet for decoding: {timestamp=12500000 duration=16666 size=1803 is_key_frame=0 encrypted=0}' };
  f.video.dispatchEvent(new Event('error'));
  assert.equal(f.fatal.length, 1);
  const e = f.fatal[0];
  assert.deepEqual([e.dead, e.code, e.el, e.paused, e.behind], [true, 3, 12.5, false, false]);
  assert.ok(e.ahead > 10 && e.into > 10, JSON.stringify([e.ahead, e.into]));
  f.video.dispatchEvent(new Event('error')); assert.equal(f.fatal.length, 1, 'once');
});

test('where the server closed up a hole, what is on screen was broadcast that much later (told again and again, counted once)', async () => {
  const f = feedWith({ at: 5_000_000 }); await f.settle(); await f.second(30);
  const when = (el) => { f.video.currentTime = el; return f.feed.at - 5_000_000; };
  assert.equal(when(20), 20000);
  f.feed.cuts({ at: 5_000_000, list: [[8, 4]] }); f.feed.cuts({ at: 5_000_000, list: [[8, 4]] });
  assert.deepEqual([when(7), when(9), when(20)], [7000, 13000, 24000]);
  f.feed.cuts({ at: 5_000_000, list: [[8, 4], [15, 2]] });
  assert.deepEqual([when(7), when(9), when(20)], [7000, 13000, 26000]);
  f.feed.cuts({ at: 1, list: [[3, 9]] }); f.feed.cuts(null); assert.equal(when(20), 26000, 'another response’s, or none');
  f.feed.stop();
});

test('what is sent begins a little before the moment asked for: the player goes to that moment once it is there, and not before', async () => {
  const f = feedWith({ at: 5_000_000, lead: 4.5, from: 5_000_000 }); await f.settle(); f.video.paused = true;
  await f.second(3); assert.equal(f.video.currentTime, 0, 'not loaded yet');
  assert.equal(f.feed.at, 5_004_500, 'where it is going, meanwhile');
  await f.second(3); await f.settle(); assert.ok(Math.abs(f.video.currentTime - 4.51) < 0.001, `${f.video.currentTime}`);
  assert.equal(Math.round(f.feed.at / 100), 50045);
  f.feed.stop();
  const g = feedWith({ at: 5_000_000 }); await g.settle(); g.video.paused = true; await g.second(6); assert.ok(g.video.currentTime < 0.1, 'nothing before it: from its beginning'); g.feed.stop();
});

test('carrying on in a broadcast with two kinds of keyframes: from the last whole one, laid over what the player has in hand, as far as that goes', (t) => {
  const r = require('child_process').spawnSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=30:d=18', '-c:v', 'libx264', '-preset', 'veryfast', '-refs', '4', '-bf', '3', '-g', '30', '-force_key_frames', 'expr:gte(t,n_forced*6)', '-forced-idr', '1',
    '-x264-params', 'scenecut=0:b-adapt=0:open-gop=1:b-pyramid=2', '-pix_fmt', 'yuv420p', '-f', 'mpegts', 'pipe:1'], { maxBuffer: 1e8 });
  if (r.status) return t.skip('ffmpeg with libx264 not available');
  const s = session(t, GAME, []), a = s.active, b = r.stdout, step = 188 * 31, now = Date.now(), l = require('../src/lib/tsguard').places(b, true), whole = l.filter((x) => x.whole);
  a.ring.length = 0; for (let i = 0, n = 0; i < b.length; i += step) { const buf = b.subarray(i, i + step); a.ring.push({ n: n++, t: now, mt: now - 18000 * (1 - i / b.length), buf, epoch: a.epoch, end: i + buf.length }); }
  a.n = a.ring.length;
  const at = (secs) => l.find((x) => (x.pts - l[0].pts) / 90000 >= secs - 0.001), byte = (x) => x.n * step + x.off, near = (x, y) => Math.abs(x - y) < 0.3;
  const back = s.stepBack(a, at(9).pos, 30); assert.equal(byte(back), whole[1].pos); assert.ok(near(back.overlap, 3), `${back.overlap}`);
  assert.equal(s.stepBack(a, at(9).pos, 5), null, 'too little in hand to repeat 3 s, and the next is 3 s off: from there, then');
  const on = s.stepBack(a, at(10.5).pos, 5); assert.equal(byte(on), whole[2].pos, 'the next one comes soon enough'); assert.equal(on.overlap, 0);
  assert.equal(s.stepBack(a, whole[1].pos, 30), null, 'a whole one is next anyway');
  live.probes.set(a.key, { at: now, info: { video: 'mpeg2video', audio: 'aac', fps: 30 } }); t.after(() => live.probes.delete(a.key));
  assert.equal(s.stepBack(a, at(9).pos, 30), null, 'converted: that can begin anywhere');
});

test('the copy playing keeps lacking stretches: over to the backup if that one has clearly more, once a minute at most', (t) => {
  const s = session(t, GAME, [GAME2]), a = s.active, b = s.standby = source(GAME2); b.role = 'standby'; s.lineUp(GAME2, GAME, true);
  s.rebuild = () => {}; b.lastData = Date.now();
  const lacks = (src, share, n = 3) => { src.missing = () => share; src.holes = { found: Array(n).fill({}), told: { n: 0 } }; };
  const now = Date.now();
  lacks(a, 0.2); lacks(b, 0.15); s.leaveHoles(a, now); assert.equal(s.active, a, 'the other lacks nearly as much');
  lacks(b, null); s.leaveHoles(a, now); assert.equal(s.active, a, 'not looked at for long enough');
  lacks(b, 0); lacks(a, 0.2, 1); s.leaveHoles(a, now); assert.equal(s.active, a, 'one hole is no reason');
  lacks(a, 0.2); s.handAt = now; s.leaveHoles(a, now); assert.equal(s.active, a, 'just picked by hand'); s.handAt = 0;
  s.leaveHoles(a, now); assert.equal(s.active, b); assert.equal(s.standby, a, 'the one left stays connected');
  s.pipe = { src: b, finishing: false, finish() {}, kill() {}, tailBytes: () => null }; lacks(b, 0.5); lacks(a, 0);
  s.leaveHoles(b, now + 30000); assert.equal(s.active, b, 'not back within a minute');
});

test('a hole is closed up only while the player keeps enough in hand without it; in the past always', () => {
  const { Pipe } = livesession, may = (more, gap = 4) => Pipe.prototype.maySkip.call({ run: null, session: { past: false, playerBuffer: () => null, ...more.session }, src: { via: 'hls', target: 10 }, firstAt: Date.now() - 60000, lastMt: 0, ahead0: 0, ...more }, gap, 0);
  assert.equal(may({ session: { playerBuffer: () => 40 } }), true);
  assert.equal(may({ session: { playerBuffer: () => 17 } }), false, '13 s would be left, less than a piece and a half');
  assert.equal(may({ session: { playerBuffer: () => 17 }, src: { via: 'ts' } }), true);
  assert.equal(may({ run: {}, session: { playerBuffer: () => 0 } }), true);
});

test('sound against picture: a big difference between two copies counts only once it has been measured twice', async (t) => {
  const align = require('../src/lib/align'), s = session(t, GAME, [GAME2]), a = s.active, b = s.standby = source(GAME2); b.epochBytes = () => ({ buf: Buffer.alloc(0) });
  let rel = 1.9; t.mock.method(align, 'avOffset', async () => ({ rel, audioScore: 1, videoScore: 0.9 }));
  const again = async () => { const x = s.av.get(GAME2); if (x) x.at = 0; await s.measureSync(a, b, Buffer.alloc(0)); s.av.get(GAME2).at = Date.now(); };
  await again(); assert.equal(s.relOf(GAME2, GAME), null); assert.equal(s.relOf(GAME, GAME2), null);
  s.carrySync(a, b); assert.equal(s.effectiveDelay(GAME2), 0, 'the sound isn’t moved on one reading');
  rel = -0.4; await again(); assert.equal(s.relOf(GAME2, GAME), null, 'another figure: neither counts');
  rel = -0.41; await again(); assert.equal(s.relOf(GAME2, GAME), -0.41);
  rel = 0.18; await again(); assert.equal(s.relOf(GAME2, GAME), 0.18, 'an ordinary one counts at once');
});
