'use strict';
/* StreamSnap updating itself, watched for real: the app is started, told that there is a newer version (a stand-in for GitHub on this
   computer), asked to install it, and has to come back by itself as that version with everything else in its folder untouched.

     node packaging/update-check.js git                          a source checkout, as on Linux (needs `npm ci` done here, and a display)
     node packaging/update-check.js zip <StreamSnap folder>      the portable Windows folder, unpacked (it is updated in place)

   The new version is a copy of the same files with the version number 9.9.9. Used by .github/workflows/windows.yml. */
const { spawn, execFileSync } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const [how, folder] = process.argv.slice(2), ROOT = path.join(__dirname, '..'), APP = 8992, NEW = '9.9.9';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'streamsnap-update-')), home = path.join(tmp, 'home');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const api = async (p, body) => { const r = await fetch(`http://127.0.0.1:${APP}/api${p}`, { signal: AbortSignal.timeout(20000), ...(body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}) }); return r.json(); };
const until = async (what, fn, secs) => { const t = Date.now(); for (;;) { const v = await Promise.resolve().then(fn).catch(() => null); if (v) { console.log(`ok   ${what} (${((Date.now() - t) / 1000).toFixed(1)} s)`); return v; } if (Date.now() - t > secs * 1000) throw new Error(`${what}: not after ${secs} s`); await sleep(250); } };
const env = { ...process.env, STREAMSNAP_HOME: home, STREAMSNAP_PORT: String(APP), STREAMSNAP_NO_DESKTOP: '1', STREAMSNAP_NO_SWEEP: '1', STREAMSNAP_UPDATE_AFTER: '86400000' };
const renumber = (dir) => { const f = path.join(dir, 'package.json'), p = JSON.parse(fs.readFileSync(f, 'utf8')); const was = p.version; p.version = NEW; fs.writeFileSync(f, JSON.stringify(p, null, 2) + '\n'); return was; };
let stop = () => {};

async function checkout() {
  // this working copy as it is now, published in a repository of its own, and a clone of that with the Electron installed here
  const origin = path.join(tmp, 'origin'), copy = path.join(tmp, 'copy'), git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=check', '-c', 'user.email=check@localhost', '-c', 'commit.gpgsign=false', ...a], { cwd, encoding: 'utf8' });
  for (const f of git(ROOT, 'ls-files', '-co', '--exclude-standard', '-z', '--', '.', ':!mobile').split('\0').filter(Boolean)) if (fs.existsSync(path.join(ROOT, f))) { fs.mkdirSync(path.dirname(path.join(origin, f)), { recursive: true }); fs.copyFileSync(path.join(ROOT, f), path.join(origin, f)); }
  git(origin, 'init', '-q', '-b', 'main'); git(origin, 'add', '.'); git(origin, 'commit', '-q', '-m', 'Now');
  git(tmp, 'clone', '-q', origin, copy); fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(copy, 'node_modules')); fs.writeFileSync(path.join(copy, 'mine.txt'), 'mine');
  // (everything started from the copy, also after it has started itself again)
  stop = () => { for (const d of fs.readdirSync('/proc').filter((x) => /^\d+$/.test(x) && Number(x) !== process.pid)) try { if (fs.readFileSync(`/proc/${d}/cmdline`, 'utf8').includes(copy) || fs.readFileSync(`/proc/${d}/environ`, 'utf8').includes(`STREAMSNAP_HOME=${home}`)) process.kill(Number(d), 'SIGKILL'); } catch { /* gone */ } };
  spawn(process.execPath, [path.join(copy, 'bin', 'streamsnap.js')], { env, stdio: 'ignore', cwd: copy, detached: true }).unref();
  const was = JSON.parse(fs.readFileSync(path.join(copy, 'package.json'), 'utf8')).version;
  return { was, dir: copy, publish: () => { renumber(origin); git(origin, 'commit', '-qam', 'A new version'); } };
}

async function portable() {
  const dir = path.resolve(folder), next = path.join(tmp, 'StreamSnap'), zip = path.join(tmp, 'new.zip');
  fs.cpSync(dir, next, { recursive: true }); const was = renumber(path.join(next, 'resources', 'app'));
  execFileSync(path.join(process.env.SystemRoot, 'System32', 'tar.exe'), ['-a', '-cf', zip, 'StreamSnap'], { cwd: tmp });   // (.zip by its name)
  fs.rmSync(next, { recursive: true, force: true }); fs.writeFileSync(path.join(dir, 'mine.txt'), 'mine');
  const hash = crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex'); let out = false;
  const server = http.createServer((q, r) => {
    if (q.url === '/zip') { r.setHeader('content-length', fs.statSync(zip).size); return fs.createReadStream(zip).pipe(r); }
    r.setHeader('content-type', 'application/json');
    r.end(JSON.stringify(out ? { tag_name: `v${NEW}`, body: '- A new version', html_url: 'https://github.com/x', assets: [{ name: 'StreamSnap-Windows-x64.zip', size: fs.statSync(zip).size, digest: `sha256:${hash}`, browser_download_url: `http://127.0.0.1:${server.address().port}/zip` }] } : { tag_name: `v${was}` }));
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  stop = () => { try { execFileSync('taskkill', ['/F', '/IM', 'StreamSnap.exe'], { stdio: 'ignore' }); } catch { /* gone */ } };
  spawn(path.join(dir, 'StreamSnap.exe'), [`--user-data-dir=${path.join(tmp, 'user data')}`], { env: { ...env, STREAMSNAP_RELEASES_URL: `http://127.0.0.1:${server.address().port}/latest` }, stdio: 'ignore', detached: true }).unref();
  return { was, dir, publish: () => { out = true; } };
}

async function main() {
  const c = await (how === 'zip' ? portable() : checkout());
  await until('it is up', async () => (await api('/update')).current === c.was, 60);
  let s = await api('/update/check', {}); if (s.status !== 'current' || s.kind !== how) throw new Error(`before: ${JSON.stringify(s)}`);
  console.log('ok   nothing newer yet');
  c.publish(); s = await api('/update/check', {});
  if (s.status !== 'available' || s.version !== NEW) throw new Error(`a new version is out: ${JSON.stringify(s)}`);
  console.log('ok   it sees the new version'); await api('/update/install', {});
  let last = '';
  s = await until(`it comes back as ${NEW}`, async () => { const x = await api('/update').catch(() => null); if (x && x.status !== last) { last = x.status; console.log(`     ${last}${x.error ? `: ${x.error}` : ''}`); } if (x && x.status === 'failed') { last = 'failed'; return x; } return x && x.current === NEW && x; }, 240);
  if (s.current !== NEW) throw new Error(s.error);
  if (!s.updated || s.updated.from !== c.was || s.updated.to !== NEW) throw new Error(`it doesn’t say what it moved from: ${JSON.stringify(s.updated)}`);
  if (fs.readFileSync(path.join(c.dir, 'mine.txt'), 'utf8') !== 'mine') throw new Error('something of the owner’s in the folder is gone');
  if (how === 'zip') await until('the old files are gone', () => !fs.existsSync(path.join(c.dir, '.update')), 60);
  console.log('UPDATE OK');
}
main().then(() => 0, (e) => { console.error('FAILED', e.message); try { console.error(fs.readFileSync(path.join(home, 'last-update.log'), 'latin1')); } catch { /* not that far */ } try { for (const f of fs.readdirSync(path.join(home, 'logs'))) console.error(fs.readFileSync(path.join(home, 'logs', f), 'utf8').split('\n').filter((l) => /"(update|app)\./.test(l)).slice(-10).join('\n')); } catch { /* no log */ } return 1; })
  .then(async (code) => { stop(); await sleep(1500); try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch { /* still closing */ } process.exit(code); });
