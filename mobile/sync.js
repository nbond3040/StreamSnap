// Keeping the phone and the desktop app in step over the home network (the computer's side: ../src/lib/sync.js). The phone always asks:
// when the app comes to the front, a moment after something changed, and once a minute while it's open. Several computers can be
// connected: what one has, the phone carries to the next. The tokens are in the phone's secure storage; logins are never sent.
import { useEffect, useRef, useState } from 'react';
import { AppState, Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import * as FS from 'expo-file-system/legacy';
import * as Network from 'expo-network';
import * as pages from './syncbook';
import * as diag from './diag';

const linksKey = 'streamsnap.sync', file = FS.documentDirectory + 'sync.json', PORT = 7879;
const LOCAL = /^(10\.\d{1,3}|192\.168|172\.(1[6-9]|2\d|3[01])|169\.254)\.\d{1,3}\.\d{1,3}$/;

// Outside React: a new look draws every screen anew, and this goes on.
const st = { links: [], group: '', book: pages.empty(), peers: {}, state: {}, busy: false, timer: null, saver: null, latest: null, scanned: 0, watchers: new Set() };
const tell = () => { for (const f of st.watchers) f(); };
const ready = (async () => {
  try { const x = JSON.parse(await SecureStore.getItemAsync(linksKey)); if (x) { st.links = x.links || []; st.group = x.group || ''; } } catch { /* never connected */ }
  if (st.links.length) try { const x = JSON.parse(await FS.readAsStringAsync(file)); if (x.book.doc.v === 1) { st.book = x.book; st.peers = x.peers || {}; } } catch { /* from scratch: everything is put together again */ }
})();
const keepLinks = () => SecureStore.setItemAsync(linksKey, JSON.stringify({ group: st.group, links: st.links }));
function keepBook() {
  clearTimeout(st.saver);
  st.saver = setTimeout(() => { FS.writeAsStringAsync(file, JSON.stringify({ book: st.book, peers: st.peers })).catch(() => {}); }, 1000);
}

async function ask(host, path, body, { token, ms = 5000 } = {}) {
  const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), ms);
  try {
    const r = await fetch(`http://${host}${path}`, { signal: ctrl.signal, ...(body ? { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) } : {}) });
    const v = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(Error(v.error || 'The computer didn’t accept that.'), { status: r.status });
    return v;
  } finally { clearTimeout(timer); }
}
/** The computers with syncing on, on the network this phone is on. found(computer) as each one answers. */
export async function find(found = () => {}, stopped = () => false) {
  const ip = await Network.getIpAddressAsync().catch(() => ''), out = [];
  if (!LOCAL.test(ip)) return out;
  const net = ip.replace(/\d+$/, ''), hosts = Array.from({ length: 254 }, (_, i) => `${net}${i + 1}:${PORT}`).filter(h => h !== `${ip}:${PORT}`);
  await Promise.all(Array.from({ length: 32 }, async () => {
    while (hosts.length && !stopped()) {
      const host = hosts.shift(), v = await ask(host, '/sync/hello', null, { ms: 1500 }).catch(() => null);
      if (v && v.app === 'streamsnap' && v.id && !out.some(c => c.id === v.id)) { const c = { id: v.id, name: String(v.name || 'Computer').slice(0, 40), host }; out.push(c); if (!stopped()) found(c); }
    }
  }));
  return out;
}
/** An address as it's typed, or an error that says what's wrong with it. Only on the home network: this isn't encrypted. */
export function hostOf(text) {
  const m = /^(?:http:\/\/)?([a-z0-9.-]+)(?::(\d{2,5}))?\/?$/i.exec(String(text || '').trim());
  if (!m || !(LOCAL.test(m[1]) || /\.(local|lan|home)$/i.test(m[1]))) throw Error('That isn’t an address on your home network. It looks like 192.168.1.20:7879.');
  return `${m[1]}:${m[2] || PORT}`;
}
export async function connect(host, pin) {
  await ready;
  const model = Platform.constants?.Model || (Platform.OS === 'ios' ? 'iPhone' : 'Phone');
  let v;
  try { v = await ask(host, '/sync/pair', { pin: String(pin).replace(/\D/g, ''), name: model }, { ms: 8000 }); }
  catch (e) { throw e.status ? e : Error('The computer didn’t answer. Is StreamSnap open there, with syncing on, and is the phone on the same Wi-Fi?'); }
  st.links = [...st.links.filter(l => l.id !== v.id), { id: v.id, name: String(v.name || 'Computer').slice(0, 40), token: v.token, host }];
  delete st.peers[v.id]; st.gone = '';
  await keepLinks(); diag.log('sync.connected', { computers: st.links.length });
  tell(); return run();
}
export async function disconnect(id) {
  const l = st.links.find(x => x.id === id); if (!l) return;
  ask(l.host, '/sync/bye', {}, { token: l.token }).catch(() => {});
  st.links = st.links.filter(x => x.id !== id); delete st.peers[id]; delete st.state[id];
  await keepLinks(); keepBook(); tell();
}

async function exchange(l, again) {
  // On somebody else's network another device can have the computer's address: only the computer itself is told anything.
  if (!again) {
    const who = await ask(l.host, '/sync/hello').catch(e => { if (e.status !== 404) e.status = 0; throw e; });   // (404: syncing is off there)
    if (who.id !== l.id) throw Error('Another computer answered.');
  }
  const { cfg, data } = st.latest;
  st.book = pages.look(st.book, data, cfg, st.group);
  const sent = st.book.n, peer = st.peers[l.id] || {};
  const v = await ask(l.host, '/sync', { ...(st.group ? { group: st.group } : {}), ...(peer.rev ? { since: peer.rev } : {}), ...(peer.n === sent ? {} : { doc: st.book.doc }) }, { token: l.token, ms: 15000 });
  if (/^[0-9a-f]{32}$/.test(v.group || '') && v.group !== st.group) { st.book = pages.regroup(st.book, st.latest.cfg, st.group, v.group); st.group = v.group; keepLinks().catch(() => {}); }
  if (v.again) { if (again) throw Error('No common key.'); return exchange(l, true); }
  if (!v.doc) { st.peers[l.id] = { rev: v.rev, n: sent }; return; }
  // Put in as a change of the library as it is by then: a favorite tapped in this very moment isn't lost. (Worked out from the same book
  // each time, so it doesn't matter when React runs it, or how often.)
  const book = st.book, at = Date.now(), group = st.group;
  await new Promise((done, fail) => {
    setTimeout(() => fail(Error('The screens were drawn anew just now.')), 5000);
    st.latest.edit(d => {
      const r = pages.bring(book, d, v.doc, st.latest.cfg, group, at);
      st.book = r.book; st.peers[l.id] = { rev: v.rev, n: r.fresh ? -1 : r.book.n };
      done(); return r.data;
    });
  });
}
/** One round with every computer. */
export async function run() {
  await ready;
  if (st.busy || !st.links.length || !st.latest) return;
  st.busy = true; clearTimeout(st.timer); st.timer = null; tell();
  try {
    for (const l of [...st.links]) {
      try {
        try { await exchange(l); }
        catch (e) {
          if (e.status === 401 || Date.now() - st.scanned < 600000) throw e;
          // its address may have changed: looked for on the network, now and then
          st.scanned = Date.now(); let now = null; await find(c => { if (c.id === l.id) now = c; }, () => !!now);
          if (!now || now.host === l.host) throw e;
          l.host = now.host; keepLinks().catch(() => {}); await exchange(l);
        }
        if (st.state[l.id]?.error) diag.log('sync.back', {});
        st.state[l.id] = { at: Date.now() };
      } catch (e) {
        if (e.status === 401) { st.links = st.links.filter(x => x.id !== l.id); st.gone = l.name; keepLinks().catch(() => {}); diag.log('sync.forgotten', {}); }
        else { if (!st.state[l.id]?.error) diag.log('sync.fail', { status: e.status || null, error: e.name === 'AbortError' ? 'no answer in time' : String(e.message).slice(0, 80) }); st.state[l.id] = { ...st.state[l.id], error: e.status ? e.message : 'away' }; }
      }
    }
    keepBook();
  } finally { st.busy = false; tell(); }
}
function soon(ms) { if (!st.timer && st.links.length) st.timer = setTimeout(() => { st.timer = null; if (AppState.currentState === 'active') run(); }, ms); }

/** For the app's shell: keeps syncing as long as the app is open. */
export function useSync({ cfg, data, edit, watching }) {
  st.latest = { cfg, data, edit };
  const first = useRef(true);
  useEffect(() => { ready.then(() => { if (st.links.length) run(); }); }, []);
  // noted when it happens (that's its time), told a little later: in the middle of a film not every few seconds
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    if (!st.links.length) return;
    const book = pages.look(st.book, data, cfg, st.group);
    if (book === st.book) return;
    const news = book.n !== st.book.n; st.book = book; keepBook();
    if (news) soon(watching ? 20000 : 3000);
  }, [data, cfg]);
  useEffect(() => { if (!watching) soon(1500); }, [watching]);
  useEffect(() => {
    const sub = AppState.addEventListener('change', v => { if (v === 'active') run(); });
    const timer = setInterval(() => { if (AppState.currentState === 'active' && !watching) run(); }, 60000);
    return () => { sub?.remove?.(); clearInterval(timer); };
  }, [watching]);
}
/** For Settings: the connected computers, and how it's going. */
export function useComputers() {
  const [, draw] = useState(0);
  useEffect(() => { const f = () => draw(n => n + 1); st.watchers.add(f); ready.then(f); return () => { st.watchers.delete(f); }; }, []);
  return { busy: st.busy, forgotten: st.gone, computers: st.links.map(l => ({ id: l.id, name: l.name, host: l.host, ...st.state[l.id] })) };
}
