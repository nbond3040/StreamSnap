'use strict';
/* Channel ids in the combined list of two providers, and which provider one belongs to. The desktop app moves provider 2's numbers up
   by OFFSET (lib/providers.js); the phone puts the provider in front ("1:4711"). What is remembered about channels and providers
   (lib/livehistory.js, lib/chanmarks.js) takes either. */
const OFFSET = 1e9;   // provider 2's ids: 1 000 000 000 + its own (Xtream stream ids are far below that)
const tagged = (id) => typeof id === 'string' && /^\d+:/.test(id);
const providerOf = (id) => { if (tagged(id)) return Number(id.split(':')[0]); const n = Number(id); return n >= OFFSET ? Math.floor(n / OFFSET) : 0; };
/** The id as it is remembered under. */
const keyOf = (id) => (tagged(id) ? id : Number(id));
module.exports = { OFFSET, providerOf, keyOf };
