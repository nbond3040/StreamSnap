#!/usr/bin/env node
'use strict';
const { spawn } = require('child_process');
const path = require('path');
const config = require('../src/lib/config');
const { createServer } = require('../src/server');
const { which } = require('../src/lib/player');
const { ensureDesktopEntry } = require('../src/lib/desktop');
const electronup = require('../src/lib/electronup');
const ROOT = path.join(__dirname, '..'), RESTART = 75;   // the exit code with which the app asks to be started again (after an update, Settings' "Restart now")

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : fallback;
};
if (args.includes('--help') || args.includes('-h')) {
  console.log('Usage: streamsnap [--port 7878] [--no-open] [--browser] [--install]\n  --install  add StreamSnap (with icon) to the app menu and exit\n  --no-open  only start the server\n  --browser  open in your default browser instead of an app window');
  process.exit(0);
}
if (args.includes('--install')) {
  console.log('Installed app-menu entry:', ensureDesktopEntry() || '(not supported on this OS)');
  process.exit(0);
}
if (!process.env.STREAMSNAP_NO_DESKTOP) ensureDesktopEntry(); // keeps the menu entry and icon current
const port = Number(opt('--port', process.env.STREAMSNAP_PORT || 7878));
const BROWSERS = ['google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser', 'brave-browser', 'microsoft-edge', 'vivaldi'];

/** Open the UI in a dedicated, chrome-less app window (Chromium --app mode) when one is installed. */
function openWindow(url) {
  if (process.platform === 'win32') {
    spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, stdio: 'ignore' })
      .on('error', () => console.error('Open', url)).unref();
    return null;
  }
  const bin = !args.includes('--browser') && BROWSERS.map(name => which(name)).find(Boolean);
  if (!bin) {
    spawn('xdg-open', [url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref();
    return null;
  }
  return spawn(bin, [
    `--app=${url}`, `--user-data-dir=${path.join(config.dir, 'window-profile')}`, '--class=streamsnap',
    '--window-size=1360,860', '--autoplay-policy=no-user-gesture-required',
    '--enable-features=VaapiVideoDecoder,VaapiVideoDecodeLinuxGL,VaapiIgnoreDriverChecks', '--ignore-gpu-blocklist', '--no-first-run', '--no-default-browser-check',
  ], { stdio: 'ignore' });
}

/** Native window via Electron when it's installed (npm install). Retries without the sandbox if the OS blocks it. */
function runElectron() {
  let electron;
  try { electron = require('electron'); } catch { return false; }
  if (typeof electron !== 'string' || args.includes('--browser')) return false;
  const main = path.join(__dirname, '..', 'desktop', 'main.cjs');
  const launch = (extra, x11 = false) => {
    const started = Date.now();
    // No system core dumps (Chromium's own crash dump, a few MB, is still written and read into the diagnostics): a crashed window
    // stayed frozen for a minute or more while the system wrote ~120 MB of it, before StreamSnap could reload it.
    // STREAMSNAP_COREDUMPS=1 keeps them.
    const cmd = process.platform !== 'linux' || process.env.STREAMSNAP_COREDUMPS ? [electron, []] : ['/bin/sh', ['-c', 'ulimit -c 0 2>/dev/null; exec "$0" "$@"', electron]];
    // native Wayland when Settings asks for it (it has to be given before Chromium starts)
    // (x11: native Wayland failed to start here, so XWayland, named explicitly so the app doesn't switch itself back)
    const cfg = config.loadConfig(), wl = process.platform === 'linux' && process.env.WAYLAND_DISPLAY && cfg.windowSystem === 'wayland';
    // (always said: Electron picks native Wayland by itself since version 38, and on a laptop with two graphics chips its window failed there)
    const ozone = process.platform !== 'linux' ? [] : wl && !x11 ? ['--ozone-platform=wayland'] : ['--ozone-platform=x11'];
    // Chromium's messages also go to chromium.log (the app counts the ones that matter into its diagnostics); started fresh each launch
    const clog = path.join(config.dir, 'chromium.log');
    let logOut = null; try { require('fs').mkdirSync(config.dir, { recursive: true }); logOut = require('fs').createWriteStream(clog, { flags: 'w' }); } catch { /* read-only */ }
    const tty = process.stdout.isTTY || process.env.STREAMSNAP_LOG;
    const child = spawn(cmd[0], [...cmd[1], '--class=streamsnap', ...ozone, ...extra, main], { stdio: [tty ? 'inherit' : 'ignore', 'inherit', 'pipe'], env: { ...process.env, STREAMSNAP_PORT: String(port), STREAMSNAP_LAUNCHER: '1', STREAMSNAP_NODE: process.execPath, ...(logOut ? { STREAMSNAP_CHROMIUM_LOG: clog } : {}) } });
    let logged = 0;
    child.stderr.on('data', (d) => { process.stderr.write(d); if (logOut && logged < 20e6) { logged += d.length; logOut.write(d); } });
    child.on('exit', (code, signal) => {
      if (code === RESTART) { spawn(process.execPath, [__filename, ...args], { detached: true, stdio: 'inherit' }).unref(); process.exit(0); }   // (this file too may be a new one now)
      const early = (code || signal) && Date.now() - started < 8000;
      if (early && process.platform === 'linux' && !extra.length) return launch(['--no-sandbox'], x11); // userns/SUID sandbox unavailable
      if (early && wl && !x11) { console.error('StreamSnap: native Wayland failed to start; using XWayland'); return launch(extra, true); }
      process.exit(code || 0);
    });
  };
  launch([]);
  return true;
}

/** A `git pull` that asks for a newer Electron: fetched before the window opens (a few seconds to a minute), with a word on the desktop
 *  about why nothing is on screen yet. If it can't be had now, the one that's here is used and the next start tries again. */
async function currentElectron() {
  const say = (text) => { console.log('StreamSnap:', text); if (process.platform === 'linux' && !process.stdout.isTTY) spawn('notify-send', ['-a', 'StreamSnap', '-i', path.join(ROOT, 'public', 'icons', '128.png'), 'StreamSnap', text], { stdio: 'ignore' }).on('error', () => {}).unref(); };
  try {
    const to = await electronup.ensure(ROOT, { log: (step) => { if (step === 'start') say('Finishing an update. The window opens in a moment.'); } });
    if (to) console.log(`StreamSnap: now in Electron ${to}`);
  } catch (e) { console.error('StreamSnap: could not get the newer Electron:', e.message); }
}

if (args.includes('--no-open') || args.includes('--browser')) serve();
else currentElectron().then(() => { if (!runElectron()) serve(); });

/** Without the window there is no Electron to ask the password storage for the logins' key: a short one is started just for that. */
async function unlock() {
  const secrets = require('../src/lib/secrets'), { exists } = require('../desktop/vault.cjs');
  if (!exists(config.dir)) return;
  let electron = ''; try { electron = require('electron'); } catch { /* not installed */ }
  const v = typeof electron !== 'string' || !electron ? null : await new Promise((resolve) => {
    const child = spawn(electron, [...(process.platform === 'linux' ? ['--ozone-platform=headless', '--no-sandbox'] : []), path.join(ROOT, 'desktop', 'main.cjs'), '--unlock-vault'], { stdio: ['ignore', 'ignore', 'ignore', 'pipe'] });
    let out = ''; child.stdio[3].on('data', (d) => { out += d; });
    const t = setTimeout(() => { console.log('Waiting for the password storage (it may be asking for its password)…'); }, 4000), stop = setTimeout(() => child.kill('SIGKILL'), 120000);
    child.on('error', () => resolve(null)); child.on('close', () => { clearTimeout(t); clearTimeout(stop); try { resolve(JSON.parse(out)); } catch { resolve(null); } });
  });
  secrets.unlock(v || { status: 'locked', reason: electron ? 'the password storage didn’t answer' : 'opening them needs Electron (npm install)' });
  if (secrets.report().status !== 'sealed') console.error(`StreamSnap: your saved logins stay locked: ${secrets.report().reason}`);
}

async function serve() {
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => process.exit(0));   // (so that what's kept for rewinding goes with it: lib/livetape.js)
  await unlock();
  const server = createServer(port);
  server.listen(port, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${port}/`;
    console.log(`StreamSnap running at ${url}`);
    if (args.includes('--no-open')) return;
    const win = openWindow(url);
    // Closing the app window quits StreamSnap, like a normal desktop app.
    if (win) win.on('exit', () => { server.closeAllConnections(); process.exit(0); });
  }).on('error', (e) => {
    console.error(e.code === 'EADDRINUSE' ? `Port ${port} is already in use (is StreamSnap already running?)` : e.message);
    process.exit(1);
  });
}
