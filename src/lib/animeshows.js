'use strict';
// Which show an anime entry belongs to. The catalog (kitsu.js; the phone asks it itself) lists every season as an entry of its own; most entries
// name the show's IMDb number, under which the same catalog has the whole show with the entry behind each episode. That is one request per show
// and gives the order and the real season numbers. A season that has just begun may not be in there yet: it's found through its "Prequel" and
// "Sequel" links and added at the end. What was learned is kept (public/animeshow.js: a record), so lists and history need no request.
const AnimeShow = require('../../public/animeshow');
const { createStore } = require('./jsonstore');
const { entryOf, mapped, SIDE } = AnimeShow;

const DAY = 24 * 3600 * 1000, NONE = 3 * DAY, KEPT = 10 * 60 * 1000, LOOKED = 20 * 3600 * 1000;
const store = createStore('anime-shows', { max: 3000, ttl: 120 * DAY });   // entry -> its show's id, '' for none; "show <id>" -> the record
const HOPS = 8;                                               // entries asked for while following links, at most
const ENTRY = /^kitsu:\d+$/;

const isFilm = (m) => m.type === 'movie' || /^movie$/i.test(m.animeType || m.subtype || '');
const isSide = (m) => SIDE.test(m.animeType || m.subtype || '');
const links = (m, what) => ((m && m.links) || []).filter((l) => l && l.category === 'Franchise' && (!what || String(l.name).startsWith(what))).map((l) => entryOf(String(l.url).replace(/^.*\//, ''))).filter(Boolean);
const outBy = (m, id, when) => AnimeShow.episodesOf(m, id).some((v) => Date.parse(v.released) <= when);

/** @param entry  async (id) => the entry as the catalog sends it, or null
 *  @param whole  async (tt) => the whole show's listing, or null when it has none */
function connect({ entry, whole }) {
  const kept = new Map(), asking = new Map();                 // asked not long ago; being asked right now
  /** One question at a time per key, its answer kept a few minutes (only the newest: a long show is a big one). */
  function once(kind, key, fn) {
    const id = `${kind} ${key}`, hit = kept.get(id); if (hit && Date.now() - hit.at < KEPT) return Promise.resolve(hit.value);
    if (asking.has(id)) return asking.get(id);
    const p = Promise.resolve().then(fn).then((value) => {
      kept.delete(id); kept.set(id, { at: Date.now(), value });
      const same = [...kept.keys()].filter((k) => k.startsWith(kind)); for (const k of same.slice(0, Math.max(0, same.length - (kind === 'show' ? 40 : 12)))) kept.delete(k);
      return value;
    }).finally(() => asking.delete(id));
    asking.set(id, p); return p;
  }
  const slim = (w) => w && { ...w, links: undefined, trailers: undefined, trailerStreams: undefined, videos: (w.videos || []).filter((v) => v.kitsu_id).map((v) => ({ kitsu_id: String(v.kitsu_id), kitsuEpisode: v.kitsuEpisode, season: v.season, episode: v.episode, name: v.name || v.title, released: v.released || v.firstAired, thumbnail: v.thumbnail, overview: v.overview || v.description })) };
  const wholeOf = (tt) => once('whole', tt, async () => slim(await whole(tt)));

  // ---------- what's known ----------
  /** The record of the show an entry belongs to; null: it's known to stand alone; undefined: nobody has looked. */
  function known(id) {
    const to = store.get(id); if (to === undefined) return undefined;
    return to ? store.get(`show ${to}`) || undefined : null;
  }
  function keep(show, found = null) {
    const rec = AnimeShow.record(show), before = store.get(`show ${rec.id}`);
    // `found`: a thorough look, along the links too. One asked for in passing keeps what the last thorough look had found
    if (found) Object.assign(rec, found, { looked: Date.now() });
    else if (before) {
      for (const e of before.entries) if (!rec.entries.includes(e)) { rec.entries.push(e); rec.runs.push(...before.runs.filter((r) => r[0] === Number(e.slice(6)))); }
      Object.assign(rec, { end: before.end, more: before.more, coming: before.coming, looked: before.looked });
    }
    rec.name = rec.name || (before && before.name) || ''; rec.seasons = new Set(rec.runs.map((r) => r[3])).size;
    store.set(`show ${rec.id}`, rec);
    for (const e of rec.entries) store.set(e, rec.id);
    for (const e of rec.extras) store.set(e, '', NONE);
    return rec;
  }
  const alone = (id) => { store.set(id, '', NONE); return null; };

  // ---------- asking ----------
  const has = (w, e) => mapped(w).some((v) => entryOf(v.id) === e);
  const endOf = (w) => { const m = mapped(w); return m.length ? entryOf(m[m.length - 1].id) : ''; };
  /** The whole show an entry belongs to, with all its episodes (AnimeShow.combine); null when it's a film, a special, or on its own. */
  const load = (id) => { const rec = known(id); return once('show', rec ? rec.id : id, () => look(rec ? rec.id : id, rec)); };
  async function look(id, rec) {
    if (rec && rec.imdb && Date.now() - (rec.looked || 0) < LOOKED) {   // looked at thoroughly within a day: only its listing again
      const list = await wholeOf(rec.imdb);
      if (list && endOf(list) === rec.end) {
        const [last, ...more] = await Promise.all([rec.end, ...(rec.more || [])].map((e) => entry(e).then((meta) => meta && { id: e, meta })));
        const show = AnimeShow.combine({ whole: list, last, more: more.filter(Boolean), coming: rec.coming || [], own: last && last.meta });
        if (show) { keep(show); return show; }
      }
    }
    const own = await entry(id); if (!own) return null;
    if (isFilm(own)) return alone(id);
    let list = own.imdb_id ? await wholeOf(own.imdb_id) : null, hops = 0;
    const ask = async (e) => { hops++; return entry(e).catch(() => null); };
    const more = [], coming = [];
    if (!has(list, id)) {
      if (isSide(own) || (list && mapped(list, true).some((v) => entryOf(v.id) === id))) return alone(id);
      // not in any listing yet: back along its prequels to a season that is
      more.push({ id, meta: own }); list = null;
      const seen = new Set([id]);
      for (let cur = own; hops < HOPS;) {
        const p = links(cur, 'Prequel').find((e) => !seen.has(e)); if (!p) break;
        seen.add(p); cur = await ask(p); if (!cur) break;
        if (isFilm(cur) || isSide(cur)) continue;             // (a film between two seasons)
        if (own.imdb_id && cur.imdb_id && cur.imdb_id !== own.imdb_id) break;   // another show
        if (cur.imdb_id) { const w = await wholeOf(cur.imdb_id).catch(() => null); if (has(w, p)) { list = w; break; } }
        more.unshift({ id: p, meta: cur });
      }
    }
    // ...and on from its last season along the sequels, for what has begun since
    const end = endOf(list), tt = list ? list.id : own.imdb_id || '', seen = new Set([...mapped(list), ...mapped(list, true)].map((v) => entryOf(v.id)));
    more.forEach((x) => seen.add(x.id));
    let last = null;
    const have = new Map([[id, own], ...more.map((x) => [x.id, x.meta])]), queue = [...new Set([end, more.length ? more[more.length - 1].id : ''])].filter(Boolean);
    while (queue.length && hops < HOPS) {
      const e = queue.shift(), m = have.get(e) || await ask(e); if (!m) continue;
      have.set(e, m); if (e === end) last = { id: e, meta: m };
      for (const s of links(m, 'Sequel')) {
        if (seen.has(s) || hops >= HOPS) continue;
        seen.add(s); const n = await ask(s); if (!n) continue;
        have.set(s, n);
        if (isFilm(n) || isSide(n)) { queue.push(s); continue; }
        if (n.imdb_id && n.imdb_id !== tt) continue;          // a show of its own (its page links to it)
        more.push({ id: s, meta: n }); queue.push(s);
      }
    }
    for (let i = more.length - 1; i >= 0; i--) if ((list || i > 0) && !outBy(more[i].meta, more[i].id, Date.now() + 45 * DAY)) coming.push(...more.splice(i, 1).map((x) => x.id));
    const show = list || more.length > 1 || coming.length ? AnimeShow.combine({ whole: list, more, last, coming, own }) : null;
    if (!show) return alone(id);
    keep(show, { end, more: more.map((x) => x.id), coming });
    return show;
  }

  /** Learn which show a list entry belongs to, the cheap way: one request a show. `item`: { id, imdb, kind, type }. */
  async function learn(item) {
    if (known(item.id) !== undefined) return;
    if (item.type === 'movie' || (!item.imdb && SIDE.test(item.kind || ''))) { alone(item.id); return; }
    if (item.imdb) {
      const show = AnimeShow.combine({ whole: await wholeOf(item.imdb) });
      if (show) { keep(show); if (known(item.id) !== undefined) return; }
      if (SIDE.test(item.kind || '')) { alone(item.id); return; }
    }
    await load(item.id);
  }
  /** Learn about several, six at a time; whatever isn't answered within `ms` goes on in the background. */
  async function ensure(items, ms = 0) {
    const need = [...new Map(items.map((x) => (typeof x === 'string' ? { id: x } : x)).filter((x) => ENTRY.test(x.id) && known(x.id) === undefined).map((x) => [x.id, x])).values()];
    if (!need.length) return;
    let i = 0, timer;
    const all = Promise.all(Array.from({ length: Math.min(6, need.length) }, async () => { while (i < need.length) { try { await learn(need[i++]); } catch { /* couldn't look: shown as it is, asked again next time */ } } }));
    await (ms ? Promise.race([all, new Promise((r) => { timer = setTimeout(r, ms); })]) : all);
    clearTimeout(timer);
  }

  /** What else there is around a title: films, OVAs, specials, and shows that lead into it or follow it. -> [{ id, type, name, year, kind }] */
  async function related(id) {
    const show = await load(id).catch(() => null), own = show ? null : await entry(id), mine = new Set(show ? show.entries : [id]), out = new Map();
    const several = async (ids, fn) => { let i = 0; await Promise.all(Array.from({ length: 4 }, async () => { while (i < ids.length) { const e = ids[i++], m = await entry(e).catch(() => null); if (m) fn(e, m); } })); };
    const next = new Set(show ? show.extras : []), add = (m) => links(m).forEach((e) => next.add(e));
    if (own) add(own); else await several(show.entries.slice(0, 14), (e, m) => add(m));
    if (own && own.imdb_id) { const w = await wholeOf(own.imdb_id).catch(() => null); for (const v of [...mapped(w).slice(0, 1), ...mapped(w, true)]) next.add(entryOf(v.id)); }   // (an OVA's page: its show and the others)
    await several([...next].filter((e) => !mine.has(e)).slice(0, 24), (e, m) => out.set(e, { id: e, type: isFilm(m) ? 'movie' : 'series', imdb: m.imdb_id || '', kind: m.animeType || '', name: m.name || e, poster: m.poster || '', releaseInfo: String(m.releaseInfo || m.year || '') }));
    const list = [...out.values()]; await ensure(list);
    // (each of the shows once, and none that is this one)
    const isMine = (m) => { const r = known(m.id); return !!(r && show && r.id === show.id); };
    const shows = AnimeShow.fold(list.filter((m) => known(m.id) && !isMine(m)), known), beside = list.filter((m) => !known(m.id));
    return [...shows, ...beside].map((m) => ({ id: m.id, type: m.type, name: m.name, poster: m.poster || '', year: String(m.releaseInfo || '').slice(0, 4), kind: known(m.id) ? 'show' : String(m.kind || '').toLowerCase() })).sort((a, b) => (a.year || '9999').localeCompare(b.year || '9999'));
  }

  return { load, known, ensure, related, _forget() { kept.clear(); asking.clear(); store.reset(); } };
}

// "Trending" is one page: the catalog sends the same one whatever page is asked for. What's popular follows it, counted from here on.
const LATER = 1000;
const listAt = (kind, skip) => (kind !== 'trending' ? { kind, skip } : skip >= LATER ? { kind: 'popular', skip: skip - LATER } : { kind, skip: 0 });
/** Where the next page starts, after `count` titles; null at the end. */
const nextAt = (kind, skip, count) => (!count ? null : kind === 'trending' && skip < LATER ? LATER : skip + count);

module.exports = { connect, isFilm, isSide, listAt, nextAt };
