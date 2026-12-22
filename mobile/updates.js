// A newer version of this app: looked for on StreamSnap's page on GitHub a few times a day, downloaded when asked, and handed to
// Android's own installer, which asks before it installs and only takes one signed like this one. (An iPhone can't install it that way.)
import { useEffect, useState } from 'react';
import { AppState, Platform } from 'react-native';
import Storage from '@react-native-async-storage/async-storage';
import * as FS from 'expo-file-system/legacy';
import * as IntentLauncher from 'expo-intent-launcher';
import * as diag from './diag';
import { newer, release } from './release';

export const VERSION = require('./app.json').expo.version;
const LATEST = 'https://api.github.com/repos/nbond3040/StreamSnap-Downloads/releases/latest', key = 'streamsnap.update', EVERY = 6 * 3600000;

const st = { status: 'idle', found: null, at: 0, auto: true, hidden: '', error: '', progress: 0, task: null, handed: 0, watchers: new Set() };
const set = patch => { Object.assign(st, patch); for (const f of st.watchers) f(); };
const keep = () => Storage.setItem(key, JSON.stringify({ at: st.at, auto: st.auto, hidden: st.hidden, found: st.found })).catch(() => {});
const ready = (async () => {
  try { const x = JSON.parse(await Storage.getItem(key)); if (x) Object.assign(st, { at: x.at || 0, auto: x.auto !== false, hidden: x.hidden || '', found: x.found && newer(x.found.version, VERSION) ? x.found : null }); } catch { /* the first time */ }
  // the file of an update that has been installed
  if (!st.found) try { for (const n of await FS.readDirectoryAsync(FS.cacheDirectory)) if (/^StreamSnap-.*\.apk$/.test(n)) await FS.deleteAsync(FS.cacheDirectory + n, { idempotent: true }); } catch { /* nothing there */ }
})();

export async function check(asked = true) {
  await ready;
  if (Platform.OS !== 'android' || ['checking', 'loading'].includes(st.status) || (!asked && (!st.auto || Date.now() - st.at < EVERY))) return;
  if (asked) set({ status: 'checking', error: '' });
  const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), 15000);
  try {
    const r = await fetch(LATEST, { signal: ctrl.signal, headers: { accept: 'application/vnd.github+json' } });
    if (!r.ok && r.status !== 404) throw Error(r.status === 403 ? 'GitHub is busy. Try again in an hour.' : `GitHub answered ${r.status}.`);
    set({ status: 'idle', found: r.ok ? release(await r.json(), VERSION) : null, at: Date.now(), error: '' }); keep();
  } catch (e) { set({ status: 'idle', error: asked ? (/^GitHub/.test(e.message) ? e.message : 'GitHub didn’t answer. Is the phone online?') : '' }); }
  finally { clearTimeout(timer); }
}
export async function install() {
  const f = st.found; if (!f || st.status === 'loading') return;
  const file = `${FS.cacheDirectory}StreamSnap-${f.version}.apk`;
  try {
    const there = await FS.getInfoAsync(file);
    // (given to the installer twice, and still this version: perhaps the file is damaged)
    if (!there.exists || there.size !== f.size || st.handed >= 2) {
      st.handed = 0;
      set({ status: 'loading', progress: 0, error: '' });
      let shown = 0;
      st.task = FS.createDownloadResumable(f.url, file, {}, p => { const v = p.totalBytesWritten / f.size; if (v - shown > 0.01) { shown = v; set({ progress: Math.min(1, v) }); } });
      const r = await st.task.downloadAsync(), now = await FS.getInfoAsync(file);
      if (!r) return set({ status: 'idle' });   // (stopped)
      if (r.status !== 200 || now.size !== f.size) { await FS.deleteAsync(file, { idempotent: true }); throw Error('The download broke off. Try again.'); }
    }
    st.handed++; set({ status: 'idle' }); diag.log('update.install', { version: f.version });
    await IntentLauncher.startActivityAsync('android.intent.action.VIEW', { data: await FS.getContentUriAsync(file), type: 'application/vnd.android.package-archive', flags: 1 });
  } catch (e) { set({ status: 'idle', error: /broke off/.test(e.message) ? e.message : 'That didn’t work. Is there enough free space, and is the phone online?' }); diag.log('update.fail', { error: String(e.message).slice(0, 120) }); }
  finally { st.task = null; }
}
export const cancel = () => { st.task?.cancelAsync?.().catch(() => {}); };
export const hide = () => { set({ hidden: st.found?.version || '' }); keep(); };
export const automatic = auto => { set({ auto }); keep(); };

export function useUpdate() {
  const [, draw] = useState(0);
  useEffect(() => { const f = () => draw(n => n + 1); st.watchers.add(f); ready.then(f); return () => { st.watchers.delete(f); }; }, []);
  return st;
}
/** For the app's shell: looks now and then. */
export function useUpdateChecks() {
  useEffect(() => {
    const later = setTimeout(() => check(false), 8000), sub = AppState.addEventListener('change', v => { if (v === 'active') check(false); });
    return () => { clearTimeout(later); sub?.remove?.(); };
  }, []);
}
