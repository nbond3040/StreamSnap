'use strict';

// Metro resolves this variant on phones. Prefer feeds that actually played
// well here over a higher resolution in the channel name. No background probes.
const samples = new Map();
function observe(id, { failed, height }) {
  const previous = samples.get(id);
  samples.delete(id);
  samples.set(id, {
    failure: failed ? Date.now() : 0,
    height: height || previous?.height,
  });
  if (samples.size > 256) samples.delete(samples.keys().next().value);
}
function penaltyFor(id) {
  const failure = samples.get(id)?.failure;
  return failure && Date.now() - failure < 15 * 60000 ? 100 : 0;
}
function score(id, estimate) {
  const h = samples.get(id)?.height;
  return (h ? h >= 2160 ? 40 : h >= 1080 ? 30 : h >= 720 ? 18 : 0 : estimate) - penaltyFor(id);
}
module.exports = { score, penaltyFor, observe };
