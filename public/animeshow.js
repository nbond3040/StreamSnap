'use strict';
/* One anime, one show. The catalog lists every season as a title of its own ("Show", "Show Season 2", "Show Final Season Part 3"), each with
   episodes counted from 1. Here they are joined: the seasons in order under their real numbers, and a list with each show in it once.
   What was watched stays stored under the entry an episode belongs to ("kitsu:45857:3"), so nothing is lost and other devices understand it.
   No DOM and no network: used by the page, the server (lib/animeshows.js asks the catalog) and the phone app.

   An "entry" is one title of the catalog, "kitsu:45857". A "record" is what's remembered of a show, enough to name and number any of its
   episodes without asking again: { id, imdb, name, poster, year, seasons, entries, extras, runs }. */
const AnimeShow = (() => {
  const SIDE = /^(ova|special|movie|music)$/i;                 // what isn't a season by itself
  const PART = /\b(part|cour) ?(2|3|4|ii|iii)\b|\bk[oō]u?hen\b/i;
  const entryOf = (vid) => { const m = /^kitsu:\d+/.exec(vid || ''); return m ? m[0] : ''; };
  const numberOf = (vid) => { const m = /^kitsu:\d+:(\d+)$/.exec(vid || ''); return m ? Number(m[1]) : 0; };
  const inOrder = (a, b) => a.season - b.season || a.episode - b.episode;
  const text = (v) => (typeof v === 'string' ? v : '');

  /** An entry's own episodes, all as season 1. `m`: the entry as the catalog sends it. */
  function episodesOf(m, id) {
    return ((m && m.videos) || []).map((v, i) => {
      const n = [v.episode, v.number].map(Number).find((x) => Number.isFinite(x) && x > 0) || i + 1;
      return { id: /^kitsu:\d+:\d+$/.test(v.id || '') ? v.id : `${id}:${n}`, season: 1, episode: n, name: v.title || v.name || `Episode ${n}`, released: v.released || '', thumbnail: v.thumbnail || '', overview: text(v.overview) };
    });
  }

  /** The episodes of a whole show (listed under its IMDb number) that the catalog has under an entry. season 0: OVAs and specials. */
  function mapped(whole, season0 = false) {
    const seen = new Set(), out = [];
    for (const v of (whole && whole.videos) || []) {
      const n = Number(v.kitsuEpisode), id = `kitsu:${v.kitsu_id}:${n}`;
      if (!/^\d+$/.test(v.kitsu_id || '') || !(n > 0) || !(v.episode > 0) || (v.season > 0) === season0 || seen.has(id)) continue;
      seen.add(id);
      out.push({ id, season: Number(v.season), episode: Number(v.episode), name: v.name || v.title || `Episode ${v.episode}`, released: v.released || v.firstAired || '', thumbnail: v.thumbnail || '', overview: text(v.overview || v.description) });
    }
    return out.sort(inOrder);
  }

  /**
   * The show as one title. `whole`: its listing under the IMDb number, or null where there's none. `more`: entries that follow its seasons and
   * aren't in that listing yet, in order: [{ id, meta }] (a season that has just begun). `last`: the entry its last season is under, for
   * episodes the listing doesn't have yet. `coming`: entries that belong to it and have nothing out. `own`: the entry that was asked for, for
   * whatever the listing lacks (a few have no name). null: no season to show.
   */
  function combine({ whole = null, more = [], last = null, coming = [], own = null }) {
    const videos = mapped(whole), known = new Set(videos.map((v) => v.id)), end = videos[videos.length - 1];
    if (end && last && last.id === entryOf(end.id)) {
      // (an endless show's own list goes on for hundreds of episodes that are only placeholders: a name, or a later date, makes one real)
      let from = numberOf(end.id), e = end;
      for (const v of episodesOf(last.meta, last.id)) {
        if (v.episode !== from + 1 || known.has(v.id)) continue;
        if (/^Episode \d+$/.test(v.name) && !(Date.parse(v.released) > Date.parse(e.released))) break;
        videos.push(e = { ...v, season: end.season, episode: e.episode + 1 }); known.add(v.id); from++;
      }
    }
    let season = end ? end.season : 0;
    for (const x of more) {
      const list = episodesOf(x.meta, x.id).filter((v) => !known.has(v.id)); if (!list.length) continue;
      // ("Season 3 Part 2" goes on where part 1 ended, as the listing will have it once it's in there)
      const before = videos[videos.length - 1], on = before && PART.test([x.meta.name, ...(x.meta.aliases || [])].join(' | ')) ? before.episode : 0;
      if (!on) season++;
      for (const v of list) { videos.push({ ...v, season, episode: v.episode + on }); known.add(v.id); }
    }
    if (!videos.length) return null;
    const first = { ...own, ...(more[0] && more[0].meta) }, id = entryOf(videos[0].id), head = { ...(whole || first) };
    for (const k of ['name', 'poster', 'background', 'description', 'releaseInfo', 'imdbRating', 'runtime']) if (!head[k] && first[k]) head[k] = first[k];
    const entries = [...new Set([...videos.map((v) => entryOf(v.id)), ...more.map((x) => x.id), ...coming])];
    return {
      id, type: 'series', anime: true, imdb: /^tt\d+$/.test((whole && whole.id) || '') ? whole.id : '', name: head.name || '',
      poster: head.poster || '', cover: first.poster || '', background: head.background || '', logo: head.logo || '', description: head.description || '', genres: head.genres || head.genre || [],
      releaseInfo: String(head.releaseInfo || head.year || ''), year: String(head.year || head.releaseInfo || ''), imdbRating: head.imdbRating || '', runtime: head.runtime || '', status: head.status || '',
      cast: people(head.cast), director: people(head.director), videos, entries, extras: [...new Set(mapped(whole, true).map((v) => entryOf(v.id)))].filter((e) => !entries.includes(e)),
    };
  }

  /** What's remembered of a show. runs: [entry's number, its episode, how many, season, episode]: where a run of an entry's episodes sits. */
  function record(show) {
    const runs = [];
    for (const v of show.videos) {
      const e = Number(entryOf(v.id).slice(6)), n = numberOf(v.id), r = runs[runs.length - 1];
      if (r && r[0] === e && r[3] === v.season && n === r[1] + r[2] && v.episode === r[4] + r[2]) r[2]++;
      else runs.push([e, n, 1, v.season, v.episode]);
    }
    return { id: show.id, imdb: show.imdb, name: show.name, poster: show.poster, year: show.releaseInfo, seasons: new Set(show.videos.map((v) => v.season)).size, entries: show.entries, extras: show.extras, runs };
  }
  /** -> { season, episode } of an episode, or null when the record doesn't have it */
  function locate(rec, vid) {
    const e = Number(entryOf(vid).slice(6)), n = numberOf(vid); if (!rec || !e || !n) return null;
    const mine = rec.runs.filter((r) => r[0] === e), r = mine.find((x) => n >= x[1] && n < x[1] + x[2]) || (mine.length && n > mine[mine.length - 1][1] ? mine[mine.length - 1] : null);   // (one that came out since)
    return r ? { season: r[3], episode: r[4] + n - r[1] } : null;
  }

  /** Where an episode is in the show's list. One the list doesn't have counts as the last one before it of its entry. -> index | -1 */
  function indexIn(videos, vid) {
    const i = videos.findIndex((v) => v.id === vid); if (i >= 0) return i;
    const e = entryOf(vid), n = numberOf(vid); let best = -1;
    if (e && n) videos.forEach((v, k) => { if (entryOf(v.id) === e && numberOf(v.id) < n) best = k; });
    return best;
  }

  /**
   * A list with every show in it once, where its first season stood. `items`: list entries ({ id, type, imdb, kind, … }); `known(id)`: the
   * record of the show an entry belongs to, null when it's known to belong to none, undefined when nobody has looked. Without a record the IMDb
   * number says which belong together. Films are never folded; OVAs and specials only disappear behind their show if it's in the list too.
   */
  function fold(items, known = () => undefined) {
    const groups = new Map();
    for (const m of items) {
      const film = m.type === 'movie', rec = film ? null : known(m.id), key = film ? m.id : rec ? rec.imdb || rec.id : m.imdb || m.id;
      if (!groups.has(key)) groups.set(key, { rec: null, seasons: [], beside: [] });
      const g = groups.get(key);
      if (rec) g.rec = rec;
      (film || (!rec && (rec === null || SIDE.test(m.kind || ''))) ? g.beside : g.seasons).push(m);
    }
    const out = [];
    for (const g of groups.values()) {
      if (g.rec) out.push(shownAs(g.rec, g.seasons.find((m) => m.id === g.rec.id) || g.seasons[0]));
      else if (g.seasons.length) out.push([...g.seasons].sort((a, b) => (parseInt(a.releaseInfo, 10) || 9999) - (parseInt(b.releaseInfo, 10) || 9999) || a.id.length - b.id.length || (a.id < b.id ? -1 : 1))[0]);
      else out.push(...g.beside);
    }
    return out;
  }
  /** Names as the catalog sends them, some with coded characters ("Jun&apos;ya Enoki"). */
  const people = (list) => (list || []).map((x) => String(x).replace(/&(?:apos|#0?39);/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
  /** What a search found, shows first, then films, OVAs and specials, and last what no film site lists (trailers, recaps, commercials). */
  function ranked(items, known = () => undefined) {
    const rank = (m) => (m.type !== 'movie' && (known(m.id) || !SIDE.test(m.kind || '')) && (m.imdb || known(m.id) || /^tv$/i.test(m.kind || '')) ? 0 : !m.imdb ? 3 : m.type === 'movie' ? 1 : 2);
    return items.map((m, i) => ({ m, i, r: rank(m) })).sort((a, b) => a.r - b.r || a.i - b.i).map((x) => x.m);
  }
  /** A list entry (or a saved title) as its show: the show's name and id, everything else it had. */
  const shownAs = (rec, m = {}) => ({ ...m, id: rec.id, type: 'series', anime: true, name: rec.name || m.name || rec.id, poster: rec.poster || m.poster || '', cover: m.poster || '', releaseInfo: rec.year || m.releaseInfo || '', seasons: rec.seasons });

  return { SIDE, entryOf, numberOf, episodesOf, mapped, combine, record, locate, indexIn, fold, ranked, shownAs };
})();
if (typeof module !== 'undefined') module.exports = AnimeShow;
