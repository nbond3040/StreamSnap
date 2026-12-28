'use strict';
/* What the player learned about the sound of a show's episodes (public/tunes.js), kept on this computer: one small file per show, the
   shows watched last. It's numbers a piece of music can be recognized by, not sound: nothing can be played from it. */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('./config');

const SHOWS = 120, MOST = 700 * 1024;
const dir = () => path.join(config.dir, 'tunes'), file = (id) => path.join(dir(), crypto.createHash('sha1').update(String(id)).digest('hex').slice(0, 24) + '.json');
const none = () => ({ tunes: [], heads: [], tails: [] });
const text = (v, most) => typeof v === 'string' && v.length <= most, count = (v) => (Number.isFinite(v) ? v : 0), print = (v) => text(v, 40000) && /^[A-Za-z0-9+/]*={0,2}$/.test(v);

/** Only what belongs in there, whatever was sent. */
function clean(s) {
  const list = (v) => (Array.isArray(v) ? v.slice(0, 8) : []).filter((x) => x && print(x.print) && x.print.length > 0 && text(x.vid, 100));
  return { tunes: list(s && s.tunes).filter((t) => ['intro', 'ending'].includes(t.kind)).map((t) => ({ kind: t.kind, print: t.print, n: count(t.n), vid: t.vid, at: count(t.at) })),
    heads: list(s && s.heads).map(({ vid, print: p }) => ({ vid, print: p })), tails: list(s && s.tails).map(({ vid, print: p }) => ({ vid, print: p })) };
}
async function get(id) { try { return clean(JSON.parse(await fs.promises.readFile(file(id), 'utf8'))); } catch { return none(); } }

let queue = Promise.resolve();
/** One after another: two at a time would write into the same file. */
function set(id, state) {
  const body = JSON.stringify(clean(state)); if (body.length > MOST) return Promise.resolve(false);
  const run = async () => {
    await fs.promises.mkdir(dir(), { recursive: true, mode: 0o700 });
    const f = file(id), tmp = f + '.tmp'; await fs.promises.writeFile(tmp, body, { mode: 0o600 }); await fs.promises.rename(tmp, f);
    const all = (await fs.promises.readdir(dir())).filter((n) => n.endsWith('.json')); if (all.length <= SHOWS) return true;
    const aged = await Promise.all(all.map(async (n) => { const p = path.join(dir(), n); return { p, at: (await fs.promises.stat(p)).mtimeMs }; }));
    for (const o of aged.sort((a, b) => b.at - a.at).slice(SHOWS)) await fs.promises.unlink(o.p).catch(() => {});
    return true;
  };
  const mine = queue.then(run).catch(() => false);              // (a read-only home: just don't remember)
  queue = mine; return mine;
}
module.exports = { get, set, clean };
