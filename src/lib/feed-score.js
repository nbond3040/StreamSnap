'use strict';

const quality = require('./chanquality');

/** Points off a copy: its provider's record lately, and the channel's own stalls this week. */
function penaltyFor(id) {
  const lh = require('./livehistory');
  return lh.penaltyFor(id) + lh.stallPenalty(id);
}

function score(id, estimate, event = false) {
  const q = quality.get(id);
  return (q ? quality.points(q) : estimate) - (quality.failedRecently(id) ? 100 : 0)
    - (event && require('./qualitysweep').placeholder(id) ? 60 : 0) - penaltyFor(id);
}
module.exports = { score, penaltyFor };
