'use strict';
/** "host:8080" or "http://host/player_api.php?x=1" -> "http://host:8080" */
function normalizeBase(input) {
  let u = String(input || '').trim();
  if (!u) throw new Error('Enter your Xtream server URL.');
  if (!/^https?:\/\//i.test(u)) u = 'http://' + u;
  u = u.replace(/\/(player_api|get|xmltv|panel_api)\.php.*$/i, '').replace(/\/+$/, '');
  try { if (!new URL(u).hostname) throw 0; } catch { throw new Error("That server URL isn't valid."); }
  return u;
}

function channels(j) {
  return (Array.isArray(j) ? j : Object.values(j || {})).filter((c) => c && c.stream_id != null).map((c, i) => ({
    id: Number(c.stream_id), num: Number(c.num) || i + 1, name: String(c.name || `Channel ${c.stream_id}`).trim(),
    logo: typeof c.stream_icon === 'string' && /^https?:\/\//i.test(c.stream_icon) ? c.stream_icon : '', cat: String(c.category_id ?? ''),
  })).sort((a, b) => a.num - b.num);
}

function liveUrl({ base, user, pass }, id, ext) {
  return `${base}/live/${encodeURIComponent(user)}/${encodeURIComponent(pass)}/${Number(id)}.${ext === 'm3u8' ? 'm3u8' : 'ts'}`;
}
// How StreamSnap introduces itself to the IPTV provider, in the desktop app and the phone app alike: as VLC, the most common
// player. Some providers treat clients they don't recognise worse (lower priority, stricter limits, event channels refused).
const PROVIDER_UA = 'VLC/3.0.21 LibVLC/3.0.21';
module.exports = { normalizeBase, channels, liveUrl, PROVIDER_UA };
