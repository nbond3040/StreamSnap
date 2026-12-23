'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, getEventListeners } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const dir = process.env.STREAMSNAP_HOME = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'ss-stability-'));
const { Source, Session, _livedAt: livedAt } = require('../src/lib/livesession');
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

test('the player’s buffer as the server sees it: what it said, less the time since, plus what has reached it since', (t) => {
  const s = new Session('buffer', {}, 10);
  t.after(() => s.close());
  const real = Date.now; let now = real(); Date.now = () => now; t.after(() => { Date.now = real; });
  const a = new Source({}, 10); a.via = 'hls'; a.target = 11; a.state = 'live'; a.epoch = 1;
  const seg = () => { for (let i = 0; i < 11; i++) a.push(Buffer.alloc(100000)); a.noteMedia(11); };   // 11 s in 1.1 MB
  s.active = a;
  seg(); seg(); seg();
  s.pipe = { src: a, epoch: 1, sentTo: a.pushed, kill() {} };
  s.noteBuffer(12);
  now += 7000;
  assert.equal(Math.round(s.playerBuffer()), 5, 'nothing new: only the time');
  seg();
  assert.equal(Math.round(s.playerBuffer()), 16, 'a segment has arrived since');
  s.pipe.sentTo = a.pushed - 550000;            // half of it still being enlarged when the player reports again
  s.noteBuffer(10);
  assert.equal(Math.round(s.playerBuffer() * 10) / 10, 15.5);
  now += 5000;
  assert.equal(Math.round(s.playerBuffer() * 10) / 10, 10.5);
  a.epoch = 2; a.pushed = 0; a.media = null;    // reconnected: what it said counts, nothing is added
  assert.equal(Math.round(s.playerBuffer()), 5);
  now += 80000;
  assert.equal(s.playerBuffer(), null, 'too long ago to say');
});

test('a slow provider: moved off as soon as the player’s cushion gets short, not at the next look 90 s later', async (t) => {
  require('../src/lib/livesession')._pairs.clear();
  const s = new Session('slow', {}, 10);
  t.after(() => s.close());
  clearInterval(s.timer);
  const real = Date.now; let now = real(); Date.now = () => now; t.after(() => { Date.now = real; });
  const src = (id, lag) => ({ id, key: String(id), p: id === 10 ? 0 : 1, label: 'P', via: 'hls', target: 11, state: 'live', lag, lastData: now, firstData: now - 60000, slow: () => lag >= 6, overdue: () => false, quiet: () => 0, settled: true, fresh: () => true, healthy: () => true, silentMs: () => 17000, close() {} });
  const a = src(10, 7), b = src(20, 0);
  s.active = a; s.standby = b; s.lineUp(20, 10, true); s.lining = true; s.upgrades = 9;
  s.switchedAt = now - 120000; s.standbyAt = now;
  s.pipe = { finish() {}, kill() {}, src: a };
  const at = async (secs, buf) => { now += secs * 1000; a.lastData = b.lastData = now; s.noteBuffer(buf); await s.tick(); };
  await at(1, 28);
  assert.equal(s.active, a, 'plenty in hand');
  await at(6, 22); assert.equal(s.active, a);
  await at(6, 13);
  assert.equal(s.active, b, 'getting short 12 s later: moved now');
});

test('a channel that had been playing and whose playlist is then finished was closed by the provider: not an event that isn’t on yet', async (t) => {
  const http = require('node:http');
  const srv = http.createServer((q, r) => { if (q.url.endsWith('.m3u8')) { r.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }); return r.end('#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4.0,\ns0.ts\n#EXT-X-ENDLIST\n'); } r.writeHead(200); r.end(Buffer.alloc(1880, 0x47)); });
  await new Promise((ok) => srv.listen(0, ok));
  t.after(() => srv.close());
  const cfg = { xtreamUrl: `http://127.0.0.1:${srv.address().port}`, xtreamUser: 'u', xtreamPass: 'p' };
  livedAt.clear();
  const a = new Source(cfg, 10); t.after(() => a.close());
  assert.equal(await a.open(), false);
  assert.equal(a.placeholder, true);
  assert.match(a.error.reason, /isn’t on yet/);
  const b = new Source(cfg, 11); t.after(() => b.close());
  livedAt.set(11, Date.now() - 60000);        // (it stopped a minute ago; this is a new tune's try at it)
  assert.equal(await b.open(), false);
  assert.ok(!b.placeholder);
  assert.match(b.error.reason, /closed this stream/);
  assert.equal(b.error.kind, 'closed');
});

test('a stream still arriving, but slower than it plays, says so before the player runs dry', async () => {
  const vm = require('node:vm');
  let source, end = 0, now = 1_000_000, tickFn = null; const lows = [], logs = [];
  const video = Object.assign(new EventTarget(), { paused: false, currentTime: 0, readyState: 4, playbackRate: 1, async play() { this.paused = false; }, pause() {} });
  const sb = { updating: false, buffered: { get length() { return end ? 1 : 0; }, start: () => 0, end: () => end }, appendBuffer() {}, remove() {}, abort() {}, addEventListener() {} };
  class MediaSource extends EventTarget { static isTypeSupported() { return true; } addSourceBuffer() { return sb; } }
  let give = null;
  const sandbox = {
    MediaSource, window: { MediaSource }, AbortController, clearInterval() {}, clearTimeout() {}, setTimeout, setInterval: (f, ms) => { if (ms === 1000) tickFn = f; return 1; },
    Date: class extends Date { static now() { return now; } }, Diag: { log: (type, f) => logs.push({ type, ...f }) },
    URL: { createObjectURL(ms) { source = ms; return 'blob:fixture'; }, revokeObjectURL() {} },
    fetch: async () => ({ ok: true, headers: { get: (k) => (k === 'x-segment-seconds' ? '10' : null) }, body: { getReader: () => ({ read: () => new Promise((ok) => { give = () => ok({ value: new Uint8Array(70000), done: false }); }), cancel: async () => {} }) } }),
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../public/msefeed'), 'utf8'), sandbox);
  sandbox.LiveFeed.mimeOf = () => 'video/mp4';
  const feed = sandbox.LiveFeed(video, { url: () => '/test', cushion: 8, onLow: (x) => lows.push({ at: end - video.currentTime, ...x }), onFatal: () => {} });
  source.dispatchEvent(new Event('sourceopen'));
  const settle = () => new Promise((r) => setImmediate(() => setImmediate(r)));
  await settle();
  const second = async (secs) => { now += 1000; end += secs; if (secs) { give && give(); await settle(); } video.currentTime = Math.min(end, video.currentTime + 1); tickFn(); };
  end = 25; give(); await settle();
  for (let i = 0; i < 60; i++) await second(i % 10 === 9 ? 10 : 0);   // a segment every 10 s: a sawtooth between 15 and 25 s
  assert.equal(lows.length, 0);
  for (let i = 0; i < 60 && !lows.length; i++) await second(0.4);     // then 0.4 s of broadcast a second
  assert.equal(lows.length, 1);
  assert.equal(lows[0].slow, true);
  assert.ok(lows[0].at > 4, `${lows[0].at} s still in hand`);
  feed.stop();
});

test('a browser that is full: what waits, waits at the server. Nothing is dropped or skipped, and it goes on as the picture is watched', async (t) => {
  const vm = require('node:vm');
  let source, start = 0, end = 0, reads = 0, refused = 0; const LIMIT = 40, seeks = [];
  const video = Object.assign(new EventTarget(), { paused: false, readyState: 4, error: null, playbackRate: 1, async play() {} });
  let at = 0; Object.defineProperty(video, 'currentTime', { get: () => at, set(v) { seeks.push([at, v]); at = v; } });
  const sb = {
    buffered: { get length() { return end ? 1 : 0; }, start: () => start, end: () => end },
    appendBuffer() { if (end - start >= LIMIT) { refused++; throw new DOMException('Full', 'QuotaExceededError'); } end += 2; },
    remove(_, cut) { start = Math.max(start, cut); },
  };
  class MediaSource extends EventTarget { static isTypeSupported() { return true; } addSourceBuffer() { return sb; } }
  const sandbox = { MediaSource, window: { MediaSource }, AbortController, clearInterval, setInterval, clearTimeout, setTimeout: (f, ms) => setTimeout(f, ms / 25), URL: { createObjectURL(ms) { source = ms; return 'blob:x'; }, revokeObjectURL() {} },
    fetch: async () => ({ ok: true, headers: { get: () => null }, body: { getReader: () => ({ cancel: async () => {}, async read() { await new Promise((r) => setTimeout(r, 2)); reads++; return { value: new Uint8Array(65536), done: false }; } }) } }) };
  vm.runInNewContext(fs.readFileSync(require.resolve('../public/msefeed'), 'utf8'), sandbox); sandbox.LiveFeed.mimeOf = () => 'video/mp4';
  let fatal = null; const feed = sandbox.LiveFeed(video, { url: () => '/t', cushion: 45, onFatal: (e) => { fatal = e; } }); t.after(() => feed.stop());
  source.dispatchEvent(new Event('sourceopen'));
  await new Promise((r) => setTimeout(r, 300)); seeks.length = 0;
  const watched = setInterval(() => { at = Math.min(end, at + 0.5); }, 20); t.after(() => clearInterval(watched));   // (25 times as fast as it is)
  const from = end; await new Promise((r) => setTimeout(r, 1800));
  assert.equal(fatal, null); assert.ok(refused > 0, 'it was full'); assert.ok(end > from + 20, `it goes on (${from} -> ${end} s)`);
  assert.ok(reads * 2 <= end + 4, `all that was read is in the picture (${reads * 2} s read, ${end} s in)`); assert.ok(seeks.every(([a, b]) => b - a < 1), `nothing skipped: ${JSON.stringify(seeks.slice(0, 3))}`);
});
