// The phone's diagnostics: what Live TV (and the player) did, kept on the phone across restarts (the last 2000 events), shared as
// a JSON file (Settings > Playback diagnostics > Share report) for a look at what went wrong. The log itself: diaglog.js.
import { AppState, Platform, Share } from 'react-native';
import Storage from '@react-native-async-storage/async-storage';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';

const { createLog, buildReport, findings } = require('./diaglog');
const VERSION = require('./app.json').expo.version;
const KEY = 'streamsnap.diag';
const book = createLog();
let saveTimer = null, ready = null;

ready = Storage.getItem(KEY).then((v) => { try { book.restore(JSON.parse(v || '[]')); } catch { /* a torn copy: start afresh */ } }).catch(() => {});

// At most every 3 seconds (a steady stream of events can't hold the save off).
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; Storage.setItem(KEY, JSON.stringify(book.events())).catch(() => {}); }, 3000);
}

/** Record an event: log('live.tune', { ch: 'ESPN', fmt: 'HLS' }). Never throws. */
export function log(type, fields) {
  try { book.log(type, fields); save(); } catch { /* diagnostics must never break playback */ }
}

/** The phone and app, as the report states them. */
export function device() {
  const c = Platform.constants || {};
  return { os: Platform.OS, version: String(Platform.Version), release: c.Release || '', brand: c.Brand || '', manufacturer: c.Manufacturer || '', model: c.Model || '',
    tv: !!Platform.isTV };
}
export const app = () => ({ name: 'StreamSnap', version: VERSION });

// Once per launch (not per screen: a theme change remounts those), and each trip to the background and back.
log('app.start', { version: VERSION, ...device() });
let appState = AppState.currentState;
AppState.addEventListener('change', (state) => {
  if (state === 'inactive' || state === appState) return;
  appState = state;
  log(state === 'active' ? 'app.foreground' : 'app.background', {});
});

export const events = () => book.events();
export const summary = () => findings(book.events());
export function clear() { book.clear(); Storage.removeItem(KEY).catch(() => {}); }

/**
 * Share the report as a file (streamsnap-phone-diagnostics-<date>.json), the way the desktop app saves its own. Where the phone
 * can't share a file, the report goes as text instead (shortened to fit).
 */
export async function share(settings) {
  await ready;
  const report = buildReport({ events: book.events(), app: app(), device: device(), settings });
  const text = JSON.stringify(report);
  const name = `streamsnap-phone-diagnostics-${new Date().toISOString().slice(0, 10)}.json`;
  try {
    if (await Sharing.isAvailableAsync()) {
      const file = FileSystem.cacheDirectory + name;
      await FileSystem.writeAsStringAsync(file, text);
      await Sharing.shareAsync(file, { mimeType: 'application/json', dialogTitle: 'StreamSnap diagnostics', UTI: 'public.json' });
      return 'file';
    }
  } catch { /* fall back to text */ }
  // (Android hands a shared text over in one piece, under about 1 MB: the newest events first, as many as fit)
  let short = report;
  while (JSON.stringify(short).length > 400000 && short.events.length > 50) short = { ...short, events: short.events.slice(Math.floor(short.events.length / 3)) };
  await Share.share({ message: JSON.stringify(short), title: name });
  return 'text';
}
