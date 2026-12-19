'use strict';
/**
 * Today's NBA, NFL, NHL and MLB games from ESPN's public scoreboards (the same service the NBA tab uses), for the Events view:
 * a game ESPN lists gets ESPN's start time, and a slot naming two teams with no such game nearby is a leftover (last week's
 * slot names, a replay) and is left out. A league whose schedule can't be had is simply not checked.
 */
const sports = require('./sports');

const LEAGUES = ['nba', 'nfl', 'nhl', 'mlb', 'wnba'];
const FAIL_TTL = 2 * 60000;
const cache = new Map();   // league -> { at, games | null } (a league that couldn't be reached: asked again in 2 minutes)

// (the same schedules the sports tabs show, cached there: one request serves both)
async function league(lg, now) {
  const hit = cache.get(lg);
  if (hit && !hit.games && now - hit.at < FAIL_TTL) return null;
  let games = null;
  try { games = await sports.league(lg).fetchRange(now - 86400000, now + 2 * 86400000, now); }
  catch { games = hit && hit.games && now - hit.at < 6 * 3600000 ? hit.games : null; }
  cache.set(lg, { at: now, games });
  return games;
}

/** { nba: [games] | null, nfl: …, nhl: …, mlb: … }: null where ESPN couldn't be reached. */
async function all(now = Date.now()) {
  const out = {};
  await Promise.all(LEAGUES.map(async (lg) => { out[lg] = await league(lg, now); }));
  return out;
}

module.exports = { all, _cache: cache };
