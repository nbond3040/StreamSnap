'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, getEventListeners } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.STREAMSNAP_HOME = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'ss-stability-'));
const { Source, Session } = require('../src/lib/livesession');
const { waitForDrain } = require('../src/lib/live');
const hls = require('../src/lib/hls');

test('idle polling releases its listeners and cancel interrupts a pending playlist wait', async t => {
  let calls = 0, signal;
  const ac = new AbortController();
  const delay = require('node:timers/promises').setTimeout;
  const original = AbortSignal.any;
  t.mock.method(AbortSignal, 'any', function (signals) {
    const result = original.call(AbortSignal, signals);
    if (signals[0] === ac.signal) signal = result;
    return result;
  });
  t.mock.method(global, 'fetch', async () => {
    calls++;
    return new Response('#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:1\n');
  });
  const reader = await hls.open('https://tv.example/channel', { signal: ac.signal });
  const pending = reader.read();
  await delay(2200);
  assert.ok(calls >= 3);
  assert.ok(getEventListeners(signal, 'abort').length <= 1);
  await reader.cancel();
  assert.equal((await pending).done, true);
  assert.equal(getEventListeners(signal, 'abort').length, 0);
  assert.equal(ac.signal.aborted, false);
});

test('timed out and woken provider readers leave no retained waiters', async () => {
  const source = new Source({}, 1);
  await source.wait(1);
  assert.equal(source.waiters.size, 0);
  for (let i = 0; i < 10000; i++) {
    const ready = source.wait();
    source.wake();
    await ready;
  }
  assert.equal(source.waiters.size, 0);
});

test('a disconnect during channel selection expires the session before spawning ffmpeg', async t => {
  const session = new Session('early-close', {}, 10);
  t.after(() => session.close());
  session.pickStart = async () => 10;
  const res = Object.assign(new EventEmitter(), { destroy() {} });
  const pending = session.serve(res);
  res.emit('close');
  await pending;
  assert.equal(session.active, null);
  session.detachedAt -= 11000;
  await session.tick();
  assert.ok(session.closed);
});

test('converter backpressure settles on drain, error and close, removing all listeners', async () => {
  const input = Object.assign(new EventEmitter(), { writable: true });
  for (const event of ['drain', 'close', 'error']) {
    const pending = waitForDrain(input);
    input.emit(event);
    if (event === 'drain') await pending;
    else await assert.rejects(pending, /closed/);
    assert.deepEqual(input.eventNames(), []);
  }
});

test('Windows PATH lookup resolves quoted FFmpeg executable folders', () => {
  const binary = path.join(dir, 'ffmpeg.exe');
  fs.writeFileSync(binary, '', { mode: 0o700 });
  assert.equal(require('../src/lib/player').which('ffmpeg', 'win32', ';"' + dir + '"'), binary);
});

// Exercise hours of append and eviction decisions without waiting for media time.
// The separate live-soak.js checks real decoding, FFmpeg and HTTP reconnects.
test('eight hours of simulated live data stay bounded, even when paused, and quota failures never drop chunks', async () => {
  const vm = require('node:vm');
  let source, reads = 0, retries = 0, revoked = 0, start = 0, end = 0, peak = 0;
  const chunk = new Uint8Array(65536);
  const video = Object.assign(new EventTarget(), {
    paused: false, currentTime: 0, readyState: 4, async play() { this.paused = false; },
  });
  const sb = {
    buffered: { get length() { return end ? 1 : 0; }, start: () => start, end: () => end },
    appendBuffer() {
      if (end === 28800) { retries++; throw new DOMException('Full', 'QuotaExceededError'); }
      end += 3;
      if (end >= 60) video.paused = true;
      if (!video.paused) video.currentTime = Math.max(0, end - 8);
      peak = Math.max(peak, end - start);
    },
    remove(_, cut) { start = cut; },
  };
  class MediaSource extends EventTarget {
    static isTypeSupported() { return true; }
    addSourceBuffer() { return sb; }
  }
  const sandbox = {
    MediaSource, window: { MediaSource }, AbortController, clearInterval, setInterval, clearTimeout, setTimeout,
    URL: { createObjectURL(ms) { source = ms; return 'blob:fixture'; }, revokeObjectURL() { revoked++; } },
    fetch: async () => ({
      ok: true, headers: { get: () => null },
      body: { getReader: () => ({ async read() {
        if (++reads > 9601) throw new Error('Read past an uncommitted chunk');
        return { value: chunk, done: false };
      } }) },
    }),
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../public/msefeed'), 'utf8'), sandbox);
  sandbox.LiveFeed.mimeOf = () => 'video/mp4';
  const error = await new Promise(resolve => {
    sandbox.LiveFeed(video, { url: () => '/test', onFatal: resolve });
    source.dispatchEvent(new Event('sourceopen'));
  });
  assert.equal(error.name, 'QuotaExceededError');
  assert.equal(retries, 3);
  assert.equal(reads, 9601);
  assert.ok(peak <= 57);
  assert.equal(revoked, 1);
  assert.equal(getEventListeners(video, 'waiting').length, 0);
});

test('two responses dying within 3 s of their first byte: the next request reconnects the source fresh instead of joining again', async () => {
  const { EventEmitter } = require('events');
  const s = new Session('storm', {}, 10);
  let opened = 0, joined = 0, started = null;
  s.active = { key: '10', state: 'live', healthy: () => true, fresh: () => true, open: async () => { opened++; return true; }, close() {}, epochStart: 42 };
  s.joinAt = async () => { joined++; return { n: 1, off: 0, overlap: 0, how: 'continue' }; };
  s.startPipe = (res, src, at) => { started = at; };
  const res = () => Object.assign(new EventEmitter(), { headersSent: false, destroy() {} });
  const now = Date.now();
  s.pipeEnded({ firstAt: now - 1000, src: s.active, how: 'sound' });
  await s.serve(res(), {});
  assert.equal(joined, 1, 'one quick death: an ordinary join');
  s.pipeEnded({ firstAt: now - 900, src: s.active, how: 'continue' });
  s.pipeEnded({ firstAt: now - 800, src: s.active, how: 'continue' });
  await s.serve(res(), {});
  assert.equal(opened, 1);
  assert.equal(joined, 1);
  assert.deepEqual(started, { n: 42, off: 0, overlap: 0, how: 'fresh' });
  assert.equal(s.quick, 0);
  s.pipeEnded({ firstAt: Date.now() - 60000, src: s.active });
  assert.equal(s.quick, 0, 'a response that played resets the count');
  s.close();
});

test('the first response after a switch dies at once: the next request goes back to the copy that was left, still standing by', async () => {
  const { EventEmitter } = require('events');
  const s = new Session('revert', {}, 10);
  const src = (id, p) => ({ id, key: String(id), p, label: 'P' + (p + 1), state: 'live', healthy: () => true, fresh: () => true, close() {}, open: async () => true, epochStart: 1 });
  const a = src(10, 0), b = src(20, 1);
  s.active = a; s.standby = b;
  s.promote('slow', true);                    // a slow switch: 10 stays connected as the standby
  assert.equal(s.active, b); assert.equal(s.standby, a);
  let joinedOn = null;
  s.joinAt = async (x) => { joinedOn = x; return { n: 1, off: 0, overlap: 0, how: 'sound' }; };
  s.startPipe = () => {};
  s.pipeEnded({ firstAt: Date.now() - 900, src: b, how: 'sound' });
  await s.serve(Object.assign(new EventEmitter(), { headersSent: false, destroy() {} }), {});
  assert.equal(s.active, a, 'back on the copy that was playing');
  assert.equal(joinedOn, a);
  assert.ok(s.shunned ? s.shunned(20) : true);
  s.close();
});

test('a reconnected copy joins by when it was broadcast: just after what was sent, not at the start of its 30 s burst', async () => {
  const s = new Session('clock', {}, 10);
  const now = Date.now(), lastMt = now - 12000;   // the viewer had been sent up to 12 s behind live
  // the reopened connection: 30 s of backlog, all arrived this second (one piece a second of broadcast)
  const ring = Array.from({ length: 31 }, (_, i) => ({ n: 100 + i, t: now, mt: now - 30000 + i * 1000, buf: Buffer.alloc(1000), epoch: 2 }));
  const src = { id: 10, key: '10', epoch: 2, ring, state: 'live', get base() { return 100; }, fresh: () => true, wait: async () => {}, close() {},
    epochBytes: () => ({ first: 100, buf: Buffer.alloc(1000) }) };
  s.lastPipe = { src, epoch: 1, cursor: { n: 50, off: 0 }, lastMt, lastSentAt: now - 1000, tailBytes: () => Buffer.alloc(300000) };
  const at = await s.joinAt(src, 15);
  assert.equal(at.how, 'clock');
  const e = ring.find((x) => x.n === at.n);
  assert.ok(e.mt >= lastMt - 500 && e.mt <= lastMt + 1000, `joined ${(e.mt - lastMt) / 1000} s from where the viewer was`);
  s.active = null; s.close();
});

test('a tune having trouble gets a deeper cushion: two dropped or switched connections within 10 minutes add 20 s', async () => {
  const vm = require('node:vm');
  let source, end = 0, responses = 0;
  const logs = [];
  const video = Object.assign(new EventTarget(), { paused: false, currentTime: 0, readyState: 4, playbackRate: 1, async play() { this.paused = false; }, pause() {} });
  const sb = { updating: false, buffered: { get length() { return end ? 1 : 0; }, start: () => 0, end: () => end }, appendBuffer() { end += 1; }, remove() {}, abort() {}, addEventListener() {} };
  class MediaSource extends EventTarget { static isTypeSupported() { return true; } addSourceBuffer() { return sb; } }
  const sandbox = {
    MediaSource, window: { MediaSource }, AbortController, clearInterval, setInterval, clearTimeout, setTimeout, Diag: { log: (type, f) => logs.push({ type, ...f }) },
    URL: { createObjectURL(ms) { source = ms; return 'blob:fixture'; }, revokeObjectURL() {} },
    fetch: async () => {
      const mine = ++responses; let n = 0;
      // each response sends a little, then the connection drops (the provider went quiet, a switch, a hiccup)
      return { ok: true, headers: { get: (k) => (k === 'x-switched' && mine === 3 ? 'silent' : null) }, body: { getReader: () => ({ async read() { return ++n > 20 ? { done: true } : { value: new Uint8Array(70000), done: false }; }, cancel: async () => {} }) } };
    },
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../public/msefeed'), 'utf8'), sandbox);
  sandbox.LiveFeed.mimeOf = () => 'video/mp4';
  const feed = sandbox.LiveFeed(video, { url: () => '/test', cushion: 8, onFatal: () => {} });
  source.dispatchEvent(new Event('sourceopen'));
  for (let i = 0; i < 60 && !logs.some((l) => l.type === 'live.boost'); i++) await new Promise((r) => setTimeout(r, 100));
  const boost = logs.find((l) => l.type === 'live.boost');
  assert.ok(boost, 'boosted after the second trouble');
  assert.deepEqual([boost.on, boost.from, boost.to], [true, 8, 28]);
  assert.equal(feed.cushion, 28);
  assert.equal(feed.boosted, true);
  feed.stop();
});

test('the standby takes over early when the copy playing is quiet and the player is getting short, not with plenty in hand', (t) => {
  require('../src/lib/livesession')._pairs.clear();   // (nothing earlier tests lined up)
  const s = new Session('early', {}, 10);
  const now = Date.now();
  const a = { id: 10, key: '10', p: 0, state: 'live', via: 'hls', target: 11, lastData: now - 13500, label: 'P1', healthy: () => true, close() {} };
  const b = { id: 20, key: '20', p: 1, state: 'live', label: 'P2', fresh: () => true, healthy: () => true, close() {} };
  s.active = a; s.standby = b; s.switchedAt = now - 120000;
  t.after(() => s.close());
  s.noteBuffer(9);
  assert.equal(s.earlySwitch(a, now), false, 'a standby not compared yet: never on its own (it was another channel on Dec 18)');
  s.lineUp(20, 10, true);
  s.noteBuffer(25);
  assert.equal(s.earlySwitch(a, now), false, '25 s in hand: wait for the copy to come back');
  s.noteBuffer(9);
  a.lastData = now - 8000;
  assert.equal(s.earlySwitch(a, now), false, 'not quiet for a segment yet');
  a.lastData = now - 13500;
  assert.equal(s.earlySwitch(a, now), true);
  assert.equal(s.active, b);
  s.close();
});
