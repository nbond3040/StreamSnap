'use strict';
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { LANGS } = require('./language');

const BASE = process.env.STREAMSNAP_SUBS_URL || 'https://opensubtitles-v3.strem.io';
const refs = new Map(); // ref -> upstream url (the browser never supplies a URL)

/**
 * OpenSubtitles' file fingerprint: the file's size plus the 64-bit little-endian words of its first and last 64 KB, summed modulo 2^64.
 * Subtitles registered under it were timed against this exact release. Two small range requests; the size comes from Content-Range.
 */
const CHUNK = 65536;
async function rangeOf(url, from, to) {
  const r = await fetch(url, { headers: { range: `bytes=${from}-${to}` }, signal: AbortSignal.timeout(12000) });
  if (r.status !== 206) { r.body && r.body.cancel().catch(() => {}); throw new Error(`range request answered ${r.status}`); }
  const total = Number((/\/(\d+)\s*$/.exec(r.headers.get('content-range') || '') || [])[1]);
  return { buf: Buffer.from(await r.arrayBuffer()), total };
}
function hashOf(size, head, tail) {
  let h = BigInt(size);
  for (const b of [head, tail]) for (let i = 0; i + 8 <= b.length; i += 8) h = (h + b.readBigUInt64LE(i)) & 0xffffffffffffffffn;
  return h.toString(16).padStart(16, '0');
}
async function fileHash(url) {
  const first = await rangeOf(url, 0, CHUNK - 1);
  const size = first.total;
  if (!size || size < CHUNK * 2) throw new Error('file size unknown');
  const last = await rangeOf(url, size - CHUNK, size - 1);
  if (first.buf.length !== CHUNK || last.buf.length !== CHUNK) throw new Error('short read');
  return { hash: hashOf(size, first.buf, last.buf), size };
}

/**
 * Subtitles in the viewer's language. With `file` ({ filename, size, hash }) the addon is told which release is playing: subtitles made
 * for that exact file come first and are marked `match: 'file'`; the rest were made for some release of the title and may be off.
 */
async function listSubtitles(type, id, lang, file = null) {
  const iso3 = (LANGS[lang] || LANGS.en).iso3;
  const name = LANGS[lang]?.name || lang;
  const path = `${BASE}/subtitles/${type}/${encodeURIComponent(id).replace(/%3A/g, ':')}`;
  const extras = file ? [file.filename && `filename=${encodeURIComponent(file.filename)}`, file.size && `videoSize=${file.size}`, file.hash && `videoHash=${file.hash}`].filter(Boolean).join('&') : '';
  const get = async (url) => {
    const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`subtitles answered ${res.status}`);
    return (await res.json()).subtitles || [];
  };
  let list;
  try { list = await get(extras ? `${path}/${extras}.json` : `${path}.json`); }
  catch (e) { if (!extras) throw e; list = await get(`${path}.json`); }   // an addon that won't take the file details: ask by title alone
  const mine = list.filter((s) => s.url && (s.lang === iso3 || s.lang === lang));
  const isFile = (s) => s.m === 'h' || s.moviehash_match === true || s.hashMatch === true;
  const ordered = [...mine.filter(isFile), ...mine.filter((s) => !isFile(s))];   // otherwise the addon's own order (it ranks by the file name)
  let n = 0;
  return ordered.slice(0, 6).map((s) => {
    const ref = crypto.createHash('sha1').update(s.url).digest('hex').slice(0, 20);
    refs.set(ref, s.url);
    const match = isFile(s) ? 'file' : 'title';
    return { ref, lang, match, label: match === 'file' ? `${name} · made for this file` : `${name} ${++n} (downloaded)` };
  });
}

function srtToVtt(srt) {
  const body = srt.replace(/^﻿/, '').replace(/\r\n?/g, '\n')
    .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  return `WEBVTT\n\n${body}`;
}

async function fetchText(ref) {
  const url = refs.get(ref);
  if (!url) throw new Error('unknown subtitle');
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`subtitle HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  let text = buf.toString('utf8');
  if (text.includes('�')) text = new TextDecoder('windows-1252').decode(buf);
  return text;
}

const fetchVtt = async (ref) => srtToVtt(await fetchText(ref));

/** External players need a local file: VLC treats --sub-file values as paths, not URLs. */
async function fetchToFile(ref) {
  const dir = path.join(os.tmpdir(), 'streamsnap-subs');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${ref}.srt`);
  fs.writeFileSync(file, await fetchText(ref));
  return file;
}

module.exports = { listSubtitles, fetchVtt, fetchToFile, srtToVtt, fileHash, hashOf, _refs: refs };
