'use strict';
/* Sync with the phone app, over the home network. This side keeps the document both agree on (lib/syncdoc.js) in sync.json, notes what
   changed here and when, and puts in what a phone brings. The phone always asks; it talks to the small server of the phone remote
   (lib/remote.js), and is paired once with the six-digit code Settings shows. No account, and nothing leaves the house.

   Logins and keys are never part of it. A phone holds a long random token; only its hash is kept here. */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const config = require('./config');
const diag = require('./diag');
const doc = require('./syncdoc');
const HomePlan = require('../../public/homeplan');
const { OFFSET } = require('./live-ids');
const { normalizeBase } = require('./channel-list');

const file = () => path.join(config.dir, 'sync.json');
const hash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const rnd = (n) => crypto.randomBytes(n).toString('hex');
let st = null, timer = null, told = () => {};

function load() {
  if (st) return st;
  let x = null; try { x = JSON.parse(fs.readFileSync(file(), 'utf8')); } catch { /* the first time, or unreadable: from scratch */ }
  st = x && x.id && x.doc ? { ...x, held: x.held || {}, phones: Array.isArray(x.phones) ? x.phones : [] } : { id: rnd(8), group: rnd(16), rev: rnd(6), first: true, doc: doc.empty(), held: {}, phones: [] };
  return st;
}
function save() {
  try {
    fs.mkdirSync(config.dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(`${file()}.tmp`, JSON.stringify(st), { mode: 0o600 }); fs.renameSync(`${file()}.tmp`, file());
  } catch { /* a read-only home */ }
}

/** The providers' fingerprints: [provider 1's, provider 2's] ('' when there is none). */
const prints = (cfg, group = load().group) => [[cfg.xtreamUrl, cfg.xtreamUser], [cfg.xtream2Url, cfg.xtream2User]].map(([url, user]) => {
  // (the password storage hasn't been opened yet: which provider it is can't be told)
  if (!url || (cfg.locked || []).length) return '';
  let base = url; try { base = normalizeBase(url); } catch { /* as it is */ }
  return doc.fingerprint(base, user, group);
});
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** This computer's own data as items of the document. */
function mine(data, cfg) {
  const out = { list: {}, seen: {}, favs: {}, prefs: {} };
  const title = (type, m) => ({ id: m.id, type, name: m.name || '', art: m.poster || '', year: '', ...(/^kitsu:/.test(m.id) ? { anime: true } : {}), ...(Array.isArray(m.genres) && m.genres.length ? { genres: m.genres } : {}) });
  for (const m of data.library) if (m && m.id) out.list[m.id] = { t: title(m.type, m) };
  for (const key of new Set([...Object.keys(data.progress), ...Object.keys(data.watched).filter((k) => data.watched[k])])) {
    const at = key.indexOf(':'), type = key.slice(0, at), vid = key.slice(at + 1), p = data.progress[key], m = (p && p.meta) || {};
    const id = m.id || (/^kitsu:\d+/.exec(vid) || /^tt\d+/.exec(vid) || [])[0];
    if (!id || (type !== 'movie' && type !== 'series')) continue;
    const done = p ? doc.over(p.pos, p.dur) : true;   // (watched before, and being watched again: where it is counts)
    out.seen[vid] = { t: title(type, { ...m, id }), pos: done ? 0 : Math.floor(p.pos || 0), dur: Math.floor((p && p.dur) || 0), ...(done ? { done: 1 } : {}),
      ...(m.episode != null ? { ep: { season: m.season || 0, episode: m.episode, name: m.episodeName || '' } } : {}), ...(p && p.at ? { at: Math.floor(p.at) } : {}) };
  }
  const fp = prints(cfg);
  for (const n of data.liveFavorites || []) { const p = n >= OFFSET ? 1 : 0; if (fp[p]) out.favs[`${fp[p]}:${n - p * OFFSET}`] = {}; }
  if (!same(cfg.homeSections, HomePlan.DEFAULT)) out.prefs.home = { v: cfg.homeSections };
  if (cfg.railOrder.length) out.prefs.menu = { v: cfg.railOrder };
  return out;
}
const idsOf = (m) => Object.fromEntries(doc.PARTS.map((p) => [p, Object.keys(m[p])]));

/** Note what changed on this computer since the last look. */
function look() {
  const s = load(), cfg = config.loadConfig(), m = mine(config.loadData(), cfg), t = Date.now(), next = { v: 1 }, fps = prints(cfg);
  // (another login for a provider, or none: its favorites are gone from here, not taken off the list)
  const had = (p) => (p === 'favs' ? (s.held.favs || []).filter((id) => fps.includes(id.split(':')[0])) : s.held[p] || []);
  for (const p of doc.PARTS) next[p] = doc.note(s.doc[p], m[p], had(p), t, { first: s.first });
  const held = idsOf(m), changed = doc.PARTS.some((p) => next[p] !== s.doc[p]);
  if (!changed && !s.first && same(held, s.held)) return false;
  s.held = held; s.first = false;
  if (changed) { s.doc = next; s.rev = rnd(6); }
  save();
  return changed;
}

/** Put the document's items into this computer's data. */
function apply() {
  const s = load(), data = config.loadData(), cfg = config.loadConfig(), have = mine(data, cfg), d = s.doc;
  let touched = 0;
  const differs = (p, id) => { const is = d[p][id], was = have[p][id]; return is.gone ? !!was : !was || doc.sig(was) !== doc.sig(is); };
  const by = (p) => Object.keys(d[p]).filter((id) => differs(p, id)).sort((a, b) => d[p][a].at - d[p][b].at);
  for (const id of by('list')) {
    touched++;
    if (d.list[id].gone) data.library = data.library.filter((m) => m.id !== id);
    else { const t = d.list[id].t; data.library.unshift({ id, type: t.type, name: t.name, poster: t.art, ...(t.genres ? { genres: t.genres } : {}) }); }
  }
  for (const id of by('seen')) {
    const x = d.seen[id]; touched++;
    if (x.gone) { for (const type of ['movie', 'series']) { delete data.progress[`${type}:${id}`]; delete data.watched[`${type}:${id}`]; } continue; }
    const key = `${x.t.type}:${id}`, prev = data.progress[key] || {}, m = prev.meta || {}, dur = x.dur || prev.dur || (x.done ? 1 : 0);
    // (the release this computer played is kept: it goes on with the same file)
    data.progress[key] = { ...prev, pos: x.done ? dur : x.pos, dur, at: x.at, meta: { ...m, id: x.t.id, type: x.t.type, name: x.t.name || m.name || '', poster: x.t.art || m.poster || '',
      ...(id !== x.t.id ? { videoId: id } : {}), ...(x.ep ? { season: x.ep.season, episode: x.ep.episode, episodeName: x.ep.name } : {}) } };
    if (x.done) data.watched[key] = true;
  }
  const fp = prints(cfg), favs = new Set(data.liveFavorites || []);
  for (const id of by('favs')) {
    const [f, n] = id.split(':'), p = f ? fp.indexOf(f) : -1; if (p < 0) continue;   // (a provider this computer doesn't have)
    touched++; favs[d.favs[id].gone ? 'delete' : 'add'](Number(n) + p * OFFSET);
  }
  const patch = {};
  for (const [id, key, none] of [['home', 'homeSections', HomePlan.DEFAULT], ['menu', 'railOrder', []]]) if (d.prefs[id] && differs('prefs', id)) patch[key] = d.prefs[id].gone ? [...none] : d.prefs[id].v;
  if (touched) { data.liveFavorites = [...favs]; config.saveData(data); }
  if (Object.keys(patch).length) config.saveConfig(patch);
  // what couldn't be kept as it came (a section this version doesn't know) is no change of the viewer's: noted as held, not as changed
  const now = mine(config.loadData(), config.loadConfig());
  for (const id of ['home', 'menu']) if (patch[id === 'home' ? 'homeSections' : 'railOrder'] && now.prefs[id] && !d.prefs[id].gone) s.doc = { ...s.doc, prefs: { ...s.doc.prefs, [id]: { ...d.prefs[id], v: now.prefs[id].v } } };
  s.held = idsOf(now); s.fps = fp.join(); save();
  return touched + Object.keys(patch).length;
}

/** The key both sides name providers with: the smaller of the two, so that any number of phones and computers end up with one. */
function regroup(group) {
  const s = load();
  if (!/^[0-9a-f]{32}$/.test(group || '') || group >= s.group) return;
  const cfg = config.loadConfig(), old = prints(cfg), now = prints(cfg, group), known = old.map((o, i) => ({ old: o, now: now[i] })).filter((k) => k.old);
  s.doc = { ...s.doc, favs: doc.rekey(s.doc.favs, known) }; s.held = { ...s.held, favs: Object.keys(doc.rekey(Object.fromEntries((s.held.favs || []).map((k) => [k, 1])), known)) };
  s.group = group; s.rev = rnd(6); save();
}

/** One exchange. body: { group, since: the rev of the last answer, doc: only when something changed there }. */
function exchange(body, phone) {
  const s = load();
  look(); regroup(body.group);
  // (favorites named with another key would be nobody's: the phone changes to this one, and asks again)
  if (body.group !== s.group) return { id: s.id, name: name(), group: s.group, again: true };
  let brought = 0;
  if (body.doc) {
    const before = JSON.stringify(s.doc);
    s.doc = doc.merge(s.doc, doc.clean(body.doc));
    if (JSON.stringify(s.doc) !== before) { s.rev = rnd(6); brought = apply(); }
  }
  if (s.fps !== prints(config.loadConfig()).join()) brought += apply();   // (a provider was added: its favorites)
  phone.seen = Date.now(); save();
  if (brought) { diag.log('sync.brought', { changes: brought }); told(); }
  return { id: s.id, name: name(), group: s.group, rev: s.rev, ...(body.since === s.rev ? {} : { doc: s.doc }) };
}

const name = () => String(os.hostname() || 'Computer').replace(/\.(local|lan|home)$/i, '').slice(0, 40);
function phoneFor(req) {
  const m = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(req.headers.authorization || ''); if (!m) return null;
  const h = Buffer.from(hash(m[1]));
  return load().phones.find((p) => typeof p.hash === 'string' && p.hash.length === h.length && crypto.timingSafeEqual(Buffer.from(p.hash), h)) || null;
}
function pair(called) {
  const s = load(), token = crypto.randomBytes(32).toString('base64url');
  look();
  s.phones = [...s.phones, { id: rnd(6), name: String(called || 'Phone').replace(/[^\p{L}\p{N} .,'’()+_-]/gu, '').trim().slice(0, 40) || 'Phone', hash: hash(token), added: Date.now(), seen: Date.now() }].slice(-10);
  save(); diag.log('sync.paired', { phones: s.phones.length });
  return { id: s.id, name: name(), token };
}
function forget(id) { const s = load(); s.phones = s.phones.filter((p) => p.id !== id); save(); }
const info = () => { const s = load(); return { name: name(), phones: s.phones.map((p) => ({ id: p.id, name: p.name, added: p.added, seen: p.seen })) }; };

/** Changes are noted a few seconds after they're saved, while there is a phone to tell. onChange(): a phone brought something. */
function start(onChange = () => {}) {
  told = onChange;
  const later = () => { if (timer || !config.loadConfig().syncEnabled || !load().phones.length) return; timer = setTimeout(() => { timer = null; try { look(); } catch (e) { diag.log('sync.fail', { error: String(e.message).slice(0, 120) }); } }, 3000); timer.unref(); };
  config.onSaved(later); later();
}
module.exports = { start, look, exchange, pair, phoneFor, forget, info, id: () => load().id, _reset: () => { st = null; clearTimeout(timer); timer = null; } };
