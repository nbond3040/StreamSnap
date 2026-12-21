'use strict';
/* Live TV from up to two Xtream providers at once.

   Both providers' channels go into one list. Provider 2's channel and category ids are moved up by OFFSET so they never collide
   with provider 1's (both number their channels from 1), and stay plain numbers: favorites, the phone remote, recordings, the
   Events view and the NBA tab all keep working on ids without knowing there are two providers. route(id) turns one back into
   (provider, the provider's own id) wherever the server talks to a provider: a stream, a guide lookup, a recording.

   With both in one list, the same network or game shows up once per provider: the Lineup row of a network gets copies from both,
   an event (lib/events.js) gets feeds from both, the NBA tab's game card gets channels from both, and all of them rank those by
   measured quality. The player plays the best and keeps the best one on the other provider ready behind it (lib/livesession.js). */
const xtream = require('./xtream');

const OFFSET = 1e9;   // provider 2's ids: 1 000 000 000 + its own (Xtream stream ids are far below that)

/** The configured providers, in order: [{ idx, label, client }]. Provider 1 alone when the second isn't filled in. */
function list(cfg) {
  const out = [];
  if (cfg.xtreamUrl && cfg.xtreamUser && cfg.xtreamPass) out.push({ idx: 0, label: (cfg.xtreamName || '').trim() || 'Provider 1', client: xtream.clientFor({ url: cfg.xtreamUrl, user: cfg.xtreamUser, pass: cfg.xtreamPass }) });
  if (cfg.xtream2Url && cfg.xtream2User && cfg.xtream2Pass) out.push({ idx: 1, label: (cfg.xtream2Name || '').trim() || 'Provider 2', client: xtream.clientFor({ url: cfg.xtream2Url, user: cfg.xtream2User, pass: cfg.xtream2Pass }) });
  return out;
}
const configured = (cfg) => list(cfg).length > 0;

const publicId = (idx, id) => (idx ? OFFSET * idx + Number(id) : Number(id));
/** A channel id from the combined list -> { idx, id } (the provider's own id). */
function route(id) {
  const n = Number(id);
  const idx = n >= OFFSET ? Math.floor(n / OFFSET) : 0;
  return { idx, id: n - OFFSET * idx };
}
const providerOf = (id) => route(id).idx;
const catId = (idx, id) => (!idx ? String(id) : /^\d+$/.test(String(id)) ? String(OFFSET * idx + Number(id)) : `${idx}:${id}`);

/** The provider a combined-list id belongs to, with its own id (null when that provider isn't set up any more). */
function forId(cfg, id) {
  const r = route(id), p = list(cfg).find((x) => x.idx === r.idx);
  return p ? { ...p, id: r.id } : null;
}
const liveUrl = (cfg, id, ext) => { const p = forId(cfg, id); return p ? p.client.liveUrl(p.id, ext) : null; };
const epg = (cfg, id, limit) => { const p = forId(cfg, id); return p ? p.client.epg(p.id, limit) : Promise.resolve([]); };

/**
 * Both providers' categories and channels as one list. With two providers each category's name ends in its provider's name
 * ("US| SPORTS · Provider 2"), so the lists can be told apart; channels carry `p` (the provider's index) and provider 2's numbers
 * continue after provider 1's (from the next thousand up), so typing a channel number still finds one channel.
 * A provider that fails to answer is left out (its error comes back in `errors`) as long as the other one answered.
 */
let memo = null;   // the last combined list, reused while both providers' own lists are the same (they're cached for 10 minutes)
async function catalog(cfg) {
  const ps = list(cfg);
  if (!ps.length) throw new Error('Live TV isn’t set up.');
  const got = await Promise.all(ps.map((p) => Promise.all([p.client.categories(), p.client.channels()]).then(([c, ch]) => ({ p, c, ch }), (e) => ({ p, error: e }))));
  const ok = got.filter((g) => !g.error);
  if (!ok.length) throw got[0].error;
  const sig = got.map((g) => [g.p.label, g.c, g.ch, g.error && String(g.error.message)]);
  if (memo && memo.sig.length === sig.length && memo.sig.every((x, i) => x.every((y, j) => y === sig[i][j]))) return memo.value;
  const tag = ps.length > 1;
  const categories = [], channels = [];
  let numBase = 0;
  for (const { p, c, ch } of ok) {
    const base = p.idx ? Math.ceil((numBase + 1) / 1000) * 1000 : 0;
    for (const x of c) categories.push({ id: catId(p.idx, x.id), name: tag ? `${x.name} · ${p.label}` : x.name, p: p.idx });
    for (const x of ch) channels.push({ ...x, id: publicId(p.idx, x.id), num: base + x.num, cat: catId(p.idx, x.cat), p: p.idx });
    if (!p.idx) numBase = ch.reduce((m, x) => Math.max(m, x.num), 0);
  }
  const value = { categories, channels, providers: ps.map((p) => ({ idx: p.idx, label: p.label, ok: ok.some((g) => g.p === p) })), errors: got.filter((g) => g.error).map((g) => ({ idx: g.p.idx, label: g.p.label, error: String(g.error.message || g.error) })) };
  memo = { sig, value };
  return value;
}
/** A channel's name from the last combined list ('' before one was fetched). */
function nameOf(id) {
  if (!memo) return '';
  if (!memo.names) memo.names = new Map(memo.value.channels.map((c) => [Number(c.id), c.name]));
  return memo.names.get(Number(id)) || '';
}
/** A name with provider prefixes ("US| ", "NBA: "), quality tags and punctuation taken out: the same channel on two providers
 *  ("…Warriors @ Dec 18 7:00 PM :NBA 03" on both) comes out the same. */
const nameKey = (n) => String(n || '').normalize('NFKC').toLowerCase()
  .replace(/^\s*[a-z0-9+&]{1,5}\s*[|:]\s*/, '')
  .replace(/\b(uhd|fhd|hd|sd|4k|8k|raw|hevc|h265|h264|backup|vip|exclusive)\b/g, ' ')
  .replace(/[^a-z0-9]+/g, ' ').trim();

// ---- connections: how many each provider allows, and how many we hold ----
const limits = new Map();   // idx -> { max, at }
/** Connections the provider's plan allows (its account info; asked at most every 30 minutes, 1 when it won't say). */
async function maxConnections(cfg, idx) {
  const hit = limits.get(idx);
  if (hit && Date.now() - hit.at < 30 * 60000) return hit.max;
  const p = list(cfg).find((x) => x.idx === idx);
  let max = hit ? hit.max : 1;
  try { if (p) max = (await p.client.account()).maxConnections || 1; } catch { /* keep the last answer */ }
  limits.set(idx, { max, at: Date.now() });
  return max;
}
/**
 * Connections the provider counts on this account right now (its own figure: StreamSnap's, the phone app's, any other device's),
 * asked at most every 45 s (maxAge: how old an answer may be). null when it won't say.
 */
const inUse = new Map();   // idx -> { n, at }
async function activeConnections(cfg, idx, maxAge = 45000) {
  const hit = inUse.get(idx);
  if (hit && Date.now() - hit.at < maxAge) return hit.n;
  const p = list(cfg).find((x) => x.idx === idx);
  let n = null;
  try { if (p) n = (await p.client.account()).active; } catch { /* unknown */ }
  inUse.set(idx, { n, at: Date.now() });
  return n;
}
const held = new Map();   // idx -> number of connections open right now (live sessions; recordings are counted by the caller)
const hold = (idx) => { held.set(idx, (held.get(idx) || 0) + 1); let done = false; return () => { if (!done) { done = true; held.set(idx, Math.max(0, (held.get(idx) || 1) - 1)); } }; };
const holding = (idx) => held.get(idx) || 0;

module.exports = { list, configured, route, providerOf, publicId, catId, forId, liveUrl, epg, catalog, nameOf, nameKey, maxConnections, activeConnections, hold, holding, OFFSET, _limits: limits, _inUse: inUse };
