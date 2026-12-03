'use strict';
/**
 * Today's NBA, NFL, NHL and MLB games from ESPN's public scoreboards (the same service the NBA tab uses), for the Events view:
 * a game ESPN lists gets ESPN's start time, and a slot naming two teams with no such game nearby is a leftover (last week's
 * slot names, a replay) and is left out. A league whose schedule can't be had is simply not checked.
 */
const nba = require('./nba');

const PATHS = { nba: 'basketball/nba', nfl: 'football/nfl', nhl: 'hockey/nhl', mlb: 'baseball/mlb', wnba: 'basketball/wnba' };
const BASE = () => process.env.STREAMSNAP_ESPN_URL || 'https://site.api.espn.com/apis/site/v2/sports';
const TTL = 10 * 60000, FAIL_TTL = 2 * 60000;
const cache = new Map();   // league -> { at, games | null }
const ymd = (ms) => new Date(ms).toISOString().slice(0, 10).replace(/-/g, '');

async function league(lg, now) {
  const hit = cache.get(lg);
  if (hit && now - hit.at < (hit.games ? TTL : FAIL_TTL)) return hit.games;
  let games = null;
  try {
    if (lg === 'nba') games = await nba.fetchRange(now - 86400000, now + 2 * 86400000, now);
    else {
      const url = `${BASE()}/${PATHS[lg]}/scoreboard?dates=${ymd(now - 86400000)}-${ymd(now + 2 * 86400000)}&limit=300`;
      const r = await fetch(url, { signal: AbortSignal.timeout(12000), headers: { accept: 'application/json' } });
      if (!r.ok) throw new Error(`answered ${r.status}`);
      games = ((await r.json()).events || []).map(nba.normalize).filter(Boolean);
    }
  } catch { games = hit && hit.games && now - hit.at < 6 * 3600000 ? hit.games : null; }
  cache.set(lg, { at: now, games });
  return games;
}

/** { nba: [games] | null, nfl: …, nhl: …, mlb: … }: null where ESPN couldn't be reached. */
async function all(now = Date.now()) {
  const out = {};
  await Promise.all(Object.keys(PATHS).map(async (lg) => { out[lg] = await league(lg, now); }));
  return out;
}

module.exports = { all, _cache: cache };
