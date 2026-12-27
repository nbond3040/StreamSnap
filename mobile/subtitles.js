'use strict';
// Downloaded subtitles for on-demand playback, the same source and order as
// the desktop app (src/lib/subtitles.js): subtitles made for this exact file
// (matched by OpenSubtitles' file fingerprint) first, then ones made for the
// title. Everything runs on the phone: no server.
const { LANGS } = require('../src/lib/language');
const { imdbOf } = require('../src/lib/anime');

const BASE = 'https://opensubtitles-v3.strem.io';
const ANIME = 'https://anime-kitsu.strem.fun';
const CHUNK = 65536;

async function range(url, from, to, signal) {
  const res = await fetch(url, { headers: { range: 'bytes=' + from + '-' + to }, signal });
  if (res.status !== 206) throw Error('range ' + res.status);
  const total = Number((/\/(\d+)\s*$/.exec(res.headers.get('content-range') || '') || [])[1]);
  return { bytes: new Uint8Array(await res.arrayBuffer()), total };
}
// File size plus the 64-bit little-endian words of the first and last 64 KB, modulo 2^64.
function hashOf(size, head, tail) {
  let h = BigInt(size);
  const mask = (BigInt(1) << BigInt(64)) - BigInt(1);
  for (const b of [head, tail]) {
    const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
    // Two 32-bit reads: DataView's 64-bit getters are not in every JS engine.
    for (let i = 0; i + 8 <= b.length; i += 8) {
      const word = (BigInt(view.getUint32(i + 4, true)) << BigInt(32)) | BigInt(view.getUint32(i, true));
      h = (h + word) & mask;
    }
  }
  return h.toString(16).padStart(16, '0');
}
async function fileHash(url, signal) {
  const first = await range(url, 0, CHUNK - 1, signal);
  const size = first.total;
  if (!size || size < CHUNK * 2) throw Error('size unknown');
  const last = await range(url, size - CHUNK, size - 1, signal);
  if (first.bytes.length !== CHUNK || last.bytes.length !== CHUNK) throw Error('short read');
  return { hash: hashOf(size, first.bytes, last.bytes), size };
}

async function list(type, id, lang, file, signal) {
  const iso3 = (LANGS[lang] || LANGS.en).iso3;
  const name = LANGS[lang]?.name || lang;
  const base = BASE + '/subtitles/' + type + '/' + encodeURIComponent(id).replace(/%3A/g, ':');
  const extras = file ? [file.filename && 'filename=' + encodeURIComponent(file.filename),
    file.size && 'videoSize=' + file.size, file.hash && 'videoHash=' + file.hash].filter(Boolean).join('&') : '';
  const get = async url => {
    const res = await fetch(url, { signal });
    if (!res.ok) throw Error('Subtitles returned HTTP ' + res.status);
    return (await res.json()).subtitles || [];
  };
  let all;
  try { all = await get(extras ? base + '/' + extras + '.json' : base + '.json'); }
  catch (e) { if (!extras || signal?.aborted) throw e; all = await get(base + '.json'); }
  const mine = all.filter(s => /^https:\/\//i.test(s.url || '') && (s.lang === iso3 || s.lang === lang));
  const exact = s => s.m === 'h' || s.moviehash_match === true || s.hashMatch === true;
  let n = 0;
  return [...mine.filter(exact), ...mine.filter(s => !exact(s))].slice(0, 8).map(s => ({
    id: s.id || s.url, url: s.url, match: exact(s) ? 'file' : 'title',
    label: exact(s) ? name + ' (made for this file)' : name + ' ' + ++n,
  }));
}

// Anime is numbered by Kitsu here; subtitles are only listed under IMDb's numbers.
const shows = new Map();
async function known(type, id, signal) {
  const [show] = /^kitsu:\d+/.exec(id) || [];
  if (!show) return [{ type, id }];
  if (!shows.has(show)) {
    const res = await fetch(ANIME + '/meta/anime/' + show + '.json', { signal });
    if (!res.ok) throw Error('The anime catalog returned HTTP ' + res.status);
    const { meta } = await res.json();
    if (shows.size > 30) shows.clear();
    shows.set(show, meta);
  }
  return imdbOf(shows.get(show), id);
}

// Subtitles for what is playing. The fingerprint needs two small range
// requests; if the host refuses them the search is by title alone.
async function search({ type, id, lang, source, filename }, signal) {
  const titles = await known(type, id, signal);   // (the likeliest number first)
  if (!titles.length) return [];
  let file = filename ? { filename } : null;
  if (source?.uri && /^https:\/\//i.test(source.uri)) {
    try { file = { ...file, ...await fileHash(source.uri, signal) }; } catch { /* title-only search */ }
  }
  for (const t of titles) { const found = await list(t.type, t.id, lang, file, signal); if (found.length) return found; }
  return [];
}

// windows-1252 for subtitles that are not UTF-8 (common for older SRT files).
const CP1252 = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ';
function decode(bytes) {
  let start = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  let out = '', utf8 = true;
  for (let i = start; i < bytes.length && utf8;) {
    const b = bytes[i];
    const n = b < 0x80 ? 0 : (b & 0xe0) === 0xc0 ? 1 : (b & 0xf0) === 0xe0 ? 2 : (b & 0xf8) === 0xf0 ? 3 : -1;
    if (n < 0 || (n && b < 0xc2 && n === 1)) { utf8 = false; break; }
    let cp = n ? b & (0x3f >> n) : b;
    for (let k = 1; k <= n; k++) {
      const c = bytes[i + k];
      if (c === undefined || (c & 0xc0) !== 0x80) { utf8 = false; break; }
      cp = (cp << 6) | (c & 0x3f);
    }
    if (!utf8) break;
    out += String.fromCodePoint(cp);
    i += n + 1;
  }
  if (utf8) return out;
  out = '';
  for (let i = start; i < bytes.length; i++) {
    const b = bytes[i];
    out += b >= 0x80 && b < 0xa0 ? CP1252[b - 0x80] : String.fromCharCode(b);
  }
  return out;
}

const stamp = s => {
  const p = s.trim().split(' ')[0].replace(',', '.').split(':').map(parseFloat);
  return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
};
// SRT or WebVTT to [{ start, end, text }], sorted, with markup removed.
function parse(text) {
  const cues = [];
  for (const block of text.replace(/^﻿/, '').replace(/\r\n?/g, '\n').split(/\n\s*\n+/)) {
    const lines = block.split('\n');
    const i = lines.findIndex(l => l.includes('-->'));
    if (i < 0) continue;
    const [a, b] = lines[i].split('-->');
    const start = stamp(a), end = stamp(b);
    const body = lines.slice(i + 1).join('\n')
      .replace(/<[^>]*>/g, '').replace(/\{\\[^}]*\}/g, '')
      .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').trim();
    if (body && Number.isFinite(start) && Number.isFinite(end) && end > start) cues.push({ start, end, text: body });
  }
  return cues.sort((x, y) => x.start - y.start);
}

async function load(url, signal) {
  const res = await fetch(url, { signal });
  if (!res.ok) throw Error('Subtitle download failed (HTTP ' + res.status + ')');
  const cues = parse(decode(new Uint8Array(await res.arrayBuffer())));
  if (!cues.length) throw Error('That subtitle file is empty or unreadable.');
  return cues;
}

// The lines on screen at `time`; `delay` moves them later (+) or earlier (-).
function at(cues, time, delay = 0) {
  const t = time - delay;
  let lo = 0, hi = cues.length;
  while (lo < hi) { const m = (lo + hi) >> 1; if (cues[m].start <= t) lo = m + 1; else hi = m; }
  const lines = [];
  // Cues may overlap; look back a few for any still showing.
  for (let i = lo - 1; i >= 0 && i >= lo - 6; i--) if (cues[i].end > t) lines.unshift(cues[i].text);
  return lines.join('\n');
}

module.exports = { search, list, load, parse, decode, at, hashOf, fileHash };
