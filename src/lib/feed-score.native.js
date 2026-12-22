'use strict';
// feed-score.js on the phone (Metro picks this file there): the same points from the same records (what a copy was seen to send, how
// its provider has been doing, its own stalls this week), without the desktop app's background checks.
const marks = require('./chanmarks');
const history = require('./livehistory');

/** Points off a copy: its provider's record lately, and the channel's own stalls this week. */
const penaltyFor = (id) => history.penaltyFor(id) + history.stallPenalty(id);

function score(id, estimate, event = false) {
  const q = marks.get(id);
  return (q ? marks.points(q) : estimate) - (marks.failedRecently(id) ? 100 : 0)
    - (event && marks.placeholderSince(id, 3600000) ? 60 : 0) - penaltyFor(id);
}
module.exports = { score, penaltyFor };
