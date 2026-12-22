'use strict';
/* The key that seals StreamSnap's logins (src/lib/secrets.js), kept in vault.json encrypted by the system's password storage.
   Runs in Electron's main process, the only one that can ask for it. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

/** What the person knows it as. */
function storeName(env = process.env, platform = process.platform) {
  if (platform === 'win32') return 'your Windows account';
  if (platform === 'darwin') return 'Keychain';
  const d = String(env.XDG_CURRENT_DESKTOP || '');
  return /KDE|LXQt/i.test(d) ? 'KWallet' : /GNOME|Unity|Cinnamon|MATE|XFCE|Budgie|Pantheon/i.test(d) ? 'GNOME Keyring' : 'this computer’s keyring';
}
const fileIn = (dir) => path.join(dir, 'vault.json');
const read = (dir) => { try { const v = JSON.parse(fs.readFileSync(fileIn(dir), 'utf8')); return Array.isArray(v.keys) ? v.keys : []; } catch { return []; } };
function write(dir, keys) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${fileIn(dir)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ keys }, null, 1), { mode: 0o600 }); fs.renameSync(tmp, fileIn(dir));
}
const exists = (dir) => read(dir).length > 0;

/**
 * Open the vault, making it the first time. -> what src/lib/secrets.js unlock() takes.
 * Without password storage on Linux Chromium encrypts with a password that is printed in its source ("v10"): that protects nothing,
 * so it counts as none. A vault that is there but doesn't open is never replaced while the storage itself is shut (it opens another
 * day); when the storage is open and has another key (it was reset, or this is another computer's file) a new key is added beside the old.
 */
async function openVault(dir, { safe, platform = process.platform, env = process.env } = {}) {
  const store = storeName(env, platform), keys = read(dir);
  const none = (reason) => (keys.length ? { status: 'locked', store, reason, keys: [] } : { status: 'file', store, reason, keys: [] });
  let shut;
  try {
    if (!(await safe.isAsyncEncryptionAvailable())) return none(`${store} isn’t available`);
    shut = platform === 'linux' && (await safe.encryptStringAsync('x')).subarray(0, 3).toString('latin1') === 'v10';
  } catch (e) { return none(String(e.message || e).slice(0, 120)); }
  if (shut) return none(keys.length ? `${store} didn’t open` : `${store} isn’t running`);
  const opened = [];
  for (const k of keys) {
    try {
      const r = await safe.decryptStringAsync(Buffer.from(k.data, 'base64'));
      opened.push([k.id, r.result]);
      if (r.shouldReEncrypt) { k.data = (await safe.encryptStringAsync(r.result)).toString('base64'); write(dir, keys); }
    } catch { /* another storage's */ }
  }
  if (!opened.length) {
    const id = crypto.randomBytes(3).toString('hex'), key = crypto.randomBytes(32).toString('base64');
    const data = (await safe.encryptStringAsync(key)).toString('base64');
    write(dir, [...keys, { id, data }]);
    // (used only once it has come back out of the file: a key that can't be read again would take the logins with it)
    const back = read(dir).find((k) => k.id === id);
    if (!back || (await safe.decryptStringAsync(Buffer.from(back.data, 'base64'))).result !== key) throw new Error('The new key couldn’t be read back');
    opened.push([id, key]);
  }
  return { status: 'sealed', store, keys: opened, ...(keys.length && !keys.some((k) => opened.some(([id]) => id === k.id)) ? { fresh: true } : {}) };
}

module.exports = { openVault, exists, storeName };
