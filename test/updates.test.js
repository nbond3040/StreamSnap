'use strict';
// StreamSnap's own updates (src/lib/updates.js): a source checkout stepping forward, and the portable Windows folder's download.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const updates = require('../src/lib/updates');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-upd-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (d, files) => { for (const f in files) { fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true }); fs.writeFileSync(path.join(d, f), files[f]); } };
const pkg = (version, node = '>=18') => JSON.stringify({ name: 'streamsnap', version, engines: { node } });
let n = 0;
/** A published repository, a copy of it on this computer, and an updater for the copy. */
function checkout(o = {}) {
  const d = path.join(tmp, `c${n++}`), origin = path.join(d, 'origin'), root = path.join(d, 'copy'), dir = path.join(d, 'home');
  fs.mkdirSync(origin, { recursive: true }); fs.mkdirSync(dir);
  git(origin, 'init', '-q', '-b', 'main'); write(origin, { 'package.json': pkg('1.0.0'), 'package-lock.json': '{}\n', 'a.txt': 'one\n' });
  git(origin, 'add', '.'); git(origin, 'commit', '-q', '-m', 'First');
  git(d, 'clone', '-q', origin, root); git(root, 'config', 'core.autocrlf', 'false');
  const restarts = [], up = () => updates.create({ root, dir, node: process.execPath, busy: () => o.busy || '', restart: (s) => { restarts.push(s); return true; } });
  const publish = (msg, files) => { write(origin, files); git(origin, 'add', '.'); git(origin, 'commit', '-q', '-m', msg); };
  return { origin, root, dir, up, publish, restarts, o, at: (f) => fs.readFileSync(path.join(root, f), 'utf8') };
}

test('a checkout: nothing new, then what is new, then in place and restarted', async () => {
  const c = checkout(), u = c.up();
  assert.equal(u.state().kind, 'git');
  assert.equal((await u.check()).status, 'current');
  c.publish('Better buttons', { 'a.txt': 'two\n' }); c.publish('A new page', { 'package.json': pkg('1.1.0'), 'b.txt': 'x' });
  const s = await u.check();
  assert.deepEqual([s.status, s.version, s.notes], ['available', '1.1.0', ['A new page', 'Better buttons']]);
  assert.equal(c.at('a.txt'), 'one\n', 'looking changes nothing');
  await u.install(); await u.idle();
  assert.equal(u.state().status, 'restarting'); assert.equal(c.restarts.length, 1);
  assert.equal(c.at('a.txt'), 'two\n'); assert.equal(git(c.root, 'status', '--porcelain'), '');
  // the next start knows what it moved to
  const next = c.up().state();
  assert.deepEqual([next.updated.from, next.updated.to, next.updated.notes.length], ['1.0.0', '1.1.0', 2]);
});

test('while something plays or records it is made ready, and waits for the word', async () => {
  const c = checkout({ busy: 'recording' }), u = c.up();
  c.publish('Two', { 'a.txt': 'two\n' });
  await u.check(); await u.install(); await u.idle();
  assert.deepEqual([u.state().status, u.state().waiting, c.at('a.txt'), c.restarts.length], ['ready', 'recording', 'one\n', 0]);
  await u.install();
  assert.deepEqual([c.at('a.txt'), c.restarts.length], ['two\n', 1]);
});

test('what the owner changed is never thrown away', async () => {
  // npm rewrites package-lock.json by itself: a copy is kept and the update goes on
  const c = checkout(), u = c.up();
  fs.writeFileSync(path.join(c.root, 'package-lock.json'), 'mine\n'); fs.writeFileSync(path.join(c.root, 'notes.txt'), 'mine\n');
  c.publish('Two', { 'package-lock.json': '{"new":1}\n', 'a.txt': 'two\n' });
  await u.check(); await u.install(); await u.idle();
  assert.equal(c.at('package-lock.json'), '{"new":1}\n'); assert.equal(c.at('notes.txt'), 'mine\n');
  assert.equal(fs.readFileSync(path.join(c.dir, 'package-lock.before-update.json'), 'utf8'), 'mine\n');
  // a file of the app itself: said, and nothing touched
  const d = checkout(), v = d.up();
  fs.writeFileSync(path.join(d.root, 'a.txt'), 'mine\n'); d.publish('Two', { 'a.txt': 'two\n' });
  await v.check(); await v.install(); await v.idle();
  assert.equal(v.state().status, 'failed'); assert.match(v.state().error, /You’ve changed a\.txt yourself/); assert.equal(d.at('a.txt'), 'mine\n'); assert.equal(d.restarts.length, 0);
  // commits of one's own: by hand
  const e = checkout(), w = e.up();
  write(e.root, { 'c.txt': 'c' }); git(e.root, 'add', '.'); git(e.root, 'commit', '-q', '-m', 'Mine'); e.publish('Two', { 'a.txt': 'two\n' });
  assert.match((await w.check()).error, /changes of its own/);
});

test('a version this computer can’t run is not installed; no network says so', async () => {
  const c = checkout(), u = c.up();
  c.publish('Two', { 'package.json': pkg('2.0.0', '>=99.1') });
  await u.check(); await u.install(); await u.idle();
  assert.match(u.state().error, /needs Node\.js 99\.1/); assert.equal(JSON.parse(c.at('package.json')).version, '1.0.0');
  git(c.root, 'remote', 'set-url', 'origin', 'http://127.0.0.1:9/none');
  const s = await c.up().check();
  assert.equal(s.status, 'failed'); assert.doesNotMatch(s.error, /127\.0\.0\.1/);
});

test('private code and a computer that isn’t signed in: says how to, and never brings up a password window', { skip: process.platform === 'win32' && 'a script as the password window' }, async () => {
  const c = checkout(), asked = path.join(c.dir, 'asked'), ask = path.join(c.dir, 'ask.sh');
  fs.writeFileSync(ask, `#!/bin/sh\ntouch '${asked}'\necho x\n`, { mode: 0o755 });
  const server = http.createServer((q, r) => { r.statusCode = 401; r.setHeader('www-authenticate', 'Basic realm="GitHub"'); r.end(); });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  git(c.root, 'remote', 'set-url', 'origin', `http://127.0.0.1:${server.address().port}/x.git`);
  git(c.root, 'config', 'credential.helper', '');
  const was = { ...process.env }; process.env.SSH_ASKPASS = ask; delete process.env.GIT_ASKPASS;   // (as KDE has it)
  const s = await c.up().check();
  for (const k of ['SSH_ASKPASS', 'GIT_ASKPASS']) if (was[k] === undefined) delete process.env[k]; else process.env[k] = was[k];
  server.close();
  assert.equal(s.status, 'failed'); assert.match(s.error, /gh auth login/); assert.equal(fs.existsSync(asked), false);
});

/** A stand-in for GitHub's newest release, and a portable folder at 1.0.0. */
async function release(o = {}) {
  const d = path.join(tmp, `z${n++}`), app = path.join(d, 'StreamSnap'), src = path.join(d, 'src');
  write(app, { 'StreamSnap.exe': 'old', 'resources/app/package.json': pkg('1.0.0'), 'mine.txt': 'mine' });
  write(src, { 'StreamSnap/StreamSnap.exe': 'new', 'StreamSnap/resources/app/package.json': pkg('1.2.0') });
  execFileSync('zip', ['-qr', path.join(d, 'x.zip'), 'StreamSnap'], { cwd: src });
  const body = fs.readFileSync(path.join(d, 'x.zip')), sum = crypto.createHash('sha256').update(o.sum || body).digest('hex');
  const server = http.createServer((q, r) => {
    if (q.url === '/zip') return r.end(body);
    r.setHeader('content-type', 'application/json');
    r.end(JSON.stringify({ tag_name: o.tag || 'v1.2.0', body: '## New\n- Computer: **rewind** for live TV\n- Phone: a new icon\n- Faster', html_url: 'https://github.com/x/y/releases/tag/v1.2.0', assets: o.none ? [] : [{ name: updates.ZIP, size: body.length, digest: o.digest === null ? null : `sha256:${sum}`, browser_download_url: `http://127.0.0.1:${server.address().port}/zip` }] }));
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const restarts = [], u = updates.create({ root: path.join(app, 'resources', 'app'), dir: path.join(d, 'home'), latest: `http://127.0.0.1:${server.address().port}/latest`, win: o.win !== false, restart: (s) => { restarts.push(s); return true; } });
  return { app, u, restarts, close: () => server.close() };
}
const posix = { skip: process.platform === 'win32' && 'the stand-in exe can’t be started here (packaging/live-check.js updates the real one)' };

test('the Windows folder: downloaded, checked and unpacked beside it, then handed to the script', posix, async () => {
  // (win: only the layout counts here; unpacking and trying the exe are Windows' own, watched for real in packaging/update-check.js)
  const real = Object.getOwnPropertyDescriptor(process, 'platform');
  for (const [o, want] of [[{}, null], [{ sum: 'other' }, /damaged/], [{ digest: null }, /no checksum/]]) {
    const r = await release(o); assert.equal(r.u.state().kind, 'zip');
    const s = await r.u.check(); assert.deepEqual([s.status, s.version, s.notes], ['available', '1.2.0', ['Rewind for live TV', 'Faster']]);
    if (!want) { r.close(); continue; }
    await r.u.install(); await r.u.idle(); r.close();
    assert.match(r.u.state().error, want); assert.equal(fs.readFileSync(path.join(r.app, 'StreamSnap.exe'), 'utf8'), 'old'); assert.equal(r.restarts.length, 0);
  }
  assert.equal(Object.getOwnPropertyDescriptor(process, 'platform').value, real.value);
});

test('no newer release, one still being built, and an installation that is updated from its page', posix, async () => {
  const same = await release({ tag: 'v1.0.0' }); assert.equal((await same.u.check()).status, 'current'); same.close();
  const early = await release({ none: true }); assert.equal((await early.u.check()).status, 'current'); early.close();
  const other = await release({ win: false }); assert.equal(other.u.state().kind, 'page');
  assert.equal((await other.u.check()).status, 'available'); await assert.rejects(other.u.install(), /download page/); other.close();
});
