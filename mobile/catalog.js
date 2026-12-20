'use strict';
const { normalizeBase, channels, liveUrl, PROVIDER_UA } = require('../src/lib/channel-list');
const PROVIDER = { 'User-Agent': PROVIDER_UA };
const { buildBase, parseStream } = require('../src/lib/stream-options');
const { selectStreams } = require('../src/lib/select');
const { LANGS } = require('../src/lib/language');
const people = require('../src/lib/people');
const tmdb = require('../src/lib/tmdb-core');

const cinema = 'https://v3-cinemeta.strem.io';

const { forKind, classify } = require('../src/lib/anime');
const { normalize, parseTeams, parseStandings, parseSeason, parseBoxScore } = require('../src/lib/nba');
const kitsu = 'https://anime-kitsu.strem.fun';
const espn = 'https://site.api.espn.com/apis/site/v2/sports/basketball/nba';
const qualities = ['2160p', '1440p', '1080p', '720p', '576p', '480p', '360p'];

const isHttp = address => /^http:\/\//i.test(address.trim());

function checkTransport({ base, allowHttp }) {
  if (/^https:\/\//i.test(base)) return;
  if (!isHttp(base) || allowHttp !== true) {
    throw Error('Use HTTPS or turn on “Allow HTTP” below this server address. HTTP sends your login unencrypted.');
  }
}

function provider({ base: address = '', user = '', pass = '', allowHttp = false }, label) {
  try {
    address = address.trim();
    if (address.includes('://') && !/^https?:\/\//i.test(address)) throw Error('Use an HTTP or HTTPS server address.');
    const base = address ? normalizeBase(/^https?:\/\//i.test(address) ? address : 'https://' + address) : '';
    if (/[?#@]/.test(base)) throw Error('Enter only the server and port. Put your username and password in their separate fields.');
    if (base) checkTransport({ base, allowHttp });
    if ((base || user || pass) && !(base && user.trim() && pass)) throw Error('Fill in the server, username and password.');
    return { base, user: user.trim(), pass, allowHttp: isHttp(base) && allowHttp === true };
  } catch (error) {
    throw Error(label + ' · ' + error.message);
  }
}

// Torrentio's "Install" link may use stremio://; it is the same HTTPS address.
// The config part usually carries a debrid key, so plain HTTP is refused.
const DEBRID = /\b(realdebrid|alldebrid|premiumize|debridlink|offcloud|torbox|putio|easydebrid)=/i;
function torrentio(address) {
  let u = String(address || '').trim();
  if (!u) return '';
  u = u.replace(/^stremio:\/\//i, 'https://');
  if (!/^https:\/\/[^\s/]+/i.test(u)) throw Error('The Torrentio config URL must start with https:// (or stremio://).');
  return u;
}
const canStream = cfg => !!(cfg.realDebridKey || cfg.torrentioUrl);

function settings(input) {
  const main = provider(input, 'Primary provider');
  const backup = provider(input.backup || {}, 'Second provider');
  if (backup.base && !main.base) throw Error('Set up your primary provider first.');
  const lang = (input.nativeLanguage || 'en').toLowerCase().trim();
  if (!Object.prototype.hasOwnProperty.call(LANGS, lang)) throw Error('Choose a supported language.');
  return { ...main, backup, nativeLanguage: lang, realDebridKey: (input.realDebridKey || '').trim(),
    tmdbKey: (input.tmdbKey || '').trim(), torrentioUrl: torrentio(input.torrentioUrl),
    buffer: ['quick', 'balanced', 'stable'].includes(input.buffer) ? input.buffer : 'stable',
    autoplay: input.autoplay !== false, autoSource: input.autoSource !== false, rotate: input.rotate !== false, pip: input.pip !== false,
    multi: input.multi !== false, failover: input.failover !== false,
    hdr: ['avoid', 'allow', 'only'].includes(input.hdr) ? input.hdr : 'avoid',
    quality: qualities.includes(input.quality) ? input.quality : '2160p',
    animeAudio: input.animeAudio === 'dub' ? 'dub' : 'sub' };
}

// Never put a URL (which may contain a provider login) into a UI error.
async function json(url, signal, headers) {
  let res;
  try { res = await fetch(url, { signal, headers }); }
  catch { throw Error('Connection failed. Check your network and server address.'); }
  if (!res.ok) throw Error('Provider returned HTTP ' + res.status);
  try { return await res.json(); }
  catch { throw Error('The provider returned an unreadable response.'); }
}

async function xtream(cfg, action, signal, params = {}) {
  checkTransport(cfg);
  const query = new URLSearchParams({ username: cfg.user, password: cfg.pass, ...(action ? { action } : {}), ...params });
  const body = await json(cfg.base + '/player_api.php?' + query, signal, PROVIDER);
  if (body?.user_info && Number(body.user_info.auth) !== 1) throw Error('The provider rejected this login.');
  return body;
}

async function browse(cfg, page, signal) {
  if (page.kind === 'live') {
    if (!cfg.base) throw Error('Add a Live TV provider in Settings.');
    const list = channels(await xtream(cfg, 'get_live_streams', signal));
    return list.filter(c => Number.isSafeInteger(c.id) && c.id > 0);
  }
  if (page.kind === 'nba') {
    const data = await json(espn + '/scoreboard', signal);
    return (data.events || []).map(normalize).filter(Boolean);
  }
  if (page.kind === 'teams') {
    const [teams, standings] = await Promise.all([json(espn + '/teams', signal),
      json(espn.replace('/apis/site/v2/', '/apis/v2/') + '/standings', signal).catch(() => ({}))]);
    return parseTeams(teams, parseStandings(standings));
  }
  if (page.kind === 'season') {
    const path = espn + '/teams/' + encodeURIComponent(page.id) + '/schedule?seasontype=';
    const month = new Date().getUTCMonth();
    const [reg, post] = await Promise.all([json(path + '2', signal), month >= 3 && month <= 5
      ? json(path + '3', signal).catch(() => ({})) : {}]);
    return parseSeason(page.id, reg, post);
  }
  if (page.kind === 'box') {
    const data = await json(espn + '/summary?event=' + encodeURIComponent(page.id), signal);
    return parseBoxScore(page.id, data).teams;
  }
  if (page.kind === 'details' || page.kind === 'episodes') {
    const { id, anime, type = 'series' } = page;
    const path = anime ? kitsu + '/meta/anime/' + id : cinema + '/meta/' + type + '/' + encodeURIComponent(id);
    const { meta } = await json(path + '.json', signal);
    if (!meta) throw Error('Title details unavailable.');
    const episodes = (meta.videos || []).map((v, i) => {
      const episode = Number(v.episode || v.number || (anime && i + 1));
      const season = anime ? 1 : Number(v.season);
      return { id: v.id || (anime && id + ':' + episode), season, episode,
        name: v.title || v.name || 'Episode ' + episode, released: v.released,
        upcoming: Date.parse(v.released) > Date.now() };
    }).filter(v => v.id && v.episode > 0 && v.season > 0)
      .sort((a, b) => a.season - b.season || a.episode - b.episode);
    if (page.kind === 'episodes') return episodes;
    const film = type === 'movie' || (anime && (meta.subtype === 'movie' || episodes.length <= 1));
    return { ...title({ ...meta, id }, film ? 'movie' : 'series', anime), episodes: film ? [] : episodes,
      description: meta.description, genres: meta.genres || [], runtime: meta.runtime, rating: meta.imdbRating,
      background: https(meta.background), cast: (meta.cast || []).slice(0, 12), director: meta.director || [],
      year: meta.year || meta.releaseInfo,
      credits: [...(meta.director || []), ...(meta.cast || [])].slice(0, 8).join(' · ') };
  }
  if (page.kind === 'sources') {
    if (!canStream(cfg)) throw Error('Add your Real-Debrid key or a Torrentio config URL in Settings.');
    const id = encodeURIComponent(page.id).replace(/%3A/g, ':');
    const data = await json(buildBase(cfg) + '/stream/' + page.type + '/' + id + '.json', signal);
    const streams = (data.streams || []).map(parseStream).filter(s => s && /^https:\/\//i.test(s.url));
    // A config without a debrid service returns torrents only, which the phone cannot play.
    if (!streams.length && data.streams?.length && cfg.torrentioUrl && !cfg.realDebridKey && !DEBRID.test(cfg.torrentioUrl)) {
      throw Error('Your Torrentio config has no debrid service, so it offers no playable links. Add one in the config or add your Real-Debrid key.');
    }
    const rules = { nativeLanguage: cfg.nativeLanguage, includeMultiAudio: cfg.multi, assumeUntaggedNative: true,
      hdrPolicy: cfg.hdr, resolutions: qualities.slice(qualities.indexOf(cfg.quality)) };
    const candidates = page.anime ? forKind(streams, page.audio || cfg.animeAudio) : streams;
    // (device: what this phone decodes itself: HEVC yes, DTS/TrueHD sound and Dolby Vision-only pictures no; src/lib/select.js)
    const device = typeof navigator !== 'undefined' && navigator.product === 'ReactNative' && require('react-native').Platform.OS === 'android' ? 'android' : undefined;
    let { picks } = selectStreams(candidates, rules, { ffmpeg: false, device, ignoreLanguage: page.anime });
    const fallback = !picks.length && !page.anime;
    if (fallback) picks = selectStreams(candidates, rules, { ffmpeg: false, device, ignoreLanguage: true }).picks;
    return picks.flatMap(p => [p.stream, ...p.alternatives].map((s, i) => ({
      id: p.resolution + '-' + i, name: [p.resolution, s.hdr && 'HDR', s.codec, s.audio,
        page.anime && classify(s).kind.toUpperCase(), s.size && (s.size / 1e9).toFixed(1) + ' GB'].filter(Boolean).join(' · '),
      subtitle: s.filename, fallback, size: s.size, source: { uri: s.url, contentType: 'progressive' },
      warn: warning(s),
    })));
  }
  const anime = page.kind === 'anime';
  const list = anime ? kitsu + '/catalog/anime/kitsu-anime-' + (page.query || page.genre ? 'list' : page.sort || 'trending')
    : cinema + '/catalog/' + page.kind + '/top';
  const parts = page.query ? ['search=' + encodeURIComponent(page.query)] :
    [page.genre && 'genre=' + encodeURIComponent(page.genre), page.skip && 'skip=' + Number(page.skip)].filter(Boolean);
  const { metas } = await json(list + (parts.length ? '/' + parts.join('&') : '') + '.json', signal);
  return (metas || []).map(m => title(m, anime ? (m.subtype === 'movie' ? 'movie' : 'series') : page.kind, anime))
    .filter(m => anime ? /^kitsu:\d+$/.test(m.id) : /^tt\d+$/.test(m.id));
}

// What may not work on this device, from the ranking's notes (src/lib/select.js, Android profile)
function warning(s) {
  const n = s.notes || [];
  if (n.includes('no-audio')) return 'Sound may not play on this device (' + (s.audio === 'truehd' ? 'TrueHD' : 'DTS') + ')';
  if (n.includes('dolby-vision-only')) return 'Dolby Vision only: colours may look wrong on this device';
  if (n.includes('av1')) return 'AV1: needs a recent device';
  return '';
}

const https = v => typeof v === 'string' && /^https:\/\/[^\s]+$/i.test(v) ? v : '';
function title(m, type, anime) {
  return { id: m.id || (anime && 'kitsu:' + m.kitsu_id), type, anime: !!anime,
    name: String(m.name || m.title || m.id), subtitle: String(m.releaseInfo || m.year || ''), logo: m.poster || '',
    background: https(m.background), description: typeof m.description === 'string' ? m.description : '' };
}

async function providerList(cfg, slot, signal) {
  const [rows, categories] = await Promise.all([browse(cfg, { kind: 'live' }, signal),
    xtream(cfg, 'get_live_categories', signal).catch(() => [])]);
  if (!rows.length) throw Error('No channels returned. Check your subscription.');
  const names = new Map(Object.values(categories || {}).filter(Boolean).map(c => [String(c.category_id), c.category_name]));
  const prefix = slot + ':';
  const used = new Set();
  return rows.filter(c => !used.has(c.id) && used.add(c.id)).map(c => ({
    ...c, slot, stream: c.id, id: prefix + c.id, cat: prefix + c.cat,
    category: String(names.get(c.cat) || (c.cat ? 'Group ' + c.cat : 'Other')),
  }));
}

function liveSource(cfg, id, useTS = false) {
  checkTransport(cfg);
  // (as VLC, like the desktop app: the phone's own player name is one some providers refuse, event channels especially)
  return { uri: liveUrl(cfg, id, useTS ? 'ts' : 'm3u8'), contentType: useTS ? 'progressive' : 'hls', useCaching: false, headers: { ...PROVIDER } };
}

/** How the provider answers a refusal: the account's connections in use, a ban, too many requests (one answered 460 to each). */
const REFUSED = new Set([401, 403, 429, 456, 458, 459, 460, 461, 462, 509]);

/** A few seconds of a segment's download, through XMLHttpRequest (React Native's fetch hands over a body only when it's all
 *  there): { ok, status, type, ms, bytes, kbps } or { ok: false, error }. */
function sampleSegment(url, { ms = 5000, signal } = {}) {
  return new Promise((resolve) => {
    if (typeof XMLHttpRequest === 'undefined') return resolve(null);
    const x = new XMLHttpRequest(), t0 = Date.now();
    let loaded = 0, status = 0, type = '', done = false;
    const finish = (extra) => { if (done) return; done = true; clearTimeout(timer); try { x.abort(); } catch { /* gone */ }
      const took = Math.max(1, Date.now() - t0);
      resolve({ ok: status >= 200 && status < 300 && loaded > 0, status, type, ms: took, bytes: loaded, kbps: Math.round((loaded * 8) / took), ...extra }); };
    const timer = setTimeout(() => finish({ cut: true }), ms);
    if (signal) signal.addEventListener('abort', () => finish({ error: 'aborted' }));
    x.open('GET', url);
    x.setRequestHeader('User-Agent', PROVIDER_UA);
    x.responseType = 'arraybuffer';
    x.onreadystatechange = () => { if (x.readyState >= 2) { status = x.status; type = String(x.getResponseHeader('Content-Type') || '').slice(0, 40); } };
    x.onprogress = (e) => { loaded = e.loaded || loaded; };
    x.onload = () => { loaded = Math.max(loaded, (x.response && x.response.byteLength) || 0); status = x.status; finish({}); };
    x.onerror = () => finish({ error: 'network error' });
    x.send();
  });
}

/**
 * Why a live channel won't play, asked of the provider itself (the player only says "error"): its playlist (refused, missing, or
 * a finished "coming up" card before an event), a few seconds of a real segment (does video get to the phone at all, and how
 * fast), and the account's connections in use against its limit. Never an address or a login in what it returns.
 * { kind: 'live' | 'placeholder' | 'refused' | 'missing' | 'not-hls' | 'error' | 'network', status, hops, target, segments,
 *   variants, segment, active, max, account, ms }
 */
async function diagnoseLive(cfg, id, signal) {
  checkTransport(cfg);
  const t0 = Date.now(), out = { kind: 'network', hops: [] };
  let segUrl = null;
  try {
    let url = liveUrl(cfg, id, 'm3u8');
    for (let hop = 0; hop < 2; hop++) {
      const res = await fetch(url, { signal, headers: PROVIDER });
      const final = res.url || url;
      out.status = res.status;
      out.hops.push({ status: res.status, type: String(res.headers.get('content-type') || '').slice(0, 40), redirected: final !== url,
        protocol: final !== url && final.split(':')[0] !== url.split(':')[0] ? `${url.split(':')[0]}>${final.split(':')[0]}` : undefined });
      if (!res.ok) { out.kind = REFUSED.has(res.status) ? 'refused' : [404, 410].includes(res.status) ? 'missing' : 'error'; break; }
      const text = (await res.text()).slice(0, 50000);
      if (!/^#EXTM3U/m.test(text)) { out.kind = 'not-hls'; out.head = text.slice(0, 40).replace(/[^\x20-\x7e]/g, '?'); break; }
      const variants = [...text.matchAll(/#EXT-X-STREAM-INF:([^\n]*)\n([^#\s][^\n]*)/g)];
      if (variants.length && hop === 0) {
        out.variants = variants.map((m) => ({ bw: Number((/BANDWIDTH=(\d+)/.exec(m[1]) || [])[1]) || 0, res: (/RESOLUTION=(\d+x\d+)/.exec(m[1]) || [])[1] || '' }));
        url = new URL(variants[0][2].trim(), final).href; continue;
      }
      const segs = [...text.matchAll(/#EXTINF:([\d.]+)[^\n]*\n([^#\s][^\n]*)/g)];
      out.target = Number((/#EXT-X-TARGETDURATION:(\d+)/.exec(text) || [])[1]) || null;
      out.segments = segs.length;
      out.window = Math.round(segs.reduce((n, m) => n + Number(m[1]), 0));
      out.kind = /#EXT-X-ENDLIST/.test(text) ? 'placeholder' : 'live';
      if (segs.length) segUrl = new URL(segs[segs.length - 1][2].trim(), final).href;
      break;
    }
  } catch (e) { if (signal && signal.aborted) return null; out.error = String((e && e.message) || e).slice(0, 80); }
  // a real segment, for a few seconds: does the video itself get here, and how fast
  if (segUrl && out.kind === 'live') { try { out.segment = await sampleSegment(segUrl, { signal }); } catch { /* still useful */ } }
  try {
    const info = (await xtream(cfg, '', signal))?.user_info;
    if (info) { out.active = Number(info.active_cons) || 0; out.max = Number(info.max_connections) || 0; out.account = String(info.status || '').slice(0, 20); }
  } catch { /* the playlist answer is still useful */ }
  out.ms = Date.now() - t0;
  return out;
}
/** The account's connections in use and allowed, as the provider counts them (an API call: it doesn't take a connection itself). */
async function connections(cfg, signal) {
  const info = (await xtream(cfg, '', signal))?.user_info;
  return info ? { active: Number(info.active_cons) || 0, max: Number(info.max_connections) || 0 } : null;
}

/** What to tell the viewer, and whether trying the same channel again could help. */
function liveProblem(d) {
  if (!d) return null;
  const full = d.max > 0 && d.active >= d.max;
  if (d.kind === 'placeholder') return { text: 'This feed is only showing a “coming up” card: the game isn’t on it yet.', retry: false, next: true };
  if (d.kind === 'refused' || full) return { text: 'Your provider is refusing the stream' + (d.max ? ` (${d.active} of ${d.max} connection${d.max === 1 ? '' : 's'} in use)` : '')
    + '. StreamSnap on your computer or another device may be using it: close it there, then try again.', retry: false };
  if (d.kind === 'missing') return { text: 'The provider doesn’t have this channel any more.', retry: false, next: true };
  if (d.kind === 'network') return { text: 'Couldn’t reach your provider. Check the connection.', retry: true };
  if (d.kind === 'live' && d.segment && !d.segment.ok && !d.segment.error?.startsWith('abort'))
    return { text: 'Your provider lists the channel but its video isn’t coming through' + (d.segment.status ? ` (it answered ${d.segment.status})` : '') + '.', retry: true };
  return null;
}

// Xtream panels return either plain titles or base64-encoded UTF-8.
function titleOf(value) {
  const text = String(value || '');
  if (text && text.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(text)) {
    try {
      const bytes = typeof atob === 'function'
        ? Uint8Array.from(atob(text), c => c.charCodeAt(0))
        : require('base64-js').toByteArray(text);
      const title = new TextDecoder().decode(bytes);
      if (!/[�\x00-\x1f]/.test(title)) return title;
    } catch { /* Plain text on this panel. */ }
  }
  return text;
}

async function guide(cfg, id, signal, now = Date.now()) {
  const data = await xtream(cfg, 'get_short_epg', signal, { stream_id: String(id), limit: '24' });
  return (data.epg_listings || []).map(row => ({
    title: titleOf(row.title), description: titleOf(row.description), start: Number(row.start_timestamp) * 1000, end: Number(row.stop_timestamp) * 1000,
  })).filter(row => row.title && row.end > now && row.end > row.start).sort((a, b) => a.start - b.start);
}

// ---- people and franchises: TMDB with a key (full filmography, photos), Cinemeta search otherwise ----
const poster = m => ({ id: m.id, type: m.type, anime: false, name: String(m.name || ''), subtitle: String(m.year || m.releaseInfo || '').slice(0, 4),
  logo: m.poster || '', roles: m.roles || [], character: m.character || '' });
async function person(cfg, name, from, signal) {
  if (cfg.tmdbKey) {
    try {
      const f = await tmdb.filmography(name, cfg.tmdbKey, from);
      if (f.items.length) return { ...f, items: f.items.map(poster), other: [], source: 'tmdb' };
    } catch (e) { if (/rejected/.test(e.message)) throw e; }
  }
  const deps = {
    catalog: async (type, { search }) => (await json(cinema + '/catalog/' + type + '/top/search=' + encodeURIComponent(search) + '.json', signal)).metas || [],
    meta: async (type, id) => (await json(cinema + '/meta/' + type + '/' + encodeURIComponent(id) + '.json', signal)).meta,
  };
  const found = await people.find(name, deps);
  const shape = m => poster({ ...m, poster: m.poster });
  return { name, photo: '', bio: '', department: '', items: found.items.map(shape), other: found.other.map(shape), source: 'cinemeta' };
}
async function cast(cfg, id) {
  if (!cfg.tmdbKey || !/^tt\d+$/.test(id)) return null;
  return tmdb.castOf(id, cfg.tmdbKey);
}
async function collection(cfg, id) {
  if (!cfg.tmdbKey || !/^tt\d+$/.test(id)) return null;
  const c = await tmdb.collectionFor(id, cfg.tmdbKey);
  return c && { name: c.name, parts: c.parts.map(p => poster(p)) };
}

module.exports = { diagnoseLive, liveProblem, connections, PROVIDER_UA, canStream, isHttp, browse, liveSource, settings, guide, providerList, qualities, person, cast, collection };
