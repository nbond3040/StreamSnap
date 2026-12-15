'use strict';
const { MOBILE } = require('./setup');
const test = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const TR = require('react-test-renderer');
const RN = require('react-native');
const video = require('expo-video');
const orientation = require('expo-screen-orientation');
const Playback = require(MOBILE + '/Playback.js').default;
const { settings } = require(MOBILE + '/catalog.js');

const act = TR.act;
const byLabel = (r, label) => r.root.findAll(n => typeof n.type === 'string' && n.props.accessibilityLabel === label);
const press = (r, label) => { const [n] = byLabel(r, label); assert.ok(n, 'no button ' + label); act(() => { n.props.onPress(); }); };
const text = r => JSON.stringify(r.toJSON());
const words = r => r.root.findAll(n => n.type === 'Text').map(n => [].concat(n.props.children).join('')).join(' | ');
const has = (r, re, yes = true) => { const w = words(r); assert.equal(re.test(w), yes, (yes ? 'missing ' : 'unexpected ') + re + ' in: ' + w.slice(0, 600)); };
const live = [];
const last = () => video._players[video._players.length - 1];
const surface = r => r.root.findAll(n => n.type === 'View' && n.props._pan && !n.props.accessibilityLabel).at(-1).props._pan;
function tapAt(pan, x) {
  pan.onPanResponderGrant({ nativeEvent: { locationX: x, touches: [{}] } });
  pan.onPanResponderRelease({ nativeEvent: { touches: [] } }, { dx: 0, dy: 0 });
}

const rows = [1, 2, 3].map(i => ({ id: 'r' + i, name: 'Source ' + i, subtitle: '1080p', source: { uri: 'https://media.example/' + i } }));
function onDemand(t, extra = {}) {
  const calls = { watch: [], record: [], closed: 0 };
  let session = { title: { id: 'tt1', name: 'Film', type: 'movie' }, rows, row: rows[0], start: 0, ...extra };
  const cfg = settings({});
  let r;
  const props = () => ({ cfg, session, close: () => calls.closed++, select() {}, record: (...a) => calls.record.push(a),
    watch: v => { calls.watch.push(v); session = v; act(() => r.update(React.createElement(Playback, props()))); },
    next: null, diagnostics: { stalls: 0, switches: 0, log: [] }, favorite() {}, favorites: [] });
  act(() => { r = TR.create(React.createElement(Playback, props())); });
  live.push(r);
  return { r, calls, get session() { return session; } };
}
function ready(p, duration = 3600) {
  act(() => { p.status = 'readyToPlay'; p.duration = duration; p.emit('statusChange', { status: 'readyToPlay' }); });
}

test.beforeEach(t => t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 }));
test.afterEach(t => { for (const r of live.splice(0)) try { act(() => r.unmount()); } catch {} t.mock.timers.reset(); });
const tick = (t, ms) => { for (let left = ms; left > 0; left -= 500) act(() => t.mock.timers.tick(Math.min(500, left))); };

test('movie opens full screen in landscape and restores the bars on close', t => {
  orientation._calls.length = 0; RN._log.length = 0;
  const { r } = onDemand(t);
  assert.ok(orientation._calls.some(c => c[0] === 'lockAsync' && c[1] === 'LANDSCAPE'));
  assert.ok(RN._log.some(c => c[0] === 'statusbar' && c[1] === true));
  act(() => r.unmount());
  assert.ok(orientation._calls.some(c => c[0] === 'unlockAsync'));
  assert.deepEqual(RN._log.at(-1).slice(0, 2), ['statusbar', false]);
});

test('a source that will not start falls through to the next one, keeping the position', t => {
  const s = onDemand(t, { start: 600 });
  const first = last();
  act(() => { first.status = 'error'; first.emit('statusChange', { status: 'error' }); });
  assert.equal(s.calls.watch.length, 1);
  assert.equal(s.calls.watch[0].row.id, 'r2');
  assert.equal(s.calls.watch[0].start, 600);
  const second = last();
  assert.notEqual(second, first);
  assert.equal(second.source.uri, 'https://media.example/2');
  has(s.r, /That source failed/);
  // A source that hangs at loading also moves on.
  tick(t, 46000);
  assert.equal(s.calls.watch.at(-1).row.id, 'r3');
  // Out of sources: the error screen lists the alternatives.
  act(() => { last().status = 'error'; last().emit('statusChange', { status: 'error' }); });
  has(s.r, /Playback interrupted/);
  has(s.r, /OTHER SOURCES/);
});

test('a source that played is resumed once before moving on', t => {
  const s = onDemand(t);
  const p = last();
  ready(p);
  for (let i = 1; i <= 5; i++) { p.currentTime = i * 2; tick(t, 1000); }
  act(() => { p.status = 'error'; p.emit('statusChange', { status: 'error' }); });
  assert.equal(s.calls.watch.length, 0, 'same source');
  assert.notEqual(last(), p);
  has(s.r, /Resuming/);
});

test('double-tap jumps 10 s per tap, drag scrubs, pinch fills', t => {
  const s = onDemand(t);
  const p = last();
  ready(p);
  p.currentTime = 100; tick(t, 1000);
  const pan = surface(s.r);
  act(() => { tapAt(pan, 380); });
  act(() => { t.mock.timers.tick(100); tapAt(pan, 380); });
  assert.equal(p.currentTime, 110);
  act(() => { t.mock.timers.tick(200); tapAt(pan, 380); });
  assert.equal(p.currentTime, 120);
  has(s.r, /\+20s/);
  tick(t, 1000);
  // Left side goes back.
  act(() => { tapAt(pan, 20); t.mock.timers.tick(100); tapAt(pan, 20); });
  assert.equal(p.currentTime, 110);
  tick(t, 1000);
  // Sideways drag: a quarter of the duration (capped at 5 min) per screen width.
  const sp = surface(s.r);
  act(() => sp.onPanResponderGrant({ nativeEvent: { locationX: 100, touches: [{}] } }));
  act(() => sp.onPanResponderMove({ nativeEvent: { touches: [{}] } }, { dx: 200, dy: 3 }));
  has(s.r, /"\+","2:30"|\+2:30|2:30/);
  act(() => surface(s.r).onPanResponderRelease({ nativeEvent: { touches: [] } }, { dx: 200, dy: 3 }));
  assert.equal(p.currentTime, 260);
  // Pinch out.
  const pp = surface(s.r);
  act(() => pp.onPanResponderGrant({ nativeEvent: { locationX: 100, touches: [{}] } }));
  act(() => pp.onPanResponderMove({ nativeEvent: { touches: [{ pageX: 100, pageY: 100 }, { pageX: 200, pageY: 100 }] } }, { dx: 0, dy: 0 }));
  act(() => pp.onPanResponderMove({ nativeEvent: { touches: [{ pageX: 50, pageY: 100 }, { pageX: 250, pageY: 100 }] } }, { dx: 0, dy: 0 }));
  act(() => pp.onPanResponderRelease({ nativeEvent: { touches: [] } }, { dx: 0, dy: 0 }));
  const view = s.r.root.findAll(n => n.type === 'VideoView')[0];
  assert.equal(view.props.contentFit, 'cover');
});

test('seek bar drag shows the target time and seeks on release', t => {
  const s = onDemand(t);
  const p = last();
  ready(p, 1000);
  tick(t, 1000);
  const [bar] = byLabel(s.r, 'Playback position');
  act(() => bar.props.onLayout({ nativeEvent: { layout: { width: 200 } } }));
  const pan = byLabel(s.r, 'Playback position')[0].props._pan;
  act(() => pan.onPanResponderGrant({ nativeEvent: { locationX: 50 } }));
  act(() => pan.onPanResponderMove({}, { dx: 50 }));
  has(s.r, /8:20/);
  act(() => pan.onPanResponderRelease());
  assert.equal(p.currentTime, 500);
});

test('speed, lock and picture-in-picture controls', t => {
  const s = onDemand(t);
  const p = last();
  ready(p);
  press(s.r, 'Playback speed');
  press(s.r, '1.5×');
  assert.equal(p.playbackRate, 1.5);
  has(s.r, /1.5×/);
  press(s.r, 'Lock controls');
  assert.equal(byLabel(s.r, 'Playback speed').length, 0);
  assert.equal(byLabel(s.r, 'Tap to unlock').length, 1);
  // Gestures are off while locked.
  const before = p.currentTime;
  act(() => { tapAt(surface(s.r), 380); t.mock.timers.tick(100); tapAt(surface(s.r), 380); });
  assert.equal(p.currentTime, before);
  press(s.r, 'Tap to unlock');
  assert.equal(byLabel(s.r, 'Playback speed').length, 1);
  press(s.r, 'Picture in picture');
  assert.equal(byLabel(s.r, 'Playback speed').length, 0, 'controls hidden in PiP');
  // Backgrounding while in PiP keeps the player.
  act(() => RN.AppState._emit('background'));
  tick(t, 2000);
  assert.equal(last(), p);
  assert.equal(p.released, false);
});

test('backgrounding without PiP releases the player', t => {
  const s = onDemand(t);
  const p = last();
  act(() => RN.AppState._emit('background'));
  tick(t, 1000);
  assert.equal(p.released, false, 'waits for a possible picture-in-picture start');
  tick(t, 600);
  assert.equal(p.released, true);
  act(() => RN.AppState._emit('active'));
  assert.notEqual(last(), p);
  act(() => s.r.unmount());
});

function liveSession(t, select = () => {}) {
  const cfg = settings({ base: 'tv.example', user: 'u', pass: 'p', buffer: 'quick' });
  const c1 = { id: 'a', stream: 1, name: 'One', slot: 0 }, c2 = { id: 'b', stream: 2, name: 'Two', slot: 0 };
  const diagnostics = { stalls: 0, switches: 0, log: [] };
  let r;
  act(() => { r = TR.create(React.createElement(Playback, { cfg, session: { item: c1, list: [c1, c2], feeds: [c1] },
    close() {}, select, record() {}, watch() {}, next: null, diagnostics, favorite() {}, favorites: [] })); });
  live.push(r);
  return { r, diagnostics };
}

function provider(t, { playlist = '#EXTM3U\n#EXT-X-TARGETDURATION:11\n#EXTINF:11,\ns1.ts\n', status = 200, active = 1, max = 2 } = {}) {
  const seen = [];
  t.mock.method(global, 'fetch', async (url, opts) => {
    seen.push({ url: String(url), ua: opts && opts.headers && opts.headers['User-Agent'] });
    if (String(url).includes('player_api.php')) return Response.json({ user_info: { auth: 1, active_cons: String(active), max_connections: String(max) } });
    return new Response(status === 200 ? playlist : 'no', { status });
  });
  return seen;
}
const settle = async () => { for (let i = 0; i < 6; i++) await act(async () => { await new Promise((r) => setImmediate(r)); }); };

test('live: a starved feed reconnects in seconds, and LIVE shows how far behind', async t => {
  const seen = provider(t);
  const s = liveSession(t);
  let p = last();
  act(() => { p.status = 'readyToPlay'; p.emit('statusChange', { status: 'readyToPlay' }); });
  for (let i = 1; i <= 4; i++) { p.currentTime = i; p.currentOffsetFromLive = 20; tick(t, 1000); }
  has(s.r, /LIVE/);
  // Fall 60 s behind (paused earlier, timeshift).
  act(() => { p.currentOffsetFromLive = 80; p.emit('timeUpdate', { currentTime: 5, currentOffsetFromLive: 80, bufferedPosition: 6 }); });
  has(s.r, /GO LIVE/);
  press(s.r, 'Jump to live');
  assert.equal(p.currentTime, 64, 'seeks forward by the 60 s it is behind');
  // Starve: quick buffer gives up after 8 s of rebuffering.
  act(() => { p.status = 'loading'; });
  tick(t, 7000);
  has(s.r, /Reconnecting/, false);
  tick(t, 2000);
  has(s.r, /Reconnecting/);
  await settle();
  assert.match(s.diagnostics.log[0].reason, /^Buffering for 8 seconds · provider: live 200, 1\/2 connections$/);
  assert.ok(seen.every((x) => x.ua === 'VLC/3.0.21 LibVLC/3.0.21'), 'asks as VLC, like the desktop app');
  tick(t, 1600);
  assert.notEqual(last(), p);
});

test('live: a provider at its connection limit is said so, and not retried', async t => {
  provider(t, { status: 403, active: 2, max: 2 });
  const s = liveSession(t);
  const p = last();
  assert.equal(p.source.headers['User-Agent'], 'VLC/3.0.21 LibVLC/3.0.21');
  act(() => { p.status = 'error'; p.emit('statusChange', { status: 'error', error: { message: 'Response code: 403 for http://tv.example/live/u/p/1.m3u8' } }); });
  await settle();
  has(s.r, /refusing the stream \(2 of 2 connections in use\)/);
  assert.match(s.diagnostics.log[0].reason, /^Player error: Response code: 403 for <address> · provider: refused 403/);
  tick(t, 20000);
  assert.equal(last(), p, 'no retries');
});

test('live: a game feed showing a "coming up" card moves on to the game\'s next feed', async t => {
  provider(t, { playlist: '#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4,\ncard.ts\n#EXT-X-ENDLIST\n' });
  const picked = [];
  const s = liveSession(t, (c) => picked.push(c.id));
  act(() => { last().status = 'error'; last().emit('statusChange', { status: 'error' }); });
  await settle();
  has(s.r, /coming up/);
  tick(t, 3000);
  assert.deepEqual(picked, ['b']);
});

test('live portrait shows the channel list; rotate goes full screen', t => {
  const s = liveSession(t);
  has(s.r, /PROVIDER 1/);
  press(s.r, 'Rotate to landscape');
  has(s.r, /PROVIDER 1/, false);
});

test('downloaded captions: search, pick, overlay follows the clock, timing nudges', async t => {
  const flush = async () => { for (let i = 0; i < 5; i++) await act(async () => { await new Promise(r => setImmediate(r)); }); };
  const srt = '1\n00:00:10,000 --> 00:00:12,000\nFirst line\n\n2\n00:00:13,000 --> 00:00:15,000\nSecond line\n';
  t.mock.method(global, 'fetch', async url => {
    url = String(url);
    if (url.startsWith('https://media.example')) return new Response('x', { status: 200 });
    if (url.includes('opensubtitles')) return Response.json({ subtitles: [{ id: 'z', url: 'https://subs.example/z.srt', lang: 'eng' }] });
    return new Response(srt);
  });
  const s = onDemand(t);
  const p = last();
  ready(p, 3600);
  press(s.r, 'Audio and captions');
  for (let i = 0; i < 20 && !byLabel(s.r, 'English 1').length; i++) await flush();
  press(s.r, 'English 1');
  for (let i = 0; i < 20 && !byLabel(s.r, 'Captions later').length; i++) await flush();
  act(() => p.emit('timeUpdate', { currentTime: 10.5 }));
  has(s.r, /First line/);
  press(s.r, 'Captions later'); press(s.r, 'Captions later'); press(s.r, 'Captions later');
  has(s.r, /\+1.5 s/);
  act(() => p.emit('timeUpdate', { currentTime: 11 }));
  has(s.r, /First line/, false);
  act(() => p.emit('timeUpdate', { currentTime: 12 }));
  has(s.r, /First line/);
  assert.equal(p.timeUpdateEventInterval, 0.25);
  press(s.r, 'Off');
  has(s.r, /First line/, false);
});

test('live: swipe up on the picture for the next channel, down for the previous', t => {
  const picked = [];
  const s = liveSession(t, c => picked.push(c.id));
  const pan = surface(s.r);
  act(() => pan.onPanResponderGrant({ nativeEvent: { locationX: 100, touches: [{}] } }));
  act(() => pan.onPanResponderMove({ nativeEvent: { touches: [{}] } }, { dx: 5, dy: -90 }));
  act(() => pan.onPanResponderRelease({ nativeEvent: { touches: [] } }, { dx: 5, dy: -90 }));
  const p2 = surface(s.r);
  act(() => p2.onPanResponderGrant({ nativeEvent: { locationX: 100, touches: [{}] } }));
  act(() => p2.onPanResponderMove({ nativeEvent: { touches: [{}] } }, { dx: 0, dy: 90 }));
  act(() => p2.onPanResponderRelease({ nativeEvent: { touches: [] } }, { dx: 0, dy: 90 }));
  assert.deepEqual(picked, ['b', 'b']);
});
