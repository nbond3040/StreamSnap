'use strict';

// One watchdog per native player. A momentary "ready" between errors cannot
// reset the backoff. Only continuous playback for a minute earns a fresh budget.
function monitor(start) {
  let last = null, advanced = start, healthySince = null;
  return (now, position) => {
    if (Number.isFinite(position) && (last === null || Math.abs(position - last) >= 0.1)) {
      if (last !== null) {
        if (now - advanced > 4000 || healthySince === null) healthySince = now;
        advanced = now;
      }
      last = position;
    }
    if (now - advanced >= 30000) return 'retry';
    return healthySince !== null && now - healthySince >= 60000 ? 'stable' : 'waiting';
  };
}

const retryDelay = (attempt) => [1500, 3000, 6000, 12000][attempt] ?? null;

// A live feed that is stuck rebuffering is starved, not slow. Waiting the full
// 30 seconds of the progress watchdog leaves a spinner on screen for too long.
// The limit follows the buffer preset: a bigger cushion takes longer to refill.
// Once a stream has played, give it longer: tearing the player down and reconnecting costs more than a short wait (a provider
// counts the dropped connection for a while, and one-connection accounts then refuse the new one).
const starveAfter = { quick: 12000, balanced: 18000, stable: 25000, ondemand: 40000 };
function buffering(preset, start, startLimit = 20000) {
  const limit = starveAfter[preset] || starveAfter.stable;
  let since = null, played = false;
  return (now, loading, advancing) => {
    if (advancing) played = true;
    if (!loading) { since = null; return null; }
    if (since === null) since = now;
    if (!played) return now - start >= startLimit ? 'Feed did not start' : null;
    return now - since >= limit ? 'Buffering for ' + Math.round(limit / 1000) + ' seconds' : null;
  };
}

// The next on-demand source to try after one fails. A source that never
// started is skipped for the next one in the ranked list (at most `limit`
// times). One that played is retried once at the same position first, since
// a dropped connection is more likely than a bad file.
function fallback(rows, row, state, limit = 3) {
  if (state.played && !state.resumed) return { action: 'resume' };
  const i = rows.indexOf(row);
  const next = i >= 0 ? rows[i + 1] : null;
  if (next && state.tried < limit) return { action: 'next', row: next };
  return { action: 'stop' };
}
module.exports = { monitor, retryDelay, buffering, fallback };
