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
    fetch: async (u) => { urls.push(u); return { ok: true, headers: { get: (k) => (k === 'x-segment-seconds' ? '10' : null) }, body: { getReader: () => ({ read: () => new Promise((ok) => { give = () => ok({ value: new Uint8Array(70000), done: false }); }), cancel: async () => { cancelled++; } }) } }; },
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
