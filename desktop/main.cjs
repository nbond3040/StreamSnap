'use strict';
/**
 * StreamSnap desktop shell: starts the local server in-process and shows it in a native window with the
 * app icon. Used automatically by `streamsnap` when Electron is installed (`npm install`).
 *   --smoke-test   load the UI, print SMOKE OK and exit
 */
const { app, BrowserWindow, Menu, shell, crashReporter, powerMonitor } = require('electron');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');

const SMOKE = process.argv.includes('--smoke-test');
// asked by bin/streamsnap.js for a run without a window: open the vault (vault.cjs), hand the key over on fd 3 and leave
const UNLOCK = process.argv.includes('--unlock-vault');
const ICO = path.join(__dirname, '..', 'public', 'icons', 'streamsnap.ico');
// (Windows: the .ico, with each size drawn for itself, so the taskbar and Alt+Tab icons aren't a scaled-down 512 px picture)
const ICON = process.platform === 'win32' ? ICO : path.join(__dirname, '..', 'public', 'icons', '512.png');
const APP_ID = 'io.github.nbond3040.StreamSnap';

app.setName('StreamSnap');
// Windows: StreamSnap's own identity on the taskbar (otherwise it's grouped as "Electron", and a pinned StreamSnap opened a second
// button beside the pin), matching its Start menu entry (ensureStartMenu)
if (process.platform === 'win32') app.setAppUserModelId(APP_ID);
if (process.platform === 'linux') app.setDesktopName('streamsnap.desktop');
if (process.platform === 'linux') app.commandLine.appendSwitch('class', 'streamsnap'); // lets the desktop match the window to the menu entry and icon
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
// How much loaded video the window may hold: 150 MB by itself, about a minute and a half of a Blu-ray copy. More where there is memory for it (public/msefeed.js, BUDGET).
if (require('node:os').totalmem() > 7 * 1024 ** 3) app.commandLine.appendSwitch('mse-video-buffer-size-limit-mb', '320');
// How the window is drawn on Linux (lib/gpusetup.js): who decodes video in the window, which graphics chip, whether pages and
// the compositor use the graphics chip. Decided before Chromium starts.
const startCfg = (() => { try { return require('../src/lib/config').loadConfig(); } catch { return {}; } })();
const gpusetup = require('../src/lib/gpusetup');
const renderNodes = (() => { const nodes = process.platform === 'linux' ? gpusetup.scanNodes() : []; return { nodes, pick: gpusetup.pickNode(nodes) }; })();
const drawPlan = gpusetup.plan(startCfg, { nodes: renderNodes.nodes });
if (drawPlan.features.length) app.commandLine.appendSwitch('enable-features', drawPlan.features.join(','));
if (drawPlan.disable.length) app.commandLine.appendSwitch('disable-features', drawPlan.disable.join(','));
for (const [k, v] of drawPlan.switches) v === undefined ? app.commandLine.appendSwitch(k) : app.commandLine.appendSwitch(k, v);
// (removed before the graphics process starts: it inherits this environment)
const stripped = drawPlan.strip.map((k) => { const v = process.env[k]; delete process.env[k]; return `${k}=${v}`; });
// XWayland, or native Wayland when that's chosen (Settings > General > Advanced). Always said: since version 38 Electron picks native
// Wayland by itself. It has to be given before Chromium starts, so the launchers pass it; a start without it restarts once with it.
const ozoneArgs = (cfg) => (process.platform === 'linux' && process.env.WAYLAND_DISPLAY ? [`--ozone-platform=${cfg.windowSystem === 'wayland' ? 'wayland' : 'x11'}`] : []);
const relaunchArgs = (cfg) => [...process.argv.slice(1).filter((a) => !a.startsWith('--ozone-platform')), ...ozoneArgs(cfg)];
if (!SMOKE && !UNLOCK && ozoneArgs(startCfg).length && !process.argv.some((a) => a.startsWith('--ozone-platform'))) { app.relaunch({ args: relaunchArgs(startCfg) }); app.exit(0); }
/** Settings' "Restart now", and after an update: StreamSnap again, with the settings (and the files) as they are now. From a source
 *  checkout its launcher does it (bin/streamsnap.js), which also puts a new Electron in place. */
let markClean = () => {};   // (app.exit skips 'will-quit': without this the next start reported that this run had crashed)
global.streamsnapRestart = (swap) => {
  markClean();
  if (swap && process.platform === 'win32') return putInPlace(swap);
  if (process.env.STREAMSNAP_LAUNCHER) return app.exit(75);
  app.relaunch({ args: relaunchArgs(require('../src/lib/config').loadConfig()) }); app.exit(0);
};

/** An update of the portable Windows folder: a script waits for StreamSnap to have closed, puts the new files in place and starts it
 *  again (lib/updates.js, SWAP). */
function putInPlace({ dir, script }) {
  const quoted = process.argv.slice(1).map((a) => (/[\s"]/.test(a) ? `"${a.replace(/"/g, '')}"` : a)).join(' ');
  const env = { ...process.env, STREAMSNAP_SWAP: dir, STREAMSNAP_SWAP_PID: String(process.pid), STREAMSNAP_SWAP_ARGS: quoted, STREAMSNAP_SWAP_FILE: script,
    STREAMSNAP_SWAP_LOG: path.join(require('../src/lib/config').dir, 'last-update.log') };
  // (PowerShell 7's list of modules, when StreamSnap was started from there: Windows' own PowerShell can't load those)
  for (const k of Object.keys(env)) if (k.toLowerCase() === 'psmodulepath') delete env[k];
  // Through cmd's "start": PowerShell ends at once without a console, which is what `detached` gives it, and a child that isn't detached is
  // ended together with this process. Started like this it has cmd's console, never shown, and outlives both. The log is for when it goes wrong.
  const p = require('child_process').spawn('cmd.exe', ['/d', '/s', '/c', '"start "" /b powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%STREAMSNAP_SWAP_FILE%" >"%STREAMSNAP_SWAP_LOG%" 2>&1"'],
    { cwd: path.dirname(dir), windowsHide: true, windowsVerbatimArguments: true, stdio: 'ignore', env });
  p.once('exit', (code) => { if (code) app.relaunch(); app.exit(0); });
  p.once('error', () => { app.relaunch(); app.exit(0); });   // (the version that's here starts again, and says it didn't work)
}

if (!SMOKE && !UNLOCK && !app.requestSingleInstanceLock()) app.quit();
// Crash reports stay on this computer (nothing is uploaded): the diagnostics only count new ones, so a crash that takes the
// whole app down still shows up in the next report.
try { crashReporter.start({ uploadToServer: false }); } catch { /* not available */ }

function freePort(preferred) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => { const t = net.createServer(); t.listen(0, '127.0.0.1', () => { const p = t.address().port; t.close(() => resolve(p)); }); });
    s.listen(preferred, '127.0.0.1', () => s.close(() => resolve(preferred)));
  });
}

/**
 * The logins' key, from the system's password storage (vault.cjs). With logins already sealed the server waits for it, up to 2.5 s:
 * normally it takes a few hundredths; a wallet asking for its own password can take as long as the person does, and then the window
 * opens meanwhile and says what it's waiting for. A start with nothing sealed yet doesn't wait at all.
 */
const vault = { value: null, tell: new Set(), opening: null };
function openVault() {
  if (vault.opening) return vault.opening;
  const { openVault: open, exists, storeName } = require('./vault.cjs'), dir = require('../src/lib/config').dir, t0 = Date.now();
  const had = exists(dir);
  vault.value = { status: had ? 'opening' : 'file', store: storeName(), keys: [] };
  vault.opening = open(dir, { safe: require('electron').safeStorage }).catch((e) => ({ status: had ? 'locked' : 'file', store: storeName(), reason: String(e.message || e).slice(0, 120), keys: [] })).then((v) => {
    vault.value = v;
    require('../src/lib/diag').log('vault', { status: v.status, store: v.store, ms: Date.now() - t0, first: !had, reason: v.reason, fresh: v.fresh });
    for (const tell of vault.tell) tell(v);
    return v;
  });
  const wait = had ? 2500 : 0;
  vault.ready = Promise.race([vault.opening, new Promise((r) => setTimeout(r, wait))]);
  return vault.opening;
}

let win = null;
const appStarted = Date.now(), waylandState = {};
let serverStatus = { live: 0 };

/**
 * The server in its own process (desktop/server-host.cjs): Chromium's main process only shows the window. Its freezes (a 2.5 s save
 * once) held up the window's main thread, and its live buffers shared memory with Chromium's, whose main process ran out of memory
 * on Dec 13. It answers the few things it asks of the app (lib/host.js), and is started again if it ends unexpectedly (the window
 * then reloads and offers to carry on). STREAMSNAP_SERVER_IN_MAIN=1: the old way, in this process.
 */
function startServer(port) {
  if (process.env.STREAMSNAP_SERVER_IN_MAIN) {
    const secrets = require('../src/lib/secrets'), take = (v) => { secrets.unlock(v); require('../src/lib/config').sealSecrets(); };
    if (vault.value) take(vault.value); vault.tell.add(take);
    const server = require('../src/server').createServer(port);
    return new Promise((r) => server.listen(port, '127.0.0.1', r));
  }
  const { utilityProcess } = require('electron');
  const diag = require('../src/lib/diag');
  const restarts = [];
  let metricsTimer = null;
  const launch = () => new Promise((resolve, reject) => {
    const child = utilityProcess.fork(path.join(__dirname, 'server-host.cjs'), [String(port)], { serviceName: 'StreamSnap server', stdio: 'inherit', env: process.env });
    let ready = false;
    stopServer = () => { const pid = child.pid; if (!pid) return; try { child.kill(); } catch { /* gone */ } require('../src/lib/livetape').removeOf(pid); };
    // the logins' key: with the first message, and again when a wallet that was still asking for its password opens
    const tellVault = (v) => { try { child.postMessage({ vault: v }); } catch { /* gone */ } };
    child.once('spawn', () => tellVault(vault.value || { status: 'file' })); vault.tell.add(tellVault);
    child.once('exit', () => vault.tell.delete(tellVault));
    child.on('message', async (m) => {
      if (!m || typeof m !== 'object') return;
      if (m.ready) { ready = true; resolve(child); }
      else if (m.failed) reject(new Error(m.failed));
      else if (m.status) serverStatus = m.status;
      else if (m.restart) global.streamsnapRestart(m.swap);
      else if (m.ask === 'gpu') {
        let value = null;
        try { value = { status: app.getGPUFeatureStatus(), info: await app.getGPUInfo('complete').catch(() => null) }; } catch { /* no GPU info */ }
        child.postMessage({ reply: m.id, value });
      }
    });
    const push = () => { try { child.postMessage({ metrics: app.getAppMetrics().map((p) => ({ type: p.type, pid: p.pid, name: p.name, serviceName: p.serviceName, cpu: p.cpu, memory: p.memory })) }); } catch { /* gone */ } };
    clearInterval(metricsTimer); metricsTimer = setInterval(push, 5000); push();
    child.once('exit', (code) => {
      clearInterval(metricsTimer);
      if (!ready) return reject(new Error(`the server stopped as it started (${code})`));
      if (quitting) return;
      diag.log('app.crash', { proc: 'server', reason: 'exited', exitCode: code });
      const now = Date.now();
      while (restarts.length && now - restarts[0] > 300000) restarts.shift();
      if (restarts.length >= 3) { diag.log('app.recover', { why: 'server', done: false, reason: 'the server keeps stopping' }); return; }
      restarts.push(now);
      launch().then(() => { diag.log('app.recover', { why: 'server', done: true }); if (win && !win.isDestroyed()) win.loadURL(`http://127.0.0.1:${port}/?recovered=1`).catch(() => {}); })
        .catch((e) => diag.log('app.recover', { why: 'server', done: false, reason: String(e.message).slice(0, 100) }));
    });
  });
  return launch();
}
let quitting = false;
/** Closing: the server is stopped, and what it kept on disk for rewinding live TV goes with it. ('quit' also comes with app.exit.) */
let stopServer = () => {};
app.on('quit', () => stopServer());
app.on('before-quit', () => { quitting = true; });

/** Chromium's main thread held up (it draws and routes the window): logged when it's late by a quarter of a second or more. */
function watchMainThread() {
  const diag = require('../src/lib/diag');
  let last = Date.now();
  setInterval(() => {
    const now = Date.now(), late = now - last - 1000;
    last = now;
    if (late >= 250) diag.log('mainloop', { lateMs: late });
  }, 1000).unref();
}

async function start() {
  if (!SMOKE) openVault();
  const port = await freePort(Number(process.env.STREAMSNAP_PORT || 7878));
  await vault.ready;
  await startServer(port);
  watchMainThread();
  const url = `http://127.0.0.1:${port}/`;
  Menu.setApplicationMenu(null);
  win = new BrowserWindow({
    width: 1360, height: 860, minWidth: 900, minHeight: 600, title: 'StreamSnap', icon: ICON,
    // On native Wayland a window created hidden is never drawn, so 'ready-to-show' never comes and it never appeared: shown at once
    // there (the dark background covers the moment before the page paints)
    backgroundColor: '#0f1230', autoHideMenuBar: true, show: SMOKE || process.argv.includes('--ozone-platform=wayland'),
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  // shown when ready; and in any case once the page has loaded, or after 2 s (a window that never shows looks like an app that
  // didn't start)
  const showNow = () => { if (!win.isDestroyed() && !win.isVisible()) win.show(); };
  win.once('ready-to-show', showNow);
  win.webContents.once('did-finish-load', showNow);
  setTimeout(showNow, 2000);
  win.webContents.setWindowOpenHandler(({ url: u }) => { if (/^https?:/.test(u)) shell.openExternal(u); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, u) => { if (!u.startsWith(url)) { e.preventDefault(); shell.openExternal(u); } });
  win.on('page-title-updated', (e) => e.preventDefault());
  watchNetErrors(url);
  watchForCrashes(url);
  // (the wallet opened after the window did: the pages that said "waiting" are read afresh, now with the logins)
  if (vault.value && vault.value.status === 'opening') vault.tell.add(() => setTimeout(() => { if (win && !win.isDestroyed()) win.webContents.reload(); }, 300));
  await win.loadURL(url);
  if (SMOKE) {
    const ok = await win.webContents.executeJavaScript("!!document.querySelector('#top') && typeof Player === 'object' && !!document.querySelector('#view')");
    // (what the server found: the packaged Windows app has to find its own FFmpeg)
    const info = await fetch(`${url}api/info`).then((r) => r.json()).catch(() => null);
    if (info) console.log(`SMOKE tools ffmpeg=${info.players.ffmpeg} ffprobe=${info.players.ffprobe} vlc=${info.players.vlc} mpv=${info.players.mpv}`);
    console.log(ok ? 'SMOKE OK' : 'SMOKE FAIL');
    app.exit(ok ? 0 : 1);
  }
}

/**
 * How the window is drawn: the desktop session (X11, or Wayland, where an X11 app runs through XWayland), the graphics driver and
 * what Chromium has turned on. Parts of the window flickering white (nothing drawn there) come from this layer, not the page: the
 * report needs it to tell a driver problem from an app one.
 */
function logDrawing(diag) {
  // (after the graphics process is up: read at once, it said "disabled" for everything)
  setTimeout(() => app.getGPUInfo('complete').then((info) => {
    const dev = (info.gpuDevice || []).find((d) => d.active) || (info.gpuDevice || [])[0] || {};
    const aux = info.auxAttributes || {};
    const status = app.getGPUFeatureStatus(), off = Object.entries(status).filter(([, v]) => !/^enabled/.test(v)).map(([k, v]) => `${k}: ${v}`);
    diag.log('gpu.info', { session: process.env.XDG_SESSION_TYPE || '', desktop: process.env.XDG_CURRENT_DESKTOP || '', wayland: !!process.env.WAYLAND_DISPLAY,
      ozone: app.commandLine.getSwitchValue('ozone-platform') || 'auto',
      vendor: dev.vendorId ? `0x${dev.vendorId.toString(16)}` : '', driver: dev.driverVersion || aux.driverVersion || '', gl: String(aux.glRenderer || '').slice(0, 80),
      glVersion: String(aux.glVersion || '').slice(0, 60), compositing: status.gpu_compositing, rasterization: status.rasterization, video: status.video_decode,
      pagesOn: app.commandLine.hasSwitch('disable-gpu-rasterization') ? 'processor' : 'graphics card',
      videoDecodeIn: drawPlan.decode === 'gpu' ? 'graphics chip' : 'processor', compositingOn: drawPlan.compositing === 'gpu' ? 'graphics chip' : 'processor',
      ...(stripped.length ? { stripped: stripped.join(' ') } : {}), ...(startCfg.windowDrawNote ? { note: startCfg.windowDrawNote } : {}),
      renderNode: renderNodes.pick ? `${renderNodes.pick.node} (${renderNodes.pick.vendor})` : '', renderNodes: renderNodes.nodes.map((x) => `${x.node.slice(9)}=${x.vendor}${x.screen ? ' screen' : ''}${x.bootVga ? ' boot' : ''}`).join(', '), windowSystem: process.argv.some((a) => a === '--ozone-platform=wayland') ? 'wayland' : 'x11',
      notOn: off.join('; ').slice(0, 200), flags: process.argv.slice(2).filter((a) => a.startsWith('--')).join(' ').slice(0, 200) });
  }).catch(() => {}), 20000).unref();
}

/**
 * Chromium's own error messages (the launcher keeps them in chromium.log, STREAMSNAP_CHROMIUM_LOG): once a minute, how many of the
 * ones behind blank (white) patches and graphics restarts there were. They used to reach only the terminal.
 */
function watchChromiumLog(diag) {
  const file = process.env.STREAMSNAP_CHROMIUM_LOG;
  if (!file) return;
  const SIGNS = { buffers: /Cannot create bo|could not create backing|Buffer handle is null/, uploads: /SharedImage failed|non-existent mailbox/,
    gpuExit: /Exiting GPU process|GPU process exited unexpectedly/, contextLost: /context lost|ContextLost|lost context/i, vaapi: /vaapi|VA-API|libva/i };
  let pos = 0;
  const flood = {};
  setInterval(() => {
    let st; try { st = fs.statSync(file); } catch { return; }
    if (st.size < pos) pos = 0;
    if (st.size === pos) return;
    const len = Math.min(st.size - pos, 4e6), buf = Buffer.alloc(len);
    try { const fd = fs.openSync(file, 'r'); fs.readSync(fd, buf, 0, len, pos); fs.closeSync(fd); } catch { return; }
    pos += len;
    const counts = {}; let other = 0, sample = '';
    for (const line of buf.toString('utf8').split('\n')) {
      if (!/:ERROR:|:FATAL:/.test(line)) continue;
      const k = Object.keys(SIGNS).find((s) => SIGNS[s].test(line));
      if (k) { counts[k] = (counts[k] || 0) + 1; if (!sample) sample = line.replace(/^\[[^\]]*\]\s*/, '').slice(0, 160); } else other++;
    }
    if (Object.keys(counts).length) diag.log('chromium.errors', { ...counts, other, sample });
    // frames failing minute after minute (the white flashes): one step down the drawing ladder for the next start (lib/gpusetup.js)
    const cfgNow = require('../src/lib/config').loadConfig();
    const step = gpusetup.floodCheck(flood, counts.buffers || 0, cfgNow);
    if (step) {
      diag.log('gpu.selfcheck', { failuresPerMin: counts.buffers || 0, step: step.step, decode: drawPlan.decode, compositing: drawPlan.compositing });
      if (step.patch) { try { require('../src/lib/config').saveConfig(step.patch); } catch { /* read-only */ } }
    }
  }, 60000).unref();
}

/**
 * The window's requests to StreamSnap's own server that fail, with Chromium's reason (net::ERR_...). The page only ever sees
 * "Failed to fetch": in the Dec 13 report every new stream failed that way for a minute before the crash, although the server had
 * sent each one. Cancelled requests (the page changing channel) aren't failures.
 */
function watchNetErrors(url) {
  const diag = require('../src/lib/diag');
  let minute = 0, n = 0;
  try {
    win.webContents.session.webRequest.onErrorOccurred({ urls: [url + 'api/*'] }, (d) => {
      if (d.error === 'net::ERR_ABORTED') return;
      const m = Math.floor(Date.now() / 60000);
      if (m !== minute) { minute = m; n = 0; }
      if (++n > 20) return;
      let p = ''; try { p = new URL(d.url).pathname.replace(/\/\d+(?=\/|$)/g, '/:n').slice(0, 60); } catch { /* odd url */ }
      diag.log('net.error', { path: p, error: d.error, method: d.method });
    });
  } catch { /* no webRequest */ }
}

/**
 * A crashed or frozen window used to leave a blank or stuck StreamSnap with nothing in the diagnostics. Now every crash of the
 * window or of Chromium's helper processes (graphics, video decoding, network) is logged, a crashed window is reloaded by itself
 * (it then offers to carry on with whatever was playing), and a window that stays frozen is restarted the same way.
 */
function watchForCrashes(url) {
  const diag = require('../src/lib/diag');
  const reloads = [];
  const reload = (why) => {
    const now = Date.now();
    if (reloads.length && now - reloads[reloads.length - 1] < 3000) return;   // one crash can be reported twice
    while (reloads.length && now - reloads[0] > 120000) reloads.shift();
    if (reloads.length >= 2) return diag.log('app.recover', { why, done: false, reason: 'crashing over and over' });
    reloads.push(now);
    diag.log('app.recover', { why, done: true });
    // not from inside the crash event itself: a load started there is dropped
    // (after a memory reload the page offers to resume rather than playing by itself: the video may have been paused)
    setTimeout(() => { if (!win.isDestroyed()) win.loadURL(url + (why === 'memory' ? '?recovered=memory' : '?recovered=1')).catch(() => {}); }, 500);
  };
  let lastGone = 0;
  win.webContents.on('render-process-gone', (_e, d) => {
    if (Date.now() - lastGone < 3000) return;
    lastGone = Date.now();
    diag.log('app.crash', { proc: 'window', reason: d.reason, exitCode: d.exitCode });
    if (d.reason !== 'clean-exit' && !win.isDestroyed()) reload('crash');
  });
  watchMemory(diag, reload);
  let hung = 0, hungTimer = null;
  win.webContents.on('unresponsive', () => {
    hung = Date.now(); diag.log('app.hang', {});
    clearTimeout(hungTimer);
    hungTimer = setTimeout(() => { if (hung && !win.isDestroyed()) { hung = 0; win.webContents.forcefullyCrashRenderer(); } }, 20000);
  });
  win.webContents.on('responsive', () => { if (hung) diag.log('app.hang.end', { ms: Date.now() - hung }); hung = 0; clearTimeout(hungTimer); });
  app.on('child-process-gone', (_e, d) => {
    if (d.reason !== 'clean-exit') diag.log('app.crash', { proc: d.type, name: d.name || d.serviceName || '', reason: d.reason, exitCode: d.exitCode });
    // the graphics process restarting (even "cleanly": it exits on purpose after a driver error): the window goes blank meanwhile
    else if (d.type === 'GPU') diag.log('app.gpu.restart', { reason: d.reason, exitCode: d.exitCode });
    // native Wayland whose graphics process keeps failing as it starts (21 times on Dec 11): XWayland from the next start
    if (d.type === 'GPU' && d.reason !== 'clean-exit') {
      const back = gpusetup.waylandCheck(waylandState, Date.now(), appStarted, process.argv.includes('--ozone-platform=wayland'));
      if (back) { diag.log('gpu.selfcheck', { step: 'XWayland from the next start', why: back.windowDrawNote }); try { require('../src/lib/config').saveConfig(back); } catch { /* read-only */ } }
    }
  });
  logDrawing(diag);
  watchChromiumLog(diag);
  // sleep and wake: the window crashed 20 s after the computer woke once (redrawing everything at once); the report needs to show it
  let sleptAt = 0;
  powerMonitor.on('suspend', () => { sleptAt = Date.now(); diag.log('app.suspend', {}); });
  powerMonitor.on('resume', () => diag.log('app.resume', sleptAt ? { asleepMin: Math.round((Date.now() - sleptAt) / 60000) } : {}));

  // The last run ended without quitting (the whole app crashed, was killed, or the computer went down)?
  if (SMOKE) return;
  const marker = path.join(require('../src/lib/config').dir, 'run.json');
  const { Crumbs, sample, trend, askHandles } = require('../src/lib/crumbs');
  const crumbs = new Crumbs(path.join(require('../src/lib/config').dir, 'crumbs.json'));
  const brief = (s) => s && { procs: s.procs.map(({ type, mb, fds, maps, handles }) => ({ type, mb, fds, maps, ...(handles != null ? { handles } : {}) })), server: s.node, shm: s.shm, live: s.live };
  try {
    const last = JSON.parse(fs.readFileSync(marker, 'utf8'));
    if (last && !last.clean) {
      diag.log('app.unclean', { lastStart: last.start, dumps: dumpsSince(last.start) });
      // what each process held in the last minutes before it went down, and what was growing
      const prev = crumbs.previous();
      if (prev && prev.list.length) {
        const end = prev.list[prev.list.length - 1];
        diag.log('app.crumbs', { lastSampleAgoS: Math.round((Date.now() - end.t) / 1000), minutes: Math.round((end.t - prev.list[0].t) / 60000), limits: prev.limits, last: brief(end), grew: trend(prev.list).slice(0, 6) });
      }
    }
  } catch { /* first run */ }
  let resLogged = 0, leakReloadAt = 0;
  setInterval(() => {
    const inMain = !!process.env.STREAMSNAP_SERVER_IN_MAIN;
    let s; try { const m = app.getAppMetrics(); askHandles(m.map((p) => p.pid)); s = sample(m, inMain ? process.memoryUsage() : serverStatus.mem, { live: inMain ? require('../src/lib/health').active() : serverStatus.live }); } catch { return; }
    crumbs.add(s);
    // A window leaking open files ran out at about 2,940 on Dec 13 (every request refused, then a crash): well before that, reload
    // it the way a crashed one is (it offers to carry on with what was playing), at most every 10 minutes.
    const tab = s.procs.find((p) => p.type === 'Tab');
    // (Windows: its handles, a few hundred to two thousand normally; the same leak would have been many thousands)
    if (tab && (tab.fds > 1500 || tab.maps > 20000 || tab.handles > 12000) && Date.now() - leakReloadAt > 600000) {
      leakReloadAt = Date.now();
      diag.log('app.leak', { proc: 'window', fds: tab.fds, maps: tab.maps, handles: tab.handles, mb: tab.mb });
      reload('resources');
    }
    // in the ordinary report too, every 5 minutes (what grows over an evening shows without a crash)
    if (Date.now() - resLogged >= 5 * 60000) { resLogged = Date.now(); diag.log('app.res', brief(s)); }
  }, 15000).unref();
  reportDumps(diag);
  const started = Date.now();
  const write = (clean) => { try { fs.writeFileSync(marker, JSON.stringify({ pid: process.pid, start: started, clean })); } catch { /* read-only */ } };
  write(false);
  markClean = () => write(true);
  app.on('will-quit', markClean);
}
/**
 * The window once grew to about 7 GB (with 3.6 GB of it swapped out) over a paused episode, ran the computer out of memory, crashed,
 * and took other apps (Steam's helper) down with it. Every 30 s: how much memory the window, the graphics process and the app hold
 * (RAM plus swap, from /proc where there is one) is logged once it's large, with what the page was doing, so a report shows what
 * grew; and a window past a limit is reloaded the way a crashed one is (it offers to carry on with what was playing).
 */
function watchMemory(diag, reload) {
  const os = require('os');
  const totalMB = os.totalmem() / 1048576;
  const WARN = Number(process.env.STREAMSNAP_MEM_WARN_MB) || Math.max(1200, totalMB * 0.1), LIMIT = Number(process.env.STREAMSNAP_MEM_LIMIT_MB) || Math.max(2500, totalMB * 0.25);   // (the variables: testing)
  const mbOf = (p) => {
    try {
      const st = fs.readFileSync(`/proc/${p.pid}/status`, 'utf8');
      const kb = (k) => Number((new RegExp(`^${k}:\\s+(\\d+)`, 'm').exec(st) || [])[1] || 0);
      return (kb('VmRSS') + kb('VmSwap')) / 1024;
    } catch { return ((p.memory && p.memory.workingSetSize) || 0) / 1024; }
  };
  let last = 0, peak = 0;
  setInterval(async () => {
    if (!win || win.isDestroyed()) return;
    const by = { window: 0, gpu: 0, app: 0, other: 0 };
    for (const p of app.getAppMetrics()) by[{ Tab: 'window', GPU: 'gpu', Browser: 'app' }[p.type] || 'other'] += mbOf(p);
    const now = Date.now(), w = by.window;
    peak = Math.max(peak, w);
    if (w < WARN && now - last < 10 * 60000) return;   // small: once every ten minutes, as a baseline
    last = now;
    // what the page was doing (a slow or frozen page answers nothing: the numbers above still go in)
    const page = await Promise.race([win.webContents.executeJavaScript(`(() => { const v = [...document.querySelectorAll('video')].find((x) => x.src || x.currentSrc);
      return { heapMB: Math.round(performance.memory.usedJSHeapSize / 1048576), nodes: document.getElementsByTagName('*').length, view: location.hash.split('/')[1] || 'home',
        video: v ? (v.id || 'video') : '', paused: v ? v.paused : null, bufferedS: v && v.buffered.length ? Math.round(v.buffered.end(v.buffered.length - 1) - v.buffered.start(0)) : 0,
        cues: v ? [...v.textTracks].reduce((n, t) => n + (t.cues ? t.cues.length : 0), 0) : 0, tracks: v ? v.textTracks.length : 0 }; })()`, true).catch(() => null), new Promise((r) => setTimeout(() => r(null), 3000))]);
    // (paused, with the loaded video kept for going on at once: that goes first)
    if (w > WARN && page && page.paused) win.webContents.executeJavaScript('typeof Player !== "undefined" && Player.rest && Player.rest(); 1', true).catch(() => {});
    const f = { windowMB: Math.round(w), gpuMB: Math.round(by.gpu), appMB: Math.round(by.app), otherMB: Math.round(by.other), peakMB: Math.round(peak), ...(page || { page: 'no answer' }) };
    diag.log(w > WARN ? 'app.mem.high' : 'app.mem', f);
    if (w > LIMIT) { diag.log('app.mem.reload', { windowMB: Math.round(w), limitMB: Math.round(LIMIT) }); peak = 0; reload('memory'); }
  }, 30000).unref();
}
/** Each crash dump not reported yet (last 7 days): where it crashed, for the diagnostics (lib/minidump.js). */
function reportDumps(diag) {
  const minidump = require('../src/lib/minidump');
  const seenFile = path.join(require('../src/lib/config').dir, 'crashes-seen.json');
  let seen = [];
  try { seen = JSON.parse(fs.readFileSync(seenFile, 'utf8')); } catch { /* none yet */ }
  const found = [];
  const walk = (d, depth) => {
    let list = []; try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      const f = path.join(d, e.name);
      if (e.isDirectory() && depth < 3) walk(f, depth + 1);
      else if (e.name.endsWith('.dmp') && !seen.includes(e.name)) { try { if (Date.now() - fs.statSync(f).mtimeMs < 7 * 86400000) found.push({ f, name: e.name }); } catch { /* gone */ } }
    }
  };
  try { walk(app.getPath('crashDumps'), 0); } catch { return; }
  for (const { f, name } of found.slice(0, 10)) {
    const d = minidump.read(f);
    seen.push(name);
    if (!d) continue;
    diag.log('app.crashdump', { proc: d.proc || '?', signal: d.signal, at: d.module + '+' + d.offset, when: d.at ? new Date(d.at).toISOString() : '', build: (d.buildId || '').slice(0, 40),
      stack: d.frames.map((x) => (x.module === 'electron' ? '' : x.module + '+') + x.offset).join(' ').slice(0, 400) });
  }
  try { fs.writeFileSync(seenFile, JSON.stringify(seen.slice(-200))); } catch { /* read-only */ }
}

function dumpsSince(t) {
  let n = 0;
  const walk = (d, depth) => {
    let list = []; try { list = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of list) {
      const f = path.join(d, e.name);
      if (e.isDirectory() && depth < 3) walk(f, depth + 1);
      else if (e.name.endsWith('.dmp')) { try { if (fs.statSync(f).mtimeMs >= t) n++; } catch { /* gone */ } }
    }
  };
  try { walk(app.getPath('crashDumps'), 0); } catch { /* no folder */ }
  return n;
}

/**
 * Windows: a Start menu entry for the portable app, as Linux gets an app-menu entry at every start (lib/desktop.js): made the first
 * time, and pointed at the new place when the folder was moved. Not when run from a source checkout (that's `electron` itself), or
 * with STREAMSNAP_NO_DESKTOP set.
 */
function ensureStartMenu() {
  if (process.platform !== 'win32' || !app.isPackaged || process.env.STREAMSNAP_NO_DESKTOP || SMOKE) return;
  try {
    const link = path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'StreamSnap.lnk');
    const want = { target: process.execPath, cwd: path.dirname(process.execPath), description: 'Movies, shows and Live TV', icon: ICO, iconIndex: 0, appUserModelId: APP_ID };
    let have = null; try { have = shell.readShortcutLink(link); } catch { /* none yet */ }
    if (have && have.target === want.target && have.icon === want.icon) return;
    shell.writeShortcutLink(link, have ? 'replace' : 'create', want);
  } catch { /* no Start menu folder: the app works without it */ }
}

// opened again: bring the window up (show it too: one that never appeared stayed hidden when StreamSnap was opened again)
app.on('second-instance', () => { if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); if (!win.isVisible()) win.show(); win.focus(); } });
app.on('window-all-closed', () => app.quit());
if (UNLOCK) app.whenReady().then(openVault).then((v) => { fs.writeSync(3, JSON.stringify(v)); app.exit(0); }).catch(() => app.exit(1));
else app.whenReady().then(() => { ensureStartMenu(); return start(); });
