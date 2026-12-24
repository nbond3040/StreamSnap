'use strict';
/* Bad streams, played by the real app before anyone gets it. (Electron 45 went out after every test and a healthy channel had passed. Its
   decoder gives up for good at the first damaged picture, where the one before only smeared: that takes a broken stream and the real
   window to find out.)

   Three windows (at once where there are four processor cores), each with made-up providers and broadcasts:
     made badly   pictures lost on the way; a channel made in a way the window can't start on; radio sound; a recording with a hole in it
     at home      this computer's internet away for ten seconds: nothing of that is to be seen
     provider     the provider playing goes away, and the other one carries another broadcast: that only stands in once the picture runs
                  out, and the right one comes back by itself

     node packaging/stream-check.js <out folder> <StreamSnap.exe, or electron and its arguments…>        (one to three minutes)

   Needs ffmpeg on PATH and Node 22. Every release has to pass it, on Linux and Windows (.github/workflows). */
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const appwindow = require('./appwindow');
const { sleep } = appwindow;

const [out, exe0, ...exeArgs] = process.argv.slice(2), exe = path.resolve(exe0);
const ROOT = path.join(__dirname, '..'), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'streamsnap-streams-'));
const running = new Set();
const start = (cmd, args, env = {}, log) => {
  const p = spawn(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', log || 'ignore', log || 'ignore'] });
  running.add(p); p.on('exit', () => running.delete(p)); return p;
};
const ffmpeg = (args) => new Promise((ok, no) => execFile('ffmpeg', ['-v', 'error', '-y', ...args], { maxBuffer: 1e7 }, (e, so, se) => (e ? no(new Error(`ffmpeg: ${se || e.message}`)) : ok())));
const need = (ok, what) => { if (!ok) throw new Error(what); console.log(`ok   ${what}`); };

// ---- broadcasts: a test picture and irregular sound (so that two can be told apart by ear, as StreamSnap does) ----
const SEG = 6;
let seed = 1; const random = () => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
function sound(file, secs) {
  const RATE = 16000, n = secs * RATE, b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(RATE, 24); b.writeUInt32LE(RATE * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n;) {
    const len = Math.floor(RATE * (0.05 + random() * 0.4)), f = random() < 0.4 ? 0 : 150 + random() * 1650, a = 0.05 + random() * 0.55;
    for (let k = 0; k < len && i < n; k++, i++) b.writeInt16LE(Math.round(32000 * a * (f ? Math.sin((2 * Math.PI * f * k) / RATE) : random() * 0.8 - 0.4) * Math.min(1, k / 200, (len - k) / 200)), 44 + i * 2);
  }
  fs.writeFileSync(file, b);
}
async function broadcast(name, secs, { x264 = 'open-gop=0', picture = 'testsrc2', refs = 3, bf = 2, rate = 48000 } = {}) {
  const d = path.join(tmp, name); fs.mkdirSync(d); sound(path.join(d, 'a.wav'), secs);
  await ffmpeg(['-f', 'lavfi', '-i', `${picture}=s=640x360:r=30:d=${secs}`, '-i', path.join(d, 'a.wav'), '-t', String(secs), '-c:v', 'libx264', '-preset', 'veryfast', '-refs', String(refs), '-bf', String(bf), '-g', '30', '-b:v', '2500k', '-minrate', '2500k', '-maxrate', '2500k', '-bufsize', '2500k',
    '-x264-params', `scenecut=0:b-adapt=0:nal-hrd=cbr:repeat-headers=1:${x264}`, '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ar', String(rate), '-ac', rate < 48000 ? '1' : '2', '-f', 'segment', '-segment_format', 'mpegts', '-segment_time', String(SEG), path.join(d, '%d.ts')]);
}
/** Lost on the way: three times one to three packets of picture. */
function damage(file) {
  const b = fs.readFileSync(file), packets = [], video = [];
  for (let i = 0; i + 188 <= b.length; i += 188) { const p = b.subarray(i, i + 188); if ((((p[1] & 31) << 8) | p[2]) === 256 && !(p[1] & 64)) video.push(packets.length); packets.push(p); }
  const gone = new Set();
  for (let k = 0; k < 3; k++) { const at = Math.floor(video.length / 4 + random() * (video.length * 0.75 - 8)), n = 1 + Math.floor(random() * 3); for (let i = 0; i < n; i++) gone.add(video[at + i]); }
  fs.writeFileSync(file, Buffer.concat(packets.filter((_, i) => !gone.has(i))));
}

// ---- a provider: channels { id: [name, broadcast, pieces listed] }, each starting when it's first asked for; state: up | down | mute ----
function provider(channels) {
  const socks = new Set(), began = new Map(); let state = 'up';
  const srv = http.createServer((q, r) => {
    if (state === 'down') return q.socket.destroy();
    if (state === 'mute') return;
    const u = new URL(q.url, 'http://x'), json = (o) => { r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify(o)); };
    if (u.pathname === '/player_api.php') {
      const a = u.searchParams.get('action');
      if (a === 'get_live_categories') return json([{ category_id: '1', category_name: 'US| SPORTS NETWORK' }]);
      if (a === 'get_live_streams') return json(Object.entries(channels).map(([id, [name]], i) => ({ num: i + 1, name, stream_id: Number(id), stream_icon: '', category_id: '1' })));
      return json(a ? [] : { user_info: { auth: 1, status: 'Active', active_cons: '0', max_connections: '1' }, server_info: {} });
    }
    let m = /\/live\/u\/p\/(\d+)\.m3u8$/.exec(u.pathname);
    if (m && channels[m[1]]) {
      const [, name, listed = 6] = channels[m[1]]; if (!began.has(name)) began.set(name, Date.now() - listed * SEG * 1000);
      const n = Math.floor((Date.now() - began.get(name)) / 1000 / SEG), from = Math.max(0, n - listed);
      return r.end(`#EXTM3U\n#EXT-X-TARGETDURATION:${SEG}\n#EXT-X-MEDIA-SEQUENCE:${from}\n${Array.from({ length: n - from }, (_, i) => `#EXTINF:${SEG}.0,\n/seg/${name}/${from + i}.ts\n`).join('')}`);
    }
    m = /^\/seg\/(\w+)\/(\d+)\.ts$/.exec(u.pathname);
    if (!m) { r.writeHead(404); return r.end(); }
    fs.createReadStream(path.join(tmp, m[1], `${m[2]}.ts`)).on('error', () => { r.writeHead(404); r.end(); }).pipe(r);
  });
  srv.on('connection', (s) => { socks.add(s); s.on('close', () => socks.delete(s)); s.on('error', () => {}); });
  return new Promise((ok) => srv.listen(0, '127.0.0.1', () => ok({ url: `http://127.0.0.1:${srv.address().port}`, set(to) { state = to; if (to === 'mute') for (const s of socks) s.pause(); if (to === 'down') for (const s of socks) s.destroy(); } })));
}
/** What stands for the rest of the internet (lib/homenet.js asks it whether this computer is online). */
async function internet() {
  let srv = null, port = 0;
  const up = () => new Promise((ok) => { srv = net.createServer((s) => { s.on('error', () => {}); s.destroy(); }); srv.listen(port, '127.0.0.1', () => { port = srv.address().port; ok(); }); });
  await up();
  return { probes: `127.0.0.1:${port}`, up, down() { srv.close(); } };
}

// ---- a window ----
let windows = 0;
async function app(name, a, b, { cfg = {}, env = {} } = {}) {
  const n = windows++, home = path.join(tmp, `home${n}`), port = 8960 + n, cdp = 9360 + n; fs.mkdirSync(home);
  const world = await internet();
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ ...(a ? { xtreamUrl: a.url, xtreamUser: 'u', xtreamPass: 'p', xtreamName: 'Alpha' } : {}), ...(b ? { xtream2Url: b.url, xtream2User: 'u', xtream2Pass: 'p', xtream2Name: 'Beta' } : {}), ...cfg }));
  const w = await appwindow.open({ start, exe, args: exeArgs, port, cdp, profile: path.join(tmp, `ud${n}`), out, name: `${name}: `, log: fs.openSync(path.join(out, `${name.replace(/\W+/g, '-')}.log`), 'w'),
    env: { STREAMSNAP_HOME: home, STREAMSNAP_ENCODER: 'cpu', STREAMSNAP_NET_PROBES: world.probes, ...env } });
  await w.until('the app is up', 'document.querySelector("#top nav a") ? 1 : 0', 40);
  /** Tune to a channel, and write down four times a second what there is to see. */
  const tune = async (channel) => {
    await w.run('document.querySelector("#livePlayer").hidden || document.querySelector("#lpBack").click(); location.hash = "#/live"; 1'); await sleep(400);
    await w.until('the guide', 'document.querySelectorAll(".ch").length > 0', 20);
    await w.run(`(() => { const v = document.querySelector('#liveVideo'), q = (x) => document.querySelector(x), t0 = Date.now(); clearInterval(window.__t); window.__w = [];
      window.__t = setInterval(() => { const n = v.buffered.length; window.__w.push({ t: (Date.now() - t0) / 1000, at: v.currentTime, dead: !!v.error, hand: n ? v.buffered.end(n - 1) - v.currentTime : 0, from: (/Alpha|Beta/.exec(q('#lpSrc').innerText) || [''])[0], src: q('#lpSrc').innerText.replace(/\\s+/g, ' '), says: q('#lpStatus').hidden ? '' : q('#lpStatus').innerText.replace(/\\s+/g, ' ') }); }, 250);
      const all = [...document.querySelectorAll('.ch')], c = all.find((x) => (x.title + ' ' + x.textContent).toUpperCase().includes(${JSON.stringify(channel)})); if (!c) throw new Error('not in the guide, which has: ' + all.map((x) => x.textContent.trim().slice(0, 30)).join(' | ')); c.click(); return 1; })()`);
  };
  /** What was seen since the tune (or since `from` s into it): when the picture began, how long it stood still after that. */
  const seen = async (from = 0) => {
    const all = await w.run('window.__w'), first = all.findIndex((x, i) => i && x.at > all[i - 1].at + 0.05 && x.at > 0.2), l = all.slice(Math.max(1, first)).filter((x) => x.t >= from);
    let still = 0; for (let i = 1; i < l.length; i++) if (Math.abs(l[i].at - l[i - 1].at) < 0.02) still += l[i].t - l[i - 1].t;
    return { began: first < 0 ? Infinity : all[first].t, still: Math.round(still * 10) / 10, dead: l.filter((x) => x.dead).length / 4, last: all[all.length - 1], list: l, now: all[all.length - 1].t };
  };
  const events = async (...types) => { await w.run('Promise.resolve(Diag.flush && Diag.flush()).then(() => 1)'); await sleep(600); return (await w.run("fetch('/api/diagnostics/report?days=1').then((r) => r.json()).then((r) => r.events)")).filter((e) => types.includes(e.type)); };
  return { ...w, world, tune, seen, events };
}

// ---- what is looked at ----
/** As some relays send it: a picture that is whole in itself where a piece begins, and every second one that a player can't always start from,
 *  marked as if it could. (Going back, and back to live, killed the player there: Dec 24.) */
async function relayed(name, secs) {
  const d = path.join(tmp, name); fs.mkdirSync(d); sound(path.join(d, 'a.wav'), secs);
  await ffmpeg(['-f', 'lavfi', '-i', `testsrc2=s=640x360:r=30:d=${secs}`, '-i', path.join(d, 'a.wav'), '-t', String(secs), '-c:v', 'libx264', '-preset', 'veryfast', '-refs', '4', '-bf', '3', '-g', '30', '-force_key_frames', `expr:gte(t,n_forced*${SEG})`, '-forced-idr', '1', '-b:v', '2500k',
    '-x264-params', 'scenecut=0:b-adapt=0:open-gop=1:b-pyramid=2', '-pix_fmt', 'yuv420p', '-c:a', 'aac', path.join(d, 'a.mkv')]);
  await ffmpeg(['-i', path.join(d, 'a.mkv'), '-c', 'copy', '-f', 'segment', '-segment_format', 'mpegts', '-segment_time', String(SEG), path.join(d, '%d.ts')]);
}
async function madeBadly() {
  const mock = await new Promise((ok) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => ok(port)); }); });
  start(process.execPath, ['test/devmock.js', String(mock)], { MOCK_VIDEO_DIR: path.join(tmp, 'film') }); const at = `http://127.0.0.1:${mock}`;
  const w = await app('made badly', await provider({ 101: ['US| ESPN HD', 'lossy'], 102: ['US| CNN HD', 'odd'], 103: ['US| FOX NEWS HD', 'radio'], 104: ['US| TNT HD', 'relay', 10] }), null, { cfg: { realDebridKey: 'x' }, env: { STREAMSNAP_CINEMETA_URL: at, STREAMSNAP_TORRENTIO_URL: at, STREAMSNAP_SUBS_URL: at } });
  // (the first one is picked while the app is still starting, when it isn't known yet what is installed: on a slow computer that pick was lost)
  await w.run('(async () => { while (!window.APPREADY) await new Promise((ok) => setTimeout(ok, 50)); await APPREADY; const was = APPINFO; APPINFO = { players: {}, languages: {} }; APPREADY = new Promise((ok) => setTimeout(() => { APPINFO = was; ok(); }, 1500)); return 1; })()');
  for (const [channel, what, secs, still] of [['ESPN', 'pictures lost on the way', 13, 1.5], ['CNN', 'made so that the window can’t start on it', 11, 2.5], ['FOX NEWS', 'radio sound, 16 kHz', 7, 1]]) {
    await w.tune(channel); await sleep(secs * 1000); const s = await w.seen(); await w.shot(`stream-${channel.replace(/\W+/g, '').toLowerCase()}`);
    need(s.began < 6 && s.still <= still && !s.last.dead && !s.last.says, `made badly: ${what}: plays after ${s.began.toFixed(1)} s, stood still for ${s.still} s (at most ${still})${s.last.says ? `, says “${s.last.says}”` : ''}`);
  }
  // back, back again and to live, where only some of the pictures marked as places to start from are
  await w.tune('TNT'); await sleep(8000); const go = async (id, n = 1) => { await w.run(`for (let i = 0; i < ${n}; i++) document.querySelector("${id}").click(); 1`); await sleep(2500); };
  for (let i = 0; i < 2; i++) { await go('#lpBack15'); await go('#lpBack15', 2); await go('#lpLive'); }
  const s = await w.seen(), broke = (await w.events('live.player.dead', 'live.convert')).filter((e) => /104$/.test(e.key));   // (another channel in here is converted, and should be)
  need(!broke.length && !s.last.dead && !s.last.says && s.last.hand > 1, `made badly: back and to live, twice, where a start is not always one: goes on, as it is sent${broke.length ? ` (${broke.map((e) => e.type).join(', ')})` : ''}`);
  await w.run('document.querySelector("#lpBack").click(); location.hash = "#/detail/movie/tt0000001"; 1');
  await w.until('a recording with a hole in it', '(() => { const b = [...document.querySelectorAll("button")].find((x) => /Play 1080p/.test(x.innerText)); if (b) b.click(); return !!b; })()', 20);
  await w.until('it plays past the hole', '(() => { const v = document.querySelector("#video"); return v.currentTime > 9 && !v.paused && !v.error; })()', 35);
  need(!w.errors.length, `made badly: no script errors${w.errors.length ? `: ${w.errors[0]}` : ''}`);
}

async function atHome() {
  const a = await provider({ 101: ['US| ESPN HD', 'game', 10] }), b = await provider({ 201: ['US: ESPN FHD', 'game', 10] }), w = await app('at home', a, b, { cfg: { liveDelay: 'stable' } });
  await w.tune('ESPN'); await sleep(13000);
  const before = await w.seen();
  need(before.began < 5 && before.last.hand > 35, `at home: plays after ${before.began.toFixed(1)} s, with ${Math.round(before.last.hand)} s in hand (at least 35)`);
  w.world.down(); a.set('mute'); b.set('mute');   // (as when the Wi-Fi goes: nothing is refused, nothing answers)
  await w.until('the internet goes: it says so', '/internet is down/.test(document.querySelector("#lpSrc").innerText)', 12); await w.shot('stream-home');
  await sleep(4000); await w.world.up(); a.set('up'); b.set('up');
  await w.until('it’s back', '!/internet is down/.test(document.querySelector("#lpSrc").innerText)', 12); await sleep(9000);
  const s = await w.seen(), moved = await w.events('live.switch', 'live.failover'), blamed = await w.events('live.source.silent');
  need(s.still < 0.8 && !s.last.says, `at home: nothing of it to be seen (stood still for ${s.still} s)`);
  need(!moved.length && !blamed.length, 'at home: no move to the other provider, and none blamed');
  need(s.last.hand > 30, `at home: ${Math.round(s.last.hand)} s in hand again (at least 30)`);
}

async function away() {
  const a = await provider({ 101: ['US| ESPN HD', 'match', 4] }), b = await provider({ 201: ['US: ESPN FHD', 'station', 4] }), w = await app('provider', a, b, { cfg: { liveDelay: 'low' } });
  await w.tune('ESPN'); await sleep(12000);
  const first = (await w.seen()).last.from, right = first === 'Alpha' ? a : b, other = first === 'Alpha' ? 'Beta' : 'Alpha', t0 = (await w.seen()).now;
  need(!!first, `provider: ${first} plays`); right.set('down');
  await w.until(`it goes away: ${other} stands in`, `/${other}|Another broadcast/.test(document.querySelector("#lpSrc").innerText)`, 45); await sleep(1500);
  const l = (await w.seen(t0)).list, i = l.findIndex((x) => x.from !== first || /Another broadcast/.test(x.src)), hand = l[Math.max(0, i - 2)].hand;
  need(hand < 8, `provider: not before the picture ran out (${hand.toFixed(1)} s were left, less than 8)`); await w.shot('stream-stand-in');
  right.set('up');
  await w.until(`${first} is back: so is the picture`, `new RegExp("${first}").test(document.querySelector("#lpSrc").innerText) && document.querySelector("#lpStatus").hidden`, 45); await sleep(2500);
  const s = await w.seen(t0); await w.shot('stream-back');
  need(s.last.from === first && !s.last.says && s.still < 8, `provider: ${s.last.from} plays, and it stood still for ${s.still} s in all (less than 8)`);
}

async function main() {
  fs.mkdirSync(out, { recursive: true }); fs.mkdirSync(path.join(tmp, 'film')); const t0 = Date.now();
  await Promise.all([broadcast('game', 126), broadcast('match', 132), broadcast('station', 132, { picture: 'smptehdbars' }), broadcast('lossy', 66), broadcast('odd', 60, { x264: 'open-gop=1:b-pyramid=2', refs: 4, bf: 3 }), broadcast('radio', 60, { rate: 16000 }), relayed('relay', 90)]);
  for (let n = 2; n < 11; n++) damage(path.join(tmp, 'lossy', `${n}.ts`));
  const whole = path.join(tmp, 'film', 'whole.ts'); fs.writeFileSync(whole, Buffer.concat([0, 1, 2, 3, 4, 5].map((n) => fs.readFileSync(path.join(tmp, 'lossy', `${n}.ts`)))));
  await ffmpeg(['-i', whole, '-c', 'copy', '-f', 'matroska', path.join(tmp, 'film', 'b.mkv')]); for (const f of ['a.webm', 'c.webm', 'd.mkv']) fs.copyFileSync(path.join(tmp, 'film', 'b.mkv'), path.join(tmp, 'film', f));   // (whichever of the film's releases is picked)
  console.log(`     the broadcasts are made (${Math.round((Date.now() - t0) / 1000)} s)`);
  // (all of them to the end: what else is wrong is worth knowing too)
  const parts = [madeBadly, atHome, away], results = os.cpus().length >= 4 ? await Promise.allSettled(parts.map((f) => f())) : [];
  if (!results.length) for (const f of parts) results.push(...await Promise.allSettled([f()]));   // (a small computer: one after the other, so that none is slowed down by the rest)
  const bad = results.filter((r) => r.status === 'rejected');
  if (bad.length) throw new Error(bad.map((r) => r.reason.message).join('\nFAILED '));
  console.log(`STREAMS OK (${Math.round((Date.now() - t0) / 1000)} s)`);
}
const stopAll = () => { for (const p of running) { try { p.kill(); } catch { /* gone */ } } };
main().then(() => { stopAll(); process.exit(0); }, (e) => { console.error('FAILED', e.message); stopAll(); process.exit(1); });
