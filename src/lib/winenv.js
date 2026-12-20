'use strict';
/* Windows: the tools StreamSnap runs (FFmpeg and ffprobe, VLC, mpv) where Windows puts them.

   Everything else in the app starts them by name, as on Linux, where they're on PATH. On Windows they usually aren't: VLC's
   installer never adds itself to PATH (so VLC was never found), and FFmpeg installed with winget is on PATH only for programs
   started after the next sign-in. At startup their folders are added to this process's PATH (and so to every program it starts):

     the FFmpeg that comes with StreamSnap (resources\ffmpeg in the Windows package), first: it's the one known to work
     winget's FFmpeg (its Links folder, or the package folder itself), Scoop's and Chocolatey's, C:\ffmpeg\bin
     VLC in Program Files (64- and 32-bit), mpv in Program Files or the user's Programs folder

   A tool already on PATH is left as it is (except FFmpeg, where the bundled one goes first). Nothing happens on other systems. */
const fs = require('fs');
const path = require('path');
const W = path.win32;

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const hasFile = (p) => { try { return fs.statSync(p).isFile(); } catch { return false; } };
const list = (p) => { try { return fs.readdirSync(p); } catch { return []; } };

/** The folders to look in for each tool, in order. `root`: the app's own folder (resources\app in the package). */
function candidates(env, root, { readdir = list } = {}) {
  const local = env.LOCALAPPDATA || (env.USERPROFILE ? W.join(env.USERPROFILE, 'AppData', 'Local') : '');
  const pf = env.ProgramFiles || env.PROGRAMFILES || 'C:\\Program Files';
  const pf86 = env['ProgramFiles(x86)'] || env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)';
  const data = env.ProgramData || env.PROGRAMDATA || 'C:\\ProgramData';
  const scoop = env.SCOOP || (env.USERPROFILE ? W.join(env.USERPROFILE, 'scoop') : '');
  // winget unpacks FFmpeg to ...\WinGet\Packages\Gyan.FFmpeg_<source>\ffmpeg-<version>-full_build\bin
  const wingetFfmpeg = [];
  if (local) {
    const pkgs = W.join(local, 'Microsoft', 'WinGet', 'Packages');
    for (const p of readdir(pkgs).filter((n) => /^(Gyan\.FFmpeg|BtbN\.FFmpeg)/i.test(n)).sort().reverse()) {
      for (const v of readdir(W.join(pkgs, p)).filter((n) => /^ffmpeg/i.test(n)).sort().reverse()) wingetFfmpeg.push(W.join(pkgs, p, v, 'bin'));
    }
  }
  const ffmpeg = [
    root && W.join(root, '..', 'ffmpeg'), root && W.join(root, 'ffmpeg'),
    local && W.join(local, 'Microsoft', 'WinGet', 'Links'), ...wingetFfmpeg,
    scoop && W.join(scoop, 'shims'), W.join(data, 'chocolatey', 'bin'), 'C:\\ffmpeg\\bin', W.join(pf, 'ffmpeg', 'bin'),
  ].filter(Boolean);
  return {
    ffmpeg, ffprobe: ffmpeg,
    vlc: [W.join(pf, 'VideoLAN', 'VLC'), W.join(pf86, 'VideoLAN', 'VLC'), scoop && W.join(scoop, 'shims')].filter(Boolean),
    mpv: [W.join(pf, 'mpv'), local && W.join(local, 'Programs', 'mpv'), scoop && W.join(scoop, 'shims'), W.join(data, 'chocolatey', 'bin')].filter(Boolean),
  };
}

/** The PATH folders to add, first to last, for what isn't found already. */
function plan(env, root, { exists = hasFile, readdir = list } = {}) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  const dirs = String(env[key] || '').split(';').map((d) => d.replace(/^"|"$/g, '')).filter(Boolean);
  const onPath = (exe) => dirs.some((d) => exists(W.join(d, exe)));
  const c = candidates(env, root, { readdir });
  const add = [];
  for (const tool of ['ffmpeg', 'ffprobe', 'vlc', 'mpv']) {
    const exe = `${tool}.exe`;
    const found = c[tool].find((d) => exists(W.join(d, exe)));
    if (!found) continue;
    // (the bundled FFmpeg goes before any other on PATH: it's the build StreamSnap was tested with, with the NVIDIA encoder)
    const bundled = root && (found === W.join(root, '..', 'ffmpeg') || found === W.join(root, 'ffmpeg'));
    if ((bundled || !onPath(exe)) && !add.includes(found)) add.push(found);
  }
  return { key, add, path: [...add, ...dirs.filter((d) => !add.includes(d))].join(';') };
}

/** Add the tools' folders to this process's PATH (Windows only). Returns the folders added. */
function extendPath(env = process.env, root = path.join(__dirname, '..', '..'), platform = process.platform) {
  if (platform !== 'win32') return [];
  const p = plan(env, root);
  if (p.add.length) env[p.key] = p.path;
  return p.add;
}

module.exports = { extendPath, plan, candidates, isDir };
