'use strict';
// Minimal Xtream Codes client. Credentials stay on the server; the browser only sees channel ids.
const crypto = require('crypto');
const clients = new Map();
const LIST_TTL = 10 * 60 * 1000, EPG_TTL = 3 * 60 * 1000;

const { normalizeBase, channels, liveUrl, PROVIDER_UA } = require('./channel-list');

/** EPG text is base64 on most panels and plain on a few. */
function decodeText(s) {
  if (typeof s !== 'string' || !s) return '';
  if (/^[A-Za-z0-9+/]+={0,2}$/.test(s) && s.length % 4 === 0) {
    const d = Buffer.from(s, 'base64').toString('utf8');
    if (!/[�\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(d)) return d;
  }
  return s;
}

class Xtream {
  constructor({ url, user, pass }) {
    this.base = normalizeBase(url);
    this.user = String(user || '').trim();
    this.pass = String(pass || '');
    if (!this.user || !this.pass) throw new Error('Enter your username and password.');
    this.cache = new Map();
    this.made = new Map();   // action -> { digest, list }: see unlessSame
  }

  /** @param raw  the answer's text, not parsed */
  async api(action, params = {}, { raw = false } = {}) {
    const qs = new URLSearchParams({ username: this.user, password: this.pass, ...(action ? { action } : {}), ...params });
    let res;
    try { res = await fetch(`${this.base}/player_api.php?${qs}`, { headers: { 'user-agent': PROVIDER_UA }, signal: AbortSignal.timeout(25000) }); }
    catch (e) { throw new Error(`Couldn't reach the server (${e.name === 'TimeoutError' ? 'timed out' : (e.cause && e.cause.code) || e.message}).`); }
    if (res.status === 401 || res.status === 403) throw new Error('The server rejected the username or password.');
    if (!res.ok) throw new Error(`The server returned HTTP ${res.status}.`);
    const text = await res.text();
    if (raw) return text;
    try { return JSON.parse(text); } catch { throw new Error("The server didn't return Xtream data. Check the URL."); }
  }

  async cached(name, ttl, load) {
    const hit = this.cache.get(name);
    if (hit && Date.now() - hit.at < ttl) return hit.value;
    try { const value = await load(); this.cache.set(name, { at: Date.now(), value }); return value; }
    catch (e) { if (hit) return hit.value; throw e; }
  }

  /** A list as it was made last time while the provider's answer is the same. They're fetched again every ten minutes, and nearly
   *  always the same 17 MB: handing back the same list means nothing worked out from it (the Lineup, which channels carry each game:
   *  up to 2 s of the server on a game night) is worked out again. */
  async unlessSame(action, make) {
    const text = await this.api(action, {}, { raw: true });
    const digest = crypto.createHash('sha1').update(text).digest('hex'), was = this.made.get(action);
    if (was && was.digest === digest) return was.list;
    let j; try { j = JSON.parse(text); } catch { throw new Error("The server didn't return Xtream data. Check the URL."); }
    const list = make(j);
    this.made.set(action, { digest, list });
    return list;
  }

  async account() {
    const u = (await this.api('')).user_info;
    if (!u || Number(u.auth) !== 1) throw new Error('The server rejected the username or password.');
    return { status: u.status || 'Active', expires: Number(u.exp_date) > 0 ? Number(u.exp_date) * 1000 : null, maxConnections: Number(u.max_connections) || null,
      active: Number.isFinite(Number(u.active_cons)) ? Number(u.active_cons) : null };
  }

  categories() {
    return this.cached('cats', LIST_TTL, async () => {
      return this.unlessSame('get_live_categories', (j) => (Array.isArray(j) ? j : []).map((c) => ({ id: String(c.category_id), name: String(c.category_name || 'Other') })));
    });
  }

  channels() {
    return this.cached('channels', LIST_TTL, async () => {
      return this.unlessSame('get_live_streams', channels);
    });
  }

  /** Current and upcoming programmes: [{ title, desc, start, end }] with epoch-ms times. */
  epg(id, limit = 4) {
    return this.cached(`epg:${id}:${limit}`, EPG_TTL, async () => {
      const j = await this.api('get_short_epg', { stream_id: String(id), limit: String(limit) });
      const time = (stamp, text) => (Number(stamp) ? Number(stamp) * 1000 : Date.parse(String(text).replace(' ', 'T') + 'Z'));
      return (j.epg_listings || []).map((l) => ({ title: decodeText(l.title) || 'No title', desc: decodeText(l.description), start: time(l.start_timestamp, l.start), end: time(l.stop_timestamp, l.end) }))
        .filter((p) => Number.isFinite(p.start) && Number.isFinite(p.end)).sort((a, b) => a.start - b.start);
    });
  }

  /** A channel's stream: 'ts' (one continuous connection) or 'm3u8' (HLS: a playlist of few-second segments). */
  liveUrl(id, ext = 'ts') { return liveUrl(this, id, ext); }
}

/** One client per credential set so the caches survive between requests. Takes the settings ({ xtreamUrl, ... }: provider 1) or
 *  { url, user, pass } (either provider); keeps a few, so two providers don't keep throwing each other's caches away. */
function clientFor(cfg) {
  const c = 'url' in cfg ? cfg : { url: cfg.xtreamUrl, user: cfg.xtreamUser, pass: cfg.xtreamPass };
  const key = `${c.url}|${c.user}|${c.pass}`;
  if (!clients.has(key)) { if (clients.size >= 4) clients.delete(clients.keys().next().value); clients.set(key, new Xtream(c)); }
  return clients.get(key);
}

module.exports = { Xtream, clientFor, normalizeBase, decodeText, PROVIDER_UA };
