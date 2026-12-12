'use strict';

const quality = require('./chanquality');

function penaltyFor(id) {
  return require('./livehistory').penaltyFor(id);
}

function score(id, estimate, event = false) {
  const q = quality.get(id);
  return (q ? quality.points(q) : estimate) - (quality.failedRecently(id) ? 100 : 0)
    - (event && require('./qualitysweep').placeholder(id) ? 60 : 0) - penaltyFor(id);
}
module.exports = { score, penaltyFor };
