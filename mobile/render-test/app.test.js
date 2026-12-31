'use strict';
const { MOBILE } = require('./setup');
const test = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const TR = require('react-test-renderer');
const store = require('expo-secure-store');
const act = TR.act;
const words = r => r.root.findAll(n => n.type === 'Text').map(n => [].concat(n.props.children).join('')).join(' | ');
const has = (r, re, yes = true) => { const w = words(r); assert.equal(re.test(w), yes, (yes ? 'missing ' : 'unexpected ') + re + ' in: ' + w.slice(0, 900)); };
const byLabel = (r, label) => r.root.findAll(n => typeof n.type === 'string' && n.props.accessibilityLabel === label);
const press = (r, label) => { const [n] = byLabel(r, label); assert.ok(n, 'no button ' + label + ' in ' + words(r).slice(0, 300)); act(() => { n.props.onPress(); }); };
const flush = async (n = 8) => { for (let i = 0; i < n; i++) await act(async () => { await new Promise(r => setImmediate(r)); }); };
const tabPress = (r, name) => { const n = r.root.findAll(x => x.type === 'Pressable' && words({ root: x }).includes(name))[0]; act(() => { n.props.onPress(); }); };

const meta = (id, name, extra = {}) => ({ id, name, poster: 'https://img.example/' + id + '.jpg', background: 'https://img.example/bg-' + id + '.jpg', releaseInfo: '2024', description: 'About ' + name, ...extra });
function fakeFetch(url) {
  url = String(url);
  if (url.includes('/stream/movie/tt7')) return Response.json({ streams: [
    { name: '[RD+] 1080p', title: 'Found.Film.1080p.WEB.h264.aac.mkv', url: 'https://media.example/1080' },
    { name: '[RD+] 720p', title: 'Found.Film.720p.WEB.h264.aac.mkv', url: 'https://media.example/720' }] });
  if (url.includes('/catalog/') && url.includes('search=Jane')) return Response.json({ metas: [meta('tt8', 'Jane Film'), meta('tt9', 'Unrelated Jane')] });
  if (url.includes('cinemeta') && url.includes('/catalog/movie/')) return Response.json({ metas: url.includes('search=') ? [meta('tt7', 'Found Film')] : [meta('tt1', 'Big Movie'), meta('tt2', 'Other Movie')] });
  if (url.includes('cinemeta') && url.includes('/catalog/series/')) return Response.json({ metas: [meta('tt3', 'Big Show')] });
  if (url.includes('kitsu') && url.includes('/catalog/')) return Response.json({ metas: [meta('kitsu:2', 'Anime One Season 2', { animeType: 'TV', imdb_id: 'tt50' }), meta('kitsu:1', 'Anime One', { animeType: 'TV', imdb_id: 'tt50' })] });
  if (url.includes('kitsu') && url.includes('/meta/series/tt50')) return Response.json({ meta: meta('tt50', 'Anime One', { videos: [1, 2].flatMap(season => [1, 2].map(episode => ({ season, episode, kitsu_id: String(season), kitsuEpisode: episode, name: `Part ${season}.${episode}`, released: '2024-01-01' }))) }) });
  if (/kitsu.*\/meta\/anime\/kitsu:[12]\.json/.test(url)) return Response.json({ meta: meta(url.match(/kitsu:\d/)[0], 'Anime One', { type: 'series', animeType: 'TV', imdb_id: 'tt50', videos: [] }) });
  if (url.includes('/meta/movie/tt8')) return Response.json({ meta: meta('tt8', 'Jane Film', { cast: ['Jane Doe'] }) });
  if (url.includes('/meta/movie/tt9')) return Response.json({ meta: meta('tt9', 'Unrelated Jane', { cast: ['Someone Else'] }) });
  if (url.includes('/meta/movie/')) return Response.json({ meta: meta('tt7', 'Found Film', { cast: ['Jane Doe', 'John Roe'], director: ['Ann Director'] }) });
  if (url.includes('/meta/')) return Response.json({ meta: meta('tt3', 'Big Show', { videos: [{ id: 'tt3:1:1', season: 1, episode: 1, title: 'Pilot', released: '2024-01-01' }] }) });
  return new Response('{}', { status: 404 });
}

test('app: Home rows, global search and opening a title', async t => {
  t.mock.method(global, 'fetch', async url => fakeFetch(url));
  await store.setItemAsync('streamsnap.config', JSON.stringify({ realDebridKey: 'x' }));
  const App = require(MOBILE + '/App.js').default;
  let r;
  await act(async () => { r = TR.create(React.createElement(App)); });
  await flush();
  has(r, /Popular movies/);
  has(r, /Big Movie/);
  has(r, /Big Show/);
  has(r, /Anime One/);
  has(r, /Popular now/);
  press(r, 'Search');
  const [input] = r.root.findAll(n => n.type === 'TextInput' && /Movies, series, anime/.test(n.props.placeholder));
  act(() => input.props.onChangeText('found'));
  act(() => input.props.onSubmitEditing());
  await flush();
  has(r, /Found Film/);
  has(r, /Movies/);
  press(r, 'Found Film');
  await flush();
  has(r, /My list/);
  has(r, /Cast/);
  has(r, /Ann Director/);
  assert.ok(r.root.findAll(n => n.type === 'Image' && n.props.source?.uri === 'https://img.example/bg-tt7.jpg').length, 'backdrop');
  press(r, 'More from Jane Doe');
  for (let i = 0; i < 10 && !/Jane Film/.test(words(r)); i++) await flush();
  has(r, /Jane Film/);
  has(r, /Unrelated Jane/, false);
  has(r, /best-known work/);
  act(() => r.unmount());
});

test('app: Live TV hides groups, shows channel numbers and now/next', async t => {
  const now = Math.floor(Date.now() / 1000);
  t.mock.method(global, 'fetch', async url => {
    const u = new URL(String(url));
    const action = u.searchParams.get('action');
    if (action === 'get_live_categories') return Response.json([{ category_id: 1, category_name: 'News' }, { category_id: 2, category_name: 'Shopping' }]);
    if (action === 'get_live_streams') return Response.json([
      { stream_id: 11, num: 101, name: 'World News', category_id: '1' },
      { stream_id: 12, num: 102, name: 'Buy Stuff', category_id: '2' }]);
    if (action === 'get_short_epg') return Response.json({ epg_listings: [
      { title: Buffer.from('Morning Show').toString('base64'), start_timestamp: now - 600, stop_timestamp: now + 600 },
      { title: Buffer.from('Late Show').toString('base64'), start_timestamp: now + 600, stop_timestamp: now + 1800 }] });
    return fakeFetch(url);
  });
  await store.setItemAsync('streamsnap.config', JSON.stringify({ base: 'tv.example', user: 'u', pass: 'p' }));
  const App = require(MOBILE + '/App.js').default;
  let r;
  await act(async () => { r = TR.create(React.createElement(App)); });
  await flush();
  has(r, /Your channels right now/);
  tabPress(r, 'Live TV');
  await flush();
  tabPress(r, 'All channels');
  await flush();
  has(r, /World News/);
  has(r, /Buy Stuff/);
  has(r, /101/);
  // Now/next arrives for visible rows.
  const list = r.root.findAll(n => n.props.onViewableItemsChanged && n.props.data)[0];
  act(() => list.props.onViewableItemsChanged({ viewableItems: list.props.data.map(item => ({ item })) }));
  await act(async () => { await new Promise(res => setTimeout(res, 800)); });
  await flush();
  has(r, /Morning Show/);
  has(r, /Late Show/);
  tabPress(r, 'All TV channels');
  await flush();
  press(r, 'Hide Shopping');
  press(r, 'Close');
  await flush(2);
  has(r, /Buy Stuff/, false);
  has(r, /World News/);
  act(() => r.unmount());
});

test('app: appearance changes re-theme the app and keep you where you were; other settings save on change', async t => {
  t.mock.method(global, 'fetch', async url => fakeFetch(url));
  await store.setItemAsync('streamsnap.config', JSON.stringify({ realDebridKey: 'x' }));
  const App = require(MOBILE + '/App.js').default;
  const ui = require(MOBILE + '/ui.js');
  let r;
  await act(async () => { r = TR.create(React.createElement(App)); });
  await flush();
  press(r, 'Settings');
  await flush(2);
  tabPress(r, 'Appearance');
  await flush(2);
  has(r, /Mode/);
  const darkBg = ui.C.bg;
  press(r, 'Mode: Light');
  await flush(3);
  assert.notEqual(ui.C.bg, darkBg);
  assert.equal(ui.C.light, true);
  assert.equal(ui.s.root.backgroundColor, ui.C.bg);
  has(r, /Appearance/, true);
  // Player controls stay dark.
  assert.equal(ui.CD.light, false);
  press(r, 'Ocean');
  await flush(3);
  tabPress(r, 'This phone');
  await flush(2);
  press(r, 'Turn movies and shows to landscape');
  await flush(3);
  assert.equal(JSON.parse(await store.getItemAsync('streamsnap.config')).rotate, false, 'saved without pressing Save');
  // Two quick changes: both are kept.
  tabPress(r, 'Movies & shows');
  await flush(2);
  const [multi] = byLabel(r, 'Include multi-audio releases'), [auto] = byLabel(r, 'Play the next episode by itself');
  act(() => { multi.props.onPress(); auto.props.onPress(); });
  await flush(4);
  const stored = JSON.parse(await store.getItemAsync('streamsnap.config'));
  assert.deepEqual([stored.rotate, stored.multi, stored.autoplay], [false, false, false]);
  act(() => r.unmount());
  ui.applyTheme({}, 'dark');
});

test('app: Play goes straight to the best source; resume picks the same release; the list is one tap away', async t => {
  t.mock.method(global, 'fetch', async url => fakeFetch(url));
  await store.setItemAsync('streamsnap.config', JSON.stringify({ realDebridKey: 'x' }));
  const storage = require('@react-native-async-storage/async-storage');
  await storage.setItem('streamsnap.library', JSON.stringify({ history: [] }));
  const video = require('expo-video');
  const App = require(MOBILE + '/App.js').default;
  let r;
  await act(async () => { r = TR.create(React.createElement(App)); });
  await flush();
  press(r, 'Search');
  const [input] = r.root.findAll(n => n.type === 'TextInput' && /Movies, series, anime/.test(n.props.placeholder));
  act(() => input.props.onChangeText('found'));
  act(() => input.props.onSubmitEditing());
  await flush();
  press(r, 'Found Film');
  await flush();
  press(r, 'Play');
  for (let i = 0; i < 10 && !r.root.findAll(n => n.type === 'VideoView').length; i++) await flush();
  assert.ok(r.root.findAll(n => n.type === 'VideoView').length, 'player opened without a list');
  assert.equal(video._players.at(-1).source.uri, 'https://media.example/1080');
  has(r, /Choose a source/, false);
  // Watch the 720p release for a while, then come back.
  press(r, 'Change source');
  press(r, words(r).match(/720p[^|]*/)[0].trim());
  await flush();
  const p = video._players.at(-1);
  assert.equal(p.source.uri, 'https://media.example/720');
  act(() => { p.status = 'readyToPlay'; p.duration = 6000; p.currentTime = 300; p.emit('statusChange', { status: 'readyToPlay' }); });
  await act(async () => { await new Promise(res => setTimeout(res, 1100)); });
  await act(async () => { await new Promise(res => setTimeout(res, 1100)); });
  press(r, 'Back');
  await flush();
  press(r, 'Resume at 5:00');
  for (let i = 0; i < 10 && !r.root.findAll(n => n.type === 'VideoView').length; i++) await flush();
  assert.equal(video._players.at(-1).source.uri, 'https://media.example/720', 'same release as before');
  press(r, 'Back');
  await flush();
  press(r, 'Choose a source');
  await flush();
  has(r, /Choose a source/);
  act(() => r.unmount());
});

test('app: an anime is one title: found once, its seasons on one page, and the next season follows the last episode of one', async t => {
  t.mock.method(global, 'fetch', async url => fakeFetch(url));
  await store.setItemAsync('streamsnap.config', JSON.stringify({ realDebridKey: 'x' }));
  const Storage = require('@react-native-async-storage/async-storage').default;
  // season 1 watched to its end with an older version, which kept each season as a title of its own
  await Storage.setItem('streamsnap.library', JSON.stringify({ saved: [{ id: 'kitsu:2', type: 'series', anime: true, name: 'Anime One Season 2', logo: '' }], history: [{ id: 'kitsu:1', key: 'kitsu:1:2', type: 'series', anime: true, name: 'Anime One', logo: '', done: true, position: 0, duration: 1400, at: Date.now(), episode: { id: 'kitsu:1:2', season: 1, episode: 2, name: 'Part 1.2' } }], recent: [], downloads: [], favorites: [] }));
  const App = require(MOBILE + '/App.js').default;
  let r;
  await act(async () => { r = TR.create(React.createElement(App)); });
  for (let i = 0; i < 12 && !/Next up: season 2, episode 1/.test(words(r)); i++) await flush();
  has(r, /Next up: season 2, episode 1/);
  has(r, /Anime One Season 2/, false);
  press(r, 'Anime One');
  for (let i = 0; i < 12 && !/Season 2/.test(words(r)); i++) await flush();
  has(r, /Season 1/); has(r, /Season 2/); has(r, /Play S2 E1/); has(r, /In my list/); has(r, /Part 2\.1/);
  act(() => r.unmount());
  await Storage.removeItem('streamsnap.library');
});
