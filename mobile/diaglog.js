'use strict';
// The phone's diagnostics log, without React Native in it (tested in Node: test/mobile-diag.test.js). mobile/diag.js keeps it on
// the phone and shares it.
//
// Every event: { t, type, ...fields }. Kept: the last MAX events, across restarts. Nothing that could carry a login goes in: a
// value that looks like an address is replaced, and fields named like credentials are dropped (stream addresses carry the account's
// username and password).

const MAX = 2000;
const SECRET_KEY = /^(pass|password|user|username|url|uri|address|token|key)$/i;
const ADDRESS = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;

function scrub(v) {
  if (typeof v === 'string') return v.replace(ADDRESS, '<address>').replace(/\/live\/[^/\s]+\/[^/\s]+\//gi, '/live/<login>/').slice(0, 300);
  if (typeof v === 'number') return Number.isFinite(v) ? Math.round(v * 1000) / 1000 : null;
  if (typeof v === 'boolean' || v == null) return v;
  if (Array.isArray(v)) return v.slice(0, 20).map(scrub);
  if (typeof v === 'object') { const o = {}; for (const [k, x] of Object.entries(v)) if (!SECRET_KEY.test(k)) o[k] = scrub(x); return o; }
  return String(v).slice(0, 100);
}

function createLog({ now = () => Date.now(), max = MAX } = {}) {
  let events = [];
  return {
    log(type, fields = {}) {
      const e = { t: now(), type, ...scrub(fields) };
      events.push(e);
      if (events.length > max) events = events.slice(events.length - max);
      return e;
    },
    /** Events kept from before (the last run): put in front of this run's. */
    restore(old) { if (Array.isArray(old)) events = [...old.filter((e) => e && e.type && e.t), ...events].slice(-max); },
    events: () => events,
    clear() { events = []; },
  };
}

const median = (a) => { const v = a.filter(Number.isFinite).sort((x, y) => x - y); return v.length ? v[v.length >> 1] : null; };
const count = (list, key) => { const out = {}; for (const e of list) { const k = typeof key === 'function' ? key(e) : e[key]; if (k != null) out[k] = (out[k] || 0) + 1; } return out; };
const top = (o, n = 6) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => `${k} ×${v}`).join(', ');

/** What a person (or Claude) should know first, from the events: the same idea as the desktop report's findings. */
function findings(events) {
  const out = [];
  const tunes = events.filter((e) => e.type === 'live.tune'), playing = events.filter((e) => e.type === 'live.playing'), fails = events.filter((e) => e.type === 'live.fail');
  if (tunes.length) {
    const byTune = new Map(); for (const e of playing) byTune.set(e.tune, e);
    const opened = tunes.filter((e) => byTune.has(e.tune)).length;
    out.push(`Live TV: ${tunes.length} attempt(s) to open a channel, ${opened} showed a picture (${Math.round((opened / tunes.length) * 100)}%); time to the picture ${median(playing.map((e) => e.ms)) ?? '?'} ms (median).`);
    const fmt = (f) => { const t = tunes.filter((e) => e.fmt === f); return t.length ? `${f} ${t.filter((e) => byTune.has(e.tune)).length}/${t.length}` : ''; };
    out.push(`Opened by format: ${[fmt('HLS'), fmt('TS')].filter(Boolean).join(', ') || 'none'}.`);
  }
  if (fails.length) {
    out.push(`Live TV failures: ${top(count(fails, (e) => String(e.reason || '').replace(/:.*$/, '').slice(0, 60)))}.`);
    const after = fails.filter((e) => e.playedS > 0);
    if (after.length) out.push(`${after.length} failure(s) came after the picture had started (it played ${median(after.map((e) => e.playedS))} s first, median): the stream was cut or stalled, not refused.`);
    const errs = fails.filter((e) => e.error).map((e) => e.error);
    if (errs.length) out.push(`Player errors: ${top(count(errs.map((x) => ({ x: String(x).replace(/\d{3,}/g, (n) => (n.length === 3 ? n : '#')).slice(0, 90) })), 'x'), 4)}.`);
  }
  const probes = events.filter((e) => e.type === 'live.probe');
  if (probes.length) {
    out.push(`Provider checks after a failure: ${top(count(probes, (e) => `${e.kind}${e.status ? ' ' + e.status : ''}`))}.`);
    const full = probes.filter((e) => e.max > 0 && e.active >= e.max);
    if (full.length) out.push(`The account's connections were all in use at ${full.length} check(s) (${full[0].active} of ${full[0].max}): another device (StreamSnap on the computer?) had them.`);
    const seg = probes.filter((e) => e.segment);
    if (seg.length) out.push(`Segment downloads at the checks: ${top(count(seg, (e) => (e.segment.ok ? `ok ~${Math.round(e.segment.kbps / 100) / 10} Mbit/s` : `failed ${e.segment.status || e.segment.error || ''}`)))}.`);
  }
  const waits = events.filter((e) => e.type === 'live.cooldown');
  if (waits.length) {
    const freed = events.filter((e) => e.type === 'live.freed' && !e.unknown), gaveUp = events.filter((e) => e.type === 'live.problem' && e.waitedMs);
    out.push(`Waited for a free connection ${waits.length} time(s): freed ${freed.length} time(s)${freed.length ? ` after ${Math.round(median(freed.map((e) => e.waitedMs)) / 1000)} s (median)` : ''}, still in use after 90 s ${gaveUp.length} time(s).`);
  }
  // how the app got through it (liveengine.js, the desktop's own rules)
  const of = (type) => events.filter((e) => e.type === type), secs = (list, key) => `${median(list.map((e) => e[key])) ?? '?'} s (median)`;
  const why = of('live.why');
  if (why.length) {
    out.push(`Provider checks after a stream died: ${top(count(why, (e) => `provider ${e.slot || '?'} ${e.kind}${e.status ? ' ' + e.status : ''}`))}.`);
    const full = why.filter((e) => e.max > 0 && e.active >= e.max);
    if (full.length) out.push(`The account's connections were all in use at ${full.length} of those checks (${full[0].active} of ${full[0].max}).`);
  }
  const moves = of('live.failover'), went = moves.filter((e) => e.to), stuck = moves.filter((e) => !e.to);
  if (went.length) out.push(`Moved to another copy by itself ${went.length} time(s): ${top(count(went, (e) => `provider ${e.slot} to ${e.toSlot} (${e.why})`))}.`);
  if (stuck.length) out.push(`Had nowhere to move ${stuck.length} time(s): ${top(count(stuck, 'reason'))}.`);
  const wait = of('live.wait');
  if (wait.length) { const freed = wait.filter((e) => e.freed); out.push(`Waited for a free connection ${wait.length} time(s): freed ${freed.length} time(s)${freed.length ? ` after ${secs(freed, 'waitedS')}` : ''}, given up ${wait.length - freed.length} time(s).`); }
  const outs = of('live.outage'), ends = of('live.outage.end').filter((e) => e.back);
  if (outs.length) out.push(`Nobody answered ${outs.length} time(s): the channel came back by itself ${ends.length} time(s)${ends.length ? ` after ${secs(ends, 'secs')}` : ''}.`);
  const firsts = of('live.rank');
  if (firsts.length) out.push(`Channels with more than one copy started on: ${top(count(firsts, (e) => `provider ${e.first}`))}.`);
  const refreshed = of('live.refresh').length, byHand = of('live.moved').length, gaveUp = of('live.problem');
  if (refreshed || byHand) out.push(`By hand: ${refreshed} refresh(es), ${byHand} change(s) of copy.`);
  if (gaveUp.some((e) => !e.waitedMs)) out.push(`Ended on an error card: ${top(count(gaveUp.filter((e) => !e.waitedMs), (e) => String(e.text || '').slice(0, 70)), 4)}.`);
  // the way from the provider to this phone, by network
  const trips = events.filter((e) => (e.type === 'live.end' || e.type === 'live.fail') && e.net && e.playedS > 0);
  for (const net of new Set(trips.map((e) => e.net))) {
    const l = trips.filter((e) => e.net === net), ids = new Set(l.map((e) => e.tune)), waited = events.filter((e) => e.type === 'live.rebuffer' && ids.has(e.tune)).reduce((n, e) => n + (e.ms || 0), 0) / 1000;
    const m = l.filter((e) => e.kbps), some = (key) => Math.round(median(m.map((e) => e[key])) / 100) / 10;
    out.push(`On ${net === 'mobile' ? 'mobile data' : net}: ${l.length} channel(s) played, the picture stood still ${Math.round((waited / l.reduce((n, e) => n + e.playedS, 0)) * 100)}% of the time`
      + `${m.length ? `; ${some('kbps')} Mbit/s came in for a need of ${some('need')} (medians)` : ''}; video encrypted in ${l.filter((e) => e.secure).length}; ${Math.max(...l.map((e) => e.lines || 1))} line(s) at once${l.some((e) => e.single) ? ', refused by a server' : ''}${l.some((e) => e.vpn) ? '; over a VPN' : ''}.`);
    const w = l.filter((e) => e.one && (e.two || e.most)), rate = (key) => { const v = w.map((e) => e[key]).filter(Boolean); return v.length ? (Math.round(median(v) / 100) / 10).toFixed(1) : null; };
    if (w.length) out.push(`Whole pieces at once on ${net === 'mobile' ? 'mobile data' : net} (${w.length} channel(s)): one line brought ${rate('one')} Mbit/s${rate('two') ? `, two ${rate('two')}` : ''}${rate('most') ? `, more ${rate('most')}` : ''}: ${
      w.filter((e) => Math.max(e.two || 0, e.most || 0) >= e.one * 1.3).length * 2 >= w.length ? 'the limit is on each line, and more lines help' : 'more lines bring no more, the way is slow as a whole'}.`);
    const no = l.filter((e) => e.refused);
    if (no.length) out.push(`Several pieces at once were refused on ${no.length} channel(s) (${[...new Set(no.map((e) => e.refused))].join(', ')}).`);
  }
  const outside = events.filter((e) => e.type === 'live.paused' || e.type === 'vod.paused');
  if (outside.length) out.push(`Paused from outside the app ${outside.length} time(s) (a call, another app's sound, a headset): ${top(count(outside, (e) => e.sound || 'by a button'))}.`);
  const rebuf = events.filter((e) => e.type === 'live.rebuffer');
  if (rebuf.length) out.push(`Buffering while playing: ${rebuf.length} time(s), ${Math.round(rebuf.reduce((n, e) => n + (e.ms || 0), 0) / 1000)} s in all (longest ${Math.round(Math.max(...rebuf.map((e) => e.ms || 0)) / 1000)} s).`);
  const vf = events.filter((e) => e.type === 'vod.fail');
  if (vf.length) out.push(`Films and shows: ${vf.length} source(s) failed: ${top(count(vf, (e) => String(e.reason || '').replace(/:.*$/, '').slice(0, 60)), 3)}.`);
  const on = events.filter((e) => e.type === 'caps.on'), none = events.filter((e) => e.type === 'caps.none'), synced = events.filter((e) => e.type === 'caps.sync');
  if (on.length || none.length) {
    const inside = on.filter((e) => e.src === 'in-file'), broken = events.filter((e) => e.type === 'caps.styled.fail'), failed = events.filter((e) => e.type === 'caps.fail');
    out.push(`Captions were on ${on.length} time(s): ${inside.length} from inside the file (${top(count(inside, 'kind')) || 'none'}), ${on.length - inside.length} downloaded.`
      + (none.length ? ` Wanted but none found ${none.length} time(s).` : '') + (failed.length ? ` ${failed.length} download(s) failed.` : '')
      + (synced.length ? ` Lined up with the video: ${synced.filter((e) => e.how !== 'none').length} of ${synced.length} downloaded one(s).` : '')
      + (broken.length ? ` Styled ones couldn’t be drawn ${broken.length} time(s): ${top(count(broken, 'reason'), 2)}.` : ''));
  }
  const starts = events.filter((e) => e.type === 'app.start');
  if (starts.length) out.push(`The app started ${starts.length} time(s) in this log; ${events.filter((e) => e.type === 'app.background').length} time(s) sent to the background.`);
  return out;
}

/** The report: about the app and phone, the settings that matter (never logins), findings, and every event. */
function buildReport({ events, app, device, settings, now = Date.now() }) {
  return { kind: 'streamsnap-phone-diagnostics', generatedAt: new Date(now).toISOString(), app, device, settings: scrub(settings || {}), summary: { findings: findings(events) }, events };
}

module.exports = { createLog, scrub, findings, buildReport, MAX };
