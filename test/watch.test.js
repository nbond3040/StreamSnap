'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { PlaybackWatch } = require('../public/watch.js');

function fakeVideo() {
  const v = new EventTarget();
  Object.assign(v, { paused: false, seeking: false, ended: false, readyState: 4, currentTime: 100, frameCb: null,
    requestVideoFrameCallback(cb) { v.frameCb = cb; }, getVideoPlaybackQuality: () => ({ droppedVideoFrames: 0, totalVideoFrames: 0 }) });
  // a displayed frame whose own timestamp is `behindMs` older than the playback clock
  v.frame = (behindMs, n = 1) => { for (let i = 0; i < n; i++) v.frameCb(0, { mediaTime: v.currentTime - behindMs / 1000 }); };
  return v;
}
const make = (video, calls) => PlaybackWatch(video, { settleMs: 0, driftSamples: 6, warmupMs: 0, onBehind() {}, onDrift: (ms, n) => calls.push([Math.round(ms), n]) });
const open = (w) => { w._drift.settleUntil = 0; };

test('a picture lagging the clock is reported, with the strike count rising each time', () => {
  const v = fakeVideo(), calls = [], w = make(v, calls);
  v.frame(300, 8); open(w);
  assert.equal(Math.round(w.driftCheck()), 300);
  assert.deepEqual(calls, []);                                   // one reading is never enough to act on
  v.frame(300, 8); open(w); w.driftCheck();
  assert.deepEqual(calls, [[300, 1]]);
  v.frame(320, 8); open(w); w.driftCheck();
  v.frame(320, 8); open(w); w.driftCheck();
  assert.deepEqual(calls.map((c) => c[1]), [1, 2]);          // still behind after the first fix: escalate
  w.stop();
});

test('a picture in sync is left alone, and earlier strikes are forgotten once it stays in sync', () => {
  const v = fakeVideo(), calls = [], w = make(v, calls);
  v.frame(-12, 8); open(w); w.driftCheck();
  assert.deepEqual(calls, []);
  v.frame(400, 8); open(w); w.driftCheck();
  v.frame(400, 8); open(w); w.driftCheck();
  assert.equal(w._drift.strikes, 1);
  w._drift.lastFixAt -= 30000;                                 // calm for a long stretch...
  v.frame(5, 8); open(w); w.driftCheck();
  assert.equal(w._drift.strikes, 0);                           // ...so the next problem starts again at the gentle fix
  w.stop();
});

test('nothing is judged while seeking, paused, or before enough frames have been seen', () => {
  const v = fakeVideo(), calls = [], w = make(v, calls);
  v.frame(500, 3); open(w);
  assert.equal(w.driftCheck(), null);                          // too few samples
  v.frame(500, 8);
  v.paused = true; assert.equal(w.driftCheck(), null);         // paused
  v.paused = false; v.seeking = true; v.frame(800, 20);       // frames shown mid-seek are not counted
  v.seeking = false; assert.equal(w._drift.samples.length, 11);
  w._drift.settleUntil = Date.now() + 5000; assert.equal(w.driftCheck(), null);   // just after a skip: let it settle
  assert.deepEqual(calls, []);
  w.stop();
});

test('every skip starts a fresh measurement, and loops or jumps are not mistaken for drift', () => {
  const v = fakeVideo(), calls = [], w = make(v, calls);
  v.frame(300, 8);
  v.dispatchEvent(new Event('seeking'));
  assert.equal(w._drift.samples.length, 0);                    // samples from before the skip are thrown away
  v.currentTime = 2; v.frame(30000, 5);                        // a loop wrap reads as a huge difference
  assert.equal(w._drift.samples.length, 0);
  w.stop();
});

test('waits right after a skip are not counted as the stream stalling', () => {
  const v = fakeVideo(), w = PlaybackWatch(v, { warmupMs: 0, stallCount: 3, onBehind: () => { throw new Error('should not restart'); } });
  v.dispatchEvent(new Event('playing'));
  for (let i = 0; i < 4; i++) { v.dispatchEvent(new Event('seeking')); v.dispatchEvent(new Event('waiting')); v.dispatchEvent(new Event('playing')); }
  w.check();                                                     // four skips, four short waits: no restart
  w.stop();
});

test('live: only stalls that last count towards "keeps stalling" (minStallMs)', async () => {
  const { PlaybackWatch } = require('../public/watch.js');
  const ev = {}; let behind = 0;
  const video = { paused: false, ended: false, readyState: 4, currentTime: 50, getVideoPlaybackQuality: () => ({ droppedVideoFrames: 0, totalVideoFrames: 1000 }),
    addEventListener: (n, f) => { (ev[n] = ev[n] || []).push(f); } };
  const fire = (n) => (ev[n] || []).forEach((f) => f());
  const w = PlaybackWatch(video, { warmupMs: 0, minStallMs: 1500, onBehind: () => { behind++; } });
  fire('playing');
  for (let i = 0; i < 4; i++) { fire('waiting'); fire('seeking'); fire('playing'); }   // hitches stepped over at once: none count
  w.check(); assert.equal(behind, 0);
  w.stop();
});

// a player whose window can be out of sight: 60 frames a second, `drop` of them dropped each second
function windowed(t, opts = {}) {
  let now = 1_000_000, raf = null, total = 0, dropped = 0;
  const real = Date.now; Date.now = () => now;
  const doc = global.document, frame = global.requestAnimationFrame;
  const page = { hidden: false, drawn: true, drop: 0 };
  global.document = page; global.requestAnimationFrame = (f) => { raf = f; };
  const ticks = [], si = global.setInterval; global.setInterval = (f, ms) => { ticks.push({ f, ms, at: now }); return ticks.length; };
  const calls = [];
  const video = { paused: false, ended: false, readyState: 4, currentTime: 50, addEventListener() {}, getVideoPlaybackQuality: () => ({ droppedVideoFrames: Math.round(dropped), totalVideoFrames: Math.round(total) }) };
  const w = PlaybackWatch(video, { onBehind: (why, n) => calls.push([why, n]), ...opts });
  t.after(() => { Date.now = real; global.document = doc; global.requestAnimationFrame = frame; global.setInterval = si; });
  const run = (secs) => { for (let i = 0; i < secs * 20; i++) { now += 50; total += 3; dropped += page.drop / 20; if (raf && page.drawn) { const f = raf; raf = null; f(); } for (const k of ticks) if (now - k.at >= k.ms) { k.at = now; k.f(); } } };
  return { page, run, calls, w, burst: (n) => { dropped += n; } };
}

test('dropped frames: a computer that keeps dropping them is reported, with the count rising', (t) => {
  const x = windowed(t);
  x.run(30); assert.deepEqual(x.calls, []);
  x.page.drop = 12;                                              // a fifth of them, all the time
  x.run(70);
  assert.ok(x.calls.length >= 3, JSON.stringify(x.calls));
  assert.deepEqual(x.calls.slice(0, 3), [['dropped', 1], ['dropped', 2], ['dropped', 3]]);
});

test('dropped frames: a window going out of sight and coming back is not a computer that can’t keep up', (t) => {
  const x = windowed(t);
  x.run(30);
  for (const how of ['hidden', 'undrawn', 'hidden', 'undrawn']) {   // (not every desktop tells the page it's hidden)
    x.burst(60);
    if (how === 'hidden') x.page.hidden = true; x.page.drawn = false;
    x.run(40);
    x.burst(30); x.page.hidden = false; x.page.drawn = true;
    x.run(25);
  }
  assert.deepEqual(x.calls, []);
});

test('dropped frames: each problem has its own count', (t) => {
  const x = windowed(t);
  x.run(20); x.burst(60); x.run(10);
  assert.deepEqual(x.calls, [['dropped', 1]]);
  assert.equal(x.w.strikes, 1);
});

test('a picture that stands still while playing goes on is in the report, though nothing waited and no picture was dropped', (t) => {
  const said = []; global.Diag = { log: (type, f) => said.push([type, f]) }; t.after(() => { delete global.Diag; });
  const v = fakeVideo(), w = make(v, []); let now = 1000, n = 0;
  const show = (ms, times = 1) => { for (let i = 0; i < times; i++) v.frameCb(now += ms, { mediaTime: v.currentTime, presentedFrames: ++n }); };
  show(16.7, 1200); show(4000); show(16.7, 2400);
  const [type, f] = said.find((x) => x[0] === 'smooth');
  assert.equal(type, 'smooth'); assert.equal(f.held, 1); assert.equal(f.worstMs, 4000); assert.ok(f.fps < 57, String(f.fps));
  said.length = 0; show(16.7, 8000);
  assert.equal(said.filter((x) => x[0] === 'smooth').length, 0, 'even: nothing to say for ten minutes');
  show(16.7, 100); v.dispatchEvent(new Event('pause')); show(9000); show(16.7, 4000);
  assert.equal(said.filter((x) => x[0] === 'smooth').length, 0, 'paused: not a still picture');
  w.stop();
});
