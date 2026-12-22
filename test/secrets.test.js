'use strict';
// Logins and keys in config.json: sealed with a key the system's password storage holds (src/lib/secrets.js, desktop/vault.cjs).
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
process.env.STREAMSNAP_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-sec-'));
const config = require('../src/lib/config');
const secrets = require('../src/lib/secrets');
const { openVault, exists, storeName } = require('../desktop/vault.cjs');

const file = path.join(config.dir, 'config.json');
const onDisk = () => fs.readFileSync(file, 'utf8');
const LOGIN = { xtreamUrl: 'http://tv.example:8080', xtreamUser: 'someone', xtreamPass: 'pa55-word', realDebridKey: 'RDKEY123456' };
const key = (id, k = crypto.randomBytes(32).toString('base64')) => ({ status: 'sealed', store: 'KWallet', keys: [[id, k]] });

/** The system's password storage: `wallet` null when it doesn't open (Chromium then "encrypts" with a password anyone can look up). */
function system(wallet) {
  const enc = (w, t) => Buffer.concat([Buffer.from(w ? 'v11' : 'v10'), Buffer.from(JSON.stringify([w, t]))]);
  return { isAsyncEncryptionAvailable: async () => true, encryptStringAsync: async (t) => enc(wallet, t),
    decryptStringAsync: async (b) => { const [w, t] = JSON.parse(b.subarray(3).toString()); if (w !== wallet) throw new Error('Error while decrypting'); return { shouldReEncrypt: false, result: t }; } };
}
const linux = { platform: 'linux', env: { XDG_CURRENT_DESKTOP: 'KDE' } };
const fresh = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ss-vault-'));

test('without password storage nothing changes: the file as before, readable only by this account', () => {
  secrets._reset(); config.saveConfig(LOGIN);
  assert.equal(config.loadConfig().xtreamPass, 'pa55-word');
  assert.equal(JSON.parse(onDisk()).xtreamPass, 'pa55-word');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('the storage opens: what was readable is sealed, and the app sees the same settings', () => {
  const k = key('aa11'); secrets.unlock(k);
  assert.equal(config.sealSecrets(), true);
  for (const s of ['someone', 'pa55-word', 'RDKEY123456']) assert.ok(!onDisk().includes(s), 'still readable');
  assert.ok(onDisk().includes('tv.example'), 'the address is no secret');
  assert.deepEqual((({ xtreamUser, xtreamPass, realDebridKey, locked }) => [xtreamUser, xtreamPass, realDebridKey, locked])(config.loadConfig()), ['someone', 'pa55-word', 'RDKEY123456', undefined]);
  assert.equal(config.sealSecrets(), false, 'nothing left to do');
  config.saveConfig({ xtreamPass: 'new-one', themeColor: 'teal' });
  assert.equal(config.loadConfig().xtreamPass, 'new-one');
  assert.ok(!onDisk().includes('new-one'));
  config.saveConfig({ realDebridKey: '' });
  assert.equal(config.loadConfig().realDebridKey, '');
  assert.equal(JSON.parse(onDisk()).sealed.realDebridKey, undefined);
  // the next start, with the same key
  secrets._reset(); secrets.unlock(k);
  assert.equal(config.loadConfig().xtreamPass, 'new-one');
});

test('locked: nothing is lost, other settings still save, and a login typed in meanwhile wins', () => {
  const before = JSON.parse(onDisk()).sealed;
  secrets._reset(); secrets.unlock({ status: 'locked', store: 'KWallet', reason: 'KWallet didn’t open', keys: [] });
  const cfg = config.loadConfig();
  assert.deepEqual(cfg.locked.sort(), ['xtreamPass', 'xtreamUser']);
  assert.equal(cfg.xtreamPass, '');
  config.saveConfig({ pureBlack: true });
  assert.deepEqual(JSON.parse(onDisk()).sealed, before, 'left exactly as it was');
  assert.equal(JSON.parse(onDisk()).locked, undefined);
  config.saveConfig({ xtreamPass: 'typed-while-locked' });
  assert.equal(config.loadConfig().xtreamPass, 'typed-while-locked');
  assert.deepEqual(config.loadConfig().locked, ['xtreamUser']);
});

test('a key of another storage: the old ones stay for when it is back, new ones are sealed with the new key', () => {
  secrets._reset(); const k2 = key('bb22'); secrets.unlock(k2); config.sealSecrets();
  assert.equal(config.loadConfig().xtreamPass, 'typed-while-locked');
  assert.deepEqual(config.loadConfig().locked, ['xtreamUser']);
  assert.ok(!onDisk().includes('typed-while-locked'));
});

test('a sealed value can’t be moved to another field, or changed', () => {
  secrets._reset(); secrets.unlock(key('cc33'));
  const s = secrets.seal('xtreamPass', 'abc');
  assert.equal(secrets.open('xtreamPass', s), 'abc');
  assert.equal(secrets.open('realDebridKey', s), null);
  assert.equal(secrets.open('xtreamPass', s.slice(0, -4) + 'AAAA'), null);
  assert.equal(secrets.open('xtreamPass', 'junk'), null);
});

test('the vault: made once, opened after that, and never made without real password storage', async () => {
  const dir = fresh();
  let v = await openVault(dir, { safe: system(null), ...linux });
  assert.equal(v.status, 'file'); assert.equal(exists(dir), false);
  v = await openVault(dir, { safe: system('w1'), ...linux });
  assert.equal(v.status, 'sealed'); assert.equal(v.store, 'KWallet'); assert.equal(Buffer.from(v.keys[0][1], 'base64').length, 32);
  assert.ok(!fs.readFileSync(path.join(dir, 'vault.json'), 'utf8').includes(v.keys[0][1]));
  const again = await openVault(dir, { safe: system('w1'), ...linux });
  assert.deepEqual(again.keys, v.keys);
  // the wallet stays shut: locked, and the vault is left alone
  const was = fs.readFileSync(path.join(dir, 'vault.json'), 'utf8');
  const shut = await openVault(dir, { safe: system(null), ...linux });
  assert.equal(shut.status, 'locked'); assert.deepEqual(shut.keys, []);
  assert.equal(fs.readFileSync(path.join(dir, 'vault.json'), 'utf8'), was);
  // a new wallet: a new key beside the old one, which works again if the old wallet comes back
  const other = await openVault(dir, { safe: system('w2'), ...linux });
  assert.equal(other.status, 'sealed'); assert.equal(other.fresh, true); assert.notDeepEqual(other.keys, v.keys);
  assert.deepEqual((await openVault(dir, { safe: system('w1'), ...linux })).keys, v.keys);
});

test('Windows: the account’s own protection (its "v10" is a real key)', async () => {
  const v = await openVault(fresh(), { safe: system(null), platform: 'win32', env: {} });
  assert.equal(v.status, 'sealed');
  assert.equal(storeName({}, 'win32'), 'your Windows account');
  assert.equal(storeName({ XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' }, 'linux'), 'GNOME Keyring');
});

test('downloads: the address (it can hold the key) is sealed too, and dropped when the file is here', () => {
  const offline = require('../src/lib/offline');
  secrets._reset(); config.saveConfig({ downloadDir: fresh() });
  const a = offline.addDownload({ title: 'Old', resolution: '1080p', filename: 'x.mkv', src: 'https://x/resolve/realdebrid/RDKEY123456/abc' });
  const data = () => fs.readFileSync(path.join(config.dir, 'data.json'), 'utf8');
  assert.ok(data().includes('RDKEY123456'));
  secrets.unlock(key('dd44')); offline.sealSources();
  assert.ok(!data().includes('RDKEY123456'));
  offline.addDownload({ title: 'New', resolution: '1080p', filename: 'x.mkv', src: 'https://x/resolve/realdebrid/RDKEY123456/def' });
  assert.ok(!data().includes('RDKEY123456'));
  assert.ok(offline.list().downloads.every((d) => !('src' in d) && !('sealedSrc' in d)));
  assert.equal(offline.find(a.id).status, 'queued');
});
