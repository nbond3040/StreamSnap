'use strict';
// The Windows-only parts, tested on any system (the platform is passed in): finding FFmpeg, VLC and mpv, the settings folder, the
// language, the processor load and the handle counts.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const W = path.win32;
const winenv = require('../src/lib/winenv');
const config = require('../src/lib/config');
const cpuload = require('../src/lib/cpuload');
const crumbs = require('../src/lib/crumbs');
const { which } = require('../src/lib/player');

const env = { PATH: 'C:\\Windows\\system32;C:\\Windows', LOCALAPPDATA: 'C:\\Users\\N\\AppData\\Local', USERPROFILE: 'C:\\Users\\N', ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', ProgramData: 'C:\\ProgramData' };
const fakeFs = (files) => ({ exists: (p) => files.includes(p), readdir: (d) => [...new Set(files.filter((f) => f.startsWith(d + '\\')).map((f) => f.slice(d.length + 1).split('\\')[0]))] });

test('Windows: the bundled FFmpeg comes first, VLC is found in Program Files (its installer never adds it to PATH)', () => {
  const root = 'C:\\Apps\\StreamSnap\\resources\\app';
  const files = ['C:\\Apps\\StreamSnap\\resources\\ffmpeg\\ffmpeg.exe', 'C:\\Apps\\StreamSnap\\resources\\ffmpeg\\ffprobe.exe', 'C:\\Program Files\\VideoLAN\\VLC\\vlc.exe'];
  const p = winenv.plan(env, root, fakeFs(files));
  assert.deepEqual(p.add, ['C:\\Apps\\StreamSnap\\resources\\ffmpeg', 'C:\\Program Files\\VideoLAN\\VLC']);
  assert.equal(p.path.split(';')[0], 'C:\\Apps\\StreamSnap\\resources\\ffmpeg');
  assert.ok(p.path.endsWith('C:\\Windows\\system32;C:\\Windows'), 'the rest of PATH kept, in order');
});

test('Windows: winget\'s FFmpeg (its package folder, before the next sign-in puts it on PATH), and nothing added for a tool already on PATH', () => {
  const pkg = 'C:\\Users\\N\\AppData\\Local\\Microsoft\\WinGet\\Packages\\Gyan.FFmpeg_Microsoft.Winget.Source_8wekyb3d8bbwe\\ffmpeg-8.1-full_build\\bin';
  const files = [`${pkg}\\ffmpeg.exe`, `${pkg}\\ffprobe.exe`, 'C:\\Tools\\mpv\\mpv.exe', 'C:\\Program Files\\mpv\\mpv.exe'];
  const { PATH, ...rest } = env;
  const p = winenv.plan({ ...rest, Path: 'C:\\Tools\\mpv;C:\\Windows' }, 'C:\\src\\StreamSnap', fakeFs(files));
  assert.equal(p.key, 'Path', 'Windows spells it Path');
  assert.deepEqual(p.add, [pkg], 'mpv is on PATH already: left alone');
  // not on Windows: nothing at all
  assert.deepEqual(winenv.extendPath({ PATH: '/usr/bin' }, '/x', 'linux'), []);
});

test('which() on Windows: adds .exe, splits on ; and strips quotes', () => {
  const real = require('fs').accessSync;
  const want = W.join('C:\\Program Files\\VideoLAN\\VLC', 'vlc.exe');
  require('fs').accessSync = (p) => { if (p !== want && p !== path.join('C:\\Program Files\\VideoLAN\\VLC', 'vlc.exe')) throw new Error('no'); };
  try { assert.ok(which('vlc', 'win32', 'C:\\Windows;"C:\\Program Files\\VideoLAN\\VLC"')); } finally { require('fs').accessSync = real; }
});

test('Windows: settings in %APPDATA%\\StreamSnap, unless an earlier version already used ~/.config/streamsnap there', () => {
  const e = { APPDATA: 'C:\\Users\\N\\AppData\\Roaming' };
  assert.equal(config.homeDir(e, 'win32', () => false, 'C:\\Users\\N'), path.join('C:\\Users\\N\\AppData\\Roaming', 'StreamSnap'));
  assert.equal(config.homeDir(e, 'win32', () => true, 'C:\\Users\\N'), path.join('C:\\Users\\N', '.config', 'streamsnap'));
  assert.equal(config.homeDir({ APPDATA: 'x' }, 'linux', () => false, '/home/n'), path.join('/home/n', '.config', 'streamsnap'));
  assert.equal(config.homeDir({ STREAMSNAP_HOME: '/tmp/s' }, 'win32'), '/tmp/s');
});

test('the language: LANG on Linux, the system locale where there is none (Windows was always English)', () => {
  assert.equal(config.systemLanguage({ LANG: 'de_DE.UTF-8' }, () => 'fr-FR'), 'de');
  assert.equal(config.systemLanguage({}, () => 'es-MX'), 'es');
  assert.equal(config.systemLanguage({ LANG: 'C.UTF-8' }, () => 'nl-NL'), 'nl');
  assert.equal(config.systemLanguage({}, () => { throw new Error('no ICU'); }), 'en');
});

test('processor load from the cores\' busy time where the system has no load average (Windows)', () => {
  cpuload._reset();
  const cores = (busy, idle) => Array.from({ length: 4 }, () => ({ times: { user: busy, nice: 0, sys: 0, idle, irq: 0 } }));
  cpuload.tick(cores(0, 0));
  let v = 0;
  for (let i = 1; i <= 30; i++) v = cpuload.tick(cores(i * 900, i * 100));   // 90% busy on all 4 cores
  assert.ok(v > 3.4 && v < 3.7, `about 3.6 cores busy: ${v}`);
  assert.equal(cpuload.load('win32'), v);
  assert.equal(typeof cpuload.load('linux'), 'number');
});

test('Windows: each process\'s handle count (what stands in for open files), at most every 2 minutes, in the breadcrumbs', async () => {
  crumbs._setHandles(new Map());
  const calls = [];
  const run = (cmd, args, opts, cb) => { calls.push([cmd, args.join(' ')]); cb(null, '101 734\r\n202 15020\r\n'); };
  crumbs.askHandles([101, 202], { platform: 'win32', now: 1e12, run });
  crumbs.askHandles([101, 202], { platform: 'win32', now: 1e12 + 1000, run });
  crumbs.askHandles([101], { platform: 'linux', now: 2e12, run });
  assert.equal(calls.length, 1);
  assert.match(calls[0][1], /Get-Process -Id 101,202/);
  const s = crumbs.sample([{ type: 'Tab', pid: 202, memory: { workingSetSize: 1024 } }, { type: 'GPU', pid: 101, memory: { workingSetSize: 2048 } }], null);
  assert.deepEqual(s.procs.map((p) => [p.type, p.handles]), [['Tab', 15020], ['GPU', 734]]);
  const grew = crumbs.trend([{ procs: [{ type: 'Tab', pid: 202, handles: 900 }] }, { procs: [{ type: 'Tab', pid: 202, handles: 15020 }] }]);
  assert.deepEqual(grew[0], { what: 'Tab handles', from: 900, to: 15020 });
  crumbs._setHandles(new Map());
});
