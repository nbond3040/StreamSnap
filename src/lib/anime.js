'use strict';
// Anime releases say what they are in their names: "[SubsPlease] Show - 05 (1080p)" is Japanese audio with subtitles, "Show (English Dub)"
// is dubbed, "Show [Dual Audio]" carries both audio tracks (so it can play either way). These helpers read that and filter by it.
const DUAL = /\bdual[ ._-]?audio\b|\bdual\b|\bmulti[ ._-]?audio\b|\bmulti[ ._-]?dub\b/i;
const DUB = /\b(dubbed|dub|dubs|english[ ._-]?dub|eng[ ._-]?dub)\b/i;
const JAPANESE_AUDIO = /\b(jpn|jap|japanese)[ ._-]?(audio|dub)?\b|\bsubbed\b|\bsubs?\b/i;
const SUB = /\b(subs?|subbed|multi[ ._-]?subs?|eng[ ._-]?subs?|softsubs?|hardsubs?)\b/i;
const RAW = /\braws?\b/i;

const textOf = (s) => `${s.name || ''} ${s.filename || ''} ${s.languageLine || ''}`;

/** What a release offers: { dual, canDub, canSub, kind: 'dual'|'dub'|'sub' }. */
function classify(s) {
  const t = textOf(s);
  const dual = DUAL.test(t);
  const dubWord = DUB.test(t);
  const subWord = SUB.test(t);
  const dubOnly = dubWord && !dual && !/\b(jpn|japanese)\b/i.test(t) && !(subWord && /\bsubbed\b/i.test(t));
  const canDub = dual || dubWord;
  const canSub = !dubOnly && !(RAW.test(t) && !subWord);
  return { dual, canDub, canSub, kind: dual ? 'dual' : dubOnly ? 'dub' : 'sub' };
}

/** Releases that can be played as `kind` ('sub' = Japanese audio with subtitles, 'dub' = dubbed audio). */
function forKind(streams, kind) {
  return streams.filter((s) => { const c = classify(s); return kind === 'dub' ? c.canDub : c.canSub; });
}

/** { sub: boolean, dub: boolean } for a whole release list. */
function availability(streams) {
  let sub = false, dub = false;
  for (const s of streams) { const c = classify(s); sub = sub || c.canSub; dub = dub || c.canDub; if (sub && dub) break; }
  return { sub, dub };
}

const isKitsuId = (id) => /^kitsu:\d+(:\d+)?$/.test(id || '');

/**
 * An episode or film under the numbers a caption service may have it by, the likeliest first ([{ type, id: 'tt123:2:5' }]), from the anime catalog's
 * entry for the show; none when it doesn't say. The services know titles by their IMDb number only. Two things differ from one title to the next:
 * a show that never stops (over a thousand episodes) is listed by IMDb in seasons, by the services under one running number; and a film has an episode 1 here.
 */
function imdbOf(meta, id) {
  const ep = Number((/^kitsu:\d+:(\d+)$/.exec(id || '') || [])[1]), tt = (x) => /^tt\d+$/.test(x || '') && x; if (!meta) return [];
  const videos = meta.videos || [], placed = (v) => v && Number(v.imdbSeason) > 0 && Number(v.imdbEpisode) > 0;
  const v = ep ? videos.find((x) => x.id === id) || videos.find((x) => Number(x.episode) === ep) : videos.length === 1 ? videos[0] : null;
  const title = (v && tt(v.imdb_id)) || tt(meta.imdb_id), out = []; if (!title) return out;
  const film = meta.type === 'movie' || meta.subtype === 'movie';
  if (film || (videos.length <= 1 && !placed(v))) out.push({ type: 'movie', id: title });
  if (!placed(v)) return out;
  out.push({ type: 'series', id: `${title}:${Number(v.imdbSeason)}:${Number(v.imdbEpisode)}` });
  // the running number: only where this entry starts at the show's very first episode (otherwise its own count is that of a later season)
  const first = videos[0]; let run = Number(v.absoluteEpisode) || 0;
  if (!run && ep && placed(first) && Number(first.imdbSeason) === 1 && Number(first.imdbEpisode) === 1 && (tt(first.imdb_id) || title) === title) run = ep;
  if (run && Number(v.imdbSeason) > 1) out.push({ type: 'series', id: `${title}:1:${run}` });
  return out;
}

module.exports = { classify, forKind, availability, isKitsuId, imdbOf };
