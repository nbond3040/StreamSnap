'use strict';
/* StreamSnap's own updates: is there a newer version, and putting it in place.

   How depends on how StreamSnap was installed:
   - 'git', a source checkout (the way packaging/install.sh sets it up on Linux): what a `git pull` would bring. Only ever a plain step
     forward (no merges, nothing of the owner's thrown away), and the new Electron, if it needs one, is fetched and tried first;
   - 'zip', the portable Windows folder: the ZIP of the newest release on GitHub (in StreamSnap-Downloads, a repository of its own that
     anyone can read: the one with the code is private), checked against the SHA-256 GitHub lists for it. A
     running program can't be replaced, so a small script does that once StreamSnap has closed (SWAP below) and starts it again;
   - 'page', everything else (RPM, AppImage, Flatpak, a folder that can't be written to): says so, with the download page.
   Two halves: prepare() does everything slow and changes nothing that is in use; finish() puts it in place and restarts, at a moment
   when nothing is playing or recording (or when told to). */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const electronup = require('./electronup');
const diag = require('./diag');
const host = require('./host');

const HERE = path.join(__dirname, '..', '..');
const LATEST = process.env.STREAMSNAP_RELEASES_URL || 'https://api.github.com/repos/nbond3040/StreamSnap-Downloads/releases/latest';   // (the variable: testing)
const PAGE = 'https://github.com/nbond3040/StreamSnap-Downloads/releases/latest';
const ZIP = 'StreamSnap-Windows-x64.zip';
const EVERY = 6 * 3600000;
const read = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch { return ''; } };
const json = (s) => { try { return JSON.parse(s) || {}; } catch { return {}; } };
/** An error whose words are for the person reading Settings. */
class Plain extends Error {}

function run(cmd, args, { timeout = 60000, ...opts } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, ...opts });
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; }); p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
    const t = setTimeout(() => p.kill('SIGKILL'), timeout);
    p.on('error', (e) => { clearTimeout(t); reject(e); });
    p.on('close', (code) => { clearTimeout(t); if (code === 0) resolve(out); else reject(Object.assign(new Error(err.trim().split('\n').pop().slice(0, 200) || `stopped (${code})`), { stderr: err })); });
  });
}

/** The lines of a release's notes that say what changed: its list, without the marks and what is only new on the phone. */
const notesOf = (body) => String(body || '').split('\n').map((l) => /^\s*[-*]\s+(?!Phone:)(?:Computer:\s*)?(.+)$/.exec(l)).filter(Boolean).map((m) => m[1].replace(/\*\*|`/g, '').trim()).filter(Boolean).slice(0, 20).map((l) => l[0].toUpperCase() + l.slice(1));

/**
 * What puts a new Windows folder in place once StreamSnap has closed. Entry by entry inside the folder (the folder itself may be open in
 * Explorer, and anything else kept in it stays), all of it or none: a file that is still in use puts everything back and tries again.
 * Paths come in the environment, so their letters don't depend on the script's encoding.
 */
const SWAP = String.raw`$ErrorActionPreference = 'Stop'
$app = $env:STREAMSNAP_SWAP; $new = [IO.Path]::Combine($app, '.update\new\StreamSnap'); $old = [IO.Path]::Combine($app, '.update\old')
$argline = $env:STREAMSNAP_SWAP_ARGS
Write-Output ('swap ' + $PSVersionTable.PSVersion + ' ' + $app)
try { Wait-Process -Id ([int]$env:STREAMSNAP_SWAP_PID) -Timeout 60 } catch { }
function Move-Entry($from, $to) { if ([IO.Directory]::Exists($from)) { [IO.Directory]::Move($from, $to) } else { [IO.File]::Move($from, $to) } }
function Test-Entry($p) { [IO.Directory]::Exists($p) -or [IO.File]::Exists($p) }
$ok = $false
for ($try = 0; $try -lt 60 -and -not $ok; $try++) {
  $done = New-Object System.Collections.ArrayList
  try {
    [void][IO.Directory]::CreateDirectory($old)
    foreach ($e in [IO.Directory]::GetFileSystemEntries($new)) {
      $n = [IO.Path]::GetFileName($e); $to = [IO.Path]::Combine($app, $n); $keep = [IO.Path]::Combine($old, $n)
      if (Test-Entry $to) { Move-Entry $to $keep; [void]$done.Add(@($keep, $to)) }
      Move-Entry $e $to; [void]$done.Add(@($to, $e))
    }
    $ok = $true
  } catch {
    if ($try % 10 -eq 0) { Write-Output ('try ' + $try + ': ' + $_) }
    for ($i = $done.Count - 1; $i -ge 0; $i--) { try { Move-Entry $done[$i][0] $done[$i][1] } catch { } }
    [Threading.Thread]::Sleep(500)
  }
}
Write-Output ('in place: ' + $ok)
foreach ($n in 'STREAMSNAP_SWAP', 'STREAMSNAP_SWAP_PID', 'STREAMSNAP_SWAP_ARGS', 'STREAMSNAP_SWAP_FILE', 'STREAMSNAP_SWAP_LOG', 'ELECTRON_RUN_AS_NODE') { [Environment]::SetEnvironmentVariable($n, $null) }
$exe = [IO.Path]::Combine($app, 'StreamSnap.exe')
$go = New-Object System.Diagnostics.ProcessStartInfo($exe, [string]$argline)
$go.WorkingDirectory = $app; $go.UseShellExecute = $false
[void][System.Diagnostics.Process]::Start($go)
Write-Output 'started'
if ($ok) { try { [IO.Directory]::Delete([IO.Path]::Combine($app, '.update'), $true) } catch { } }
`;

/** @param o  root: StreamSnap's own folder (the one with package.json); dir: where the settings are; busy(): what would be interrupted
 *            ('' when nothing); latest: the address of the newest release; node: the Node program the launcher runs in */
function create(o = {}) {
  const root = o.root || HERE, dir = o.dir || require('./config').dir, latest = o.latest || LATEST;
  const node = o.node || process.env.STREAMSNAP_NODE || process.execPath, busy = o.busy || (() => ''), restart = o.restart || ((swap) => host.restart(swap));
  const current = json(read(path.join(root, 'package.json'))).version || '';
  const win = o.win !== undefined ? o.win : process.platform === 'win32';
  const appDir = path.resolve(root, '..', '..');   // (…\StreamSnap\resources\app)
  const updating = path.join(appDir, '.update');
  const file = path.join(dir, 'updated.json');
  // (never a question: not in a terminal, and not the desktop's own password window, which would come up out of nowhere)
  const git = (...args) => run('git', ['-C', root, ...args], { env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes', LC_ALL: 'C' } });

  const kind = (() => {
    if (fs.existsSync(path.join(root, '.git'))) return 'git';
    if (win && fs.existsSync(path.join(appDir, 'StreamSnap.exe'))) { try { fs.accessSync(appDir, fs.constants.W_OK); const t = path.join(appDir, `.w${process.pid}`); fs.writeFileSync(t, ''); fs.unlinkSync(t); return 'zip'; } catch { /* Program Files, a read-only drive */ } }
    return 'page';
  })();
  // status: idle | checking | current | available | preparing | ready | restarting | failed
  const state = { kind, current, status: 'idle', version: '', notes: [], page: PAGE, checkedAt: 0, step: '', part: null, error: '', waiting: '', updated: null };
  let found = null, working = null;

  // after an update: what it was (said once in the window, and kept for Settings). Not the version it should be: it didn't go in
  const last = json(read(file));
  if (last.at) {
    if (last.kind === 'zip' && last.to !== current) { Object.assign(state, { status: 'failed', error: 'The last update couldn’t be put in place: a file was still in use. Nothing has changed. Close other StreamSnap windows and try again.' }); try { fs.unlinkSync(file); } catch { /* read-only */ } }
    else state.updated = { at: last.at, from: last.from, to: last.to, notes: last.notes || [] };
  }
  if (kind === 'zip' && state.status !== 'failed') fs.rm(updating, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }, () => {});

  const fail = (e, step) => {
    const text = e instanceof Plain ? e.message
      : /could not read (Username|Password)|Authentication failed|Permission denied \(|Repository not found|returned error: 40[13]/i.test(`${e.message} ${e.stderr || ''}`) ? 'GitHub didn’t let this computer in, because StreamSnap’s code is private. Sign in once with “gh auth login” in a terminal, then try again.'
      : /resolve host|ENOTFOUND|EAI_AGAIN|ECONN|fetch failed|timed? ?out|unable to access|network/i.test(`${e.message} ${e.cause && e.cause.code} ${e.stderr || ''}`) ? 'GitHub couldn’t be reached. Check the internet connection and try again.'
      : /ENOSPC|No space/i.test(`${e.message} ${e.stderr || ''}`) ? 'The disk is full.' : `The update didn’t work: ${String(e.message || e).replace(/https?:\/\/\S+/g, 'GitHub').slice(0, 160)}`;
    diag.log('update.fail', { kind, step, reason: text.slice(0, 160) });
    Object.assign(state, { status: 'failed', error: text, step: '', part: null });
  };

  async function lookGit() {
    let up; try { up = (await git('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}')).trim(); } catch { throw new Plain('This copy of StreamSnap doesn’t follow a branch on GitHub, so it can’t look for updates.'); }
    await git('fetch', '--quiet', '--no-tags');
    const to = (await git('rev-parse', '@{u}')).trim(), from = (await git('rev-parse', 'HEAD')).trim();
    const behind = Number(await git('rev-list', '--count', `HEAD..${to}`)), ahead = Number(await git('rev-list', '--count', `${to}..HEAD`));
    if (!behind) return null;
    if (ahead) throw new Plain(`This copy has changes of its own that ${up} doesn’t have, so it has to be updated by hand with git.`);
    const notes = (await git('log', '--no-merges', '--format=%s', `HEAD..${to}`)).trim().split('\n').filter(Boolean);
    return { from, to, notes: notes.slice(0, 20), more: Math.max(0, notes.length - 20), version: json(await git('show', `${to}:package.json`)).version || current, count: behind };
  }
  async function lookRelease() {
    const r = await fetch(latest, { headers: { accept: 'application/vnd.github+json', 'user-agent': 'StreamSnap' }, signal: AbortSignal.timeout(20000) });
    if (r.status === 404) return null;   // (nothing published yet)
    if (!r.ok) throw new Plain(r.status === 403 || r.status === 429 ? 'GitHub is limiting requests from this network. Try again in an hour.' : `GitHub answered with an error (${r.status}).`);
    const rel = await r.json(), version = String(rel.tag_name || '').replace(/^v/, '');
    if (!/^\d+\.\d+\.\d+$/.test(version) || !electronup.older(current, version)) return null;
    const asset = (rel.assets || []).find((a) => a.name === ZIP && a.state !== 'starter');
    if (kind === 'zip' && !asset) return null;   // (still being built)
    return { version, notes: notesOf(rel.body), page: /^https:\/\/github\.com\//.test(rel.html_url || '') ? rel.html_url : PAGE, asset };
  }

  /** Look for a newer version. Never throws: the outcome is in state(). */
  async function check() {
    if (working || ['preparing', 'ready', 'restarting'].includes(state.status)) return state;
    const before = state.status; state.status = 'checking'; state.error = '';
    try {
      found = await (kind === 'git' ? lookGit() : lookRelease());
      state.checkedAt = Date.now();
      Object.assign(state, found ? { status: 'available', version: found.version, notes: found.notes, more: found.more || 0, page: found.page || PAGE } : { status: 'current', version: '', notes: [] });
      if (found || before !== 'current') diag.log('update.check', { kind, found: found ? found.count || 1 : 0, version: found ? found.version : current });
    } catch (e) { state.checkedAt = Date.now(); fail(e, 'check'); }
    return state;
  }

  async function prepareGit() {
    const show = (f) => git('show', `${found.to}:${f}`), pkg = await show('package.json'), needs = ((json(pkg).engines || {}).node || '').replace(/^[^\d]*/, '');
    if (needs) {
      const have = (await run(node, ['-p', 'process.versions.node'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }).catch(() => '')).trim();
      if (have && electronup.older(have, needs)) throw new Plain(`The new version needs Node.js ${needs} or newer, and this computer has ${have}. Update Node.js first.`);
    }
    // files changed here that the update changes too: git would refuse, after everything else was done
    const lines = async (...a) => (await git(...a)).split('\n').map((l) => l.trim()).filter(Boolean);
    const mine = new Set(await lines('diff', '--name-only', 'HEAD')), both = (await lines('diff', '--name-only', 'HEAD', found.to)).filter((f) => mine.has(f));
    const own = both.filter((f) => f !== 'package-lock.json');   // (npm rewrites that one by itself: finishGit keeps a copy)
    if (own.length) throw new Plain(`You’ve changed ${own.slice(0, 3).join(', ')}${own.length > 3 ? ` and ${own.length - 3} more` : ''} yourself, and the update changes ${own.length > 1 ? 'them' : 'it'} too. Update by hand with git.`);
    found.lock = both.includes('package-lock.json');
    const have = electronup.installed(root), want = electronup.wanted(json(pkg));
    if (have && !electronup.good(have, want)) {
      state.step = `Getting Electron ${want}, the part that draws the window`;
      await electronup.stage(root, { pkg, lock: await show('package-lock.json').catch(() => ''), node });
    }
  }
  async function finishGit() {
    const lock = path.join(root, 'package-lock.json'), kept = path.join(dir, 'package-lock.before-update.json');
    if (found.lock) { fs.copyFileSync(lock, kept); await git('checkout', '--quiet', '--', 'package-lock.json'); }
    try { await git('merge', '--ff-only', '--quiet', found.to); } catch (e) {
      if (found.lock) fs.copyFileSync(kept, lock);
      throw new Plain(`Git couldn’t put the update in place: ${e.message}`);
    }
  }

  async function prepareZip() {
    const a = found.asset, sum = /^sha256:([0-9a-f]{64})$/.exec(a.digest || '');
    if (!sum) throw new Plain('GitHub lists no checksum for this download, so it isn’t installed. Use the download page.');
    fs.rmSync(updating, { recursive: true, force: true }); fs.mkdirSync(path.join(updating, 'new'), { recursive: true });
    const zip = path.join(updating, 'new.zip');
    state.step = 'Downloading'; state.part = 0;
    const r = await fetch(a.browser_download_url, { headers: { 'user-agent': 'StreamSnap' } });
    if (!r.ok || !r.body) throw new Plain(`The download answered with an error (${r.status}).`);
    const hash = crypto.createHash('sha256'); let got = 0, at = Date.now();
    const quiet = setInterval(() => { if (Date.now() - at > 60000) r.body.cancel().catch(() => {}); }, 5000);
    try {
      await pipeline(Readable.fromWeb(r.body), async function* (src) { for await (const c of src) { hash.update(c); got += c.length; at = Date.now(); if (a.size) state.part = Math.min(1, got / a.size); yield c; } }, fs.createWriteStream(zip));
    } finally { clearInterval(quiet); }
    if (hash.digest('hex') !== sum[1]) throw new Plain('The download arrived damaged, so it wasn’t used. Try again.');
    state.step = 'Unpacking'; state.part = null;
    const sys = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32'), tar = path.join(sys, 'tar.exe');
    if (win && fs.existsSync(tar)) await run(tar, ['-xf', zip, '-C', path.join(updating, 'new')], { timeout: 10 * 60000 });
    else if (win) await run('powershell.exe', ['-NoProfile', '-Command', 'Expand-Archive -LiteralPath $env:SS_ZIP -DestinationPath $env:SS_TO -Force'], { timeout: 15 * 60000, env: { ...process.env, SS_ZIP: zip, SS_TO: path.join(updating, 'new') } });
    else await run('unzip', ['-q', zip, '-d', path.join(updating, 'new')], { timeout: 5 * 60000 });
    fs.unlinkSync(zip);
    const fresh = path.join(updating, 'new', 'StreamSnap'), got2 = json(read(path.join(fresh, 'resources', 'app', 'package.json'))).version;
    if (got2 !== found.version) throw new Plain('The download isn’t the version it says it is, so it wasn’t used.');
    // does it start on this computer? (asked before the old one is gone)
    if (win) await run(path.join(fresh, 'StreamSnap.exe'), ['-e', 'process.exit(process.versions.electron ? 0 : 1)'], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }).catch(() => { throw new Plain('The new version doesn’t start on this computer, so the old one stays.'); });
    fs.writeFileSync(path.join(updating, 'swap.ps1'), SWAP);
  }

  /** Everything up to the restart; then the restart too, unless something is playing or recording ('ready' then, with what it waits for). */
  async function install() {
    if (working) return state;
    if (state.status === 'ready') return finish();
    if (state.status !== 'available' && !(state.status === 'failed' && found)) throw new Plain('There is no update to install.');
    if (kind === 'page') throw new Plain('This kind of installation is updated from the download page.');
    const t = Date.now();
    Object.assign(state, { status: 'preparing', step: 'Getting ready', part: null, error: '', waiting: '' });
    working = (async () => {
      try {
        await (kind === 'git' ? prepareGit() : prepareZip());
        diag.log('update.ready', { kind, version: found.version, ms: Date.now() - t });
        Object.assign(state, { status: 'ready', step: '', part: null });
      } catch (e) { if (kind === 'zip') fs.rm(updating, { recursive: true, force: true }, () => {}); return fail(e, 'prepare'); }
      finally { working = null; }
      state.waiting = busy();
      if (!state.waiting) await finish();
    })();
    return state;
  }

  /** Put it in place and start again. */
  async function finish() {
    if (state.status !== 'ready') return state;
    Object.assign(state, { status: 'restarting', waiting: '' });
    try {
      if (kind === 'git') await finishGit();
      fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file, JSON.stringify({ at: Date.now(), kind, from: current, to: found.version, notes: found.notes }));
      diag.log('update.restart', { kind, version: found.version }); if (diag.flush) diag.flush();
      const done = restart(kind === 'zip' ? { dir: appDir, script: path.join(updating, 'swap.ps1') } : undefined);
      if (!done) Object.assign(state, { status: 'ready', waiting: 'you', error: '' });   // (the command line server: it's in place, started again by whoever runs it)
    } catch (e) { fail(e, 'finish'); }
    return state;
  }

  /** Look by itself: a while after the start, then every few hours. Not while something plays (it can wait, the picture can't). */
  function start(wanted) {
    let t;
    const again = (ms) => { t = setTimeout(async () => { if (!wanted()) return again(EVERY / 6); if (busy()) return again(10 * 60000); await check(); again(EVERY); }, ms); t.unref(); };
    again(Number(process.env.STREAMSNAP_UPDATE_AFTER) || 45000);
    return () => clearTimeout(t);
  }
  return { state: () => ({ ...state }), check, install, finish, start, idle: () => working };
}

module.exports = { create, notesOf, Plain, SWAP, ZIP };
