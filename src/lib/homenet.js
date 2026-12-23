'use strict';
/* Whose fault is it? When nothing comes in from a provider, either it has stopped, or this computer's own internet has: out of reach of the
   Wi-Fi, a router starting again, the line down. From a channel's side the two look the same, and Live TV used to move to the other
   provider, note the first one down as unreliable, pass its channels over, and give up, all for ten seconds without Wi-Fi. (Dec 23: both
   providers out of reach within the same second, and three more times both silent at once.)

   check() finds out, only when something is wrong: can this computer reach anything at all? It opens a connection to three big public name
   servers at once (Cloudflare, Google, Quad9: by number, so it needs no name service itself) and closes it again; nothing is sent, and one
   that answers is enough. If none does, the router is tried. While the internet is gone it looks again every second, and `back()` tells
   whoever waits.

   It has to be sure before it says "it's you": where those servers can't be reached even when all is well (a strict network, a VPN), it
   says nothing at all; and as soon as anything arrives from a provider, the internet is there, whatever the rest says. */
const net = require('net');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');
const diag = require('./diag');
const netwatch = require('./netwatch');

const places = () => (process.env.STREAMSNAP_NET_PROBES || '1.1.1.1:443,8.8.8.8:443,9.9.9.9:443').split(',').map((x) => { const i = x.lastIndexOf(':'); return { host: x.slice(0, i), port: Number(x.slice(i + 1)) }; });
const TRY_MS = 2000, AGAIN_MS = 1000, FRESH_MS = 500, RECENT_MS = 20000, SIGNAL_MS = 15000, WEAK = 45;

let down = null;             // { since, where } while this computer has no internet
let upSince = 0;             // when it last came back
let heard = 0;               // when something last arrived from a provider
let proven = false;          // the public servers have answered on this network: from then on their silence means something
let last = null, running = null, timer = null, routerAnswered = false, unsure = 0;
const waiting = new Set();

/** Does anything answer at host:port? true; null when it says no (something is there: a router with that door closed); false: nothing. */
function knock(host, port, ms = TRY_MS) {
  return new Promise((resolve) => {
    const s = net.connect({ host, port }); let over = false;
    const done = (v) => { if (over) return; over = true; clearTimeout(t); s.destroy(); resolve(v); };
    const t = setTimeout(() => done(false), ms);
    s.once('connect', () => done(true)); s.once('error', (e) => done(e.code === 'ECONNREFUSED' && !/^127\./.test(host) ? null : false));   // (this computer refusing itself says nothing: the tests' stand-ins)
  });
}
const first = (list, good) => new Promise((resolve) => { let left = list.length; if (!left) resolve(false); for (const p of list) p.then((v) => { if (good(v)) resolve(true); else if (!--left) resolve(false); }); });

/** The router's address: null when it can't be told. */
async function router() {
  try {
    if (process.platform === 'linux') {
      const rows = fs.readFileSync('/proc/net/route', 'utf8').trim().split('\n').slice(1).map((l) => l.split(/\s+/)).filter((r) => r[1] === '00000000' && r[2] !== '00000000').sort((a, b) => a[6] - b[6]);
      return rows.length ? { host: rows[0][2].match(/../g).reverse().map((h) => parseInt(h, 16)).join('.'), dev: rows[0][0] } : null;
    }
    if (process.platform === 'win32') {   // (the numbers are the same in every language)
      return windowsRoute(await run('route', ['print', '-4', '0.0.0.0']), os.networkInterfaces());
    }
  } catch { /* no way to tell */ }
  return null;
}
/** The way out from `route print`: { host: the router, dev: the name of the connection it's reached by }. */
function windowsRoute(text, ifaces) {
  const rows = [...text.matchAll(/^\s*0\.0\.0\.0\s+0\.0\.0\.0\s+(\d+\.\d+\.\d+\.\d+)\s+(\S+)\s+(\d+)/gm)].sort((a, b) => a[3] - b[3]); if (!rows.length) return null;
  return { host: rows[0][1], dev: (Object.entries(ifaces).find(([, l]) => (l || []).some((x) => x.address === rows[0][2])) || [null])[0] };
}
/** The signal (%) of one connection from `netsh wlan show interfaces`; null when that one isn't Wi-Fi (a cable, with the Wi-Fi on as well). */
function windowsSignal(text, dev) {
  let mine = false;
  for (const l of text.split(/\r?\n/)) { const v = l.slice(l.indexOf(':') + 1).trim(), m = /^(\d{1,3})\s*%$/.exec(v); if (dev && v === dev) mine = true; else if (mine && m) return Math.min(100, Number(m[1])); }
  return null;
}
const run = (cmd, args) => new Promise((ok) => { try { execFile(cmd, args, { timeout: 3000, windowsHide: true, env: { ...process.env, LC_ALL: 'C' } }, (e, out) => ok(String(out || ''))); } catch { ok(''); } });

/** How well the Wi-Fi comes in, 0 to 100, on a computer that is on Wi-Fi; else null. Windows counts in the same percent. */
let signalAt = 0, signalIs = null;
const percent = (dbm) => Math.max(0, Math.min(100, Math.round(2 * (dbm + 100))));
async function signal() {
  if (Date.now() - signalAt < SIGNAL_MS) return signalIs;
  signalAt = Date.now(); let v = null;
  try {
    if (process.platform === 'linux') {
      const dev = ((await router()) || {}).dev;
      if (dev && /^[\w.-]+$/.test(dev) && fs.existsSync(`/sys/class/net/${dev}/phy80211`)) {
        const row = fs.existsSync('/proc/net/wireless') ? fs.readFileSync('/proc/net/wireless', 'utf8').split('\n').find((l) => l.trim().startsWith(`${dev}:`)) : null;
        let dbm = row ? parseFloat(row.trim().split(/\s+/)[3]) : NaN;
        if (!(dbm < 0)) dbm = parseFloat((/signal:\s*(-\d+)/.exec(await run('iw', ['dev', dev, 'link'])) || [])[1]);
        if (dbm < 0) v = percent(dbm);
        else { const m = /^\*:(\d+)/m.exec(await run('nmcli', ['-t', '-f', 'IN-USE,SIGNAL', 'device', 'wifi', 'list', '--rescan', 'no'])); if (m) v = Number(m[1]); }
      }
    } else if (process.platform === 'win32') v = windowsSignal(await run('netsh', ['wlan', 'show', 'interfaces']), ((await router()) || {}).dev);
  } catch { /* not known */ }
  return (signalIs = v);
}

async function look() {
  const t0 = Date.now();
  let online = true; try { online = !!netwatch.addresses(); } catch { /* as if it were */ }
  if (!online) return { up: false, where: 'link' };
  const up = await first(places().map((p) => knock(p.host, p.port)), (v) => v !== false);
  if (up) proven = true;
  if (up || heard > t0) return { up: true, ms: Date.now() - t0 };
  if (!proven) return { up: null };
  const r = await router(), there = r ? await first([53, 80, 443].map((port) => knock(r.host, port, 1000)), (v) => v !== false) : false;
  if (heard > t0) return { up: true, ms: Date.now() - t0 };
  if (there) routerAnswered = true;
  // ("the router" only where it's known to answer when all is well: many keep quiet)
  return { up: false, where: !there && routerAnswered ? 'router' : 'internet' };
}

function cameBack() {
  if (!down) return;
  const was = down; down = null; unsure = 0; upSince = Date.now(); clearTimeout(timer); timer = null; last = null;
  diag.log('net.home.back', { secs: Math.round((upSince - was.since) / 100) / 10, where: was.where });
  for (const ok of [...waiting]) ok();
}
function again() { clearTimeout(timer); timer = setTimeout(async () => { await check(true).catch(() => {}); if (down) again(); }, AGAIN_MS); if (timer.unref) timer.unref(); }

/** Is it this computer's own internet? { down, where: 'link' (it's on no network) | 'router' (its router doesn't answer) | 'internet' (the
 *  router does, or can't be asked, and nothing beyond it), signal: the Wi-Fi's, when it's on Wi-Fi } */
async function check(now = false) {
  if (!running && (now || !last || Date.now() - last.at > FRESH_MS)) {
    running = (async () => {
      const [r, s] = await Promise.all([look(), signal()]); last = { ...r, at: Date.now(), signal: s };
      // (on another network by now, where the public servers may never answer: three looks, then the providers are asked themselves)
      if (r.up !== false) { if (r.up || !down || ++unsure > 3) cameBack(); return; }
      unsure = 0;
      if (!down) { down = { since: Date.now(), where: r.where }; diag.log('net.home', { where: r.where, ...(s != null ? { signal: s } : {}) }); again(); }
      else down.where = r.where;
    })().finally(() => { running = null; });
  }
  if (running) await running;
  return { down: !!down, where: down ? down.where : '', signal: signalIs };
}
/** Something arrived from a provider: the internet is there. (The first time, whether the public servers can be reached is found out, so
 *  that their silence can be told from never having been in reach.) */
function alive() { heard = Date.now(); if (down) cameBack(); else if (!proven && !running && !last) check().catch(() => {}); }
/** Resolves when the internet is back (true), or after `ms`, or when `signal` stops it (false). */
function back(ms = Infinity, stop = null) {
  if (!down) return Promise.resolve(true);
  return new Promise((resolve) => {
    const done = (v) => { waiting.delete(ok); clearTimeout(t); if (stop) stop.removeEventListener('abort', no); resolve(v); };
    const ok = () => done(true), no = () => done(false), t = Number.isFinite(ms) ? setTimeout(no, ms) : null;
    waiting.add(ok); if (stop) { if (stop.aborted) return no(); stop.addEventListener('abort', no, { once: true }); }
  });
}
/** For a download that gets nothing through: how long it had to wait for this computer's own internet (0: that isn't it). It asks the
 *  provider itself again every ten seconds all the same: an answer from there settles it. */
async function wait(stop) {
  const t0 = Date.now();
  if (!(await check()).down) return 0;
  await back(10000, stop);
  return Math.max(1, Date.now() - t0);
}
// (another network: what was known of the last one says nothing about it)
let unwatch = null, users = 0;
/** While something plays: hear at once when the computer goes off its network, or onto another. Returns what ends it. */
function watch() {
  if (!users++) unwatch = netwatch.onChange((e) => { last = null; signalAt = 0; if (e.why === 'changed') { proven = routerAnswered = false; } if (e.why === 'gone' || down) check(true).catch(() => {}); });
  let over = false;
  return () => { if (over) return; over = true; if (!--users) { unwatch(); unwatch = null; clearTimeout(timer); timer = null; if (down) cameBack(); } };
}

const SAY = { link: 'This computer is offline.', router: 'Your router isn’t answering.', internet: 'Your internet is down.' };
module.exports = { check, wait, back, alive, watch, signal,
  /** The internet is gone right now, as far as anyone can tell. */ get down() { return !!down; }, get where() { return down ? down.where : ''; },
  /** When it came back (0: it hasn't been away), and whether that was just now: what stopped then is nobody else's doing. */ get upSince() { return upSince; }, recent() { return !!down || Date.now() - upSince < RECENT_MS; },
  /** The Wi-Fi comes in too weakly to rely on (as last measured). */ get weak() { return signalIs != null && signalIs <= WEAK; }, get lastSignal() { return signalIs; },
  say: (where) => SAY[where] || SAY.internet, percent, _router: router, _windows: { route: windowsRoute, signal: windowsSignal },
  _reset() { clearTimeout(timer); timer = null; down = last = running = null; upSince = heard = signalAt = 0; signalIs = null; proven = routerAnswered = false; waiting.clear(); } };
