// What's on: each channel's listings, asked for as its row comes into view and kept for five minutes.
import { useEffect, useReducer, useRef } from 'react';
import { guide } from './catalog';

export const account = (cfg, channel) => channel.slot ? cfg.backup : cfg;
const KEEP = 5 * 60000;
let kept = new Map();   // channel id -> { at, shows } | { at, pending }
let login = '';

/** The channel's own listings, else (a Lineup row) the first of its other copies that has some. */
async function ask(cfg, c, signal) {
  let failed = null;
  for (const x of [c, ...(c.alts || [])]) {
    try { const shows = await guide(account(cfg, x), x.stream, signal); if (shows.length) return shows; } catch (e) { failed = failed || e; }
    if (signal.aborted) break;
  }
  if (failed) throw failed;
  return [];
}
/** Never two requests for one channel at a time. A failure isn't kept: the next look asks again. */
export function listings(cfg, c, timeout = 9000) {
  const mine = [cfg.base, cfg.user, cfg.backup?.base, cfg.backup?.user].join('\n');
  if (mine !== login) { login = mine; kept = new Map(); }
  const hit = kept.get(c.id);
  if (hit && (hit.pending || Date.now() - hit.at < KEEP)) return hit.pending || Promise.resolve(hit.shows);
  const map = kept, ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), timeout);
  const pending = ask(cfg, c, ctrl.signal).then(shows => {
    map.delete(c.id);
    map.set(c.id, { at: Date.now(), shows });
    if (map.size > 400) map.delete(map.keys().next().value);
    return shows;
  }, e => {
    if (hit?.shows) map.set(c.id, hit); else map.delete(c.id);
    throw ctrl.signal.aborted ? Error('The guide took too long to answer.') : e;
  }).finally(() => clearTimeout(timer));
  map.set(c.id, { ...hit, pending });
  return pending;
}
export const peek = id => kept.get(id)?.shows;
export const nowOn = (shows, now = Date.now()) => (shows || []).find(p => p.start <= now && p.end > now) || null;
export const nextOn = (shows, now = Date.now()) => (shows || []).find(p => p.start >= (nowOn(shows, now)?.end || now)) || null;

/** Fetches the listings of the rows on screen, two at a time once scrolling settles. Returns peek(). */
export function useListings(cfg, rows, on, now) {
  const [, redraw] = useReducer(n => n + 1, 0);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => {
    if (!on || !rows.length) return;
    let gone = false;
    const queue = rows.filter(c => c.stream && !(Date.now() - (kept.get(c.id)?.at || 0) < KEEP)).slice(0, 14);
    async function worker() {
      while (queue.length && !gone) {
        await listings(cfg, queue.shift()).catch(() => {});
        if (alive.current) redraw();
      }
    }
    const timer = setTimeout(() => { worker(); worker(); }, 350);
    return () => { gone = true; clearTimeout(timer); };
  }, [cfg, rows, on, now]);
  return peek;
}
