'use strict';

// A film that is stuck loading is starved, not slow: `startLimit` for the first picture, then 40 seconds a stall. (Live TV has rules
// of its own: liveengine.js.)
function buffering(start, startLimit = 45000) {
  const limit = 40000;
  let since = null, played = false;
  return (now, loading, advancing) => {
    if (advancing) played = true;
    if (!loading) { since = null; return null; }
    if (since === null) since = now;
    if (!played) return now - start >= startLimit ? 'It did not start' : null;
    return now - since >= limit ? 'Buffering for 40 seconds' : null;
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
module.exports = { buffering, fallback };
