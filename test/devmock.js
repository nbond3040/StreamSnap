'use strict';
// Local stand-ins for Cinemeta, Torrentio and the subtitles addon, for UI testing without network.
// Usage: MOCK_VIDEO_DIR=/dir/with/a.webm,b.mkv node test/devmock.js [port]
const http = require('http');
const fs = require('fs');
const path = require('path');

const port = Number(process.argv[2] || 7990);
const dir = process.env.MOCK_VIDEO_DIR || __dirname;
const self = `http://127.0.0.1:${port}`;
const flaky = {};
const BIG = Number(process.env.MOCK_CHANNELS || 0), BIGCATS = Number(process.env.MOCK_CATS || 400);
// MOCK_LINEUP=1: a provider list shaped like the big ones (made-up names): plain US channels with copies, local stations,
// 24/7 loops, another country, and event slots in the styles providers write them, timed around now (Eastern clock)
const LINEUP = !!process.env.MOCK_LINEUP;
const LINEUP_CATS = [['1', 'US| ENTERTAINMENT'], ['2', 'US| SPORTS'], ['3', 'UK| SPORTS'], ['4', 'US| NBC NETWORK'], ['5', 'US| 24/7 CLASSICS'],
  ['6', 'US| NBA PACKAGE'], ['7', 'US| PEACOCK PPV'], ['8', 'US| NHL PACKAGE']].map(([category_id, category_name]) => ({ category_id, category_name }));
const mockStart = (h) => Math.round((Date.now() + h * 3600000) / 900000) * 900000;
const etParts = (ms) => Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(ms).map((p) => [p.type, p.value]));
const etParen = (ms) => { const p = etParts(ms); return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:00`; };
const etClock = (ms) => { const p = etParts(ms); const h = +p.hour; return `${h % 12 || 12}:${p.minute}${h < 12 ? 'am' : 'pm'}`; };
// MOCK_PROVIDER=2: a second provider with the same networks and games under its own names and ids (a two-provider setup)
const PROV2 = process.env.MOCK_PROVIDER === '2';
function lineupStreams2() {
  const nbaToday = (() => { const d = new Date(); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) + 23.5 * 3600000; })();
  const rows = [['1', 'US: CNN HD'], ['1', 'US: HGTV'], ['2', 'US: ESPN FHD'], ['2', 'US: FS1'], ['5', '24/7 SITCOM CLASSICS'],
    ['6', `US (NBA 05) | Lakers vs Celtics (${etParen(nbaToday)})`], ['7', `US (Peacock 107) | Fairfield vs. Lehigh (${etParen(mockStart(-0.5))})`]];
  return rows.map(([cat, name], i) => ({ num: i + 1, name, stream_id: 700 + i, stream_icon: '', category_id: cat }));
}
function lineupStreams() {
  if (PROV2) return lineupStreams2();
  const nbaToday = (() => { const d = new Date(); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) + 23.5 * 3600000; })();   // the mock NBA scoreboard's first game
  const rows = [
    ['1', 'US| CNN ᴴᴰ'], ['1', 'US| CNN SD'], ['1', 'US| HGTV HD'], ['1', 'US| FOOD NETWORK'], ['1', 'US| COMEDY CENTRAL HD'], ['1', 'US| CBS PHILADELPHIA'],
    ['2', 'US| ESPN ᴴᴰ', 116], ['2', 'US| ESPN (BACKUP)'], ['2', 'US| ESPN 2 FHD'], ['2', 'US| FS1 HD'], ['2', 'US| NBA TV'],
    ['3', 'UK| SKY SPORTS MAIN EVENT'], ['3', 'UK| ESPN'], ['4', 'US| NBC 4 NEW YORK'], ['5', '24/7 SITCOM CLASSICS'],
    ['6', `US (NBA 01) | Lakers vs Celtics (${etParen(nbaToday)})`], ['6', 'Celtics vs. Lakers | all | 8K EXCLUSIVE'],
    ['6', `US (NBA 02) | Bulls vs Pacers (${etParen(mockStart(1))})`], ['6', 'NO EVENT 03'],
    ['7', `US (Peacock 007) | Fairfield vs. Lehigh (${etParen(mockStart(-0.5))})`], ['7', `US (Peacock 008) | Weekly Football Preview Show (${etParen(mockStart(1))})`],
    ['7', `US (Peacock 009) | UFC Fight Night: Alpha vs. Beta (${etParen(mockStart(26))})`],
    ['8', `NHL | 06 - ${etClock(mockStart(0.5))} Islanders @ Flyers`], ['8', 'NHL | 07 -'],
  ];
  return rows.map(([cat, name, id], i) => ({ num: i + 1, name, stream_id: id || 300 + i, stream_icon: '', category_id: cat }));
}
// MOCK_ART: generated artwork (a gradient with the title) so pages can be looked at; without it, no images, as before
const art = (kind, n) => (process.env.MOCK_ART ? `${self}/art/${kind}/${encodeURIComponent(n)}.svg` : '');
// MOCK_EPG=rich: a varied, made-up schedule per channel (shows of different lengths on half-hour boundaries), so a guide grid looks real
const EPG_SHOWS = {
  news: [['Morning Briefing', 60], ['Headlines at the Hour', 30], ['Market Watch', 30], ['World Report', 60], ['Weather Watch', 30], ['Evening News', 60], ['Debate Night', 90]],
  sports: [['Basketball: Warriors at Rockets', 150], ['Pre-Game Live', 30], ['Football Highlights', 60], ['Tennis: Final Round', 120], ['The Sports Desk', 60], ['Hockey Tonight', 150], ['Golf Classic', 90]],
  movies: [['The Long Road Home', 120], ['Midnight Harbor', 105], ['Star Run', 120], ['A Quiet Summer', 90], ['Heist Season', 135], ['Coming Attractions', 30]],
  kids: [['Cartoon Corner', 30], ['Puzzle Pals', 30], ['Little Explorers', 30], ['Science Squad', 30], ['Story Time', 30]],
  nature: [['Deep Sea', 60], ['Wild Plains', 60], ['Birds of the North', 30], ['Volcano Hunters', 60]],
  music: [['Top 20 Countdown', 60], ['Live Sessions', 90], ['Throwback Hits', 60], ['Acoustic Hour', 60]],
};
const EPG_THEME = { 101: 'news', 102: 'news', 107: 'news', 103: 'sports', 104: 'sports', 108: 'sports', 120: 'sports', 121: 'sports', 122: 'sports', 123: 'sports', 105: 'movies', 106: 'movies', 109: 'movies', 110: 'kids', 111: 'nature', 112: 'music' };
function richEpg(id, limit) {
  const shows = EPG_SHOWS[EPG_THEME[id] || 'news'], slot = 1800, now = Math.floor(Date.now() / 1000);
  let i = id * 7, t = Math.floor(now / slot) * slot - slot * (1 + (id % 3));   // something already on air, started a while ago
  const out = [];
  while (out.length < limit) {
    const [title, min] = shows[i++ % shows.length], end = t + min * 60;
    if (end > now) out.push([t, end, title, `${title}: a short description of this programme, like a real listing.`]);
    t = end;
  }
  return out;
}
const posters = (n) => ({ poster: art('poster', n), background: art('bg', n), description: `Mock description for ${n}. A longer line of text so the banner has something to show across two or three lines, like a real synopsis would.`, imdbRating: '8.1', releaseInfo: '2024', genres: ['Drama'] });
const movie = { id: 'tt0000001', imdb_id: 'tt0000001', type: 'movie', name: 'Mock Movie', cast: ['Jane Actor', 'Sam Support'], director: ['Dan Director'], writer: ['Wes Writer'], ...posters('movie'), genres: ['Action', 'Drama'], runtime: '30 s' };
const videos = [], ownEpisodes = ['mkv', 'mp4'].some((x) => fs.existsSync(path.join(dir, `ep1.${x}`)));   // (with a file for each, all of them are out)
for (const [s, n] of [[1, 3], [2, 2]]) for (let e = 1; e <= n; e++) videos.push({ season: s, episode: e, name: `Episode ${s}.${e}`, released: new Date(Date.now() + ((s - 1) * 3 + e - (ownEpisodes ? 20 : 2)) * 86400000).toISOString(),
  thumbnail: s === 1 && e === 3 ? '' : art('bg', `Episode ${s}.${e}`), overview: `What happens in episode ${e} of season ${s}: a few sentences like a real episode summary, long enough to wrap onto a second or third line in the card.` });
const series = { id: 'tt0000002', imdb_id: 'tt0000002', type: 'series', name: 'Mock Series', cast: ['Jane Actor', 'Other Person'], director: [], ...posters('series'), genres: ['Comedy'], videos };

const stream = (res, label, file, extra = '') => ({
  name: `[RD+] Torrentio\n${res}`,
  title: `Mock.${label}.${res}.WEB-DL.x264\n👤 100 💾 1 GB ⚙️ Mock${extra}`,
  url: `${self}/resolve/realdebrid/KEY/${label}/null/0/${file}`,
  behaviorHints: { filename: `Mock.${label}.${res}.WEB-DL.x264.mkv` },
});

/** live.ts as a channel's stream (none was made: "not found", as from a provider without the channel). */
function sendLive(res) {
  const f = path.join(dir, 'live.ts');
  if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'content-type': 'video/mp2t' }); return fs.createReadStream(f).pipe(res);
}

const LAT = Number(process.env.MOCK_LATENCY_MS || 0);
// MOCK_MBPS: how fast films and episodes come (all requests together share it, as they share a home's connection). 0: as fast as the disk
const MBPS = Number(process.env.MOCK_MBPS || 0); let lineFree = 0;
function sendSlowly(from, res) {
  if (!MBPS) return from.pipe(res);
  res.on('close', () => from.destroy());
  (async () => {
    for await (const b of from) {
      lineFree = Math.max(lineFree, Date.now()) + b.length * 8 / MBPS / 1000;
      if (lineFree - Date.now() > 5) await new Promise((r) => setTimeout(r, lineFree - Date.now()));
      if (!res.write(b)) await new Promise((r) => { res.once('drain', r); res.once('close', r); });
    }
    res.end();
  })().catch(() => {});
}
/** The anime catalog's entries: 1, 2 and 3 are seasons of one show, 6 is its film, 7 its OVA; 4 and 5 stand alone. */
function animeEntry(n) {
  const film = n === 6, ova = n === 7, day = 86400000, tt = { 1: 'tt770001', 2: 'tt770001', 7: 'tt770001', 3: undefined }, link = (what, to) => ({ name: `${what}: Mock Anime ${to}`, category: 'Franchise', url: `stremio:///detail/series/kitsu:${to}` });
  const LINKS = { 1: [link('Sequel', 2)], 2: [link('Prequel', 1), link('Sequel', 3)], 3: [link('Prequel', 2), link('Sequel', 6)], 6: [link('Prequel', 3)] };
  return { id: `kitsu:${n}`, kitsu_id: String(n), type: film ? 'movie' : 'series', animeType: film ? 'movie' : ova ? 'OVA' : 'TV', name: ova ? 'Mock Anime OVA' : `Mock Anime ${n}`, poster: '', background: '', description: `Anime ${n}.`, genres: n % 2 ? ['Comedy'] : ['Action'], releaseInfo: String(2019 + n),
    ...(n in tt ? (tt[n] ? { imdb_id: tt[n] } : {}) : { imdb_id: `tt77000${n}` }), links: LINKS[n] || [],
    videos: film ? [{ id: `kitsu:${n}`, title: 'Film' }] : Array.from({ length: ova ? 2 : 4 }, (_, i) => ({ id: `kitsu:${n}:${i + 1}`, title: `Episode ${i + 1}`, season: 1, episode: i + 1, ...(n < 3 ? { imdb_id: 'tt770001', imdbSeason: n, imdbEpisode: i + 1 } : {}),
      released: new Date(Date.now() + (i - 2) * day - (n < 3 || ova ? (4 - n) * 365 * day + (ova ? 1000 * day : 0) : 0)).toISOString() })) };   // (seasons 1 and 2 are over; of the others the fourth episode comes tomorrow)
}
const realCreate = http.createServer;
http.createServer = (handler) => realCreate((req, res) => (LAT && /\/stream\/|\/resolve\/|\/video\//.test(req.url) ? setTimeout(() => handler(req, res), LAT) : handler(req, res)));
http.createServer((req, res) => {
  const json = (o) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  const u = new URL(req.url, self);
  let m, m0, m2;
  if ((m0 = /^\/art\/(poster|bg)\/(.+)\.svg$/.exec(u.pathname))) {
    const name = decodeURIComponent(m0[2]), hue = [...name].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 11), wide = m0[1] === 'bg';
    res.writeHead(200, { 'content-type': 'image/svg+xml' });
    return res.end(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${wide ? '1280 720' : '400 600'}"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue},60%,38%)"/><stop offset="1" stop-color="hsl(${(hue + 70) % 360},55%,16%)"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#g)"/><circle cx="${wide ? 980 : 300}" cy="${wide ? 220 : 160}" r="${wide ? 260 : 140}" fill="hsl(${(hue + 30) % 360},70%,60%)" opacity=".25"/><text x="50%" y="${wide ? '82%' : '86%'}" text-anchor="middle" font-family="sans-serif" font-weight="800" font-size="${wide ? 64 : 38}" fill="#fff" opacity=".85">${name.replace(/[<&>]/g, '')}</text></svg>`);
  }
  if (/^\/catalog\/movie\/.*boom/.test(u.pathname)) { res.writeHead(504); return res.end(); } // simulate a Cinemeta gateway timeout
  // ---- Kitsu addon + Torrentio anime stand-in ----
  if (u.pathname === '/manifest.json') return json({ id: 'mock.kitsu', catalogs: [{ type: 'anime', id: 'kitsu-anime-trending' }, { type: 'anime', id: 'kitsu-anime-popular' }, { type: 'anime', id: 'kitsu-anime-airing' }, { type: 'anime', id: 'kitsu-anime-rating' }, { type: 'anime', id: 'kitsu-anime-list', extra: [{ name: 'search' }, { name: 'genre' }, { name: 'skip' }] }] });
  if ((m = /^\/catalog\/anime\/([\w-]+)(?:\/(.*))?\.json$/.exec(u.pathname))) {
    const extra = decodeURIComponent(m[2] || ''), skip = Number((/skip=(\d+)/.exec(extra) || [])[1] || 0), q = (/search=([^&]*)/.exec(extra) || [])[1];
    const all = [1, 2, 3, 4, 5, 6].map((n) => { const { videos, links, ...x } = animeEntry(n); return x; });
    const list = (q ? all.filter((a) => a.name.toLowerCase().includes(decodeURIComponent(q).toLowerCase())) : all).slice(skip, skip + 40);
    return json({ metas: m[1] === 'kitsu-anime-airing' ? list.slice(0, 3) : list });
  }
  if ((m = /^\/meta\/(anime|series)\/kitsu:(\d+)\.json$/.exec(u.pathname))) { const n = +m[2]; if (n < 1 || n > 7) { res.writeHead(404); return res.end(); } return json({ meta: animeEntry(n) }); }
  // the whole show under its IMDb number: seasons 1 and 2, and the OVA as a special. Season 3 has just begun and isn't in it yet
  if (u.pathname === '/meta/series/tt770001.json') return json({ meta: { id: 'tt770001', type: 'series', name: 'Mock Anime', poster: '', background: '', description: 'The whole show.', genres: ['Action'], releaseInfo: '2020–', videos:
    [[1, 1], [2, 2], [0, 7]].flatMap(([season, n]) => animeEntry(n).videos.map((v) => ({ id: `tt770001:${season}:${v.episode}`, kitsu_id: String(n), kitsuEpisode: v.episode, season, episode: v.episode, name: `Part ${season}.${v.episode}`, released: v.released, overview: 'What happens.' }))) } });
  if (/^\/meta\/series\/tt77000\d\.json$/.test(u.pathname)) { res.writeHead(404); return res.end(); }
  if ((m = /\/stream\/anime\/kitsu:(\d+)(?::\d+)?\.json$/.exec(u.pathname))) {
    const n = +m[1], sub = (r) => stream(r, 'SubsPlease', 'anime.mkv'), dub = (r) => stream(r, 'English.Dub', 'anime.mkv'), dual = (r) => stream(r, 'Dual.Audio', 'anime.mkv');
    const by = { 1: [sub('1080p'), sub('720p'), dub('1080p'), dub('720p')], 2: [sub('1080p'), sub('720p')], 3: [dub('1080p')], 4: [], 5: [dual('1080p'), dual('720p')], 6: [sub('1080p'), dub('1080p')] };
    return json({ streams: by[n] || [] });
  }
  if (/\/stream\/(series|movie)\/kitsu:/.test(u.pathname)) return json({ streams: [] });   // the anime providers answer only to the "anime" type
  const who = /search=([^/.]+)/.exec(u.pathname);
  if (who && /^\/catalog\/(movie|series)\//.test(u.pathname) && /actor|director/i.test(decodeURIComponent(who[1]))) { // a person search: real credits plus a title that only shares the words
    const t = u.pathname.split('/')[2];
    return json({ metas: t === 'movie' ? [{ ...movie, releaseInfo: '2024' }, { ...movie, id: 'tt9000001', imdb_id: 'tt9000001', name: 'The Actor Story', releaseInfo: '2019', cast: ['Someone Else'] }]
      : [{ ...series, releaseInfo: '2022–' }] });
  }
  if (/^\/catalog\/(movie|series)\//.test(u.pathname)) {
    const type = u.pathname.split('/')[2], skip = Number((/skip=(\d+)/.exec(u.pathname) || [])[1] || 0);
    if (type === 'series' && skip === 80 && (flaky.n = (flaky.n || 0) + 1) <= 3) { res.writeHead(504); return res.end(); } // a few gateway timeouts, then fine
    if (skip >= 120) return json({ metas: [] });               // three pages of 40, then the end
    const base = type === 'movie' ? movie : series;
    return json({ metas: Array.from({ length: 40 }, (_, i) => ({ ...base, id: i === 0 && skip === 0 ? base.id : `tt9${String(skip + i).padStart(6, '0')}`, name: `${base.name} ${skip + i + 1}` })) });
  }
  // TMDB stand-in: tt0000001 belongs to a 3-film collection
  if (u.pathname.startsWith('/3/find/')) return json({ movie_results: u.pathname.endsWith('tt0000001') ? [{ id: 100 }] : [] });
  if (u.pathname === '/3/movie/100') return json({ belongs_to_collection: { id: 9, name: 'Mock Collection' } });
  if (u.pathname === '/3/collection/9') return json({ name: 'Mock Collection', parts: [{ id: 102, title: 'Mock Movie 3', release_date: '2026-05-01', poster_path: null }, { id: 100, title: 'Mock Movie', release_date: '2024-05-01', poster_path: null }, { id: 101, title: 'Mock Movie 2', release_date: '2025-05-01', poster_path: null }] });
  if (u.pathname === '/3/movie/100/credits') return json({ cast: [{ id: 500, name: 'Jane Actor' }], crew: [{ id: 501, name: 'Dan Director', job: 'Director' }] });
  if (u.pathname === '/3/search/person') return json({ results: /dan/i.test(u.searchParams.get('query')) ? [{ id: 501, name: 'Dan Director', popularity: 5 }] : [{ id: 999, name: 'Jane Actor Impostor', popularity: 1 }, { id: 500, name: 'Jane Actor', popularity: 9 }] });
  if (u.pathname === '/3/person/500') return json({ name: 'Jane Actor', profile_path: '/jane.jpg', known_for_department: 'Acting', birthday: '1980-02-03', biography: 'Jane acts.', combined_credits: {
    cast: [{ media_type: 'movie', id: 100, title: 'Mock Movie', release_date: '2024-05-01', poster_path: '/p.jpg', character: 'Lead', vote_count: 900, popularity: 50, genre_ids: [28] },
      { media_type: 'movie', id: 101, title: 'Mock Movie 2', release_date: '2025-05-01', poster_path: null, character: 'Cop', vote_count: 300, popularity: 20, genre_ids: [28] },
      { media_type: 'tv', id: 200, name: 'Mock Show', first_air_date: '2022-01-01', poster_path: null, character: 'Mum', vote_count: 500, popularity: 30, genre_ids: [35] },
      { media_type: 'tv', id: 300, name: 'Late Talk', first_air_date: '2023-01-01', character: 'Guest', vote_count: 90, popularity: 9, genre_ids: [10767] },
      { media_type: 'movie', id: 103, title: 'A Documentary', release_date: '2021-01-01', character: 'Herself', vote_count: 40, popularity: 5, genre_ids: [99] },
      { media_type: 'movie', id: 104, title: 'Undated', release_date: '', character: 'X', vote_count: 1, popularity: 1, genre_ids: [] }],
    crew: [{ media_type: 'movie', id: 101, title: 'Mock Movie 2', release_date: '2025-05-01', job: 'Executive Producer', vote_count: 300, popularity: 20, genre_ids: [] }] } });
  if (u.pathname === '/3/person/501') return json({ name: 'Dan Director', combined_credits: { cast: [], crew: [{ media_type: 'movie', id: 100, title: 'Mock Movie', release_date: '2024-05-01', job: 'Director', vote_count: 900, popularity: 50, genre_ids: [] }, { media_type: 'movie', id: 105, title: 'Dan Short', release_date: '2018-01-01', job: 'Screenplay', vote_count: 10, popularity: 2, genre_ids: [] }] } });
  if ((m = /^\/3\/tv\/(\d+)\/external_ids$/.exec(u.pathname))) return json({ imdb_id: 'tt0000' + m[1] });
  if ((m = /^\/3\/movie\/(\d+)\/external_ids$/.exec(u.pathname))) return json({ imdb_id: 'tt0000' + m[1] });
  // Xtream Codes stand-in (user "u", password "p")
  if (u.pathname === '/player_api.php') {
    const q = u.searchParams, act = q.get('action');
    if (q.get('username') !== 'u' || q.get('password') !== 'p') return json({ user_info: { auth: 0 } });
    // (active_cons: 1 while MOCK_REFUSE_HLS refusals are recent, as a provider counting a just-closed connection does)
    if (!act) return json({ user_info: { auth: 1, status: 'Active', exp_date: String(Math.floor(Date.now() / 1000) + 86400 * 30), max_connections: process.env.MOCK_MAXCONN || '2',
      active_cons: Date.now() - (flaky.refusedAt || 0) < Number(process.env.MOCK_REFUSE_FOR_MS || 7000) ? '1' : '0' } });
    if (BIG && act === 'get_live_categories') return json(Array.from({ length: BIGCATS }, (_, i) => ({ category_id: String(i + 1), category_name: `${['US', 'UK', 'CA', 'DE', 'FR', 'ES'][i % 6]}| CATEGORY NUMBER ${i + 1}` })));
    if (BIG && act === 'get_live_streams') return json(Array.from({ length: BIG }, (_, i) => ({ num: i + 1, name: `${['US', 'UK', 'CA', 'DE', 'FR', 'ES'][i % 6]}| CHANNEL NAME ${i + 1} HD`, stream_id: 100000 + i, stream_icon: `http://logos.example.com/images/channels/logo_${i + 1}.png`, category_id: String((i % BIGCATS) + 1) })));
    if (LINEUP && act === 'get_live_categories') return json(LINEUP_CATS);
    if (LINEUP && act === 'get_live_streams') return json(lineupStreams());
    if (act === 'get_live_categories') return json([{ category_id: '1', category_name: 'US| NEWS NETWORK' }, { category_id: '2', category_name: 'US| SPORTS NETWORK' }, { category_id: '3', category_name: 'UK| MOVIES' }, { category_id: '4', category_name: 'WORLD LIVE SPORTS' }]);
    if (act === 'get_live_streams') {
      const names = ['News One', 'World News', 'Sports HD', 'Arena Sports', 'Movie Max', 'Cinema Classics', 'News Today', 'Sports Extra', 'Film Four', 'Kids Zone', 'Nature TV', 'Music Hits'];
      const list = names.map((n, i) => ({ num: i + 1, name: (i % 3 === 2 ? 'UK| ' : 'US| ') + n.toUpperCase(), stream_id: 101 + i, stream_icon: '', category_id: String(i % 3 + 1) }));
      list.push({ num: 20, name: 'US| ESPN HD', stream_id: 120, stream_icon: '', category_id: '2' }, { num: 21, name: 'US| ESPN 4K', stream_id: 121, stream_icon: '', category_id: '2' }, { num: 22, name: 'US| ESPN2 FHD', stream_id: 122, stream_icon: '', category_id: '2' }, { num: 23, name: 'NBA 03 | Lakers vs Celtics FHD', stream_id: 123, stream_icon: '', category_id: '2' });
      list.push({ num: 15, name: 'US| PPV EVENT (NOT LIVE)', stream_id: 115, stream_icon: '', category_id: '4' }, { num: 16, name: 'US| MISSING', stream_id: 116, stream_icon: '', category_id: '4' }, { num: 17, name: 'US| SLOW PROVIDER', stream_id: 117, stream_icon: '', category_id: '4' }, { num: 18, name: 'US| DROPS CONNECTION', stream_id: 118, stream_icon: '', category_id: '4' }, { num: 13, name: '##### SPORTS #####', stream_id: 113, stream_icon: '', category_id: '2' }, { num: 14, name: 'World Cup Live', stream_id: 114, stream_icon: '', category_id: '4' });
      return json(list);
    }
    if (act === 'get_short_epg') {
      const b64 = (t) => Buffer.from(t).toString('base64'), now = Math.floor(Date.now() / 1000), id = q.get('stream_id');
      if ((process.env.MOCK_EPG_NONE || '').split(',').includes(id)) return json({ epg_listings: [] });   // a copy whose provider has no listings
      if (process.env.MOCK_EPG === 'rich') return json({ epg_listings: richEpg(+id, +q.get('limit') || 4).map(([a2, z, t, d]) => ({ title: b64(t), description: b64(d), start_timestamp: String(a2), stop_timestamp: String(z) })) });
      return json({ epg_listings: [[-1200, 2400, 'Morning Show'], [2400, 6000, 'Evening News'], [6000, 9600, 'Late Movie']].map(([a, z, t]) => ({ title: b64(`${t} ${id}`), description: b64(`About ${t}.`), start_timestamp: String(now + a), stop_timestamp: String(now + z) })) });
    }
  }
  // ---- ESPN-shaped NBA teams, team schedules and box scores ----
  { const T = [[1, 'ATL', 'Atlanta', 'Hawks', 'c8102e', 'fdb927'], [2, 'BOS', 'Boston', 'Celtics', '008348', 'ffffff'], [17, 'BKN', 'Brooklyn', 'Nets', '000000', 'ffffff'], [30, 'CHA', 'Charlotte', 'Hornets', '008ca8', '1d1060'],
      [4, 'CHI', 'Chicago', 'Bulls', 'ce1141', '000000'], [5, 'CLE', 'Cleveland', 'Cavaliers', '860038', 'bc945c'], [6, 'DAL', 'Dallas', 'Mavericks', '0064b1', 'bbc4ca'], [7, 'DEN', 'Denver', 'Nuggets', '0e2240', 'fec524'],
      [8, 'DET', 'Detroit', 'Pistons', '1d428a', 'c8102e'], [9, 'GS', 'Golden State', 'Warriors', 'fdb927', '1d428a'], [10, 'HOU', 'Houston', 'Rockets', 'ce1141', '000000'], [11, 'IND', 'Indiana', 'Pacers', '002d62', 'fdbb30'],
      [12, 'LAC', 'LA', 'Clippers', '12173f', 'c8102e'], [13, 'LAL', 'Los Angeles', 'Lakers', '552583', 'fdb927'], [29, 'MEM', 'Memphis', 'Grizzlies', '5d76a9', '12173f'], [14, 'MIA', 'Miami', 'Heat', '98002e', '000000'],
      [15, 'MIL', 'Milwaukee', 'Bucks', '00471b', 'eee1c6'], [16, 'MIN', 'Minnesota', 'Timberwolves', '266092', '79bc43'], [3, 'NO', 'New Orleans', 'Pelicans', '0a2240', 'c29b62'], [18, 'NY', 'New York', 'Knicks', '1d428a', 'f58426'],
      [25, 'OKC', 'Oklahoma City', 'Thunder', '007ac1', 'ef3b24'], [19, 'ORL', 'Orlando', 'Magic', '0077c0', 'c4ced4'], [20, 'PHI', 'Philadelphia', '76ers', '1d428a', 'e01234'], [21, 'PHX', 'Phoenix', 'Suns', '29127a', 'e56020'],
      [22, 'POR', 'Portland', 'Trail Blazers', 'e03a3e', '000000'], [23, 'SAC', 'Sacramento', 'Kings', '5a2d81', '6a7a82'], [24, 'SA', 'San Antonio', 'Spurs', 'c4ced4', '000000'], [28, 'TOR', 'Toronto', 'Raptors', 'd91244', '000000'],
      [26, 'UTAH', 'Utah', 'Jazz', '4e008e', '79a3dc'], [27, 'WSH', 'Washington', 'Wizards', 'e31837', '002b5c']];
    const teamObj = ([id, ab, loc, nick, c, a]) => ({ id: String(id), abbreviation: ab, location: loc, name: nick, displayName: `${loc === 'LA' ? 'LA' : loc} ${nick}`, shortDisplayName: nick, color: c, alternateColor: a, isActive: true,
      logos: [{ href: `${self}/nba/logo/${ab}.svg`, rel: ['full', 'default'] }] });
    let m;
    if ((m = /^\/nba\/logo\/(\w+)\.svg$/.exec(u.pathname))) {
      const t = T.find((x) => x[1] === m[1]) || T[0];
      res.writeHead(200, { 'content-type': 'image/svg+xml' });
      return res.end(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><circle cx="50" cy="50" r="46" fill="#${t[4]}" stroke="#${t[5]}" stroke-width="7"/><text x="50" y="60" font-family="sans-serif" font-size="${t[1].length > 3 ? 22 : 28}" font-weight="800" fill="#${t[5] === 'ffffff' || t[5] === '000000' ? (t[4] === '000000' ? 'ffffff' : t[5]) : t[5]}" text-anchor="middle">${t[1]}</text></svg>`);
    }
    if (u.pathname === '/nba/standings') {   // ESPN shape: conferences as children, each with entries of stats
      const EAST = ['BOS', 'BKN', 'NY', 'PHI', 'TOR', 'CHI', 'CLE', 'DET', 'IND', 'MIL', 'ATL', 'CHA', 'MIA', 'ORL', 'WSH'];
      const conf = (name, abbr, list) => ({ name, abbreviation: abbr, standings: { entries: list.map((t, i) => ({ team: { id: String(t[0]), abbreviation: t[1] },
        stats: [{ name: 'wins', value: 15 - i }, { name: 'losses', value: 3 + i }, { name: 'playoffSeed', value: i + 1 }, { name: 'streak', displayValue: i % 3 ? 'L1' : 'W2' }] })) } });
      return json({ children: [conf('Eastern Conference', 'East', T.filter((t) => EAST.includes(t[1]))), conf('Western Conference', 'West', T.filter((t) => !EAST.includes(t[1])))] });
    }
    if (u.pathname === '/nba/teams') return json({ sports: [{ leagues: [{ teams: T.map((t) => ({ team: teamObj(t) })) }] }] });
    // a season for any team: 16 games so far (every other one won), 4 still to come
    if ((m = /^\/nba\/teams\/(\d+)\/schedule$/.exec(u.pathname))) {
      const me = T.find((x) => String(x[0]) === m[1]); if (!me) { res.writeHead(404); return res.end(); }
      if (u.searchParams.get('seasontype') === '3') return json({ events: [] });
      const day = 86400000, base = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate(), 0, 30) - 16 * 2 * day;
      const events = [];
      for (let i = 0; i < 20; i++) {
        let opp = T[(T.indexOf(me) + 1 + i * 7) % T.length]; if (opp === me) opp = T[(T.indexOf(me) + 2) % T.length];
        const home = i % 2 === 0, done = i < 16, won = i % 2 === 0;
        const us = { id: String(me[0]), homeAway: home ? 'home' : 'away', team: teamObj(me), ...(done ? { score: { value: won ? 112 : 99, displayValue: won ? '112' : '99' }, winner: won } : {}) };
        const them = { id: String(opp[0]), homeAway: home ? 'away' : 'home', team: teamObj(opp), ...(done ? { score: { value: won ? 104 : 108, displayValue: won ? '104' : '108' }, winner: !won } : {}) };
        events.push({ id: String(500000 + me[0] * 100 + i), date: new Date(base + i * 2 * day).toISOString(), name: 'x',
          competitions: [{ date: new Date(base + i * 2 * day).toISOString(), competitors: [us, them], status: { type: { state: done ? 'post' : 'pre', completed: done, shortDetail: done ? 'Final' : '7:30 PM ET' } }, broadcasts: [] }] });
      }
      return json({ team: { ...teamObj(me), recordSummary: '8-8', standingSummary: '7th in Western Conference' }, season: { year: 2027, displayName: '2026-27' }, events });
    }
    if (u.pathname === '/nba/summary') {
      const ev = u.searchParams.get('event'), meId = Math.floor((+ev - 500000) / 100), me = T.find((x) => x[0] === meId) || T[9], opp = T[(T.indexOf(me) + 1 + ((+ev) % 100) * 7) % T.length];
      const labels = ['MIN', 'FG', '3PT', 'FT', 'OREB', 'DREB', 'REB', 'AST', 'STL', 'BLK', 'TO', 'PF', '+/-', 'PTS'];
      const roster = (t) => Array.from({ length: 12 }, (_, i) => i < 10
        ? { active: true, starter: i < 5, didNotPlay: false, athlete: { displayName: `${t[3]} Player ${i + 1}`, shortName: `${t[1]}. Player${i + 1}`, jersey: String(i * 3), position: { abbreviation: ['PG', 'SG', 'SF', 'PF', 'C'][i % 5] } },
          stats: [String(36 - i * 2), `${9 - (i >> 1)}-${17 - i}`, `${3 - (i >> 2)}-${7 - (i >> 1)}`, '4-5', '1', '5', '6', String(8 - (i >> 1)), '1', '0', '2', '3', '+4', String(25 - i * 2)] }
        : { active: false, starter: false, didNotPlay: true, reason: 'DNP-COACH\'S DECISION', athlete: { displayName: `${t[3]} Bench ${i + 1}`, shortName: `${t[1]}. Bench${i + 1}`, jersey: String(40 + i), position: { abbreviation: 'G' } }, stats: [] });
      const side = (t, ha, sc, win) => ({ homeAway: ha, score: String(sc), winner: win, team: teamObj(t), linescores: [28, 30, 24, sc - 82].map((v) => ({ displayValue: String(v) })) });
      return json({ header: { competitions: [{ date: new Date().toISOString(), status: { type: { state: 'post', shortDetail: 'Final' } }, competitors: [side(me, 'home', 112, true), side(opp, 'away', 104, false)] }] },
        boxscore: { players: [me, opp].map((t) => ({ team: teamObj(t), statistics: [{ labels, athletes: roster(t), totals: ['240', '42-88', '12-33', '16-20', '9', '35', '44', '26', '8', '5', '13', '19', '', '112'] }] })) } });
    }
  }
  // ---- football for the sports tabs: the NFL and college football (FBS), ESPN-shaped ----
  if ((m2 = /^\/espn\/football\/(nfl|college-football)\/(scoreboard|teams|standings|summary|teams\/(\d+)\/schedule)$/.exec(u.pathname))) {
    const college = m2[1] === 'college-football', what = m2[2], day = 86400000;
    // [id, abbr, location, mascot, colour, conference, division]
    const T = college ? [[251, 'TEX', 'Texas', 'Longhorns', 'bf5700', 'Southeastern Conference', ''], [2641, 'TTU', 'Texas Tech', 'Red Raiders', 'cc0000', 'Big 12 Conference', ''],
      [194, 'OSU', 'Ohio State', 'Buckeyes', 'ba0c2f', 'Big Ten Conference', ''], [130, 'MICH', 'Michigan', 'Wolverines', '00274c', 'Big Ten Conference', ''],
      [333, 'ALA', 'Alabama', 'Crimson Tide', '9e1b32', 'Southeastern Conference', ''], [61, 'UGA', 'Georgia', 'Bulldogs', 'ba0c2f', 'Southeastern Conference', ''],
      [2640, 'TXSO', 'Texas Southern', 'Tigers', '5c0f8b', '', '']]   // (an FCS school: in the teams list, not in the FBS standings)
      : [[8, 'DET', 'Detroit', 'Lions', '0076b6', 'National Football Conference', 'NFC North'], [3, 'CHI', 'Chicago', 'Bears', '0b162a', 'National Football Conference', 'NFC North'],
        [9, 'GB', 'Green Bay', 'Packers', '203731', 'National Football Conference', 'NFC North'], [16, 'MIN', 'Minnesota', 'Vikings', '4f2683', 'National Football Conference', 'NFC North'],
        [14, 'LAR', 'Los Angeles', 'Rams', '003594', 'National Football Conference', 'NFC West'], [12, 'KC', 'Kansas City', 'Chiefs', 'e31837', 'American Football Conference', 'AFC West']];
    const tObj = (t) => ({ id: String(t[0]), abbreviation: t[1], location: t[2], name: t[3], displayName: `${t[2]} ${t[3]}`, shortDisplayName: college ? t[2] : t[3], color: t[4], alternateColor: 'ffffff', isActive: true, logos: [] });
    const byAbbr = (a) => T.find((t) => t[1] === a);
    if (what === 'teams') return json({ sports: [{ leagues: [{ teams: T.map((t) => ({ team: tObj(t) })) }] }] });
    if (what === 'standings') {
      if (college && u.searchParams.get('group') !== '80') return json({ children: [] });
      const entries = (list) => ({ entries: list.map((t, i) => ({ team: { id: String(t[0]) }, stats: [{ name: 'wins', value: 10 - i }, { name: 'losses', value: 2 + i }, { name: 'ties', value: 0 }, { name: 'streak', displayValue: 'W3' }] })) });
      const confs = [...new Set(T.map((t) => t[5]).filter(Boolean))];
      return json({ children: confs.map((c) => {
        const mine = T.filter((t) => t[5] === c), divs = [...new Set(mine.map((t) => t[6]).filter(Boolean))];
        return divs.length ? { name: c, children: divs.map((d) => ({ name: d, standings: entries(mine.filter((t) => t[6] === d)) })) } : { name: c, standings: entries(mine) };
      }) });
    }
    // today: one game on now and one tonight; in three days, one more (a football week)
    const t0 = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate());
    const games = college ? [['MICH', 'OSU', -1, 'FOX', 3, 1], ['TEX', 'TTU', 3, 'ESPN', 0, 0], ['UGA', 'ALA', 3 * 24, 'ABC', 5, 2]]
      : [['CHI', 'DET', -1, 'FOX', 0, 0], ['LAR', 'KC', 3, 'NBC', 0, 0], ['MIN', 'GB', 3 * 24, 'Prime Video', 0, 0]];
    const event = ([h, a, hrs, tv, rh, ra], i) => {
      const start = Date.now() + hrs * 3600000, state = hrs < 0 ? 'in' : 'pre';
      const side = (t, ha, sc, rank) => ({ homeAway: ha, team: tObj(t), score: state === 'in' ? String(sc) : '0', records: [{ summary: '9-2' }], ...(rank ? { curatedRank: { current: rank } } : { curatedRank: { current: 99 } }) });
      return { id: String((college ? 401700000 : 401600000) + i), date: new Date(start).toISOString(), status: { type: { state, shortDetail: state === 'in' ? '3rd 4:12' : '8:00 PM ET' } },
        competitions: [{ venue: { fullName: 'Mock Stadium' }, broadcasts: [{ market: 'national', names: [tv] }], ...(college && i === 2 ? { notes: [{ headline: 'SEC Championship' }] } : {}),
          competitors: [side(byAbbr(h), 'home', 17, rh), side(byAbbr(a), 'away', 14, ra)] }] };
    };
    if (what === 'scoreboard') {
      if (college && u.searchParams.get('groups') !== '80') return json({ events: [] });   // (ESPN: only the Top 25 without it)
      return json({ events: games.map(event) });
    }
    if (what === 'summary') {
      const ev = games.map(event).find((e) => e.id === u.searchParams.get('event')) || games.map(event)[0];
      const [home, away] = ev.competitions[0].competitors;
      const cat = (name, text, labels, rows) => ({ name, text, labels, athletes: rows.map(([n, st]) => ({ athlete: { displayName: n, shortName: n }, stats: st })), totals: [] });
      const players = (t) => ({ team: t.team, statistics: [
        cat('passing', `${t.team.displayName} Passing`, ['C/ATT', 'YDS', 'AVG', 'TD', 'INT'], [[`${t.team.name} QB`, ['18/27', '231', '8.6', '2', '0']]]),
        cat('rushing', `${t.team.displayName} Rushing`, ['CAR', 'YDS', 'AVG', 'TD', 'LONG'], [[`${t.team.name} RB`, ['14', '77', '5.5', '1', '21']]]),
        cat('receiving', `${t.team.displayName} Receiving`, ['REC', 'YDS', 'AVG', 'TD', 'LONG', 'TGTS'], [[`${t.team.name} WR`, ['6', '98', '16.3', '1', '41', '8']]])] });
      const ls = (sc) => [{ displayValue: '7' }, { displayValue: '3' }, { displayValue: String(sc - 10) }];
      return json({ header: { competitions: [{ date: ev.date, status: ev.status, competitors: [{ ...home, linescores: ls(17) }, { ...away, linescores: ls(14) }] }] }, boxscore: { players: [players(away), players(home)] } });
    }
    // a team's season: 11 played (every other one won), one to come
    const me = T.find((t) => String(t[0]) === m2[3]); if (!me) { res.writeHead(404); return res.end(); }
    if (u.searchParams.get('seasontype') === '3') return json({ events: [] });
    const events = [];
    for (let i = 0; i < 12; i++) {
      const opp = T[(T.indexOf(me) + 1 + i) % T.length] === me ? T[(T.indexOf(me) + 2) % T.length] : T[(T.indexOf(me) + 1 + i) % T.length], done = i < 11, won = i % 2 === 0;
      const date = new Date(t0 - (11 - i) * 7 * day + 18 * 3600000).toISOString();
      events.push({ id: String(402000000 + me[0] * 100 + i), date, competitions: [{ date, status: { type: { state: done ? 'post' : 'pre', shortDetail: done ? 'Final' : '1:00 PM ET' } },
        competitors: [{ id: String(me[0]), homeAway: i % 2 ? 'away' : 'home', team: tObj(me), ...(done ? { score: { value: won ? 27 : 20, displayValue: won ? '27' : '20' }, winner: won } : {}) },
          { id: String(opp[0]), homeAway: i % 2 ? 'home' : 'away', team: tObj(opp), ...(done ? { score: { value: won ? 17 : 24, displayValue: won ? '17' : '24' }, winner: !won } : {}) }] }] });
    }
    return json({ team: { ...tObj(me), recordSummary: '6-5', standingSummary: college ? '2nd in Big Ten' : '2nd in NFC North' }, season: { displayName: '2026' }, events });
  }
  if ((m2 = /^\/espn\/(\w+)\/([\w-]+)\/scoreboard$/.exec(u.pathname))) {   // other leagues for the Events view: one NHL game tonight
    if (m2[2] !== 'nhl') return json({ events: [] });
    const start = mockStart(0.5), team = (ha, nm, nick, ab) => ({ homeAway: ha, team: { id: ab, abbreviation: ab, displayName: nm, shortDisplayName: nick } });
    return json({ events: [{ id: '9001', date: new Date(start).toISOString(), status: { type: { state: 'pre', shortDetail: '' } }, competitions: [{ competitors: [team('home', 'Philadelphia Flyers', 'Flyers', 'PHI'), team('away', 'New York Islanders', 'Islanders', 'NYI')] }] }] });
  }
  if (u.pathname === '/nba/scoreboard') { // ESPN-shaped scoreboard: two games a day; today's are one live and one upcoming
    const [a, b] = (u.searchParams.get('dates') || '').split('-');
    const d0 = Date.UTC(+a.slice(0, 4), +a.slice(4, 6) - 1, +a.slice(6, 8)), d1 = b ? Date.UTC(+b.slice(0, 4), +b.slice(4, 6) - 1, +b.slice(6, 8)) : d0;
    const pairs = [['Boston Celtics', 'Celtics', 'BOS', 2, 'Los Angeles Lakers', 'Lakers', 'LAL', 13], ['Golden State Warriors', 'Warriors', 'GS', 9, 'Miami Heat', 'Heat', 'MIA', 14],
      ...(process.env.MOCK_NBA_BUSY ? [['Chicago Bulls', 'Bulls', 'CHI', 4, 'Indiana Pacers', 'Pacers', 'IND', 11], ['Milwaukee Bucks', 'Bucks', 'MIL', 15, 'Oklahoma City Thunder', 'Thunder', 'OKC', 25], ['Houston Rockets', 'Rockets', 'HOU', 10, 'Philadelphia 76ers', '76ers', 'PHI', 20]] : [])];
    const events = []; const now = Date.now();
    for (let t = d0, k = 0; t <= d1; t += 86400000, k++) pairs.forEach((p, i) => {
      const start = t + [0, 3, -1, -2.5, 1][i] * 3600000 + 23 * 3600000 + 30 * 60000;
      const state = now > start + 3 * 3600000 ? 'post' : now >= start ? 'in' : 'pre';
      const comp = (ha, nm, nick, ab, id, sc) => ({ homeAway: ha, score: state === 'pre' ? '0' : String(sc), winner: state === 'post' && sc > 100, team: { id: String(id), abbreviation: ab, displayName: nm, shortDisplayName: nick, logo: `${self}/nba/logo/${ab}.svg` }, records: [{ summary: '5-1' }] });
      events.push({ id: String(400000 + Math.round(t / 86400000) * Math.max(2, pairs.length) + i), date: new Date(start).toISOString(), status: { type: { state, shortDetail: state === 'post' ? 'Final' : state === 'in' ? 'Q3 4:12' : '7:30 PM ET', description: state } },
        competitions: [{ venue: { fullName: 'Mock Arena' }, broadcasts: [{ names: ['ESPN'] }], competitors: [comp('home', p[0], p[1], p[2], p[3], 104), comp('away', p[4], p[5], p[6], p[7], 98)] }] });
    });
    return json({ events });
  }
  if (u.pathname === '/live/u/p/117.ts') { // a provider that can't keep up: about 30 kB/s, far below the stream's own bitrate
    res.writeHead(200, { 'content-type': 'video/mp2t' });
    const buf = fs.readFileSync(path.join(dir, 'live.ts')); let pos = 0;
    const iv = setInterval(() => { if (pos >= buf.length) pos = 0; res.write(buf.subarray(pos, pos + 3000)); pos += 3000; }, 100);
    res.on('close', () => clearInterval(iv)); return;
  }
  if (u.pathname === '/live/u/p/118.ts') { // sent at the stream's own pace, then the provider drops the connection (after MOCK_DROP_S seconds)
    if (process.env.MOCK_REFUSE_MS && Date.now() - (flaky.dropAt || 0) < Number(process.env.MOCK_REFUSE_MS)) { res.writeHead(503); return res.end(); }   // and refuses to reconnect for a moment
    res.on('close', () => { flaky.dropAt = Date.now(); });
    const buf = fs.readFileSync(path.join(dir, 'live.ts')); const rate = buf.length / Number(process.env.MOCK_LIVE_SECS || 30) / 10; let pos = 0;
    const until = Date.now() + Number(process.env.MOCK_DROP_S || 12) * 1000;
    res.writeHead(200, { 'content-type': 'video/mp2t' });
    // MOCK_STALL: instead of dropping the connection, keep it open and just stop sending (a feed the provider stopped)
    const t = setInterval(() => { if (Date.now() > until || pos >= buf.length) { clearInterval(t); return process.env.MOCK_STALL ? undefined : res.destroy(); } res.write(buf.subarray(pos, pos += Math.ceil(rate))); }, 100);
    return req.on('close', () => clearInterval(t));
  }
  // ---- HLS (…/<id>.m3u8): redirected to a token address like real providers do, a live window of 2 s segments cut from hls/*.ts,
  // moving on in real time. Channels without an hls/ folder, and the special ones (115-120), have no HLS (404: the .ts is used) ----
  { let m;
    const hdir = path.join(dir, 'hls');
    if ((m = /^\/live\/u\/p\/(\d+)\.m3u8$/.exec(u.pathname))) {
      if (!fs.existsSync(hdir) || +m[1] >= 115 && +m[1] <= 120) { res.writeHead(404); return res.end(); }
      // MOCK_NOHLS=<ids>: no HLS for those (the continuous .ts only); MOCK_REFUSE_HLS=<n>: the first n playlist requests are refused
      // (460, every connection in use), the account counting one connection until MOCK_REFUSE_FOR_MS after the last refusal
      if ((process.env.MOCK_NOHLS || '').split(',').includes(m[1])) { res.writeHead(404); return res.end(); }
      flaky.refusals = flaky.refusals ?? Number(process.env.MOCK_REFUSE_HLS || 0);
      if (flaky.refusals > 0) { flaky.refusals--; flaky.refusedAt = Date.now(); res.writeHead(460); return res.end('max connections'); }
      // MOCK_LATENCY (ms): how long the provider takes to hand over a channel's playlist (real ones: 0.5-3 s)
      return setTimeout(() => { res.writeHead(302, { location: `/hlsr/${m[1]}/tok${Date.now() % 1000}/index.m3u8` }); res.end(); }, Number(process.env.MOCK_LATENCY) || 0);
    }
    if ((m = /^\/hlsr\/(\d+)\/(tok\d+)\/index\.m3u8$/.exec(u.pathname))) {
      const files = fs.readdirSync(hdir).filter((f) => f.endsWith('.ts')).sort();
      // MOCK_HLS_T0 (ms): every channel's live window runs from that moment (two mock providers given the same one stay in step)
      flaky.hlsStart = flaky.hlsStart || {}; flaky.hlsStart[m[1]] = flaky.hlsStart[m[1]] || Number(process.env.MOCK_HLS_T0) || Date.now();
      const SEG = Number(process.env.MOCK_HLS_SEG || 2);   // the length the segments were cut to (real providers: often ~10 s)
      // MOCK_REFUSE_AT (s): from then on every request is refused (460: another device took the account's connection)
      if (Number(process.env.MOCK_REFUSE_AT) && Date.now() - flaky.hlsStart[m[1]] > Number(process.env.MOCK_REFUSE_AT) * 1000) { flaky.refusedAt = Date.now(); res.writeHead(460); return res.end('max connections'); }
      // MOCK_HLS_DIE (s): from then on the playlist stops getting new segments (a provider that stopped sending the channel)
      const die = Number(process.env.MOCK_HLS_DIE) ? flaky.hlsStart[m[1]] + Number(process.env.MOCK_HLS_DIE) * 1000 : Infinity;
      // MOCK_HLS_SLOW=<s>:<speed>: from then on new segments appear at that fraction of real time (a provider falling behind)
      const [slowAt, speed] = String(process.env.MOCK_HLS_SLOW || '').split(':').map(Number);
      let ran = Math.min(Date.now(), die) - flaky.hlsStart[m[1]];
      if (speed && ran > slowAt * 1000) ran = slowAt * 1000 + (ran - slowAt * 1000) * speed;
      const now = Math.floor(ran / (SEG * 1000)) + Math.ceil(12 / SEG);   // the newest segment; ~12 s of backlog
      const first = Math.max(0, now - Math.ceil(Number(process.env.MOCK_HLS_BACK ?? 16) / SEG));   // MOCK_HLS_BACK=0: a playlist listing only the newest segment
      // MOCK_PLACEHOLDER=<ids>: those event slots aren't on yet: a finished one-segment playlist (a "coming up" card), like providers do
      if ((process.env.MOCK_PLACEHOLDER || '').split(',').includes(m[1])) { res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }); return res.end(`#EXTM3U\n#EXT-X-TARGETDURATION:${SEG + 1}\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:3.0,\nseg/0.ts\n#EXT-X-ENDLIST\n`); }
      // MOCK_HLS_CLOSE=<s>:<for>: the first channel asked for: its playlist says it's finished from s seconds after that, for so long
      // (a provider closing a running channel by mistake)
      const [closeAt, closeFor] = String(process.env.MOCK_HLS_CLOSE || '').split(':').map(Number);
      flaky.first = flaky.first || { id: m[1], at: Date.now() };
      const asked = (Date.now() - flaky.first.at) / 1000, closed = closeAt && flaky.first.id === m[1] && asked >= closeAt && asked < closeAt + (closeFor || 1e9);
      const segs = []; for (let q = first; q <= now && q < files.length; q++) segs.push(`#EXTINF:${SEG}.0101,\nseg/${q}.ts`);   // fractional, like real providers
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' });
      return res.end(`#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:${SEG + 1}\n#EXT-X-MEDIA-SEQUENCE:${first}\n${segs.join('\n')}\n${closed || now >= files.length - 1 ? '#EXT-X-ENDLIST\n' : ''}`);
    }
    if ((m = /^\/hlsr\/(\d+)\/tok\d+\/seg\/(\d+)\.ts$/.exec(u.pathname))) {
      const files = fs.readdirSync(hdir).filter((f) => f.endsWith('.ts')).sort();
      const f = files[+m[2]]; if (!f) { res.writeHead(404); return res.end(); }
      if (m[1] === '112') { res.writeHead(500); return res.end(); }   // a channel whose HLS segments never work (its .ts does)
      flaky.seg = (flaky.seg || 0) + 1;
      if (process.env.MOCK_HLS_FLAKY && flaky.seg % 4 === 0) { res.writeHead(503); return res.end(); }   // every 4th request fails once
      // MOCK_HLS_CUT=<n>: every n-th segment breaks off half-way (a provider dropping the line)
      if (Number(process.env.MOCK_HLS_CUT) && flaky.seg % Number(process.env.MOCK_HLS_CUT) === 0) { const b = fs.readFileSync(path.join(hdir, f)); res.writeHead(200, { 'content-type': 'video/mp2t', 'content-length': b.length }); res.write(b.subarray(0, b.length >> 1)); return setTimeout(() => res.destroy(), 50); }
      // MOCK_RATE (bytes a second): how fast segments download
      if (Number(process.env.MOCK_RATE)) { const b = fs.readFileSync(path.join(hdir, f)), step = Math.ceil(Number(process.env.MOCK_RATE) / 20); let at = 0; res.writeHead(200, { 'content-type': 'video/mp2t', 'content-length': b.length }); const t = setInterval(() => { if (at >= b.length) { clearInterval(t); return res.end(); } res.write(b.subarray(at, at += step)); }, 50); return req.on('close', () => clearInterval(t)); }
      res.writeHead(200, { 'content-type': 'video/mp2t' }); return fs.createReadStream(path.join(hdir, f)).pipe(res);
    }
  }
  if (u.pathname === '/live/u/p/120.ts') { // joined between keyframes: the first bytes carry no picture set-up (SPS/PPS) yet
    const f = path.join(dir, 'midgop.ts'); if (!fs.existsSync(f)) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'content-type': 'video/mp2t' }); return fs.createReadStream(f).pipe(res);
  }
  if (u.pathname === '/live/u/p/119.ts') { // a provider that refuses the first two connections (still counting an earlier one), then sends
    flaky.busy = (flaky.busy || 0) + 1;
    if (flaky.busy % 3 !== 0) { res.writeHead(503); return res.end('max connections reached'); }
    return sendLive(res);
  }
  if (u.pathname === '/live/u/p/115.ts') { res.writeHead(200, { 'content-type': 'video/mp2t' }); return; } // off air: connects, then never sends anything
  if (u.pathname === '/live/u/p/116.ts') { res.writeHead(404); return res.end(); }
  if (/^\/live\/u\/p\/\d+\.ts$/.test(u.pathname)) { return sendLive(res); }
  if ((m = /^\/meta\/(movie|series)\/(tt9\d+)\.json$/.exec(u.pathname))) return json({ meta: { ...(m[1] === 'movie' ? movie : series), id: m[2], imdb_id: m[2], name: `Generated ${m[2]}`, ...(m[2] === 'tt9000001' ? { cast: ['Someone Else'], director: [] } : {}) } });
  if (u.pathname === '/meta/movie/tt0000001.json') return json({ meta: movie });
  if (u.pathname === '/meta/movie/tt0000009.json') return json({ meta: { ...movie, id: 'tt0000009', imdb_id: 'tt0000009', name: 'Has Its Own Subtitles' } });
  if (u.pathname === '/meta/movie/tt0000010.json') return json({ meta: { ...movie, id: 'tt0000010', imdb_id: 'tt0000010', name: 'Subtitles From Another Release' } });
  if (u.pathname === '/meta/movie/tt0000003.json') return json({ meta: { ...movie, id: 'tt0000003', imdb_id: 'tt0000003', name: 'Only French' } });
  if (u.pathname === '/meta/series/tt0000002.json') return json({ meta: series });
  if (/\/stream\/movie\/tt0000008/.test(u.pathname)) return json({ streams: [stream('1080p', 'FLAKY', 'a.webm'), stream('720p', 'PLACEHOLDER', 'a.webm'), stream('480p', 'STALE', 'a.webm')] });   // resolve failure modes
  if (/\/stream\/movie\/tt0000009/.test(u.pathname)) return json({ streams: [stream('1080p', 'INFILE', 'e.mkv')] });   // English subtitles inside the file (MOCK_VIDEO_DIR needs e.mkv)
  if (/\/stream\/movie\/tt0000010/.test(u.pathname)) return json({ streams: [stream('1080p', 'LATESUBS', 'sync.mkv')] });   // French lines inside; the English download runs 2.7 s late (MOCK_VIDEO_DIR needs sync.mkv and late.srt)
  if (/\/stream\/movie\/tt0000003/.test(u.pathname)) return json({ streams: [stream('1080p', 'FRA1', 'a.webm', '\n🇫🇷'), stream('720p', 'FRA2', 'a.webm', '\n🇫🇷')] });
  { // episodes with special files: chapters (S1E3) and a black "credits" ending (S2E1)
    const sp = /\/stream\/series\/(tt0000002:\d:\d)/.exec(u.pathname);
    const special = sp && !ownEpisodes && { 'tt0000002:1:3': 'ch.webm', 'tt0000002:2:1': 'dark.webm' }[sp[1]];
    if (special) return json({ streams: [stream('1080p', 'SPECIAL', special), stream('720p', 'SPECIAL720', special)] });
    // a file for each episode, if the video folder has them: ep1.mkv, ep2.mp4...
    const own = sp && ['mkv', 'mp4'].map((x) => `ep${sp[1].split(':')[2]}.${x}`).find((f) => fs.existsSync(path.join(dir, f)));
    if (own) { const s = stream('1080p', 'EPISODE', own); return json({ streams: [{ ...s, title: s.title.replace('1 GB', `${Math.round(fs.statSync(path.join(dir, own)).size / 1048576)} MB`) }] }); }
  }
  if (/\/stream\//.test(u.pathname)) {
    return json({ streams: [stream('1080p', 'AC3', 'b.mkv'), stream('720p', 'OPUS', 'a.webm'), stream('480p', 'OPUS2', 'a.webm'), stream('1080p', 'FR', 'a.webm', '\n🇫🇷'), stream('1080p', 'UNFLAGGEDFR', 'c.webm'), stream('2160p', 'DUALTRACK', 'd.mkv')] });
  }
  if (u.pathname.startsWith('/subtitles/')) {   // asked with the file's fingerprint: one made for that file comes back too
    if (u.pathname.includes('tt0000010')) return json({ subtitles: [{ id: '4', lang: 'eng', url: `${self}/sub.srt` }, { id: '3', lang: 'eng', url: `${self}/late.srt` }] });   // (the first is only a scrap: two lines)
    const list = [{ id: '1', lang: 'eng', url: `${self}/sub.srt` }];
    if (/videoHash=[0-9a-f]{16}/.test(u.pathname)) list.push({ id: '2', lang: 'eng', url: `${self}/sub-file.srt`, m: 'h' });
    return json({ subtitles: list });
  }
  if (u.pathname === '/sub-file.srt') { res.writeHead(200); return res.end('1\n00:00:01,000 --> 00:00:04,000\nMade for this file\n\n2\n00:00:06,000 --> 00:00:09,000\nStill in step\n'); }
  if (u.pathname === '/late.srt') { res.writeHead(200); return fs.createReadStream(path.join(dir, 'late.srt')).pipe(res); }
  if (u.pathname === '/sub.srt') { res.writeHead(200); return res.end('1\n00:00:01,000 --> 00:00:04,000\nHello captions\n\n2\n00:00:10,000 --> 00:00:12,000\nSecond line\n'); }
  if ((m = /^\/resolve\/realdebrid\/KEY\/(\w+)\/.*\/([^/]+)$/.exec(u.pathname))) {
    flaky.resolves = flaky.resolves || {}; const n = flaky.resolves[m[1]] = (flaky.resolves[m[1]] || 0) + 1;
    if (m[1] === 'FLAKY' && n === 1) { res.writeHead(200, { 'content-type': 'text/html' }); return res.end('<html>busy, try again</html>'); }   // the resolver hiccups once
    if (m[1] === 'PLACEHOLDER') { res.writeHead(302, { location: '/videos/failed_access_v2.mp4' }); return res.end(); }                   // Real-Debrid refused: Torrentio's "failed" placeholder
    res.writeHead(302, { location: `/video/${m[2]}${m[1] === 'STALE' && n === 1 ? '?expired' : ''}` }); return res.end();                // STALE: the first link we hand out is already dead
  }
  if ((m = /^\/resolve\/.*\/([^/]+)$/.exec(u.pathname))) { res.writeHead(302, { location: `/video/${m[1]}` }); return res.end(); }
  if ((m = /^\/video\/([\w.]+)$/.exec(u.pathname))) {
    if (u.searchParams.has('expired')) { res.writeHead(403); return res.end('expired'); }
    const file = path.join(dir, m[1]);
    if (!fs.existsSync(file)) { res.writeHead(404); return res.end(); }
    const size = fs.statSync(file).size, type = file.endsWith('.webm') ? 'video/webm' : 'video/x-matroska';
    const r = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
    if (r) {
      const a = +r[1], b = r[2] ? +r[2] : size - 1;
      res.writeHead(206, { 'content-type': type, 'content-range': `bytes ${a}-${b}/${size}`, 'content-length': b - a + 1, 'accept-ranges': 'bytes' });
      return sendSlowly(fs.createReadStream(file, { start: a, end: b }), res);
    }
    res.writeHead(200, { 'content-type': type, 'content-length': size, 'accept-ranges': 'bytes' });
    return sendSlowly(fs.createReadStream(file), res);
  }
  res.writeHead(404); res.end();
}).listen(port, '127.0.0.1', () => console.log('mock on', self));
