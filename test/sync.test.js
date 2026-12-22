'use strict';
const { test } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const HOME = process.env.STREAMSNAP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-sync-'));
process.env.STREAMSNAP_REMOTE_ADDR = '127.0.0.1';
const D = require('../src/lib/syncdoc');
const config = require('../src/lib/config');
const sync = require('../src/lib/sync');
const remote = require('../src/lib/remote');

const T = 1_800_000_000_000, film = (id) => ({ id, type: 'movie', name: 'Film ' + id, art: '', year: '' });
const seen = (at, pos, more = {}) => ({ t: film('tt1'), at, pos, dur: 6000, ...more });

test('two sides put together: the newest of each item, removals included, whichever way round and however often', () => {
  const a = { ...D.empty(), seen: { tt1: seen(T, 100), tt2: seen(T + 5, 9) }, list: { tt1: { t: film('tt1'), at: T }, tt3: { at: T + 9, gone: 1 } } };
  const b = { ...D.empty(), seen: { tt1: seen(T + 1, 40) }, list: { tt3: { t: film('tt3'), at: T + 2 }, tt4: { t: film('tt4'), at: T } } };
  const ab = D.merge(a, b, T + 100), ba = D.merge(b, a, T + 100);
  const canon = (o) => JSON.stringify(o, (k, v) => (v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v));
  assert.equal(canon(ab), canon(ba)); assert.equal(canon(D.merge(ab, b, T + 100)), canon(ab)); assert.equal(canon(D.merge(ab, ab, T + 100)), canon(ab));
  assert.equal(ab.seen.tt1.pos, 40, 'the later one, though it is further back'); assert.ok(ab.list.tt3.gone); assert.deepEqual(Object.keys(ab.list).sort(), ['tt1', 'tt3', 'tt4']);
  // a removal is forgotten after months
  assert.ok(!D.merge(ab, b, T + 200 * 86400000).list.tt3);
  // no times from before syncing began: watched and further on win over less; a known time wins over a guess
  assert.equal(D.pick(seen(T, 500, { guess: 1 }), seen(T + 9, 20, { guess: 1 })).pos, 500);
  assert.ok(D.pick(seen(T, 0, { guess: 1, done: 1 }), seen(T + 9, 20, { guess: 1 })).done);
  assert.equal(D.pick(seen(T + 9, 500, { guess: 1 }), seen(T, 20)).pos, 20);
});

test('what changed on one side: added, moved on, taken away; not what only fell off a list, or was never there', () => {
  const doc = { a: seen(T, 10), b: seen(T, 20), c: seen(T, 30), other: {  at: T } };
  assert.equal(D.note(doc, { a: seen(0, 10), b: seen(0, 20), c: seen(0, 30) }, ['a', 'b', 'c'], T + 5), doc, 'nothing did');
  const n = D.note(doc, { a: seen(0, 15), n: seen(0, 1) }, ['a', 'b', 'c'], T + 5, { dropped: (id) => id === 'c' });
  assert.equal(n.a.at, T + 5); assert.equal(n.a.pos, 15); assert.equal(n.n.at, T + 5); assert.ok(n.b.gone); assert.equal(n.c, doc.c); assert.equal(n.other, doc.other);
});

test('only what belongs in it is taken from outside', () => {
  const bad = D.clean(JSON.parse(`{"v":1,"list":{"tt1":{"at":5,"t":{"id":"tt1","type":"movie","name":"x","art":"javascript:alert(1)"}},"tt2":{"at":5,"t":{"id":"tt9","type":"movie"}},"__proto__":{"at":5,"gone":1},"tt3":{"t":{}}},
    "seen":{"tt5:1:2":{"at":${T * 9},"pos":-4,"dur":"x","t":{"id":"tt5","type":"series","name":"s"},"xtreamPass":"p"},"../x":{"at":1,"t":{"id":"tt5","type":"series"}}},"favs":{"http://u:p@host":{"at":1}},"prefs":{"home":{"at":1,"v":"no"}},"more":1}`), T);
  assert.deepEqual(Object.keys(bad.list), ['tt1']); assert.equal(bad.list.tt1.t.art, '');
  assert.deepEqual(Object.keys(bad.seen), ['tt5:1:2']); assert.deepEqual([bad.seen['tt5:1:2'].pos, bad.seen['tt5:1:2'].dur, 'xtreamPass' in bad.seen['tt5:1:2']], [0, 0, false]);
  assert.ok(bad.seen['tt5:1:2'].at <= T + 60000, 'a clock far ahead does not win for ever'); assert.deepEqual([bad.favs, bad.prefs, Object.keys(bad).sort()], [{}, {}, ['favs', 'list', 'prefs', 'seen', 'v']]);
  assert.deepEqual(D.clean('x'), D.empty());
  for (const t of ['', 'abc', 'é'.repeat(70), 'x'.repeat(200)]) assert.equal(D.sha256(t), crypto.createHash('sha256').update(t).digest('hex'));
  assert.equal(D.fingerprint('HTTP://Tv.example:80/', 'me', 'k'), D.fingerprint('tv.example', 'me ', 'k')); assert.notEqual(D.fingerprint('tv.example', 'me', 'k'), D.fingerprint('tv.example', 'me', 'k2'));
});

test('a phone and this computer end up with the same, over the home network', async (t) => {
  config.saveConfig({ remotePort: 7966, xtreamUrl: 'http://one.example', xtreamUser: 'me', xtreamPass: 'secret-pass', xtream2Url: 'http://two.example', xtream2User: 'you', xtream2Pass: 'secret-too' });
  const S = 'series:tt7:1:2', meta = { id: 'tt7', type: 'series', name: 'Show', poster: 'https://p.example/7.jpg', videoId: 'tt7:1:2', season: 1, episode: 2, episodeName: 'Two', stream: { ref: 'mine' } };
  config.saveData({ ...config.loadData(), library: [{ id: 'tt1', type: 'movie', name: 'One', poster: '', genres: ['Drama'] }], progress: { [S]: { pos: 300, dur: 2400, at: Date.now() - 5e6, meta } }, watched: { 'movie:tt2': true }, liveFavorites: [11, 1e9 + 22] });
  const port = await remote.start(() => 1); t.after(() => remote.stop());
  const call = async (p, body, token) => { const r = await fetch(`http://127.0.0.1:${port}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json().catch(() => ({}))) }; };
  // off until it's switched on; and on for syncing only, the remote's pages aren't there
  assert.equal((await call('/sync/pair', { pin: remote.info().pin })).status, 404);
  config.saveConfig({ syncEnabled: true });
  assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 404);
  assert.equal((await call('/sync', {})).status, 401);
  assert.equal((await call('/sync/pair', { pin: 'nope' })).status, 403);
  const p = await call('/sync/pair', { pin: remote.info().pin, name: 'My <b>phone</b>' });
  assert.equal(p.status, 200); assert.ok(p.token); assert.equal(remote.info().sync.phones[0].name, 'My bphoneb');
  const hello = await (await fetch(`http://127.0.0.1:${port}/sync/hello`)).json(); assert.equal(hello.id, p.id);
  assert.ok(!fs.readFileSync(path.join(HOME, 'sync.json'), 'utf8').includes(p.token), 'only a hash of the token is kept');

  // the first exchange brings what this computer has: no logins, no addresses, not even the release that was playing
  const none = await call('/sync', { group: 'f'.repeat(32), doc: D.empty() }, p.token); assert.ok(none.again && none.group && !none.doc, 'first the same key for both');
  const one = await call('/sync', { group: none.group }, p.token), text = JSON.stringify(one);
  for (const secret of ['one.example', 'two.example', 'secret', '"me"', 'mine']) assert.ok(!text.includes(secret), secret);
  const fp = [D.fingerprint('http://one.example', 'me', one.group), D.fingerprint('two.example', 'you', one.group)];
  assert.deepEqual([one.doc.list.tt1.t.name, one.doc.seen['tt7:1:2'].pos, one.doc.seen['tt7:1:2'].ep.name, one.doc.seen.tt2.done], ['One', 300, 'Two', 1]);
  assert.deepEqual(Object.keys(one.doc.favs).sort(), [`${fp[0]}:11`, `${fp[1]}:22`].sort());
  const quiet = await call('/sync', { group: one.group, since: one.rev }, p.token); assert.ok(!quiet.doc && quiet.rev === one.rev, 'nothing new: a short answer');

  // the phone watched on, finished something, saved one, removed one, dropped a favorite, and has one on a provider unknown here
  const now = Date.now(), d = one.doc, unknown = 'ab'.repeat(8) + ':5';
  d.seen['tt7:1:2'] = { ...d.seen['tt7:1:2'], pos: 900, at: now }; d.seen.tt9 = { t: film('tt9'), pos: 0, dur: 5000, done: 1, at: now };
  d.list.tt1 = { at: now, gone: 1 }; d.list.tt8 = { t: { ...film('tt8'), art: 'https://p.example/8.jpg' }, at: now }; d.favs[`${fp[1]}:22`] = { at: now, gone: 1 }; d.favs[`${fp[1]}:33`] = { at: now }; d.favs[unknown] = { at: now };
  const two = await call('/sync', { group: one.group, since: one.rev, doc: d }, p.token), data = config.loadData();
  assert.deepEqual([data.progress[S].pos, data.progress[S].meta.stream.ref, data.progress[S].meta.name], [900, 'mine', 'Show'], 'its own notes on the title are kept');
  assert.ok(data.watched['movie:tt9'] && data.progress['movie:tt9'].pos === 5000); assert.deepEqual(data.library.map((m) => m.id), ['tt8']); assert.deepEqual(data.liveFavorites, [11, 1e9 + 33]);
  assert.equal(sync.look(), false, 'what was brought is no change of this computer’s'); assert.ok(!two.doc.favs[unknown].gone, 'a channel it cannot show is not taken away either');

  // changes here: noted with their time, and told
  data.library = []; data.liveFavorites = [11]; delete data.progress[S]; config.saveData(data); config.saveConfig({ homeSections: ['continue'], railOrder: ['live'] });
  const three = await call('/sync', { group: one.group, since: two.rev }, p.token);
  assert.ok(three.doc.list.tt8.gone && three.doc.seen['tt7:1:2'].gone && three.doc.favs[`${fp[1]}:33`].gone && !three.doc.favs[unknown].gone); assert.deepEqual(three.doc.prefs.home.v, ['continue']);
  // another computer's Home, brought by the phone
  await call('/sync', { group: one.group, doc: { ...three.doc, prefs: { home: { at: Date.now() + 5, v: ['movies', 'nosuch'] }, menu: { at: Date.now() + 5, gone: 1 } } } }, p.token);
  assert.deepEqual([config.loadConfig().homeSections, config.loadConfig().railOrder], [['movies'], []]); assert.equal(sync.look(), false);

  // two phones, two keys: everyone ends up with the smaller, and the favorites are still known
  const four = await call('/sync', { group: '0'.repeat(32) }, p.token), fp0 = D.fingerprint('one.example', 'me', '0'.repeat(32));
  assert.equal(four.group, '0'.repeat(32)); assert.ok(four.doc.favs[`${fp0}:11`] && four.doc.favs[unknown] && !four.doc.favs[`${fp[0]}:11`]); assert.equal(sync.look(), false); assert.deepEqual(config.loadData().liveFavorites, [11]);
  // it's all still there after a restart, and a phone can be sent away
  sync._reset(); assert.equal((await call('/sync', { group: four.group, since: four.rev }, p.token)).rev, four.rev);
  sync.forget(remote.info().sync.phones[0].id); assert.equal((await call('/sync', {}, p.token)).status, 401);
  for (let i = 0; i < 6; i++) await call('/sync/pair', { pin: 'nope' }); assert.equal((await call('/sync/pair', { pin: remote.info().pin })).status, 429, 'guessing the code');
});

test('the phone’s own library, there and back: a real exchange, with both sides changing at once', async (t) => {
  const pages = require('../mobile/syncbook'), M = require('../mobile/model');
  sync._reset(); remote._st.tries.clear(); fs.rmSync(path.join(HOME, 'sync.json'), { force: true });
  config.saveConfig({ syncEnabled: true, remotePort: 7967, xtreamUrl: 'one.example:80', xtreamUser: 'me', xtreamPass: 'x', xtream2Url: '', homeSections: ['popular'] });
  const old = Date.now() - 9e6;
  config.saveData({ library: [{ id: 'tt1', type: 'movie', name: 'One', poster: 'https://p.example/1.jpg', genres: [] }], watched: { 'movie:tt2': true }, liveFavorites: [11],
    progress: { 'series:tt7:1:2': { pos: 300, dur: 2400, at: old, meta: { id: 'tt7', type: 'series', name: 'Show', poster: '', videoId: 'tt7:1:2', season: 1, episode: 2, episodeName: 'Two' } },
      'movie:tt2': { pos: 6000, dur: 6000, at: old - 9e6, meta: { id: 'tt2', type: 'movie', name: 'Two', poster: '' } } } });
  const port = await remote.start(() => 1); t.after(() => remote.stop());
  const post = async (p, body, token) => (await fetch(`http://127.0.0.1:${port}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token }, body: JSON.stringify(body) })).json();
  // (on the phone the two providers are the other way round, and it kept no times yet)
  const cfg = { base: 'https://other.example', user: 'z', backup: { base: 'http://one.example', user: 'me' } }, ttl = (id, name) => ({ id, type: 'movie', name, subtitle: '1999', anime: false, logo: '' });
  let data = M.library({ saved: [ttl('tt5', 'Five')], favorites: ['1:12', '0:77'], recent: ['1:12'], history: [{ ...ttl('tt2', 'Two'), key: 'tt2', position: 100, duration: 6000, done: false, release: 'R' }, { ...ttl('tt6', 'Six'), key: 'tt6', position: 0, duration: 0, done: true }] });
  const { token } = await post('/sync/pair', { pin: remote.info().pin, name: 'Phone' }); assert.ok(token);
  let book = pages.empty(), rev, group = (await post('/sync', {}, token)).group;
  const round = async (during = (d) => d) => {
    book = pages.look(book, data, cfg, group);
    const v = await post('/sync', { group, since: rev, doc: book.doc }, token); rev = v.rev; data = during(data);
    if (v.doc) { const r = pages.bring(book, data, v.doc, cfg, group); book = r.book; data = r.data; assert.equal(pages.look(book, data, cfg, group), book, 'what was brought is no change of the phone’s'); return r.fresh; }
  };
  await round();
  assert.deepEqual(data.saved.map((r) => r.id).sort(), ['tt1', 'tt5']); assert.deepEqual(data.favorites.sort(), ['0:77', '1:11', '1:12']);
  assert.deepEqual(data.history.map((r) => [r.key, r.position, r.done]), [['tt7:1:2', 300, false], ['tt2', 0, true], ['tt6', 0, true]].sort((a, b) => ['tt7:1:2', 'tt2', 'tt6'].indexOf(a[0]) - ['tt7:1:2', 'tt2', 'tt6'].indexOf(b[0])), 'watched on the computer wins over half-way with no time');
  assert.deepEqual(data.history[0].episode, { id: 'tt7:1:2', season: 1, episode: 2, name: 'Two' }); assert.deepEqual(data.recent, ['1:12']);
  let d = config.loadData(); assert.deepEqual([d.library.map((m) => m.id).sort(), d.liveFavorites.sort(), d.watched['movie:tt6']], [['tt1', 'tt5'], [11, 12], true]);
  // on with the episode here, a title off the list there, and a favorite tapped while the answer was on its way
  data = { ...data, history: M.progress(data.history, { id: 'tt7', type: 'series', name: 'Show' }, data.history[0].episode, 1200, 2400) };
  d.library = d.library.filter((m) => m.id !== 'tt5'); config.saveData(d);
  assert.ok(await round((x) => ({ ...x, favorites: ['1:99', ...x.favorites] })), 'something the computer has not seen yet');
  assert.deepEqual(data.saved.map((r) => r.id), ['tt1']); assert.ok(data.favorites.includes('1:99')); assert.equal(config.loadData().progress['series:tt7:1:2'].pos, 1200);
  await round(); assert.ok(config.loadData().liveFavorites.includes(99));
  // cleared here: gone there too; a provider's login removed: its favorites stay on the computer
  data = { ...data, history: [] }; await round(); assert.deepEqual([config.loadData().progress, config.loadData().watched], [{}, {}]);
  const without = { ...cfg, backup: {} }; data = { ...data, favorites: ['0:77'] }; book = pages.look(book, data, without, group);
  assert.ok(!Object.values(book.doc.favs).some((x) => x.gone)); book = pages.look(book, data, cfg, group); data = pages.apply(data, book.doc, cfg, group); assert.ok(data.favorites.includes('1:11'), 'and are back with it');
  // the phone keeps 500 titles: what falls off the end wasn't taken away
  let full = { ...data, history: Array.from({ length: 500 }, (_, i) => ({ ...ttl('tt' + (1000 + i), 'F'), key: 'tt' + (1000 + i), position: 5, duration: 100, done: false, at: Date.now() - i * 1000 })) };
  let b2 = pages.look(book, full, cfg, group); full = { ...full, history: M.progress(full.history, ttl('tt3000', 'New'), null, 9, 100) }; b2 = pages.look(b2, full, cfg, group);
  assert.ok(b2.doc.seen.tt1499 && !b2.doc.seen.tt1499.gone && b2.doc.seen.tt3000); full = { ...full, history: full.history.filter((r) => r.key !== 'tt1200') }; b2 = pages.look(b2, full, cfg, group); assert.ok(b2.doc.seen.tt1200.gone && !b2.doc.seen.tt1499.gone);
});
