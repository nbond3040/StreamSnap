'use strict';
/* The packaged app, watched playing Live TV: two stand-in providers (test/devmock.js) with a generated channel, StreamSnap started
   for real, and its window driven over its debugging port. It has to play a channel's picture untouched, move to the other provider when
   the one playing dies, say so when neither answers, and start again by itself when one is back. Screenshots of the main pages go to <out>.

     node packaging/live-check.js <out folder> <StreamSnap.exe, or electron and its arguments…>

   Needs ffmpeg on PATH (to make the channel) and Node 22 (its own WebSocket). Used by .github/workflows/windows.yml. */
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const [out, exe0, ...exeArgs] = process.argv.slice(2), exe = path.resolve(exe0);
const ROOT = path.join(__dirname, '..'), tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'streamsnap-check-'));
const PA = 8190, PB = 8191, APP = 8990, CDP = 9390, T0 = Date.now() - 4000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const running = new Set();
const start = (cmd, args, env = {}, log) => {
  const p = spawn(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', log || 'ignore', log || 'ignore'] });
  running.add(p); p.on('exit', () => running.delete(p)); return p;
};
const provider = (port, extra = {}) => start(process.execPath, ['test/devmock.js', String(port)], { MOCK_VIDEO_DIR: tmp, MOCK_LINEUP: '1', MOCK_EPG: 'rich', MOCK_ART: '1', MOCK_NBA_BUSY: '1', MOCK_MAXCONN: '1', MOCK_HLS_T0: String(T0), ...extra });

async function main() {
  fs.mkdirSync(out, { recursive: true }); fs.mkdirSync(path.join(tmp, 'hls')); fs.mkdirSync(path.join(tmp, 'home'));
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=30', '-f', 'lavfi', '-i', 'sine=f=440', '-t', '240', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '60', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
    '-f', 'segment', '-segment_time', '2', '-segment_format', 'mpegts', path.join(tmp, 'hls', '%04d.ts')], { stdio: 'inherit' });
  // (the channel as one plain stream too: the card of a game that is on measures its channels that way before one is picked)
  fs.writeFileSync(path.join(tmp, 'live.ts'), Buffer.concat(fs.readdirSync(path.join(tmp, 'hls')).sort().slice(0, 15).map((f) => fs.readFileSync(path.join(tmp, 'hls', f)))));
  fs.writeFileSync(path.join(tmp, 'home', 'config.json'), JSON.stringify({ xtreamUrl: `http://127.0.0.1:${PA}`, xtreamUser: 'u', xtreamPass: 'p', xtreamName: 'Alpha',
    xtream2Url: `http://127.0.0.1:${PB}`, xtream2User: 'u', xtream2Pass: 'p', xtream2Name: 'Beta', realDebridKey: 'x', sportsTabs: ['nba', 'nfl'] }));
  const both = { Alpha: () => provider(PA), Beta: () => provider(PB, { MOCK_PROVIDER: '2' }) }, mocks = { Alpha: both.Alpha(), Beta: both.Beta() };
  const at = `http://127.0.0.1:${PA}`, log = fs.openSync(path.join(out, 'app.log'), 'w');
  start(exe, [...exeArgs, `--remote-debugging-port=${CDP}`, `--user-data-dir=${path.join(tmp, 'ud')}`], { STREAMSNAP_HOME: path.join(tmp, 'home'), STREAMSNAP_NO_DESKTOP: '1', STREAMSNAP_NO_SWEEP: '1', STREAMSNAP_PORT: String(APP),
    STREAMSNAP_CINEMETA_URL: at, STREAMSNAP_TORRENTIO_URL: at, STREAMSNAP_SUBS_URL: at, STREAMSNAP_NBA_URL: `${at}/nba`, STREAMSNAP_ESPN_URL: `${at}/espn` }, log);

  let page = null;
  for (let i = 0; i < 120 && !page; i++) { await sleep(500); page = await fetch(`http://127.0.0.1:${CDP}/json/list`).then((r) => r.json()).then((l) => l.find((x) => x.type === 'page' && x.url.includes(`:${APP}`)), () => null); }
  if (!page) throw new Error('the window never opened');
  const ws = new WebSocket(page.webSocketDebuggerUrl), waiting = new Map(), errors = []; let n = 0;
  await new Promise((ok, no) => { ws.onopen = ok; ws.onerror = no; });
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id) { waiting.get(m.id)(m); waiting.delete(m.id); } else if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text); };
  const send = (method, params = {}) => new Promise((ok) => { waiting.set(++n, ok); ws.send(JSON.stringify({ id: n, method, params })); });
  const run = async (expression) => { const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }); if (r.result.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description || 'script error'); return r.result.result.value; };
  const until = async (what, expression, secs = 30) => { const t = Date.now(); for (;;) { const v = await run(expression); if (v) { console.log(`ok   ${what} (${((Date.now() - t) / 1000).toFixed(1)} s)`); return v; } if (Date.now() - t > secs * 1000) { await shot('failed'); throw new Error(`${what}: not within ${secs} s. On screen: ${await run('document.body.innerText.replace(/\\s+/g, " ").slice(0, 400)')}`); } await sleep(300); } };
  const shot = async (name) => { const r = await send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(out, `${name}.png`), Buffer.from(r.result.data, 'base64')); };
  const go = async (hash, name, ready) => { await run(`location.hash = ${JSON.stringify(hash)}; 1`); await until(name, ready); await sleep(900); await shot(name); await looks(name); };
  // the design as it really came out: the app's own typeface in its own dark blue, and nothing running off the side of the page
  const looks = async (name) => {
    const l = await run('(() => { const b = getComputedStyle(document.body), wide = [...document.querySelectorAll("#view *")].filter((e) => { const r = e.getBoundingClientRect(); let p = e.parentElement; while (p && p.id !== "view") { if (getComputedStyle(p).overflowX !== "visible") return false; p = p.parentElement; } return r.width && r.right > innerWidth + 1; }); return { font: b.fontFamily, bg: b.backgroundColor, scroll: document.documentElement.scrollWidth - innerWidth, wide: wide.slice(0, 3).map((e) => e.className || e.tagName) }; })()');
    const [r, g, b] = (l.bg.match(/\d+/g) || []).map(Number);
    if (!/Archivo/.test(l.font) || !(b > r && b > g && b < 70)) throw new Error(`${name} doesn’t look right: ${JSON.stringify(l)}`);
    if (l.scroll > 0 || l.wide.length) throw new Error(`${name} runs off the page: ${JSON.stringify(l)}`);
  };
  await send('Runtime.enable'); await send('Page.enable'); await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  await until('the app is up', 'document.querySelector("#top nav a") ? 1 : 0');
  // Home as it comes: the carousel, then the rows (nothing of Live TV until it's put there)
  await go('#/', 'home', '!!document.querySelector(".hsec .hero.on") && /Popular TV shows[^]*Popular movies/.test(document.querySelector("#view").innerText)');
  const font = await run('document.fonts.ready.then(() => [...document.fonts].filter((f) => f.family.includes("Archivo") && f.status === "loaded").length)');
  if (!font) throw new Error('the app’s own typeface did not load'); console.log('ok   typeface');
  // put together by dragging, with the mouse: a section onto Home, and an icon of the menu to another place
  const mouse = (type, x, y) => send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' && !mouse.down ? 'none' : 'left', buttons: mouse.down ? 1 : 0, clickCount: 1 });
  const middle = (sel) => run(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
  const drag = async (from, to, name) => {
    const [x, y] = await middle(from), [x2, y2] = await middle(to);
    await mouse('mouseMoved', x, y); mouse.down = true; await mouse('mousePressed', x, y);
    for (let i = 1; i <= 12; i++) { await mouse('mouseMoved', x + ((x2 - x) * i) / 12, y + ((y2 - y) * i) / 12); await sleep(16); }
    if (name) { await sleep(400); await shot(name); }
    mouse.down = false; await mouse('mouseReleased', x2, y2); await sleep(300);
  };
  const saved = (key) => run(`api('/config').then((c) => c.${key}.join(' '))`);
  await go('#/settings/home', 'home-editor', 'document.querySelectorAll(".hed-item").length === 4 && !!document.querySelector(".hed-item .card")');
  await drag('.hed-card[data-id="channels"]', '.hed-item[data-id="continue"]', 'home-dragging');
  await drag('#top [data-nav="library"]', '#top [data-nav="live"]');
  const [sections, icons] = [await saved('homeSections'), await saved('railOrder')];
  if (!/^popular (channels continue|continue channels) series movies$/.test(sections)) throw new Error(`dragged onto Home: ${sections}`);
  if (!/^home library live sports-nba/.test(icons)) throw new Error(`the menu's order: ${icons}`);
  console.log('ok   dragging: a section onto Home, an icon in the menu');
  await go('#/', 'home-mine', '!!document.querySelector("#view").innerText.match(/Your channels right now/)');
  await go('#/sports/nba', 'game-day', 'document.querySelectorAll(".gc").length > 1');
  await go('#/settings/live', 'settings', '!!document.querySelector("#view input, #view select")');
  await go('#/live', 'guide', 'document.querySelectorAll(".ch").length > 5');

  const playing = '(() => { const v = document.querySelector("#liveVideo"); return !document.querySelector("#livePlayer").hidden && document.querySelector("#lpStatus").hidden && v.readyState > 2 && !v.paused && v.currentTime > 1; })()';
  const from = async () => (await run('document.querySelector("#lpSrc").innerText')).match(/Alpha|Beta/)?.[0];
  await run('[...document.querySelectorAll(".ch")].find((c) => /FS1/.test(c.title || c.textContent)).click(); 1');
  await until('a channel plays', playing, 40); await sleep(2500); await shot('playing');
  const how = await run('document.querySelector("#lpSrc").innerText'); console.log('     ' + how.replace(/\s+/g, ' '));
  const made = await run(`document.querySelector("#lpSrc").click(), document.querySelector("#lpSrcMenu .note").innerText`); await run('document.body.click(); 1');
  if (!/exactly as the provider sends it/.test(made)) throw new Error(`the picture isn’t played as it’s sent: ${made}`);
  // going back, pausing, and live again (the last hours are on disk); keys go to the player as a viewer's would
  const key = (k) => run(`dispatchEvent(new KeyboardEvent("keydown", { key: ${JSON.stringify(k)}, bubbles: true, cancelable: true })); 1`);
  const behind = () => run('(() => { const m = /by (?:(\\d+):)?(\\d+):(\\d+)/.exec(document.querySelector("#lpSrc").innerText); return m ? (+m[1] || 0) * 3600 + +m[2] * 60 + +m[3] : 0; })()');
  const near = (what, got, want, by) => { console.log(`     ${what}: ${got} s behind live`); if (Math.abs(got - want) > by) throw new Error(`${what}: ${got} s behind live, not about ${want}`); };
  await sleep(6000); await key('j');
  await until('back 15 seconds', '/Behind live/.test(document.querySelector("#lpSrc").innerText)', 10); await until('it plays there', playing, 10); await sleep(500); await run('document.querySelector("#livePlayer").dispatchEvent(new MouseEvent("mousemove")); 1'); await shot('rewound');
  const b0 = await behind(); if (b0 < 15 || b0 > 45) throw new Error(`${b0} s behind live after going back 15`);
  await key(' '); await until('paused', 'document.querySelector("#liveVideo").paused && /Paused/.test(document.querySelector("#lpSrc").innerText)', 5);
  await sleep(6000); await shot('paused'); near('paused for 6 s', await behind(), b0 + 6, 3);
  await key(' '); await until('plays on from there', playing, 5); await sleep(1500); near('playing on', await behind(), b0 + 6, 3);
  await key('Home'); await until('from the start of what there is', playing, 10); await sleep(1200); const b1 = await behind(); console.log(`     ${b1} s behind live`); if (b1 < b0 + 3) throw new Error(`the start is only ${b1} s behind live`);
  await key('End'); await until('live again', '!document.querySelector("#livePlayer").classList.contains("behind")', 10); await until('and it plays', playing, 10);
  const first = await from(), second = first === 'Alpha' ? 'Beta' : 'Alpha';
  mocks[first].kill();
  await until(`${first} dies: on to ${second}`, `new RegExp("Now on ${second}").test(document.querySelector("#lpMoved").innerText) && !document.querySelector("#lpMoved").hidden`, 60); await sleep(1200); await shot('moved');
  await until('the picture is back', playing, 30);
  mocks[second].kill();
  await until('neither answers: it says so', '/answering/.test(document.querySelector("#lpStatus").innerText)', 90); await shot('outage');
  mocks[first] = both[first]();
  await until(`${first} is back: it starts by itself`, playing, 60); await shot('back');
  // both gone again, and this time only the other provider comes back
  const third = await from(), fourth = third === 'Alpha' ? 'Beta' : 'Alpha';
  mocks[third].kill();
  await until('neither answers again', '/answering/.test(document.querySelector("#lpStatus").innerText)', 90);
  mocks[fourth] = both[fourth]();
  await until(`only ${fourth} is back: it plays that one`, playing, 60);
  if (await from() !== fourth) throw new Error(`it plays ${await from()}`);
  // closed: nothing of what was kept for rewinding stays behind
  const tape = path.join(tmp, 'home', 'rewind'), kept = () => { try { return fs.readdirSync(tape).filter((n) => { try { return fs.readdirSync(path.join(tape, n)).length; } catch { return false; } }).length; } catch { return 0; } };
  if (!kept()) throw new Error('nothing was kept for rewinding');
  await run('Diag.flush && Diag.flush(); 1'); send('Browser.close');
  for (let i = 0; i < 40 && kept(); i++) await sleep(250);
  if (kept()) throw new Error('what was kept for rewinding is still there after closing');
  console.log('ok   closed: the rewind files are gone');
  if (errors.length) throw new Error('script errors in the window:\n' + errors.slice(0, 5).join('\n'));
  console.log('LIVE OK');
}
const stopAll = () => { for (const p of running) { try { p.kill(); } catch { /* gone */ } } };
main().then(() => { stopAll(); process.exit(0); }, (e) => { console.error('FAILED', e.message); stopAll(); process.exit(1); });
