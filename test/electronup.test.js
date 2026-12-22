'use strict';
// A source checkout's Electron kept at what package.json asks for (src/lib/electronup.js), and the flags the launcher starts it with.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const up = require('../src/lib/electronup');

const pkg = (v) => JSON.stringify({ name: 'x', optionalDependencies: { electron: v } });
/** A checkout with Electron `have` installed (and another package beside it), asking for `want`. */
function checkout(have, want) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-up-'));
  fs.writeFileSync(path.join(root, 'package.json'), pkg(want));
  if (have) put(path.join(root, 'node_modules'), 'electron', have);
  put(path.join(root, 'node_modules'), 'mine', '1.0.0');
  return root;
}
function put(modules, name, v) {
  const d = path.join(modules, name, 'dist'); fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(d, 'version'), v); fs.writeFileSync(path.join(modules, name, 'which'), v);
}
function stageFake(root, v, extra = ['@electron/get', 'new-dep']) {
  const m = path.join(up.stagingDir(root), 'node_modules');
  put(m, 'electron', v); for (const e of extra) put(m, e, v);
  fs.writeFileSync(path.join(up.stagingDir(root), 'ready'), v);
}
const which = (root, n) => { try { return fs.readFileSync(path.join(root, 'node_modules', n, 'which'), 'utf8'); } catch { return null; } };

test('what is asked for, and what does for it', () => {
  assert.equal(up.wanted(JSON.parse(pkg('^45.8.2'))), '45.8.2');
  assert.equal(up.wanted({}), '');
  assert.equal(up.good('45.8.2', '45.8.2'), true);
  assert.equal(up.good('45.10.0', '45.8.2'), true);
  assert.equal(up.good('45.8.1', '45.8.2'), false);
  assert.equal(up.good('33.4.11', '45.8.2'), false);
  assert.equal(up.good('46.0.0', '45.8.2'), false, 'another major version is another Electron');
  assert.equal(up.good('', '45.8.2'), false);
  assert.equal(up.good('', ''), true, 'nothing asked for');
});

test('a waiting version takes its place at the next start, and nothing else in node_modules is touched', async () => {
  const root = checkout('33.4.11', '^45.8.2');
  stageFake(root, '45.8.2');
  assert.equal(up.staged(root), '45.8.2');
  assert.equal(await up.ensure(root), '45.8.2');
  assert.equal(which(root, 'electron'), '45.8.2');
  assert.equal(which(root, '@electron/get'), '45.8.2');
  assert.equal(which(root, 'mine'), '1.0.0');
  assert.equal(fs.existsSync(up.stagingDir(root)), false);
  assert.equal(await up.ensure(root), '', 'nothing left to do');
});

test('a swap that fails half-way puts everything back', () => {
  const root = checkout('33.4.11', '^45.8.2');
  stageFake(root, '45.8.2');
  const real = fs.renameSync; let n = 0;
  fs.renameSync = (a, b) => { if (String(b).endsWith(path.join('node_modules', 'new-dep')) && !n++) throw Object.assign(new Error('no'), { code: 'EACCES' }); return real(a, b); };
  try { assert.throws(() => up.swap(root)); } finally { fs.renameSync = real; }
  assert.equal(which(root, 'electron'), '33.4.11');
  assert.equal(which(root, 'mine'), '1.0.0');
  assert.equal(which(root, 'new-dep'), null);
});

test('no Electron by choice stays that way; a version waiting that nothing asks for any more is thrown away', async () => {
  const none = checkout('', '^45.8.2');
  assert.equal(await up.ensure(none), '');
  const root = checkout('45.8.2', '^45.8.2');
  stageFake(root, '33.4.11');
  assert.equal(await up.ensure(root), '');
  assert.equal(which(root, 'electron'), '45.8.2');
  assert.equal(fs.existsSync(up.stagingDir(root)), false);
});

test('a half-made one is not taken for ready, and a failed download changes nothing', async () => {
  const root = checkout('33.4.11', '^45.8.2');
  put(path.join(up.stagingDir(root), 'node_modules'), 'electron', '45.8.2');   // (no "ready")
  assert.equal(up.staged(root), '');
  assert.equal(up.swap(root), false);
  await assert.rejects(up.stage(root, { node: path.join(root, 'no-node'), lock: '{ not json' }));
  assert.equal(which(root, 'electron'), '33.4.11');
  assert.equal(fs.existsSync(up.stagingDir(root)), false);
});

test('the launcher always says which window system on Linux, and starts itself again when asked', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'bin', 'streamsnap.js'), 'utf8'), main = fs.readFileSync(path.join(__dirname, '..', 'desktop', 'main.cjs'), 'utf8');
  assert.match(src, /'--ozone-platform=wayland'\] : \['--ozone-platform=x11'\]/);
  const code = Number(/RESTART = (\d+)/.exec(src)[1]);
  assert.match(main, new RegExp(`app\\.exit\\(${code}\\)`));
  assert.match(src, /electronup\.ensure/);
});
