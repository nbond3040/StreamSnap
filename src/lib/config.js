'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const HomePlan = require('../../public/homeplan');
const Rail = require('../../public/rail');
const secrets = require('./secrets');

/** Where settings and data live: ~/.config/streamsnap; on Windows %APPDATA%\StreamSnap, unless an earlier version already made
 *  ~/.config/streamsnap there (that one keeps being used, so nothing is lost). */
function homeDir(env = process.env, platform = process.platform, exists = fs.existsSync, home = os.homedir()) {
  if (env.STREAMSNAP_HOME) return env.STREAMSNAP_HOME;
  const unix = path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'streamsnap');
  if (platform !== 'win32' || !env.APPDATA || env.XDG_CONFIG_HOME || exists(unix)) return unix;
  return path.join(env.APPDATA, 'StreamSnap');
}
const dir = homeDir();
const configFile = path.join(dir, 'config.json');
const dataFile = path.join(dir, 'data.json');

/** The computer's language: LANG and friends (Linux), else the system's locale (Windows sets none of them: it was always English). */
function systemLanguage(env = process.env, intl = () => Intl.DateTimeFormat().resolvedOptions().locale) {
  let raw = env.LC_ALL || env.LC_MESSAGES || env.LANG || env.LANGUAGE || '';
  if (!raw || /^(C|POSIX)(\.|$)/i.test(raw)) { try { raw = intl() || ''; } catch { raw = ''; } }
  const code = String(raw || 'en').split(/[_.:@-]/)[0].toLowerCase();
  return /^[a-z]{2}$/.test(code) ? code : 'en';
}

const DEFAULTS = {
  realDebridKey: '',
  xtreamUrl: '',               // Live TV (Xtream Codes) server, e.g. http://host:8080
  xtreamUser: '',
  xtreamPass: '',
  xtreamName: '',              // what to call it when there are two ('' = "Provider 1")
  xtream2Url: '',              // a second provider (optional): channels from both, the best plays and the other stands by
  xtream2User: '',
  xtream2Pass: '',
  xtream2Name: '',
  liveBackup: 'on',            // on (with two providers: keep the same channel on the other one connected, to switch to) | off
  liveTextSize: 'large',       // Live TV text: standard | large | xlarge
  liveTidyNames: true,         // drop country prefixes like "US| " from channel names
  tmdbKey: '',                 // optional: enables "More in this collection" (sequels) on movie pages
  torrentioUrl: '',            // optional: a full Torrentio manifest/config URL
  nativeLanguage: systemLanguage(),
  includeMultiAudio: true,     // accept releases tagged multi/dual audio
  assumeUntaggedNative: true,  // English only: untagged Torrentio releases are English
  verifyAudio: true,           // inspect the real audio tracks with ffprobe/ffmpeg (needs ffmpeg installed)
  allowUncached: false,        // only Real-Debrid-cached streams play instantly
  hdrPolicy: 'allow',          // allow | avoid | only
  player: 'browser',           // browser (in-app player) | mpv | vlc
  preferredResolution: '1080p',// quality the Play button starts with
  resolutions: ['2160p', '1080p', '720p', '480p'],
  subtitles: true,
  calendarNba: true,           // show NBA games on the calendar
  sportsTabs: ['nba'],         // the sports on the home bar, in lib/leagues.js's keys (Settings > General)
  railOrder: [],               // the menu's icons in the viewer's own order (public/rail.js); empty: the app's
  homeSections: [...HomePlan.DEFAULT],   // what Home shows, top to bottom (Settings > Home): ids from public/homeplan.js
  animeAudio: 'sub',           // anime: sub (Japanese audio + subtitles) | dub (dubbed audio)
  diagnostics: true,           // keep a diagnostics log (stalls, provider speed, background work) to send when something misbehaves
  autoplayNext: true,          // start the next episode automatically when one ends
  remoteEnabled: false,        // the phone remote's server on the home network (Settings > Phone remote)
  remotePort: 7879,
  syncEnabled: false,          // sync with the phone app over the home network (lib/sync.js); the same small server as the phone remote's
  remotePairing: 'open',       // phone remote: open (any phone on the home network that opens it is let in) | code (QR code or 6-digit code)
  liveFormat: 'auto',          // auto (HLS segments when the provider offers them, else the continuous .ts stream) | ts
  updateCheck: true,            // look for a newer StreamSnap a few times a day (lib/updates.js); nothing is installed without a click
  liveRewind: '2h',            // how much of the channel being watched is kept on disk, to pause and go back: off | 30m | 1h | 2h | 4h
  liveDelay: 'balanced',       // how far behind live: low (about 30 s) | balanced (45 s) | stable (55 s), see public/live.js DISTANCE
  liveFps: 'auto',             // auto (60 fps channels at 30 once this computer is seen dropping frames) | 30 | original
  liveFpsCutAt: 0,             // when that was noted
  liveFpsCutRule: 0,           // ... and by which rule (2: three times in a row, in a window that was being drawn)
  liveFpsCut: false,           // auto found this computer dropping frames at 60 fps: those channels now play at 30
  liveVsr: false,              // RTX Video Super Resolution on Live TV (the AI button in the player; only offered when NVIDIA's VFX SDK works here)
  liveVsrMode: 'streaming',    // its model: streaming (Streaming ultra, made for compressed streams) | ultra
  videoEncoder: 'auto',        // auto (NVIDIA graphics card when it works, else processor) | cpu
  downloadDir: '',             // where downloads and recordings are saved ('' = ~/Videos/StreamSnap)
  themeColor: 'violet',        // see COLORS in public/app.js, or 'custom'
  themeCustomHue: 200,         // the custom colour's hue (0-359), Settings > General
  themeCustomTint: true,       // (before themeSecond: false meant neutral grey surfaces)
  themeSecond: '',             // the custom colour's partner, for the background and panels: auto | opposite | grey | own ('' = auto, or grey when the tint was off)
  themeSecondHue: 235,         // ... its hue when it's the viewer's own (0-359)
  themeMode: 'dark',           // dark | light | system
  pureBlack: false,            // true-black backgrounds in dark mode
  uiRaster: 'cpu',             // Linux: the app's pages drawn on the processor (cpu) or the graphics card (gpu)
  windowVideoDecode: 'auto',   // Linux: video decoded in the window by the processor (auto, cpu) or the graphics chip (gpu): lib/gpusetup.js
  windowCompositing: 'gpu',    // Linux: the window composited on the graphics chip (gpu) or the processor (cpu, the self-check's last step)
  windowDrawNote: '',          // why the self-check last changed one of the two above (shown in Settings and the diagnostics)
  windowSystem: 'x11',         // Linux on Wayland: x11 (XWayland) | wayland (native: on a KDE laptop with two graphics chips its graphics process
                               // couldn't make buffers, restarted three times and Chromium fell back to drawing everything on the processor)
  windowSystemSet: false,      // chosen in Settings: until then the default above applies (older configs saved 'x11' as theirs)
};

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function writeJson(file, value) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function loadConfig() {
  const cfg = { ...DEFAULTS, ...secrets.reveal(readJson(configFile, {})) };
  if (!cfg.windowSystemSet) cfg.windowSystem = DEFAULTS.windowSystem;   // never chosen: the current default, not one saved along the way
  delete cfg.livePlayback; delete cfg.livePlaybackSet;   // (Simple and Full, until December 2026: one way to play now)
  // 60 fps channels at 30, noted by an earlier rule (one burst was enough, also one from a window that was only out of sight): measured afresh
  if (cfg.liveFpsCut && cfg.liveFpsCutRule < 2) cfg.liveFpsCut = false;
  return cfg;
}

function saveConfig(patch) {
  const next = { ...loadConfig() };
  if ('liveFpsCut' in patch) patch = { liveFpsCutAt: patch.liveFpsCut ? Date.now() : 0, liveFpsCutRule: 2, ...patch };
  for (const key of Object.keys(DEFAULTS)) {
    if (!(key in patch)) continue;
    const v = patch[key];
    if (typeof v !== typeof DEFAULTS[key]) continue;
    if (Array.isArray(DEFAULTS[key]) && !Array.isArray(v)) continue;
    next[key] = typeof v === 'string' ? v.trim() : v;
  }
  // (only leagues there are, each once, in the order the viewer put them)
  if (Array.isArray(next.sportsTabs)) { const known = require('./leagues'); next.sportsTabs = next.sportsTabs.map(String).filter((k, i, a) => known.get(k) && a.indexOf(k) === i).slice(0, 8); }
  next.homeSections = HomePlan.clean(next.homeSections); next.railOrder = Rail.clean(next.railOrder);
  writeJson(configFile, secrets.conceal(next, readJson(configFile, {}), Object.keys(patch).filter((k) => typeof patch[k] === 'string')));
  saved();
  return next;
}
/** The password storage opened: logins still readable in the file are sealed now. */
function sealSecrets() { if (!secrets.loose(readJson(configFile, {}))) return false; saveConfig({}); return true; }

const DATA_DEFAULTS = { library: [], progress: {}, watched: {}, pinned: [], liveFavorites: [], liveHiddenCats: [], skips: {} };
// Timed: data.json grows with watch history, and reading or writing it holds up every stream for that long (logged when slow).
const timed = (name, fn) => require('./diag').timeSync(name, fn, 15);
function loadData() { return timed('read data.json', () => ({ ...DATA_DEFAULTS, ...readJson(dataFile, {}) })); }
function saveData(data) { timed('write data.json', () => writeJson(dataFile, data)); saved(); }
/** fn() after anything was saved (lib/sync.js notes what changed, and when). */
let saved = () => {};
const onSaved = (fn) => { saved = fn; };

module.exports = { DEFAULTS, loadConfig, saveConfig, sealSecrets, loadData, saveData, onSaved, dir, homeDir, systemLanguage };
