'use strict';
/* The Electron a source checkout runs in (node_modules/electron), kept at the version package.json asks for.

   `git pull` changes package.json but not what's installed: StreamSnap then went on in the old Electron until someone ran npm. Now
   the launcher (bin/streamsnap.js) looks at every start. A new version is put together beside the installed one, started once to see
   that it runs here, and only then takes its place: with no network, or a download that breaks off, the old one is still there.
   Only the folders the new installation has are replaced (anything else in node_modules stays). */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const nums = (v) => String(v || '').replace(/^[^\d]*/, '').split('.').map((x) => parseInt(x, 10) || 0);
const older = (a, b) => { const x = nums(a), y = nums(b); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0); return false; };
const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const json = (s) => { try { return JSON.parse(s); } catch { return {}; } };

/** What package.json asks for, e.g. '45.8.2' (of '^45.8.2'). */
const wanted = (pkg) => ((pkg.optionalDependencies || {}).electron || (pkg.dependencies || {}).electron || '').replace(/^[^\d]*/, '');
/** The version installed under `root`, or '' (the package without its program counts as none). */
const installed = (root) => read(path.join(root, 'node_modules', 'electron', 'dist', 'version')).trim().replace(/^v/, '');
/** Does what's installed do for `pkg`? (the same major version, and not older) */
const good = (have, want) => !want || (!!have && nums(have)[0] === nums(want)[0] && !older(have, want));

function run(cmd, args, opts = {}, onLine = () => {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...opts });
    let tail = '';
    const take = (d) => { tail = (tail + d).slice(-1500); onLine(String(d)); };
    p.stdout.on('data', take); p.stderr.on('data', take);
    const t = opts.timeout ? setTimeout(() => p.kill('SIGKILL'), opts.timeout) : null;
    p.on('error', (e) => { clearTimeout(t); reject(e); });
    p.on('close', (code) => { clearTimeout(t); code === 0 ? resolve(tail) : reject(new Error(`${path.basename(String(cmd))} ${args[0] || ''} failed (${code}): ${tail.trim().split('\n').slice(-3).join(' ').slice(0, 300)}`)); });
  });
}

const stagingDir = (root) => path.join(root, '.electron-new');
/** The version put together and waiting to take its place, or ''. */
const staged = (root) => (fs.existsSync(path.join(stagingDir(root), 'ready')) ? installed(stagingDir(root)) : '');

/**
 * Put the Electron that `pkg` (package.json's text) and `lock` (package-lock.json's text) ask for together beside the installed one.
 * node: the Node program to use (npm is looked for beside it first). Throws when it can't; nothing installed has changed then.
 */
async function stage(root, { pkg = read(path.join(root, 'package.json')), lock = read(path.join(root, 'package-lock.json')), node = process.execPath, log = () => {} } = {}) {
  const dir = stagingDir(root), want = wanted(json(pkg));
  if (staged(root) && good(staged(root), want)) return staged(root);
  fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
  try {
    fs.writeFileSync(path.join(dir, 'package.json'), pkg); if (lock) fs.writeFileSync(path.join(dir, 'package-lock.json'), lock);
    const env = { ...process.env, PATH: `${path.dirname(node)}${path.delimiter}${process.env.PATH || ''}` }; delete env.ELECTRON_RUN_AS_NODE;
    const win = process.platform === 'win32';
    log('installing');
    await run(win ? 'npm.cmd' : 'npm', [lock ? 'ci' : 'install', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: dir, env, shell: win, timeout: 5 * 60000 });
    log('downloading');
    await run(node, [path.join(dir, 'node_modules', 'electron', 'install.js')], { cwd: dir, env, timeout: 15 * 60000 });   // (checks the download against the package's own checksums)
    const have = installed(dir);
    if (!good(have, want)) throw new Error(`got Electron ${have || 'nothing'}, wanted ${want}`);
    // does it start here? (a library the system lacks shows now, not after the old one is gone)
    const exe = path.join(dir, 'node_modules', 'electron', 'dist', read(path.join(dir, 'node_modules', 'electron', 'path.txt')).trim() || 'electron');
    await run(exe, ['-e', 'process.exit(process.versions.electron ? 0 : 1)'], { env: { ...env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 60000 });
    fs.writeFileSync(path.join(dir, 'ready'), have);
    return have;
  } catch (e) { fs.rmSync(dir, { recursive: true, force: true }); throw e; }
}

/** Put the staged one in place. Not while StreamSnap runs in the installed one: its helper programs are started from those files. */
function swap(root) {
  const dir = stagingDir(root), from = path.join(dir, 'node_modules'), to = path.join(root, 'node_modules'), old = path.join(dir, 'old');
  if (!staged(root)) return false;
  fs.mkdirSync(to, { recursive: true });
  const moves = [];
  for (const n of fs.readdirSync(from)) {
    if (n.startsWith('.')) continue;
    if (n.startsWith('@')) for (const m of fs.readdirSync(path.join(from, n))) moves.push(path.join(n, m)); else moves.push(n);
  }
  const done = [];
  try {
    for (const m of moves) {
      const had = fs.existsSync(path.join(to, m));
      if (had) { fs.mkdirSync(path.dirname(path.join(old, m)), { recursive: true }); fs.renameSync(path.join(to, m), path.join(old, m)); }
      done.push([m, had]);
      fs.mkdirSync(path.dirname(path.join(to, m)), { recursive: true }); fs.renameSync(path.join(from, m), path.join(to, m));
    }
  } catch (e) {   // as it was
    for (const [m, had] of done.reverse()) { try { fs.rmSync(path.join(to, m), { recursive: true, force: true }); if (had) fs.renameSync(path.join(old, m), path.join(to, m)); } catch { /* the next start tries again */ } }
    throw e;
  }
  fs.rmSync(dir, { recursive: true, force: true });
  return true;
}

/** At start: is what's installed what package.json asks for? If not, get it. Returns the version it moved to, or '' (nothing to do). */
async function ensure(root, { log = () => {}, node } = {}) {
  const want = wanted(json(read(path.join(root, 'package.json')))), have = installed(root);
  if (good(have, want)) { if (fs.existsSync(stagingDir(root)) && !good(staged(root), want)) fs.rmSync(stagingDir(root), { recursive: true, force: true }); return ''; }
  // (never installed at all: StreamSnap runs in a browser window by choice, or packaging/install.sh hasn't been run)
  if (!have && !fs.existsSync(path.join(root, 'node_modules', 'electron')) && !staged(root)) return '';
  if (!staged(root) || !good(staged(root), want)) { log('start', { have, want }); await stage(root, { log, node }); }
  swap(root);
  return installed(root);
}

module.exports = { wanted, installed, good, older, staged, stagingDir, stage, swap, ensure };
