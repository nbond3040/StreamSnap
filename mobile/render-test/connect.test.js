'use strict';
// The phone app's own screens against the desktop app's real sync server: found on the network, paired with the code, both libraries the
// same. And the app updating itself. Only the network's address and the native modules are stand-ins.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
process.env.STREAMSNAP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-connect-')); process.env.STREAMSNAP_REMOTE_ADDR = '127.0.0.1';
const { MOBILE } = require('./setup');
const test = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const TR = require('react-test-renderer');
const store = require('expo-secure-store'), Storage = require('@react-native-async-storage/async-storage'), files = require('expo-file-system/legacy'), launcher = require('expo-intent-launcher');
const { Alert } = require('react-native');
const act = TR.act, real = global.fetch;
const words = r => r.root.findAll(n => n.type === 'Text').map(n => [].concat(n.props.children).join('')).join(' | ');
const has = (r, re, yes = true) => { const w = words(r); assert.equal(re.test(w), yes, (yes ? 'missing ' : 'unexpected ') + re + ' in: ' + w.slice(0, 1500)); };
const press = (r, label) => { const n = r.root.findAll(x => typeof x.type === 'string' && x.props.onPress && (x.props.accessibilityLabel === label || words({ root: x }) === label))[0]; assert.ok(n, 'no button ' + label + ' in ' + words(r).slice(0, 1200)); act(() => { n.props.onPress(); }); };
const type = (r, label, text) => act(() => { r.root.findAll(n => n.type === 'TextInput' && n.props.accessibilityLabel === label)[0].props.onChangeText(text); });
const until = async (r, re, ms = 6000) => { for (const t = Date.now(); Date.now() - t < ms;) { await act(async () => { await new Promise(ok => setTimeout(ok, 20)); }); if (re.test(words(r))) return; } has(r, re); };

const film = (id, name) => ({ id, type: 'movie', name, subtitle: '', anime: false, logo: '' });
let port = 0, latest = null, stranger = null;
async function network(url, o) {
  url = String(url);
  if (stranger && url.startsWith('http://192.168.1.20:7879/')) { stranger.asked.push([url.slice(24), (o.headers || {}).authorization, o.body]); return stranger.answer(); }
  if (url.startsWith('http://192.168.1.20:7879/')) return real(url.replace('192.168.1.20:7879', `127.0.0.1:${port}`), o);
  if (/^http:\/\/192\.168\./.test(url)) throw new TypeError('Network request failed');
  if (url.includes('api.github.com')) return latest ? Response.json(latest) : new Response('{}', { status: 404 });
  return Response.json({ metas: [], streams: [] });
}

test('sync: found on the network, paired with the code, and both have the same; stopping leaves it as it is', async t => {
  const config = require('../../src/lib/config'), remote = require('../../src/lib/remote'), sync = require('../../src/lib/sync');
  config.saveConfig({ syncEnabled: true, remotePort: 7971 });
  config.saveData({ ...config.loadData(), library: [{ id: 'tt21', type: 'movie', name: 'From the computer', poster: '', genres: [] }] });
  port = await remote.start(() => 1); sync.start(); t.after(() => remote.stop());
  t.mock.method(global, 'fetch', network);
  await store.setItemAsync('streamsnap.config', JSON.stringify({ realDebridKey: 'x' }));
  await Storage.setItem('streamsnap.library', JSON.stringify({ saved: [film('tt22', 'From the phone')], history: [{ ...film('tt23', 'Half seen'), key: 'tt23', position: 700, duration: 6000, done: false, at: Date.now() - 1000 }] }));
  const { default: App } = require(MOBILE + '/App.js');
  let r; await act(async () => { r = TR.create(React.createElement(App)); }); t.after(() => act(() => r.unmount()));
  await until(r, /Settings|Library/);
  press(r, 'Settings'); press(r, 'This phone'); has(r, /Sync with a computer/); has(r, /logins are never sent/);
  press(r, 'Connect a computer'); await until(r, new RegExp(remote.info().sync.name.replace(/\W/g, '.') + ' \\| 192\\.168\\.1\\.20:7879'));
  type(r, 'Code', '000 00' + (remote.info().pin === '000000' ? '1' : '0')); press(r, 'Connect'); await until(r, /That code isn’t right/);
  type(r, 'Address', '93.184.216.34'); press(r, 'Connect'); await until(r, /isn’t an address on your home network/);
  type(r, 'Address', '192.168.1.20'); type(r, 'Code', remote.info().pin.replace(/(...)/, '$1 ')); press(r, 'Connect');
  await until(r, /In step, just now/); has(r, /Connect a computer/, false);
  assert.deepEqual(config.loadData().library.map(m => m.name).sort(), ['From the computer', 'From the phone']); assert.equal(config.loadData().progress['movie:tt23'].pos, 700);
  assert.ok(!JSON.stringify(await Storage.getItem('streamsnap.library')).includes(JSON.parse(await store.getItemAsync('streamsnap.sync')).links[0].token), 'the token is only in the secure storage');
  // the computer watched on, and dropped a title
  const d = config.loadData(); d.progress['movie:tt23'].pos = 1500; d.progress['movie:tt23'].at = Date.now(); d.library = d.library.filter(m => m.id !== 'tt22'); config.saveData(d);
  press(r, 'Sync now'); await until(r, /In step, just now/);
  for (let i = 0; i < 50 && !/"position":1500/.test(await Storage.getItem('streamsnap.library')); i++) await act(async () => { await new Promise(ok => setTimeout(ok, 20)); });
  const kept = JSON.parse(await Storage.getItem('streamsnap.library')); assert.deepEqual([kept.history[0].position, kept.saved.map(x => x.name)], [1500, ['From the computer']]);
  // on somebody else's network, whatever has the computer's address there is told nothing, and the computer isn't forgotten
  for (const answer of [() => Response.json({ app: 'streamsnap', id: 'another' }), () => new Response('{}', { status: 401 })]) {
    stranger = { asked: [], answer }; press(r, 'Sync now'); await until(r, /Not reachable right now/, 15000);
    assert.ok(stranger.asked.length); assert.ok(stranger.asked.every(a => a[0] === '/sync/hello' && !a[1] && !a[2]), JSON.stringify(stranger.asked));
    stranger = null; press(r, 'Sync now'); await until(r, /In step, just now/);
  }
  // sent away on the computer: said here
  sync.forget(remote.info().sync.phones[0].id); press(r, 'Sync now'); await until(r, /no longer knows this phone/); has(r, /Connect a computer/);
});

test('updates: a newer version is told once on Home, fetched when asked, and handed to Android’s installer', async t => {
  t.mock.method(global, 'fetch', network);
  const { release, newer } = require(MOBILE + '/release.js');
  const asset = { name: 'StreamSnap-Android-9.1.0.apk', size: 62e6, browser_download_url: 'https://github.com/nbond3040/StreamSnap-Downloads/releases/download/v9.1.0/StreamSnap-Android-9.1.0.apk' };
  assert.ok(newer('0.10.0', '0.9.9') && !newer('0.7.0', '0.7.0') && !newer('0.6.9', '0.7.0'));
  assert.equal(release({ assets: [asset] }, '9.1.0'), null); assert.equal(release({ assets: [{ ...asset, browser_download_url: 'https://elsewhere.example/a.apk' }] }, '1.0.0'), null); assert.equal(release({ message: 'Not Found' }, '1.0.0'), null);
  const App = require(MOBILE + '/App.js').default, updates = require(MOBILE + '/updates.js');
  let r; await act(async () => { r = TR.create(React.createElement(App)); }); t.after(() => act(() => r.unmount())); await until(r, /Library/);
  press(r, 'Settings'); press(r, 'This phone'); press(r, 'Look for updates'); await until(r, /The newest version, as of just now/);
  latest = { tag_name: 'v9.1.0', body: '## New\n- **Rewind** live TV\n- Computer: Electron\n- Phone: syncs\n\nmore', assets: [{ name: 'x.zip' }, asset] };
  press(r, 'Look for updates'); await until(r, /StreamSnap 9\.1\.0 is out/); has(r, /Rewind live TV/); has(r, /Syncs/); has(r, /Electron/, false); has(r, /Update \(62 MB\)/);
  // the first try breaks off half-way, the second arrives
  const disk = {}; let short = true;
  files.getInfoAsync = async f => (disk[f] ? { exists: true, size: disk[f] } : { exists: false }); files.deleteAsync = async f => { delete disk[f]; }; files.getContentUriAsync = async f => 'content://' + f.split('/').pop();
  files.createDownloadResumable = (url, f, o, tick) => ({ downloadAsync: async () => { assert.equal(url, asset.browser_download_url); tick({ totalBytesWritten: 31e6 }); await new Promise(ok => setTimeout(ok, 60)); disk[f] = short ? 31e6 : 62e6; return { status: 200 }; }, cancelAsync: async () => {} });
  press(r, 'Update (62 MB)'); await until(r, /Stop the download \(50%\)/); await until(r, /broke off/); assert.deepEqual(disk, {});
  short = false; press(r, 'Update (62 MB)'); await until(r, /Stop the download/); await until(r, /Update \(62 MB\)/);
  const [, action, how] = launcher._calls.find(c => c[0] === 'startActivityAsync'); assert.equal(action, 'android.intent.action.VIEW'); assert.deepEqual(how, { data: 'content://StreamSnap-9.1.0.apk', type: 'application/vnd.android.package-archive', flags: 1 });
  // the installer came back without installing: the same file once more, and after that a new one
  const given = () => launcher._calls.filter(c => c[0] === 'startActivityAsync').length, had = given();
  press(r, 'Update (62 MB)'); for (let i = 0; i < 100 && given() === had; i++) await act(async () => { await new Promise(ok => setTimeout(ok, 10)); }); assert.equal(given(), had + 1); has(r, /Stop the download/, false);
  press(r, 'Update (62 MB)'); await until(r, /Stop the download/); await until(r, /Update \(62 MB\)/);
  press(r, 'Home'); await until(r, /StreamSnap 9\.1\.0 is out/); press(r, 'See the update'); await until(r, /Rewind live TV/); press(r, 'Home'); press(r, 'Not now'); has(r, /9\.1\.0 is out/, false);
  assert.equal(JSON.parse(await Storage.getItem('streamsnap.update')).hidden, '9.1.0'); assert.ok(updates.VERSION);
});
