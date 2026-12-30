'use strict';
// The real player (public/player.js) with a stand-in page and video: moving on from one episode to the next.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'), path = require('path'), vm = require('vm');

function player({ autoplay = true, episodes = 4, length = 600 } = {}) {
  let now = 1e12; const timers = new Map(); let id = 0;
  const add = (fn, ms, every) => { timers.set(++id, { fn, at: now + (ms || 0), every: every ? ms : 0 }); return id; };
  class El extends EventTarget {
    constructor() { super(); Object.assign(this, { hidden: true, dataset: {}, textContent: '', value: '', attrs: {}, kids: {}, style: { setProperty() {} } }); const c = new Set(); this.classList = { add: (x) => c.add(x), remove: (x) => c.delete(x), contains: (x) => c.has(x), toggle: (x, on) => (on === undefined ? !c.has(x) : on) ? c.add(x) : c.delete(x) }; }
    querySelector(s) { return (this.kids[s] = this.kids[s] || new El()); } querySelectorAll() { return []; }
    setAttribute(k, v) { this.attrs[k] = v; } getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; } hasAttribute(k) { return k in this.attrs; } removeAttribute(k) { delete this.attrs[k]; }
    replaceChildren() {} append() {} blur() {} focus() {} scrollIntoView() {} getBoundingClientRect() { return { top: 0, bottom: 0, left: 0, width: 100, height: 100 }; }
    matches() { return false; } closest() { return null; }
  }
  class Video extends El {
    constructor() { super(); Object.assign(this, { currentTime: 0, paused: true, ended: false, readyState: 4, volume: 1, buffered: { length: 0 }, duration: NaN }); }
    set src(v) { this.attrs.src = v; if (this.readyState) this.currentTime = 0; this.ended = false; }   // (a place asked of one that never loaded is kept for the next, as browsers do)
    play() { if (this.paused) { this.paused = false; this.dispatchEvent(new Event('play')); } this.dispatchEvent(new Event('playing')); return Promise.resolve(); }
    pause() { if (!this.paused) { this.paused = true; this.dispatchEvent(new Event('pause')); } }
    load() { if (this.readyState) this.currentTime = 0; this.paused = true; this.ended = false; }
    at(t) { if (!this.getAttribute('src')) return false; this.currentTime = t; this.dispatchEvent(new Event('timeupdate')); return true; }
    end() { if (!this.getAttribute('src')) return; this.at(length); this.ended = true; this.paused = true; this.dispatchEvent(new Event('ended')); }
  }
  const els = {}, video = new Video(), win = new El(), store = {}, posts = [], log = [], said = [], waiting = { probe: 0, streams: 0 }, open = [];
  const $ = (s) => (s === '#video' ? video : (els[s] = els[s] || new El()));
  const gate = (kind, v) => (waiting[kind] ? new Promise((r) => open.push(() => r(v))) : Promise.resolve(v));
  const quiet = () => ({ stop() {}, start() {}, reset() {} });
  const g = {
    document: { querySelector: $, querySelectorAll: () => [], body: { style: {} }, fullscreenElement: null, createElement: () => new El() }, console, Promise, JSON, Math, Object, Number, String, Map, Set, Event, Error, encodeURIComponent, isNaN,
    Date: class extends Date { static now() { return now; } }, localStorage: { getItem: (k) => (k in store ? store[k] : null), setItem: (k, v) => (store[k] = String(v)), removeItem: (k) => delete store[k] },
    setTimeout: (f, ms) => add(f, ms), clearTimeout: (i) => timers.delete(i), setInterval: (f, ms) => add(f, ms, true), clearInterval: (i) => timers.delete(i),
    addEventListener: win.addEventListener.bind(win), APPINFO: { players: {} }, h: () => new El(), toast: (m) => said.push(m), setIcon() {}, fmtSize: String, bestPick: (c) => c.picks[0].resolution,
    Diag: { log: (type, f) => log.push({ type, ...f }) }, Hearing: () => ({ forget() {}, stream() {}, bytes() {}, fetchFrom() {} }), Captions: () => ({ open() {}, loaded() {}, place() {}, close() {}, redo() {}, any: () => false, isOn: () => false, state() {} }),
    BufferInfo: quiet(), ResumeWatch: quiet, PlaybackWatch: quiet, MseFeed: { mimeFor() {}, supported: () => false }, Anime: { pref: () => '' }, Account: { may: async () => true }, NextUp: require('../public/nextup.js').NextUp, SkipIntro: () => ({ begin() {}, hear() {}, tick() {}, end() {}, skip() {}, label: '', song: null }),
    api: async (url, body) => {
      if (body) { posts.push({ url, ...body }); return { ok: true }; }
      if (url === '/config') return { autoplayNext: autoplay };
      if (url.startsWith('/resume')) return { pos: 0 };
      if (url.startsWith('/probe')) return gate('probe', { mode: g.mode || 'direct', duration: length, ffmpeg: true, chapters: g.chapters });
      return {};
    },
  };
  g.window = g; g.globalThis = g;
  vm.createContext(g);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../public/player.js'), 'utf8') + ';this.Player=Player;', g);
  const list = Array.from({ length: episodes }, (_, i) => ({ vid: `tt1:1:${i + 1}`, season: 1, episode: i + 1, title: `E${i + 1}` }));
  const context = (i) => ({ type: 'series', vid: list[i].vid, title: 'Show', subtitleLine: list[i].title, key: `series:${list[i].vid}`, meta: { type: 'series', id: 'tt1', season: 1 }, subs: [],
    picks: [{ resolution: '1080p', stream: { ref: `ref${i + 1}`, resolution: '1080p', filename: `f${i + 1}` }, alternatives: [] }],
    series: { episodes: list, load: (e) => gate('streams', context(list.indexOf(e))) }, next: list[i + 1] ? { label: list[i + 1].title, load: () => (g.fail ? (g.fail--, Promise.reject(new Error('no connection'))) : gate('streams', context(i + 1))) } : null });
  const settle = () => new Promise((r) => setImmediate(() => setImmediate(r)));
  return {
    g, video, $, posts, log, said, store, waiting, settle, player: g.Player,
    start: async (i = 0) => { g.Player.open(context(i), '1080p', 0); await settle(); },
    release: async () => { waiting.probe = waiting.streams = 0; while (open.length) open.shift()(); await settle(); },
    pass: async (ms) => { const to = now + ms; for (;;) { const due = [...timers].filter(([, t]) => t.at <= to).sort((a, b) => a[1].at - b[1].at)[0]; if (!due) break; now = Math.max(now, due[1].at); if (due[1].every) due[1].at += due[1].every; else timers.delete(due[0]); due[1].fn(); await settle(); } now = to; },
    key: async (k) => { const e = new Event('keydown', { cancelable: true }); Object.defineProperty(e, 'target', { value: new El() }); e.key = k; win.dispatchEvent(e); await settle(); },
    playing: () => video.getAttribute('src'), plays: () => log.filter((e) => e.type === 'play').map((e) => e.episode),
    watched: () => [...new Set(posts.filter((p) => p.url === '/progress' && p.pos / p.dur > 0.9).map((p) => p.key.slice(-1)))].join(''), places: () => posts.filter((p) => p.url === '/progress').map((p) => `${p.key.slice(-1)}@${Math.round(p.pos)}`),
  };
}

test('while the next episode loads, the old video is gone: nothing it does counts for the new one', async () => {
  const p = player(); await p.start(); p.video.at(590);
  p.waiting.probe = 1; await p.key('n');
  assert.equal(p.$('#pSub').textContent, 'E2'); assert.equal(p.playing(), null, 'the old video was let go');
  await p.pass(11000); assert.equal(p.video.at(599), false); p.video.end(); await p.settle();   // (it used to run on here, end, and take episode 2 with it)
  assert.equal(p.watched(), '1'); await p.release();
  assert.equal(p.playing(), '/api/stream/ref2'); p.video.at(12); await p.pass(60000);
  assert.deepEqual(p.plays(), ['E1', 'E2']); assert.equal(p.watched(), '1');
});
test('an end announced twice counts down once, moves on once, and stays there', async () => {
  const p = player(); await p.start(); p.video.end(); p.video.dispatchEvent(new Event('ended')); await p.settle();
  assert.match(p.$('#pUpNext').querySelector('small').textContent, /^Up next in 8 s$/);
  await p.pass(3000); p.video.dispatchEvent(new Event('ended')); await p.pass(5500);
  assert.deepEqual(p.plays(), ['E1', 'E2']); p.video.at(5); await p.pass(60000);
  assert.deepEqual(p.plays(), ['E1', 'E2'], 'it used to run through the whole show'); assert.equal(p.watched(), '1');
});
test('Esc or "Not now" stops the countdown for good; going back into the episode allows a new one', async () => {
  for (const how of ['esc', 'button']) {
    const p = player(); await p.start(); p.video.end(); p.video.dispatchEvent(new Event('ended')); await p.settle(); await p.pass(2000);
    how === 'esc' ? await p.key('Escape') : p.$('#pUpNo').onclick();
    assert.equal(p.$('#pUpNext').hidden, true); p.video.dispatchEvent(new Event('ended')); await p.pass(30000);
    assert.deepEqual(p.plays(), ['E1'], how); assert.equal(p.$('#player').hidden, false);
    p.video.ended = false; p.video.currentTime = 500; p.video.dispatchEvent(new Event('seeking')); p.video.play(); p.video.end(); await p.pass(9000);
    assert.deepEqual(p.plays(), ['E1', 'E2'], how);
  }
});
test('with Autoplay next off the card waits, however long', async () => {
  const p = player({ autoplay: false }); await p.start(); p.video.end(); await p.pass(120000);
  assert.deepEqual(p.plays(), ['E1']); assert.equal(p.$('#pUpNext').hidden, false); p.$('#pUpGo').onclick(); await p.settle(); assert.deepEqual(p.plays(), ['E1', 'E2']);
});
test('the card comes at the ending the file names, goes when you go back, and stays away once turned down', async () => {
  const p = player(); p.g.chapters = [{ start: 0, end: 500, title: 'Episode' }, { start: 500, end: 590, title: 'Ending' }, { start: 590, end: 600, title: 'Preview' }]; await p.start();
  const shown = (t) => { p.video.at(t); return !p.$('#pUpNext').hidden; };
  assert.deepEqual([400, 499, 501, 595, 300, 505].map(shown), [false, false, true, true, false, true]);
  p.$('#pUpNo').onclick(); assert.deepEqual([510, 590].map(shown), [false, false]); assert.deepEqual([400, 505].map(shown), [false, true]);
  await p.settle(); p.$('#pUpGo').onclick(); await p.settle(); assert.deepEqual(p.plays(), ['E1', 'E2']); assert.equal(p.watched(), '1', 'left at the credits: watched');
});
test('moving on in the middle keeps your place instead of marking it watched, and teaches nothing', async () => {
  const p = player(); await p.start(); p.video.at(200); await p.key('n');
  assert.deepEqual(p.plays(), ['E1', 'E2']); assert.equal(p.watched(), ''); assert.ok(p.places().includes('1@200')); assert.doesNotMatch(Object.values(p.store).join(), /200|400/);
});
test('pressed twice it moves one episode; closed meanwhile it opens nothing; a failed lookup can be tried again', async () => {
  let p = player(); await p.start(); p.video.at(100); p.waiting.streams = 1; await p.key('n'); await p.key('n'); p.$('#pNext').onclick(); assert.equal(p.$('#pNext').disabled, true);
  assert.equal(p.playing(), '/api/stream/ref1', 'this one plays on until the next is found'); await p.release(); assert.deepEqual(p.plays(), ['E1', 'E2']);
  p = player(); await p.start(); p.video.at(100); p.waiting.streams = 1; await p.key('n'); p.player.close(); await p.release(); assert.deepEqual(p.plays(), ['E1']); assert.equal(p.playing(), null);
  p = player(); await p.start(); p.video.at(100); p.waiting.probe = 1; await p.key('n'); p.player.close(); await p.release(); assert.equal(p.playing(), null); assert.equal(p.$('#player').hidden, true);
  p = player(); await p.start(); p.video.at(100); p.g.fail = 1; await p.key('n'); assert.match(p.said.join(), /no connection/); assert.deepEqual(p.plays(), ['E1']); assert.equal(p.$('#pNext').disabled, false);
  await p.key('n'); assert.deepEqual(p.plays(), ['E1', 'E2']);
});
test('the last episode has no button, no card and no countdown', async () => {
  const p = player({ episodes: 2 }); await p.start(1); assert.equal(p.$('#pNext').hidden, true); p.video.at(595); assert.equal(p.$('#pUpNext').hidden, true); p.video.end(); await p.key('n'); await p.pass(20000);
  assert.deepEqual(p.plays(), ['E2']); assert.equal(p.$('#pUpNext').hidden, true);
});
test('Next pressed while a skip to the credits is still loading: the new episode begins at its beginning', async () => {
  const p = player(); await p.start(); p.video.at(300);
  p.video.readyState = 0; p.video.currentTime = 590; await p.key('n');          // (asked for, and the next one came before it had loaded)
  assert.equal(p.playing(), '/api/stream/ref2'); assert.equal(p.video.currentTime, 0);
  p.player.close(); assert.ok(!p.watched().includes('2'), 'it was marked watched without a second of it seen');
});
test("the old episode's place, sent by the desktop's media controls, doesn't move the new one; any other place does", async () => {
  const p = player(), moved = (t) => { p.video.currentTime = t; p.video.dispatchEvent(new Event('seeking')); }, told = () => p.log.filter((e) => e.type === 'seek.outside').map((e) => [e.from, e.to, e.taken]);
  await p.start(); p.video.end(); await p.settle(); await p.pass(9000); assert.deepEqual(p.plays(), ['E1', 'E2']); p.video.at(5);
  moved(586); assert.equal(p.video.currentTime, 5, 'back to where it was'); assert.deepEqual(told(), [[5, 586, false]]);
  moved(200); assert.equal(p.video.currentTime, 200); p.video.at(201); assert.deepEqual(told()[1], [5, 200, true]);
  await p.pass(30000); moved(586); assert.equal(p.video.currentTime, 586, 'later on it is meant');
  p.player.close(); assert.equal(p.watched(), '1', 'only a place the picture really was at is saved'); assert.equal(p.places().at(-1), '2@201');
});
test('sent from outside to where nothing is loaded, the stream is opened there', async () => {
  const p = player(), opened = []; p.g.MseFeed = Object.assign((video, o) => { opened.push(o.start); video.src = 'blob:'; video.currentTime = o.start || 0; return { stop() {}, hold() {}, go() {}, buffered: (t) => t < 100 }; }, { mimeFor: () => 'x', supported: () => true });
  p.g.mode = 'compat'; await p.start(); p.video.buffered = { length: 1, start: () => 0, end: () => 100 }; p.video.at(5);
  const moved = (t) => { p.video.currentTime = t; p.video.dispatchEvent(new Event('seeking')); };
  moved(60); await p.pass(1000); assert.deepEqual(opened, [0], 'loaded: nothing to do');
  p.video.at(60); for (const t of [300, 350, 400]) moved(t);
  await p.pass(1000); assert.deepEqual(opened, [0, 400], 'once, for the last place of a drag');
});
