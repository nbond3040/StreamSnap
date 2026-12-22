'use strict';
/* The copies of a channel (the same network on both providers, a game's several feeds) and how each has been doing: which one to start
   with, and why one couldn't be had. Neither provider is "the main one": it's whichever is better for this channel, tonight. The
   sessions that play them (lib/livesession.js) note here what the provider answered. */
const providers = require('./providers');

// Statuses that mean "no connection left on this account" (the panels each have their own), and the plain refusals
const LIMIT = new Set([429, 456, 458, 459, 460, 461, 462, 503, 509]), REFUSED = new Set([401, 403, ...LIMIT]);
const LATELY_MS = 180000;
const answers = new Map();   // channel id -> { kind, status, at }: how the last try of it failed (gone once it plays)

/** What went wrong with a channel: refused (no connection free, or the login turned down), placeholder ("coming up" card), closed (it
 *  was playing and the provider ended it), off (nothing is sent), missing (404), network (no answer at all), stopped (anything else). */
const kindOf = (status) => (REFUSED.has(status) ? 'refused' : status === 404 || status === 410 ? 'missing' : 'stopped');

function note(id, failure) {
  id = Number(id); answers.delete(id);
  if (failure) answers.set(id, { ...failure, at: Date.now() });
  if (answers.size > 500) answers.delete(answers.keys().next().value);
}
/** How it failed in the last three minutes (null: it didn't). */
function failing(id) { const a = answers.get(Number(id)); return a && Date.now() - a.at < LATELY_MS ? a : null; }

/**
 * Which copy to start with, best first: asked as a channel is tuned, so it goes by tonight, not by when the page was opened. Each copy
 * scores by what it was measured to send (or its name), less for a provider, or a channel, that has let the viewer down lately
 * (lib/livehistory.js), and a copy that just failed, was refused or shows a "coming up" card goes last.
 */
function rank(cfg, ids) {
  const lineup = require('./lineup'), chanquality = require('./chanquality');
  const list = ids.filter((id) => providers.forId(cfg, id)).map((id, i) => {
    const s = lineup.copyScore({ id, name: providers.nameOf(id) }) - (failing(id) ? 200 : 0) - (chanquality.placeholderSince(id, 600000) ? 150 : 0);
    return { id, i, s: Math.round(s * 10) / 10, q: chanquality.get(id) };
  }).sort((a, b) => b.s - a.s || a.i - b.i);
  return list.map(({ id, s, q }) => ({ id, score: s, provider: providers.providerOf(id), ...(q ? { height: q.height, fps: q.fps } : {}) }));
}

/** Of several copies that all failed, the reason worth telling (and acting on): what can clear up by itself comes first. */
const ORDER = ['refused', 'network', 'closed', 'placeholder', 'off', 'stopped', 'missing'];
function worst(errors) {
  if (!errors.length) return { code: 502, reason: 'Couldn’t play this channel.', kind: 'stopped' };
  if (errors[0].kind === 'placeholder') return errors[0];   // (the one that was picked isn't on yet: that says it)
  const at = (e) => { const i = ORDER.indexOf(e.kind); return i < 0 ? ORDER.length : i; };
  return errors.reduce((a, b) => (at(b) < at(a) ? b : a));
}

/** The account's connections right now, asked afresh (the window polls it while it waits for one). It takes no connection. */
async function connections(cfg, id) {
  const p = providers.providerOf(id);
  const [active, max] = await Promise.all([providers.activeConnections(cfg, p, 0), providers.maxConnections(cfg, p)]);
  const free = max > 0 && active != null && active < max;
  if (free && (failing(id) || {}).kind === 'refused') note(id, null);
  return { active, max, free };
}
/** Can the provider be asked anything at all right now? (The window asks while the internet or the provider is down.) */
const reachable = async (cfg, id) => (await providers.activeConnections(cfg, providers.providerOf(id), 0)) != null;

module.exports = { LIMIT, REFUSED, kindOf, note, failing, rank, worst, connections, reachable, _answers: answers };
