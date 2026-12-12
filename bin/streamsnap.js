#!/usr/bin/env node
'use strict';
const { spawn } = require('child_process');
const path = require('path');
const config = require('../src/lib/config');
const { createServer } = require('../src/server');
const { which } = require('../src/lib/player');
const { ensureDesktopEntry } = require('../src/lib/desktop');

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
    const ozone = !wl ? [] : x11 ? ['--ozone-platform=x11'] : ['--ozone-platform=wayland'];
    // Chromium's messages also go to chromium.log (the app counts the ones that matter into its diagnostics); started fresh each launch
    const clog = path.join(config.dir, 'chromium.log');
    let logOut = null; try { require('fs').mkdirSync(config.dir, { recursive: true }); logOut = require('fs').createWriteStream(clog, { flags: 'w' }); } catch { /* read-only */ }
    const tty = process.stdout.isTTY || process.env.STREAMSNAP_LOG;
    const child = spawn(cmd[0], [...cmd[1], '--class=streamsnap', ...ozone, ...extra, main], { stdio: [tty ? 'inherit' : 'ignore', 'inherit', 'pipe'], env: { ...process.env, STREAMSNAP_PORT: String(port), ...(logOut ? { STREAMSNAP_CHROMIUM_LOG: clog } : {}) } });
    let logged = 0;
    child.stderr.on('data', (d) => { process.stderr.write(d); if (logOut && logged < 20e6) { logged += d.length; logOut.write(d); } });
    child.on('exit', (code, signal) => {
      const early = (code || signal) && Date.now() - started < 8000;
      if (early && process.platform === 'linux' && !extra.length) return launch(['--no-sandbox'], x11); // userns/SUID sandbox unavailable
      if (early && wl && !x11) { console.error('StreamSnap: native Wayland failed to start; using XWayland'); return launch(extra, true); }
      process.exit(code || 0);
    });
  };
  launch([]);
  return true;
}

if (!args.includes('--no-open') && runElectron()) return;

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
