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
module.exports = { monitor, retryDelay };
