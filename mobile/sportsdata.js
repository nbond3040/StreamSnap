'use strict';
/* Games, teams and each game's channels for the phone (Sports, Home, the guide): what the desktop's server does for its pages
   (sportsToday and gameStreams in src/server.js), out of the same parts: ESPN's schedules (src/lib/sports.js), the channel matching
   (src/lib/nba.js) and the ranking by what each channel was seen to send. No screen in here. */
const sports = require('../src/lib/sports');
const leagues = require('../src/lib/leagues');
const nba = require('../src/lib/nba');
const marks = require('../src/lib/chanmarks');
const look = require('../public/gamelook');
const { slices } = require('./model');

const HOUR = 3600000, DAY = 24 * HOUR;
const LEAGUES = leagues.publicList();
const league = key => LEAGUES.find(l => l.key === key) || null;
const startOfDay = (now = Date.now(), days = 0) => { const d = new Date(now); return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days).getTime(); };

async function dressed(key, games) {
  const l = league(key);
  const teams = await sports.league(key).teams().catch(() => []);
  const byId = new Map(teams.map(t => [t.id, t]));
  return games.map(g => look.dress(g, byId, l));
}
/** One game with its teams' colors, logos and short names. */
const dress = async (key, game) => (await dressed(key, [game]))[0];
/** The games from `from` to `to`; with `ahead`, when there are none, the next day in the week after that has some: { games, next }. */
async function games(key, from, to, ahead = false) {
  const e = sports.league(key);
  // (the service goes by US Eastern days: six hours early covers the evening before)
  const fetched = await e.fetchRange(from - 6 * HOUR, to);
  const list = fetched.filter(g => g.start >= from && g.start < to);
  if (list.length || !ahead) return { games: await dressed(key, list), next: null };
  const later = (await e.fetchRange(to, to + 7 * DAY)).filter(g => g.start >= to).sort((a, b) => a.start - b.start);
  if (!later.length) return { games: [], next: null };
  const day = startOfDay(later[0].start);
  return { games: [], next: { from: day, games: await dressed(key, later.filter(g => startOfDay(g.start) === day)) } };
}
/** Today's games of every chosen league, by start. A league that can't be reached is left out. */
async function tonight(keys) {
  const from = startOfDay(), to = startOfDay(from, 1);
  const all = await Promise.allSettled(keys.map(key => games(key, from, to)));
  return all.flatMap(r => (r.status === 'fulfilled' ? r.value.games : [])).sort((a, b) => a.start - b.start);
}
/** A game as it stands now, in the look of the one given. */
async function refresh(game) {
  const list = await sports.league(game.league).fetchRange(game.start - 6 * HOUR, game.start + HOUR);
  const g = list.find(x => x.id === game.id);
  if (!g) return game;
  const side = k => ({ ...game[k], ...g[k], short: game[k].short, color: game[k].color, logo: game[k].logo });
  return { ...game, ...g, away: side('away'), home: side('home') };
}
const teams = key => sports.league(key).teams();
const season = (key, id) => sports.league(key).teamSeason(id);
const boxScore = (key, id) => sports.league(key).boxScore(id);
/** { nba: [games], nfl: … }: the leagues' own schedules, which the provider's event slots are checked against. */
const schedules = (now) => require('../src/lib/schedules').all(now);

/** Was this channel showing a "coming up" card in the last 10 minutes, and not seen playing since? */
function showingCard(id) {
  const at = marks.placeholderAt(id), q = marks.get(id);
  return at > 0 && Date.now() - at < 10 * 60000 && !(q && q.at > at);
}
const matched = new WeakMap();   // the channel list -> game -> its channels (as the desktop: once per game while the lists stay the same)
async function match(game, index) {
  if (!matched.has(index)) matched.set(index, new Map());
  const memo = matched.get(index), key = game.league + ':' + game.id;
  if (memo.has(key)) return memo.get(key);
  const cats = new Map(index.categories.map(c => [c.id, c.name])), catName = id => cats.get(id) || '';
  const l = leagues.get(game.league || 'nba');
  // college: every school in the league, so "Texas" isn't found inside "Texas Tech"
  const schools = l.college ? await teams(l.key).then(ts => ts.map(t => t.location).filter(Boolean), () => null) : null;
  // tens of thousands of names: a few thousand at a time, so the screen stays responsive
  const found = [], slots = [];
  await slices(index.rows, part => {
    found.push(...nba.matchChannels(game, part, 16, { catName, schools }));
    // (slots whose names don't say what's on, League Pass 1-10, NCAAB 50…: kept only if their guide names this game)
    slots.push(...nba.slotChannels(game, part, { catName, max: 24 }));
  });
  const best = found.sort((a, b) => b.score - a.score || a.num - b.num).slice(0, 16), taken = new Set(best.map(c => c.id));
  best.push(...nba.slotChannels(game, slots.map(c => index.byId.get(c.id)), { catName, taken, max: 24 }));
  memo.set(key, best);
  return best;
}
/**
 * The channels that carry a game, best picture first, at most ten.
 * @param programs  async (channel) => [{ title, start, end }]   the channel's guide
 */
async function feeds(game, index, programs) {
  if (game.state === 'final' || game.postponed || !index.rows.length) return [];
  const cands = (await match(game, index)).map(c => ({ ...c }));
  const sure = await nba.confirmWithGuide(game, cands, id => programs(index.byId.get(id)), 14);
  return nba.rankByQuality(sure, { ...marks, placeholder: showingCard }).slice(0, 10)
    .map(c => ({ ...index.byId.get(c.id), quality: c.quality, measured: c.measured, failed: c.failed, placeholder: c.placeholder, why: c.why, program: c.guide }));
}
/** What a feed's picture is, measured ("1080p at 60") or going by its name ("HD"), and its bit rate. */
function sharpness(c) {
  if (c.failed) return ['Not on', ''];
  if (c.placeholder) return ['Not on yet', ''];
  const [pic, rate] = String(c.quality || '').split(' · '), m = /^(\d+[pi])(\d+)$/.exec(pic);
  return [m ? `${m[1]} at ${m[2]}` : pic || 'Not measured yet', rate || ''];
}

module.exports = { LEAGUES, league, startOfDay, dress, games, tonight, refresh, teams, season, boxScore, schedules, feeds, sharpness };
