'use strict';
/* The phone's library as items of the document it shares with the desktop app (../src/lib/syncdoc.js), and back. No storage and no
   network here: that's sync.js.
   A book: { doc, held: what this phone had at the last look, n: counts the document's changes, fps, first } */
const doc = require('../src/lib/syncdoc');
const { compact } = require('./model');

const LIMIT = 500;   // (model.js keeps this many titles of history)
const empty = () => ({ doc: doc.empty(), held: {}, n: 0, fps: '', first: true });
const prints = (cfg, group) => [cfg, cfg.backup || {}].map(p => doc.fingerprint(p.base, p.user, group));

const titleOf = r => ({ id: r.id, type: r.type, name: r.name || '', art: r.logo || '', year: r.subtitle || '', ...(r.anime ? { anime: true } : {}) });
function mine(data, cfg, group, t) {
  const out = { list: {}, seen: {}, favs: {}, prefs: {} }, fps = prints(cfg, group);
  for (const r of data.saved) out.list[r.id] = { t: titleOf(r) };
  data.history.forEach((r, i) => {
    const done = r.done || doc.over(r.position, r.duration), e = r.episode;
    // (from before the times were kept: only their order is known)
    out.seen[r.key] = { t: titleOf(r), pos: done ? 0 : r.position, dur: r.duration || 0, ...(done ? { done: 1 } : {}), ...(e ? { ep: { season: e.season, episode: e.episode, name: e.name || '' } } : {}),
      ...(r.at ? { at: r.at } : { at: t - (i + 1) * 6 * 3600000, guess: 1 }) };
  });
  for (const f of data.favorites) { const [slot, id] = f.split(':'); if (fps[slot]) out.favs[`${fps[slot]}:${id}`] = {}; }
  return out;
}
/** What changed on the phone since the last look. The same book when nothing did. */
function look(book, data, cfg, group, t = Date.now()) {
  const m = mine(data, cfg, group, t), fps = prints(cfg, group).filter(Boolean), next = { ...book.doc };
  // (a provider's login removed: its favorites leave the phone, not the list)
  const held = { ...book.held, favs: (book.held.favs || []).filter(id => fps.includes(id.split(':')[0])) };
  const oldest = data.history.length >= LIMIT ? Math.min(...data.history.map(r => r.at || (book.doc.seen[r.key] || {}).at || 0)) : 0;
  for (const p of ['list', 'seen', 'favs']) next[p] = doc.note(book.doc[p], m[p], held[p] || [], t, { first: book.first, dropped: (id, x) => p === 'seen' && x.at <= oldest });
  const changed = ['list', 'seen', 'favs'].some(p => next[p] !== book.doc[p]);
  const now = { list: Object.keys(m.list), seen: Object.keys(m.seen), favs: Object.keys(m.favs) };
  if (!changed && !book.first && JSON.stringify(now) === JSON.stringify(book.held)) return book;
  return { ...book, first: false, held: now, doc: next, n: book.n + (changed ? 1 : 0) };
}

/** The phone's library with everything in the document put in. The same object when that changes nothing. */
function apply(data, d, cfg, group) {
  const have = mine(data, cfg, group, 1), fps = prints(cfg, group);
  const news = p => Object.keys(d[p]).filter(id => { const is = d[p][id], was = have[p][id]; return is.gone ? !!was : !was || doc.sig(was) !== doc.sig(is); });
  const record = (t, ep) => compact({ id: t.id, type: t.type, name: t.name, subtitle: t.year, anime: !!t.anime, logo: t.art }, ep);
  const next = { ...data };
  const list = news('list').filter(id => d.list[id].gone || d.list[id].t.name).sort((a, b) => d.list[b].at - d.list[a].at);
  if (list.length) { const off = new Set(list); next.saved = [...list.filter(id => !d.list[id].gone).map(id => record(d.list[id].t)), ...data.saved.filter(r => !off.has(r.id))]; }
  const seen = news('seen').filter(id => d.seen[id].gone || d.seen[id].t.name || have.seen[id]);
  if (seen.length) {
    const old = new Map(data.history.map(r => [r.key, r])), at = r => r.at || (d.seen[r.key] || {}).at || 0;
    for (const id of seen) {
      const x = d.seen[id], was = old.get(id);
      if (x.gone) { old.delete(id); continue; }
      const t = x.t.name ? x.t : titleOf(was), ep = x.ep ? { id, ...x.ep } : was && was.episode;
      old.set(id, { ...record(t, ep), key: id, position: x.done ? 0 : x.pos, duration: x.dur, done: !!x.done, at: x.at, ...(was && was.release && !x.done ? { release: was.release } : {}) });
    }
    next.history = [...old.values()].sort((a, b) => at(b) - at(a)).slice(0, LIMIT);
    if (next.history.length === data.history.length && next.history.every((r, i) => r === data.history[i])) next.history = data.history;   // (only things too old for the phone's list)
  }
  const favs = news('favs').map(id => [id, fps.indexOf(id.split(':')[0])]).filter(([, slot]) => slot >= 0);
  if (favs.length) {
    const set = new Set(data.favorites);
    for (const [id, slot] of favs) set[d.favs[id].gone ? 'delete' : 'add'](`${slot}:${id.split(':')[1]}`);
    next.favorites = [...set];
  }
  return ['saved', 'history', 'favorites'].every(k => next[k] === data[k]) ? data : next;
}
/** What the computer sent, put together with what's here. fresh: something changed here that it hasn't seen yet. */
function bring(book, data, theirs, cfg, group, t = Date.now()) {
  const looked = look(book, data, cfg, group, t), merged = doc.merge(looked.doc, doc.clean(theirs, t), t);
  const changed = JSON.stringify(merged) !== JSON.stringify(looked.doc), next = apply(data, merged, cfg, group), m = mine(next, cfg, group, t);
  return { data: next, fresh: looked.n !== book.n,
    book: { ...looked, doc: merged, n: looked.n + (changed ? 1 : 0), fps: prints(cfg, group).join(), held: { list: Object.keys(m.list), seen: Object.keys(m.seen), favs: Object.keys(m.favs) } } };
}
/** Another shared key: favorites are named with it from now on. */
function regroup(book, cfg, from, to) {
  const now = prints(cfg, to), known = prints(cfg, from).map((old, i) => ({ old, now: now[i] })).filter(k => k.old);
  const held = Object.keys(doc.rekey(Object.fromEntries((book.held.favs || []).map(id => [id, 1])), known));
  return { ...book, doc: { ...book.doc, favs: doc.rekey(book.doc.favs, known) }, held: { ...book.held, favs: held } };
}
module.exports = { empty, look, apply, bring, regroup, prints };
