'use strict';
/* The logins and keys in config.json, encrypted.

   Each is sealed (AES-256-GCM) with a data key of StreamSnap's own. That key is kept in vault.json, itself encrypted by the system's
   password storage: KWallet or GNOME Keyring on Linux, the Windows account's own protection on Windows. Only Electron's main process
   can ask for it (desktop/vault.cjs); it hands the opened key to the server when it starts, as a message (never in the environment or
   on a command line, where other programs could read it). So config.json, a backup of it, or a disk read elsewhere holds nothing usable.

   status:  'file'     no password storage here (or StreamSnap runs without its window): kept as before, in a file only this account reads
            'sealed'   encrypted
            'opening'  waiting for the password storage (it may be asking for its own password)
            'locked'   there are sealed logins, and the storage didn't open: they are left exactly as they are */
const crypto = require('crypto');

/** What counts as a login or key. (torrentioUrl: such an address usually has the Real-Debrid key in it.) */
const FIELDS = ['realDebridKey', 'tmdbKey', 'torrentioUrl', 'xtreamUser', 'xtreamPass', 'xtream2User', 'xtream2Pass'];

const st = { status: 'file', store: '', reason: '', keys: new Map(), current: '' };

/** From the main process: { status, store, reason, keys: [[id, base64], ...] } (the last one seals from now on). */
function unlock(v = {}) {
  st.status = v.status || 'file'; st.store = v.store || ''; st.reason = v.reason || '';
  for (const [id, k] of v.keys || []) { st.keys.set(id, Buffer.from(k, 'base64')); st.current = id; }
  if (st.status !== 'sealed') st.current = '';
}
const report = () => ({ status: st.status, store: st.store, ...(st.reason ? { reason: st.reason } : {}) });

/** `text`, encrypted for the place `name` (it can't be moved to another), or null when there is no key to do it with. */
function seal(name, text) {
  if (!st.current) return null;
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', st.keys.get(st.current), iv);
  c.setAAD(Buffer.from(name));
  const ct = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return `${st.current}.${Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64')}`;
}
/** What was sealed, or null: no key for it (yet), or not what was put there. */
function open(name, sealed) {
  const [id, data] = String(sealed || '').split('.'), key = st.keys.get(id);
  if (!key || !data) return null;
  try {
    const b = Buffer.from(data, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(0, 12));
    d.setAAD(Buffer.from(name)); d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  } catch { return null; }
}
const isCurrent = (sealed) => !!st.current && String(sealed).startsWith(st.current + '.');

/** config.json's contents -> the settings as the app uses them; `locked`: the ones that are there but can't be opened now. */
function reveal(raw) {
  const { sealed = {}, ...cfg } = raw, locked = [];
  for (const f of FIELDS) {
    if (cfg[f] || !sealed[f]) continue;   // (one typed in while the storage was locked is newer than the sealed one)
    const v = open(f, sealed[f]);
    if (v == null) { locked.push(f); cfg[f] = ''; } else cfg[f] = v;
  }
  if (locked.length) cfg.locked = locked;
  return cfg;
}
/** The settings -> what to write. `changed`: the fields being set now; `was`: what the file holds. */
function conceal(cfg, was = {}, changed = []) {
  const { locked, ...out } = cfg, sealed = { ...(was.sealed || {}) };
  for (const f of FIELDS) {
    if (changed.includes(f) && !out[f]) { delete sealed[f]; continue; }
    if (!out[f]) { if (sealed[f]) delete out[f]; continue; }   // (nothing there, or locked: what's sealed stays)
    if (sealed[f] && isCurrent(sealed[f]) && open(f, sealed[f]) === out[f]) { delete out[f]; continue; }
    const s = seal(f, out[f]);
    if (s) { sealed[f] = s; delete out[f]; } else delete sealed[f];
  }
  if (Object.keys(sealed).length) out.sealed = sealed;
  return out;
}
/** Anything in the file that could be sealed now and isn't? */
const loose = (raw) => !!st.current && FIELDS.some((f) => raw[f] || (raw.sealed && raw.sealed[f] && !isCurrent(raw.sealed[f]) && open(f, raw.sealed[f]) != null));

module.exports = { FIELDS, unlock, report, seal, open, reveal, conceal, loose, _reset() { Object.assign(st, { status: 'file', store: '', reason: '', current: '' }); st.keys.clear(); } };
