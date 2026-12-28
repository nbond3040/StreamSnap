'use strict';
// Phone remote. A second, small web server on the home network (off unless switched on in Settings) serves a remote-control page for
// a phone: what's playing with its controls, and browsing to start something on the PC. Pairing: by default any phone on the home network that opens it
// is let in (Settings > Phone remote > Require a pairing code turns that off); otherwise scan the QR code Settings shows
// (or type the 6-digit code); the phone then holds a long random token as a cookie, and the server keeps only its hash.
//
// What the phone can do is deliberately narrow:
//   - read: a fixed list of the app's read-only requests (catalog, a title's details, library, live channels, NBA), proxied
//   - act:  a fixed set of commands (play this, pause, seek, volume, channel up/down...), handed to the app window, which does them
// It never sees settings, keys or passwords, and only answers devices on the local network.
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('./config');
const diag = require('./diag');
const sync = require('./sync');

const PUBLIC = path.join(__dirname, '..', '..', 'public');
const READ_OK = /^\/api\/(catalog|meta|library|live\/browse|live\/epg|live\/events|nba\/today|nba\/teams|nba\/game|new-episodes)(\?|$)/;
const PAIR_MS = 15 * 60 * 1000;

const st = { server: null, port: 0, mainPort: () => 0, pin: '', pairKey: '', pairAt: 0, app: new Set(), latest: null, tries: new Map() };

// ---- paired phones: a small file of their token hashes, names and when they were last seen ----
const file = () => path.join(config.dir, 'remote-devices.json');
const hash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
function devices() { try { return JSON.parse(fs.readFileSync(file(), 'utf8')); } catch { return []; } }
function saveDevices(list) { try { fs.mkdirSync(config.dir, { recursive: true, mode: 0o700 }); fs.writeFileSync(file(), JSON.stringify(list), { mode: 0o600 }); } catch { /* read-only home */ } }
function deviceFor(req) {
  const m = /(?:^|;\s*)ssr=([A-Za-z0-9_-]{20,})/.exec(req.headers.cookie || '');
  if (!m) return null;
  const h = hash(m[1]);
  return devices().find((d) => d.hash === h) || null;
}
function deviceName(ua) {
  ua = String(ua || '');
  const os2 = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? ((/;\s*([^;)]+?)\s+Build\//.exec(ua) || [])[1] || 'Android phone') : /Mac/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows PC' : 'Phone';
  const br = /CriOS|Chrome/.test(ua) ? 'Chrome' : /FxiOS|Firefox/.test(ua) ? 'Firefox' : /Safari/.test(ua) ? 'Safari' : '';
  return [os2, br].filter(Boolean).join(' · ').slice(0, 60);
}

// ---- pairing codes: a QR link (long key) and a 6-digit code, both good for 15 minutes or one phone ----
function freshCodes(force = false) {
  if (!force && st.pairKey && Date.now() - st.pairAt < PAIR_MS) return;
  st.pairKey = crypto.randomBytes(18).toString('base64url');
  st.pin = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
  st.pairAt = Date.now();
}
function pair(req, res) {
  const token = crypto.randomBytes(32).toString('base64url');
  const list = devices();
  list.push({ id: crypto.randomBytes(6).toString('hex'), name: deviceName(req.headers['user-agent']), hash: hash(token), added: Date.now(), seen: Date.now() });
  saveDevices(list.slice(-20));
  freshCodes(true);   // a code pairs one phone
  diag.log('remote.paired', { name: deviceName(req.headers['user-agent']) });
  res.setHeader('set-cookie', `ssr=${token}; Path=/; Max-Age=${400 * 86400}; HttpOnly; SameSite=Strict`);
}

/** Pairing without a code (Settings > Phone remote > Require a pairing code, off by default). */
const openPairing = () => config.loadConfig().remotePairing !== 'code';

// ---- the local network only ----
function isLocal(ip) {
  ip = String(ip || '').replace(/^::ffff:/, '');
  return ip === '127.0.0.1' || ip === '::1' || /^10\./.test(ip) || /^192\.168\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip) || /^169\.254\./.test(ip) || /^f[cd]/i.test(ip) || /^fe80:/i.test(ip);
}
/** This computer's addresses a phone on the same network can reach, best first (wired / Wi-Fi private ranges). */
function addresses() {
  if (process.env.STREAMSNAP_REMOTE_ADDR) return String(process.env.STREAMSNAP_REMOTE_ADDR).split(',').filter(Boolean);   // tests: a machine with no LAN
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal || !isLocal(a.address) || /^169\.254\./.test(a.address)) continue;
      if (/^(docker|br-|virbr|veth|tun|tap|wg|zt|tailscale|vmnet|vboxnet)/i.test(name)) continue;   // containers and VPNs: not where the phone is
      out.push({ name, address: a.address, rank: /^192\.168\./.test(a.address) ? 0 : /^10\./.test(a.address) ? 1 : 2 });
    }
  }
  return out.sort((a, b) => a.rank - b.rank).map((a) => a.address);
}

// ---- the app window: commands go to it over an event stream; it reports what's playing ----
function attachApp(req, res) {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
  res.write(': hello\n\n');
  st.app.add(res);
  const ping = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(ping); st.app.delete(res); });
}
function setState(s) { st.latest = { ...s, at: Date.now() }; }
function send(cmd) {
  const msg = `data: ${JSON.stringify(cmd)}\n\n`;
  for (const res of st.app) res.write(msg);
  return st.app.size;
}

const COMMANDS = {
  play: (b) => b.item && /^(tt\d+|kitsu:\d+)$/.test(b.item.id) && /^(movie|series)$/.test(b.item.type) && (!b.item.videoId || /^[\w:.-]{1,40}$/.test(b.item.videoId)),
  channel: (b) => b.ch && Number.isInteger(Number(b.ch.id)),
  game: (b) => /^\d{1,12}$/.test(String(b.id)) && Number.isFinite(Number(b.start)),
  event: (b) => Array.isArray(b.feeds) && b.feeds.length > 0 && b.feeds.length <= 40 && b.feeds.every((x) => Number.isInteger(x) && x > 0),
  ctl: (b) => ['toggle', 'skip', 'seek', 'volume', 'mute', 'fullscreen', 'stop', 'live', 'channel', 'captions', 'subdelay', 'next', 'skipintro'].includes(b.action) && (b.value === undefined || Number.isFinite(Number(b.value))),
};
function cleanCommand(b) {
  if (!b || typeof b !== 'object' || !COMMANDS[b.type] || !COMMANDS[b.type](b)) return null;
  const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] !== undefined).map((k) => [k, typeof o[k] === 'string' ? o[k].slice(0, 300) : o[k]]));
  if (b.type === 'play') return { type: 'play', item: pick(b.item, ['id', 'type', 'name', 'poster', 'videoId']) };
  if (b.type === 'channel') return { type: 'channel', ch: { id: Number(b.ch.id), ...pick(b.ch, ['num', 'name', 'logo']) } };
  if (b.type === 'game') return { type: 'game', id: String(b.id), start: Number(b.start) };
  if (b.type === 'event') return { type: 'event', title: String(b.title || '').slice(0, 120), feeds: b.feeds.slice() };
  return { type: 'ctl', action: b.action, ...(b.value !== undefined ? { value: Number(b.value) } : {}) };
}

// ---- the phone's server ----
const STATIC = { '/remote.js': 'remote/remote.js', '/remote.css': 'remote/remote.css', '/manifest.json': 'remote/manifest.json', '/icon.svg': 'icon.svg', '/icon-192.png': 'icons/256.png', '/icon-512.png': 'icons/512.png' };
const TYPES = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.html': 'text/html; charset=utf-8' };
const json = (res, code, o) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(o)); };
function readBody(req, max = 1e5) { return new Promise((resolve) => { let b = ''; req.setEncoding('utf8'); req.on('data', (d) => { b += d; if (b.length > max) req.destroy(); }); req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } }); }); }

/** Codes can be tried 5 times in 10 minutes from one address, and 20 times from all of them together. */
function mayTry(req) {
  const ip = req.socket.remoteAddress, now = Date.now(), late = (list) => (list || []).filter((x) => now - x < 10 * 60000);
  const t = late(st.tries.get(ip)), all = late([...st.tries.values()].flat());
  if (t.length >= 5 || all.length >= 20) return false;
  st.tries.set(ip, [...t, now]);
  return true;
}

/** Sync with the phone app (lib/sync.js). Its own pairing, always with the code: what's in it is worth more than a pause button. */
async function handleSync(req, res, u) {
  if (!config.loadConfig().syncEnabled) return json(res, 404, { error: 'Syncing is off on this computer.' });
  if (u.pathname === '/sync/hello' && req.method === 'GET') return json(res, 200, { app: 'streamsnap', id: sync.id(), name: sync.info().name });
  if (req.method !== 'POST' || !/^application\/json/.test(req.headers['content-type'] || '')) { res.writeHead(404); return res.end(); }
  if (u.pathname === '/sync/pair') {
    if (!mayTry(req)) return json(res, 429, { error: 'Too many tries. Wait ten minutes and try again.' });
    freshCodes();
    const b = await readBody(req);
    if (String(b.pin || '') !== st.pin) return json(res, 403, { error: 'That code isn’t right. It’s in Settings, Phone, on the computer.' });
    const got = sync.pair(b.name); freshCodes(true); st.tries.delete(req.socket.remoteAddress);
    return json(res, 200, got);
  }
  const phone = sync.phoneFor(req);
  if (!phone) return json(res, 401, { error: 'This phone isn’t paired with the computer any more.' });
  if (u.pathname === '/sync/bye') { sync.forget(phone.id); return json(res, 200, { ok: true }); }
  if (u.pathname !== '/sync') { res.writeHead(404); return res.end(); }
  return json(res, 200, sync.exchange(await readBody(req, 5e6), phone));
}

async function handle(req, res) {
  if (!isLocal(req.socket.remoteAddress)) { res.writeHead(403); return res.end(); }
  const u = new URL(req.url, 'http://x');
  if (u.pathname.startsWith('/sync')) return handleSync(req, res, u);
  if (!config.loadConfig().remoteEnabled) { res.writeHead(404); return res.end(); }   // (running for syncing only)
  const dev = deviceFor(req);
  const page = (name) => { res.writeHead(200, { 'content-type': TYPES['.html'], 'cache-control': 'no-store', 'x-frame-options': 'DENY' }); fs.createReadStream(path.join(PUBLIC, 'remote', name)).pipe(res); };

  if (STATIC[u.pathname]) { const f = path.join(PUBLIC, STATIC[u.pathname]); if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); } res.writeHead(200, { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' }); return fs.createReadStream(f).pipe(res); }

  // pairing: the QR link, or the 6-digit code (5 tries per 10 minutes per address)
  if (u.pathname === '/pair' && req.method === 'GET') {
    freshCodes();
    const k = u.searchParams.get('k') || '';
    if (k && st.pairKey && k.length === st.pairKey.length && crypto.timingSafeEqual(Buffer.from(k), Buffer.from(st.pairKey))) { pair(req, res); res.writeHead(302, { location: '/' }); return res.end(); }
    res.writeHead(302, { location: '/?expired=1' }); return res.end();
  }
  if (u.pathname === '/pin' && req.method === 'POST') {
    if (!mayTry(req)) return json(res, 429, { error: 'Too many tries. Wait a few minutes, or scan the QR code instead.' });
    freshCodes();
    const { pin } = await readBody(req);
    if (String(pin || '') === st.pin) { pair(req, res); return json(res, 200, { ok: true }); }
    return json(res, 403, { error: 'That code isn’t right. Check Settings → Phone on the PC.' });
  }
  // No code needed (Settings > Phone remote, the default): a phone on the home network that opens the remote is let in at once
  if (u.pathname === '/' || u.pathname === '/index.html') {
    if (!dev && openPairing()) { pair(req, res); return page('index.html'); }
    return page(dev ? 'index.html' : 'pair.html');
  }

  if (!dev) return json(res, 401, { error: 'This phone isn’t paired. Scan the QR code in Settings → Phone on the PC.' });
  if (Date.now() - (dev.seen || 0) > 60000) { const list = devices(); const d = list.find((x) => x.id === dev.id); if (d) { d.seen = Date.now(); saveDevices(list); } }

  if (u.pathname === '/r/state') return json(res, 200, { app: st.app.size > 0, ...(st.latest && Date.now() - st.latest.at < 15000 ? st.latest : { kind: 'idle' }) });
  if (u.pathname === '/r/cmd' && req.method === 'POST') {
    const cmd = cleanCommand(await readBody(req));
    if (!cmd) return json(res, 400, { error: 'Unknown command' });
    const n = send(cmd);
    diag.log('remote.cmd', { type: cmd.type, action: cmd.action, delivered: n });
    return json(res, n ? 200 : 503, n ? { ok: true } : { error: 'StreamSnap’s window isn’t open on the PC.' });
  }
  if (u.pathname.startsWith('/r/api/') && req.method === 'GET') {
    const target = u.pathname.slice(2) + u.search;
    if (!READ_OK.test(target)) return json(res, 403, { error: 'Not available from the remote' });
    const port = st.mainPort();
    const up = http.get({ host: '127.0.0.1', port, path: target, headers: { host: `127.0.0.1:${port}` } }, (r) => {
      res.writeHead(r.statusCode, { 'content-type': r.headers['content-type'] || 'application/json', 'cache-control': 'no-store' });
      r.pipe(res);
    });
    up.on('error', () => json(res, 502, { error: 'StreamSnap didn’t answer' }));
    return;
  }
  res.writeHead(404); res.end();
}

/** Start the phone's server (if it isn't running): on the configured port, or the next free one. */
function start(mainPort) {
  st.mainPort = typeof mainPort === 'function' ? mainPort : () => mainPort;
  if (st.server) return Promise.resolve(st.port);
  freshCodes(true);
  const want = Number(config.loadConfig().remotePort) || 7879;
  return new Promise((resolve, reject) => {
    const tryPort = (p, left) => {
      const srv = http.createServer((req, res) => handle(req, res).catch(() => { try { res.writeHead(500); res.end(); } catch { /* gone */ } }));
      srv.once('error', (e) => (left > 0 && e.code === 'EADDRINUSE' ? tryPort(p + 1, left - 1) : reject(e)));
      srv.listen(p, '0.0.0.0', () => { st.server = srv; st.port = p; diag.log('remote.start', { port: p }); resolve(p); });
    };
    tryPort(want, 10);
  });
}
function stop() { if (st.server) { st.server.close(); st.server.closeAllConnections && st.server.closeAllConnections(); st.server = null; st.port = 0; diag.log('remote.stop', {}); } }

/** For Settings: whether it's on, where the phone should go, the pairing codes and the paired phones. */
function info() {
  if (st.server) freshCodes();
  const urls = st.server ? addresses().map((a) => `http://${a}:${st.port}`) : [], cfg = config.loadConfig();
  return { enabled: !!st.server && cfg.remoteEnabled, sync: { enabled: !!st.server && cfg.syncEnabled, address: urls[0] ? urls[0].slice(7) : '', ...sync.info() }, port: st.port, urls, open: openPairing(), pairUrl: urls[0] ? (openPairing() ? urls[0] : `${urls[0]}/pair?k=${st.pairKey}`) : '', pin: st.server ? st.pin : '',
    expiresAt: st.pairAt + PAIR_MS, appConnected: st.app.size > 0,
    devices: devices().map((d) => ({ id: d.id, name: d.name, added: d.added, seen: d.seen })) };
}
function forget(id) { saveDevices(devices().filter((d) => d.id !== id)); }

module.exports = { start, stop, info, forget, attachApp, setState, send, cleanCommand, isLocal, addresses, _st: st };
