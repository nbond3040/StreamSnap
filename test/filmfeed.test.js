'use strict';
// The feed of films and episodes into the player (public/msefeed.js, MseFeed), against a made-up browser: how much it holds can be set, and
// what it was given is written down.
const test = require('node:test');
const assert = require('node:assert');

/** A stream of pieces of 512 KB, `secs` seconds each; the browser holds `room` of them. */
function setup({ room = 1e9, secs = 2, pieces = 60, whole = 0 } = {}) {
  const log = [], requests = [], given = [];
  const video = { currentTime: 0, paused: false, readyState: 4, src: '' };
  class Buffered { constructor(sb) { this.sb = sb; } get length() { return this.sb.to > this.sb.from ? 1 : 0; } start() { return this.sb.from; } end() { return this.sb.to; } }
  const sb = { from: 0, to: 0, updating: false, mode: '', timestampOffset: 0, aborted: 0, buffered: null, addEventListener() {}, abort() { this.aborted++; },
    appendBuffer(b) {
      if ((this.to - this.from) / secs >= room) { const e = new Error('full'); e.name = 'QuotaExceededError'; throw e; }
      const n = b[0] | b[1] << 8; given.push(n); this.to = Math.max(this.to, (n + 1) * secs); },
    // (as a browser does it: on to the next whole picture. `whole`: one in so many pieces is one)
    remove(a, z) { if (whole) z = Math.ceil(z / (whole * secs) - 1e-6) * whole * secs; this.from = Math.max(this.from, Math.min(this.to, z)); } };
  sb.buffered = new Buffered(sb);
  const ms = { readyState: 'open', addSourceBuffer: () => sb, addEventListener: (_, f) => setImmediate(f), endOfStream() { this.readyState = 'ended'; } };
  global.window = global.window || {}; global.MediaSource = function () { return ms; }; URL.createObjectURL = () => 'blob:x'; URL.revokeObjectURL = () => {};
  global.Diag = { log: (type, f) => log.push([type, f]) };
  const real = global.fetch;
  global.fetch = async (url, { signal }) => {
    let n = Math.floor(Number(url) / secs); requests.push(Number(url));
    const gone = () => Object.assign(new Error('aborted'), { name: 'AbortError' });
    return { ok: true, body: { getReader: () => ({ cancel: async () => {}, read: async () => { await new Promise((r) => setTimeout(r, 1)); if (signal.aborted) throw gone(); if (n >= pieces) return { done: true }; const b = new Uint8Array(512 * 1024); b[0] = n & 255; b[1] = n >> 8; n++; return { value: b, done: false }; } }) } };
  };
  const { MseFeed } = require('../public/msefeed.js'); MseFeed.room = Infinity;
  const pictures = MseFeed.pictures; if (whole) MseFeed.pictures = (found) => (u) => { const n = u[0] | u[1] << 8; if (n % whole === 0) found(n * secs + 10); };
  return { video, sb, ms, log, requests, given, start: (o = {}) => MseFeed(video, { url: (at) => at, start: 0, duration: pieces * secs, mime: 'x', ...o }), over() { global.fetch = real; delete global.Diag; MseFeed.pictures = pictures; } };
}
const until = async (f, ms = 8000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw new Error('took too long'); await new Promise((r) => setTimeout(r, 5)); } };

test('film feed: when the browser has no room, a piece waits until it has: none is ever left out', async () => {
  const x = setup({ room: 12, pieces: 30 }), f = x.start();
  try {
    await until(() => x.log.some((e) => e[0] === 'mse.full'));
    await new Promise((r) => setTimeout(r, 1300));                        // (longer than the three tries it used to make)
    const stuckAt = x.given.length;
    const t = setInterval(() => { x.video.currentTime = Math.min(60, x.video.currentTime + 2); }, 60);
    await until(() => x.ms.readyState === 'ended'); clearInterval(t);
    assert.ok(stuckAt <= 12); assert.deepEqual(x.given, [...Array(30).keys()], 'every piece, once, in order'); assert.equal(x.requests.length, 1);
  } finally { f.stop(); x.over(); }
});

test('film feed: how far ahead it loads goes by what is loaded, not by the average before a heavy stretch', async () => {
  const x = setup({ pieces: 400, secs: 0.4 }), f = x.start({ budget: 20 * 512 * 1024 });
  try {
    await until(() => x.given.length >= 38); await new Promise((r) => setTimeout(r, 700));
    // (never less than 15 s in hand, whatever the size)
    assert.ok(x.sb.to >= 15 && x.sb.to < 18, `${x.sb.to} s loaded`);
  } finally { f.stop(); x.over(); }
});

test('film feed: let go of in a long pause, it keeps what is loaded and goes on from there', async () => {
  const x = setup({ pieces: 100 }), f = x.start({ ahead: 40 });
  try {
    await until(() => x.sb.to >= 40); x.video.paused = true;
    f.hold(); f.hold(); await new Promise((r) => setTimeout(r, 700)); const had = x.given.length, to = x.sb.to;
    assert.equal(x.requests.length, 1); assert.equal(f.buffered(20), true, 'still there');
    x.video.paused = false; x.video.currentTime = 20; f.go();
    await until(() => x.given.length > had + 3);
    assert.deepEqual(x.requests, [0, to - 1], 'the rest from where the loaded part ends'); assert.equal(x.sb.aborted, 1, 'a half-read piece is dropped first');
    assert.deepEqual([...new Set(x.given)], [...Array(Math.max(...x.given) + 1).keys()], 'nothing missing in between');
    assert.ok(!x.log.some((e) => e[0] === 'mse.error'), 'that was no failure');
    f.hold(); f.stop();                                                   // (stopped while let go of: it ends)
  } finally { f.stop(); x.over(); }
});

test('film feed: where to begin is always said, also when it is the beginning', () => {
  const x = setup(); x.video.currentTime = 1443;                          // (asked of the last video, which never got to load: browsers keep that for the next)
  const f = x.start({ start: 0 }); try { assert.equal(x.video.currentTime, 0); } finally { f.stop(); x.over(); }
});

test('film feed: a video that ends sooner than its file says ends there, also after a jump behind its end', async () => {
  for (const [start, asked] of [[500, 2], [575, 2]]) {                    // (575: nothing comes from there; from a minute earlier it does, up to the same end)
    const x = setup({ pieces: 280 }), short = [], f = x.start({ start, duration: 600, onShort: (at) => short.push(at), onFatal: () => short.push('fatal') });
    try {
      await until(() => x.ms.readyState === 'ended'); assert.deepEqual(short, [560]); assert.equal(x.requests.length, asked, x.requests.join());
    } finally { f.stop(); x.over(); }
  }
  const x = setup({ pieces: 100 }), f = x.start({ start: 100, duration: 600 });   // far from the end it is no end, however often
  try { await until(() => x.requests.length >= 3); assert.equal(x.ms.readyState, 'open'); assert.ok(!x.log.some((e) => e[0] === 'mse.short')); } finally { f.stop(); x.over(); }
});

test('film feed: what was watched goes, up to a whole picture that has been shown, and never one that is still to come', async () => {
  for (const room of [1e9, 60]) {                                         // (whole pictures 10.4 s apart, as many releases have them; and a browser that is soon full)
    const x = setup({ pieces: 400, secs: 0.4, whole: 26, room }), f = x.start({ budget: 40 * 512 * 1024 }), late = []; let gone = 0;
    try {
      await until(() => x.sb.to >= 15);
      const t = setInterval(() => { x.video.currentTime = Math.min(x.sb.to - 0.5, x.video.currentTime + 0.1); if (x.sb.from > x.video.currentTime - 1.9) { if (x.sb.from) late.push([x.sb.from, x.video.currentTime]); } gone = x.sb.from; }, 4);
      await until(() => x.video.currentTime > 45, 20000); clearInterval(t);
      assert.deepEqual(late, [], 'taken away before it was shown'); assert.ok(gone >= 20.8, `${gone}: what was watched does go`);
    } finally { f.stop(); x.over(); }
  }
});

test('film feed: a browser that was full once gets less from then on', async () => {
  const x = setup({ room: 40, secs: 1, whole: 2, pieces: 200 }), f = x.start({ start: 0 });
  try {
    await until(() => x.log.some((e) => e[0] === 'mse.full')); const { MseFeed } = require('../public/msefeed.js');
    assert.equal(MseFeed.room, 40 * 512 * 1024 * 0.8);
  } finally { f.stop(); x.over(); }
});

test('film feed: a little on from what is loaded is as good as loaded while more comes in, and it does come at once', async () => {
  const x = setup({ pieces: 300, secs: 1 }), on = {}; x.video.addEventListener = (n, g) => { on[n] = g; }; x.video.removeEventListener = (n) => { delete on[n]; };
  const f = x.start({ ahead: 40 });
  try {
    await until(() => x.sb.to >= 41); await new Promise((r) => setTimeout(r, 30)); const to = x.sb.to;
    assert.equal(f.buffered(to + 4), false); assert.equal(f.buffered(to + 4, 6), true); assert.equal(f.buffered(to + 9, 6), false); assert.equal(f.buffered(20, 6), true);
    x.video.currentTime = to + 4; on.seeking(); const t0 = Date.now(); await until(() => x.sb.to > to + 5); assert.ok(Date.now() - t0 < 300, `${Date.now() - t0} ms`);
    assert.equal(x.requests.length, 1, 'the same stream');
    await until(() => x.sb.to >= to + 40); f.hold(); assert.equal(f.buffered(x.sb.to + 2, 6), false, 'nothing comes in now');
  } finally { f.stop(); x.over(); }
  assert.deepEqual(on, {}, 'it listens no more');
});

const { spawnSync } = require('node:child_process'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
test('film feed: it finds the whole pictures in a converted stream, wherever the pieces are cut', { skip: spawnSync('ffmpeg', ['-version']).status !== 0 && 'ffmpeg not installed' }, () => {
  const { MseFeed } = require('../public/msefeed.js'), dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wholepics-')), src = path.join(dir, 'a.mkv'), out = path.join(dir, 'a.mp4');
  try {
    assert.equal(spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=192x108:r=24000/1001:d=40', '-f', 'lavfi', '-i', 'sine=300:d=40', '-c:v', 'libx264', '-preset', 'ultrafast', '-bf', '2', '-g', '250', '-keyint_min', '250', '-sc_threshold', '0', '-c:a', 'ac3', src]).status, 0);
    const { args } = require('../src/server').compatArgs(src, { video: 'h264', eightBit: true, audio: 'ac3', height: 108 }, { t: 15, clock: true });
    assert.equal(spawnSync('ffmpeg', ['-y', ...args.slice(0, -1), out]).status, 0);
    const b = fs.readFileSync(out);
    for (const cut of [1e9, 65536, 777, 1]) {
      const got = [], look = MseFeed.pictures((t) => got.push(Math.round((t - 10) * 100) / 100)); for (let i = 0; i < b.length; i += cut) look(b.subarray(i, i + cut));
      assert.deepEqual(got, [10.43, 20.85, 31.28], `cut at ${cut}`);
    }
    assert.throws(() => MseFeed.pictures(() => {})(new Uint8Array([0, 0, 0, 3, 109, 111, 111, 102])));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
