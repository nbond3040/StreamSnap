'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const nba = require('../src/lib/nba');

const ev = (id, date, state, hs, as, extra = {}) => ({
  id, date, status: { type: { state, shortDetail: state === 'post' ? 'Final' : state === 'in' ? 'Q3 4:12' : '7:30 PM ET', description: extra.desc || '' } },
  competitions: [{ venue: { fullName: 'TD Garden' }, broadcasts: [{ names: ['ESPN', 'NBA TV'] }], competitors: [
    { homeAway: 'home', score: String(hs), winner: hs > as, team: { id: '2', abbreviation: 'BOS', displayName: 'Boston Celtics', shortDisplayName: 'Celtics', logo: 'https://x/bos.png' }, records: [{ summary: '5-1' }] },
    { homeAway: 'away', score: String(as), team: { id: '13', abbreviation: 'LAL', displayName: 'Los Angeles Lakers', shortDisplayName: 'Lakers', logo: 'https://x/lal.png' }, records: [{ summary: '4-2' }] }] }],
});

test('ESPN events are normalised', () => {
  const g = nba.normalize(ev('401', '2026-10-22T23:30Z', 'in', 55, 50));
  assert.equal(g.state, 'live');
  assert.equal(g.home.abbr, 'BOS'); assert.equal(g.away.score, 50); assert.equal(g.detail, 'Q3 4:12');
  assert.deepEqual(g.broadcasts, ['ESPN', 'NBA TV']);
  assert.equal(nba.normalize({ id: 'x' }), null);
  assert.equal(nba.normalize(ev('1', '2026-10-22T23:30Z', 'post', 100, 90)).state, 'final');
  assert.equal(nba.normalize(ev('1', '2026-10-22T23:30Z', 'pre', 0, 0, { desc: 'Postponed' })).postponed, true);
});

test('the schedule is fetched once per range and cached', async () => {
  let hits = 0, url = '';
  const srv = http.createServer((req, res) => { hits++; url = req.url; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ events: [ev('2', '2026-10-23T00:00Z', 'pre', 0, 0), ev('1', '2026-10-22T23:30Z', 'post', 100, 90)] })); }).listen(0);
  await new Promise((r) => srv.once('listening', r));
  process.env.STREAMSNAP_NBA_URL = `http://127.0.0.1:${srv.address().port}`;
  nba._reset();
  const a = await nba.fetchRange(Date.UTC(2026, 9, 22), Date.UTC(2026, 9, 30));
  const b = await nba.fetchRange(Date.UTC(2026, 9, 22), Date.UTC(2026, 9, 30));
  assert.equal(hits, 1); assert.equal(a, b);
  assert.deepEqual(a.map((g) => g.id), ['1', '2']);   // sorted by tip-off
  assert.match(url, /dates=20261022-20261030/);
  srv.close(); delete process.env.STREAMSNAP_NBA_URL;
});

const game = nba.normalize(ev('401', '2026-10-22T23:30Z', 'pre', 0, 0));
const ch = (id, name) => ({ id, num: id, name, logo: '' });

test('the highest-quality channel carrying the game ranks first', () => {
  const list = [ch(1, 'US| ESPN HD'), ch(2, 'US| ESPN FHD'), ch(3, 'US| ESPN 4K'), ch(4, 'US| ESPN SD'), ch(5, 'US| ESPN2 FHD'), ch(9, 'US| ESPN 2 FHD'), ch(6, 'US| CNN HD'), ch(7, 'ES| ESPN Deportes FHD'), ch(8, 'US| TNT HD')];
  const r = nba.matchChannels(game, list);
  assert.deepEqual(r.map((c) => c.id).slice(0, 4), [3, 2, 1, 4]);
  assert.ok(!r.some((c) => c.id === 5 || c.id === 6 || c.id === 8), 'ESPN2, CNN and TNT do not carry this game');
  assert.ok(!r.some((c) => c.id === 9 && c.match >= 100), 'nor ESPN 2 written as two words');
  assert.equal(r[0].quality, '4K');
  assert.match(r[0].why, /ESPN/);
});

test('a per-game channel named after the teams beats a network channel', () => {
  const r = nba.matchChannels(game, [ch(1, 'US| ESPN 4K'), ch(2, 'NBA 03 | Lakers vs Celtics HD'), ch(3, 'NBA LEAGUE PASS 1 FHD')]);
  assert.equal(r[0].id, 2);
  assert.equal(r[0].why, 'Channel for this game');
  // an unnamed League Pass slot is no candidate by its name: it's checked by its guide (slotChannels + confirmWithGuide)
  assert.ok(!r.some((c) => c.id === 3));
  assert.deepEqual(nba.slotChannels(game, [ch(3, 'NBA LEAGUE PASS 1 FHD')], { catName: () => 'US| NBA PACKAGE' }).map((c) => c.id), [3]);
});

test('a slot stays only when its guide names the game', async () => {
  const slots = nba.slotChannels(game, [ch(5, 'NBA: LEAGUE PASS 1 ᴴᴰ'), ch(6, 'NBA: LEAGUE PASS 2 ᴴᴰ')], { catName: () => 'US| NBA TEAM PPV' });
  const out = await nba.confirmWithGuide(game, slots, async (id) => (id === 6 ? [{ title: 'Lakers at Celtics', start: game.start, end: game.start + 3 * 3600000 }] : []));
  assert.deepEqual(out.map((c) => c.id), [6]);
  assert.equal(out[0].why, 'Guide lists this game');
});

test('the programme guide confirms and promotes a channel', async () => {
  const cands = nba.matchChannels(game, [ch(1, 'US| ESPN 4K'), ch(2, 'US| NBA TV HD')]);
  const out = await nba.confirmWithGuide(game, cands, async (id) => (id === 2 ? [{ title: 'NBA: Lakers at Celtics', start: game.start - 60000, end: game.start + 3 * 3600000 }] : []));
  assert.equal(out[0].id, 2);
  assert.equal(out[0].why, 'Guide lists this game');
});

test('a service that rejects date ranges is queried week by week and day by day', async () => {
  const seen = [];
  const srv = http.createServer((req, res) => {
    const d = new URL(req.url, 'http://x').searchParams.get('dates'); seen.push(d);
    if (d.includes('-')) { res.writeHead(400); return res.end('bad range'); }   // ranges are refused, single days work
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ events: [ev('d' + d, `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T23:30Z`, 'pre', 0, 0)] }));
  }).listen(0);
  await new Promise((r) => srv.once('listening', r));
  process.env.STREAMSNAP_NBA_URL = `http://127.0.0.1:${srv.address().port}`;
  nba._reset();
  const games = await nba.fetchRange(Date.UTC(2026, 9, 1), Date.UTC(2026, 9, 10));
  assert.equal(games.length, 10);
  assert.ok(seen.some((d) => !d.includes('-')));
  const before = seen.length;
  await nba.fetchRange(Date.UTC(2026, 9, 11), Date.UTC(2026, 9, 14));
  assert.ok(seen.slice(before).every((d) => !d.includes('-')), 'the refusal is remembered, ranges are not tried again');
  nba._reset();
  const bad = http.createServer((q, s) => { s.writeHead(400); s.end('nope'); }).listen(0);
  await new Promise((r) => bad.once('listening', r));
  process.env.STREAMSNAP_NBA_URL = `http://127.0.0.1:${bad.address().port}`;
  await assert.rejects(nba.fetchRange(Date.UTC(2026, 9, 1), Date.UTC(2026, 9, 3)), /answered 400 for dates=.*nope/);
  srv.close(); bad.close(); delete process.env.STREAMSNAP_NBA_URL;
});

// ---- finding the game the way a person does: which channel it's on, then search for each team ----
const gameWith = (home, away, tv) => ({ ...nba.normalize(ev('9', '2026-11-28T03:00Z', 'pre', 0, 0)),
  home: { id: '1', abbr: home[0], name: home[1], nick: home[2] }, away: { id: '2', abbr: away[0], name: away[1], nick: away[2] }, tv, broadcasts: [...tv.national, ...tv.home, ...tv.away] });
const GSW = ['GS', 'Golden State Warriors', 'Warriors'], HOU = ['HOU', 'Houston Rockets', 'Rockets'];

test('a team\'s regional network is found by its full name when ESPN lists its market (ESPN only gives codes like NBCS-BA)', () => {
  const g = gameWith(GSW, HOU, { national: [], home: ['NBCS-BA'], away: ['SCHN'] });
  const list = [ch(1, 'US| ESPN HD'), ch(2, 'US| NBC Sports Bay Area HD'), ch(3, 'US| Space City Home Network'), ch(4, 'NBA 05: GSW @ HOU 10:00 PM'), ch(5, 'US| NBC 4 New York'), ch(6, 'US| Warriors TV'), ch(7, 'US| CNN')];
  const r = nba.matchChannels(g, list);
  assert.deepEqual(r.map((c) => c.id).slice(0, 3), [4, 2, 3], 'the game\'s own channel, then each team\'s network');
  assert.match(r[1].why, /Warriors' network \(NBCS-BA\)/);
  assert.ok(r.some((c) => c.id === 6 && c.why === 'Mentions the Warriors'), 'searching "warriors" finds the team channel too');
  assert.ok(!r.some((c) => [1, 5, 7].includes(c.id)), 'ESPN and NBC don\'t show this game; CNN never');
});

test('a national exclusive: the network ranks first, the regional networks drop (they are usually blacked out), NBC ≠ NBC Sports', () => {
  const g = gameWith(GSW, HOU, { national: ['NBC'], home: [], away: [] });
  const r = nba.matchChannels(g, [ch(1, 'US| NBC Sports Bay Area'), ch(2, 'US| NBC 4 Los Angeles HD'), ch(3, 'US| SCHN')]);
  assert.equal(r[0].id, 2); assert.equal(r[0].why, 'Carries NBC');
  const rsn = r.find((c) => c.id === 1);
  assert.ok(rsn.match < 45, 'NBC Sports Bay Area is not "NBC" for a national game'); assert.match(rsn.why, /may be national TV only/);
});

test('no TV listing at all: each team\'s regional network is still suggested; old network names are known (Bally Sports, AT&T SportsNet)', () => {
  const atl = ['ATL', 'Atlanta Hawks', 'Hawks'];
  const g = gameWith(atl, HOU, { national: [], home: [], away: [] });
  const r = nba.matchChannels(g, [ch(1, 'US| BALLY SPORTS SOUTHEAST FHD'), ch(2, 'US| AT&T SportsNet Southwest'), ch(3, 'US| FanDuel Sports Network North')]);
  assert.deepEqual(r.map((c) => c.id).sort(), [1, 2]);
  assert.ok(r.every((c) => c.match === 80));
});

test('Los Angeles alone doesn\'t identify a team: a Clippers game channel isn\'t taken for a Lakers game', () => {
  const lal = ['LAL', 'Los Angeles Lakers', 'Lakers'], bos = ['BOS', 'Boston Celtics', 'Celtics'];
  const g = gameWith(lal, bos, { national: [], home: ['SPECSN'], away: ['NBCS-BOS'] });
  const r = nba.matchChannels(g, [ch(1, 'NBA 02: Los Angeles Clippers vs Boston Celtics'), ch(2, 'NBA 03: Los Angeles Lakers vs Boston Celtics'), ch(3, 'US| Spectrum SportsNet HD'), ch(4, 'US| NBC Sports Boston')]);
  assert.equal(r[0].id, 2);
  assert.ok(r.find((c) => c.id === 1).match < 140);
  assert.ok(r.find((c) => c.id === 3).match === 100 && r.find((c) => c.id === 4).match === 100);
});

test('the market each broadcast is for is kept from ESPN\'s listing', () => {
  const e = ev('7', '2026-11-28T03:00Z', 'pre', 0, 0);
  e.competitions[0].broadcasts = [{ market: 'national', names: ['ESPN'] }, { market: 'home', names: ['NBCS-BOS'] }];
  e.competitions[0].geoBroadcasts = [{ type: { shortName: 'TV' }, market: { type: 'Away' }, media: { shortName: 'SPECSN' } }, { type: { shortName: 'Radio' }, market: { type: 'Home' }, media: { shortName: 'WBZ' } }];
  const g = nba.normalize(e);
  assert.deepEqual(g.tv, { national: ['ESPN'], home: ['NBCS-BOS'], away: ['SPECSN'] });
});

test('the guide: a programme naming a team ranks with the game\'s own channel (quality decides); a generic "NBA Basketball" barely moves it', async () => {
  const g = gameWith(['HOU', 'Houston Rockets', 'Rockets'], ['PHI', 'Philadelphia 76ers', '76ers'], { national: ['NBA TV'], home: [], away: [] });
  const cands = nba.matchChannels(g, [ch(1, 'NBA TV HD'), ch(2, 'Houston Rockets vs Philadelphia 76ers @ 8:00 PM'), ch(3, 'US| ESPN')]);
  const out = await nba.confirmWithGuide(g, cands, async (id) => (id === 1 ? [{ title: 'NBA Basketball', start: g.start - 60000, end: g.start + 3 * 3600000 }] : []));
  // what the user saw: NBA TV at 5 Mbit/s put above the game's own channel at 9 Mbit/s, and it didn't play
  const cq = { get: (id) => ({ 1: { height: 1080, fps: 60, kbps: 5000 }, 2: { height: 1080, fps: 60, kbps: 9000 } })[id] || null, points: require('../src/lib/chanquality').points, label: require('../src/lib/chanquality').label, failedRecently: () => null };
  assert.deepEqual(nba.rankByQuality(out, cq).map((c) => c.id), [2, 1]);
  assert.equal(out.find((c) => c.id === 1).guide, 'Live: NBA Basketball');
  // the guide naming the teams makes NBA TV as sure as the game's channel: then the better picture wins either way
  const named = await nba.confirmWithGuide(g, nba.matchChannels(g, [ch(1, 'NBA TV HD'), ch(2, 'Houston Rockets vs Philadelphia 76ers')]), async (id) => (id === 1 ? [{ title: 'NBA: 76ers at Rockets', start: g.start, end: g.start + 9e6 }] : []));
  assert.equal(named.find((c) => c.id === 1).why, 'Guide lists this game');
  assert.deepEqual(nba.rankByQuality(named, cq).map((c) => c.id), [2, 1]);
  // and a channel that just failed to play goes to the bottom
  const failing = { ...cq, failedRecently: (id) => (id === 2 ? { at: Date.now() - 120000 } : null) };
  const r = nba.rankByQuality(nba.matchChannels(g, [ch(1, 'NBA TV HD'), ch(2, 'Houston Rockets vs Philadelphia 76ers')]), failing);
  assert.equal(r[r.length - 1].id, 2); assert.match(r[r.length - 1].why, /Didn’t play 2 min ago/);
});

test('a channel showing a "coming up" card ranks below the ones already on, and says so', () => {
  const g = gameWith(['HOU', 'Houston Rockets', 'Rockets'], ['PHI', 'Philadelphia 76ers', '76ers'], { national: ['NBA TV'], home: [], away: [] });
  const cq = { get: () => null, points: () => 0, label: () => '', failedRecently: () => null, placeholder: (id) => id === 2 };
  const r = nba.rankByQuality(nba.matchChannels(g, [ch(1, 'NBA TV HD'), ch(2, 'Houston Rockets vs Philadelphia 76ers')]), cq);
  assert.deepEqual(r.map((c) => c.id), [1, 2]);
  assert.equal(r[1].placeholder, true); assert.match(r[1].why, /coming up/);
});

test('match: two providers\' lists, other sports and other games kept out, team channels found', () => {
  const T = (abbr, name, nick) => ({ abbr, name, nick, id: abbr });
  const game = { home: T('BOS', 'Boston Celtics', 'Celtics'), away: T('DET', 'Detroit Pistons', 'Pistons'), tv: { national: ['Prime Video'], home: [], away: [] } };
  const cats = { 1: 'US| NBA PACKAGE', 2: 'US| NBA TEAM PPV', 3: 'US| ESPN+ PPV', 4: 'SE| VIAPLAY', 5: 'GR| SPORTS', 6: 'US| ENTERTAINMENT', 7: 'BR| NBA PASS PPV' };
  const ch = (id, cat, name) => ({ id, num: id, cat: String(cat), name });
  const list = [
    ch(1, 1, 'Detroit Pistons vs Boston Celtics (Prime Video) @ Dec 5 7:30 PM :NBA  01'),
    ch(2, 1, 'Utah Jazz vs Denver Nuggets (Prime Video) @ Dec 5 10:00 PM :NBA  02'),      // tonight's other game
    ch(3, 3, 'US (ESPN+ 040) | Detroit Red Wings vs. Boston Bruins (2026-12-05 13:00:00)'), // hockey
    ch(4, 4, 'Boston vs Detroit @ Dec 5 7:05 PM :Viaplay SE  61'),                         // hockey, by city
    ch(5, 3, 'US (ESPN+ 041) | NHL: DET vs. BOS (2026-12-05 13:00:00)'),
    ch(6, 6, '##### AMAZON PRIME 4K #####'), ch(7, 5, 'GR| ALPHA PRIME UHD'), ch(8, 6, 'US| SPORTS PRIME TICKET HD'),
    ch(9, 2, 'NBA: BOSTON CELTICS ᴴᴰ'), ch(10, 6, 'AT&T: DETROIT PISTONS ᴿᴬᵂ'),
    ch(11, 7, 'NEXT | DET - PISTONS VS BOS - CELTICS | Sat 05 Dec 21:30 -02 (BR) | 8K EXCLUSIVE | BR: NBA PASS PPV 1'),
    ch(12, 1, 'NBA: LEAGUE PASS 4 ᴴᴰ'),
    ch(13, 1, 'NBA 02: Pistons (DET) x Celtics (BOS) start:2025-01-18 00:20:00 stop:2025-01-18 04:20:00'),   // a slot never renamed
  ];
  game.start = Date.UTC(2026, 11, 6, 0, 30);
  const r = nba.matchChannels(game, list, 20, { catName: (id) => cats[id] });
  const ids = r.map((c) => c.id);
  assert.equal(ids[0], 1);
  for (const x of [2, 3, 4, 5, 6, 7, 8, 13]) assert.ok(!ids.includes(x), `channel ${x} isn't this game`);
  assert.match(r.find((c) => c.id === 9).why, /Celtics' own channel/);
  assert.match(r.find((c) => c.id === 10).why, /Pistons' own channel/);
  assert.ok(r.find((c) => c.id === 11).score < r.find((c) => c.id === 1).score - 30, 'another country\'s copy ranks lower');
  const slots = nba.slotChannels(game, list, { catName: (id) => cats[id], taken: new Set(ids) });
  assert.deepEqual(slots.map((c) => c.id), [12], 'the unnamed League Pass slot is left to its guide');
});
