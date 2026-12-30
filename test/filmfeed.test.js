'use strict';
// The feed of films and episodes into the player (public/msefeed.js, MseFeed), against a made-up browser: how much it holds can be set, and
// what it was given is written down.
const test = require('node:test');
const assert = require('node:assert');

/** A stream of pieces of 512 KB, `secs` seconds each; the browser holds `room` of them. */
function setup({ room = 1e9, secs = 2, pieces = 60 } = {}) {
  const log = [], requests = [], given = [];
  const video = { currentTime: 0, paused: false, readyState: 4, src: '' };
  class Buffered { constructor(sb) { this.sb = sb; } get length() { return this.sb.to > this.sb.from ? 1 : 0; } start() { return this.sb.from; } end() { return this.sb.to; } }
  const sb = { from: 0, to: 0, updating: false, mode: '', timestampOffset: 0, aborted: 0, buffered: null, addEventListener() {}, abort() { this.aborted++; },
    appendBuffer(b) {
      if ((this.to - this.from) / secs >= room) { const e = new Error('full'); e.name = 'QuotaExceededError'; throw e; }
      const n = b[0] | b[1] << 8; given.push(n); this.to = Math.max(this.to, (n + 1) * secs); },
    remove(a, z) { this.from = Math.max(this.from, Math.min(this.to, z)); } };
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
  const { MseFeed } = require('../public/msefeed.js');
  return { video, sb, ms, log, requests, given, start: (o = {}) => MseFeed(video, { url: (at) => at, start: 0, duration: pieces * secs, mime: 'x', ...o }), over() { global.fetch = real; delete global.Diag; } };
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
