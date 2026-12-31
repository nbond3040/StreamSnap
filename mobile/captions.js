'use strict';
// Captions of the film that plays: which there are, which one is on, and lining up a downloaded one. The same rules as the desktop app
// (public/captions.js): the whole dialogue in your language, the file's own first, a downloaded one only when the file has none. Whether
// captions are on is remembered; when the sound isn't in your language they are on unless you turned them off. What the file holds and
// when its lines start comes from native/Captions.kt, which also draws the file's own ones; downloaded ones are drawn by player-parts.js.
const { describe, foreign: inAnother } = require('../src/lib/subpick');
const { SubSync } = require('../public/subsync');

const WANT = 'streamsnap.captions', WANT_FOREIGN = 'streamsnap.captionsForeign', DELAYS = 'streamsnap.captionDelays';
const KINDS = [[/ssa|ass/i, 'ass'], [/pgs/i, 'pgs'], [/vobsub/i, 'dvd']];
const PICTURE = ['pgs', 'dvd'];
const last = id => String(id).split(':').pop();

/** The caption tracks a player reports, described and named (src/lib/subpick.js). */
function tracksOf(player, lang) {
  let known = {}, list = [];
  try { known = player.captionInfo?.()?.tracks || {}; } catch { /* released, or nothing known */ }
  try { list = [...(player.availableSubtitleTracks || [])]; } catch { /* released */ }
  return describe(list.map(raw => {
    const more = known[last(raw.id)] || {};
    return { raw, id: raw.id, key: 'in:' + raw.id, src: 'in-file', lang: raw.language, title: raw.name || (raw.codec ? '' : raw.label), forced: raw.forced, default: raw.byDefault, sdh: more.sounds, lines: more.lines,
      kind: more.kind || (KINDS.find(([re]) => re.test(raw.codec || '')) || [])[1] || 'text' };
  }), lang).map(t => ({ ...t, label: t.label + (PICTURE.includes(t.kind) ? ' (picture)' : '') }));
}

function filmCaptions({ subtitles, storage, log, changed, wait = ms => new Promise(done => setTimeout(done, ms)) }) {
  let session = null, lang = 'en', key = '', player = null, inFile = [], downloads = [], on = null, byHand = false, picked = null, foreign = false;
  let delay = 0, turn = 0, looking = false, looked = false, error = '', problem = '', loading = null, gone = false, info = null, beats = 0;
  let saved = {};
  const ready = Promise.all([WANT, WANT_FOREIGN, DELAYS].map(k => storage.getItem(k).catch(() => null))).then(([a, b, c]) => {
    let delays = {}; try { delays = JSON.parse(c) || {}; } catch { /* torn */ }
    saved = { on: a, foreign: b, delays, ...saved };
  });
  const keep = (k, v) => { storage.setItem(k, v).catch(() => {}); };
  const say = () => { if (!gone) changed(); };
  const wanted = () => (foreign ? saved.foreign !== 'off' : saved.on === 'on');
  const show = () => /^kitsu:\d+/.exec(session?.episode?.id || '')?.[0] || session?.title?.id || '';   // (an anime: per season, each has its own releases)
  const toRead = () => { const mine = downloads.filter(d => d.mine !== false); return mine.find(d => !d.scrap) || mine[0]; };   // (not one in another language; a scrap only when there is nothing else)
  const all = () => [...inFile.filter(t => t.own).sort((a, b) => b.best - a.best || a.part - b.part), ...downloads, ...inFile.filter(t => !t.own)];

  /** What is to play: another title starts afresh, another source of the same one keeps what was chosen. */
  function open(next, cfg) {
    session = next; lang = cfg.nativeLanguage;
    const id = next.episode?.id || next.title.id;
    if (id === key) return;
    key = id; turn++; inFile = []; downloads = []; on = null; byHand = false; looked = looking = false; error = problem = ''; loading = null;
    delay = Number(saved.delays?.[show()]) || 0;
  }
  /** The player knows its tracks (again). */
  async function attach(p) {
    const first = p !== player; player = p; info = null; beats = 0;
    await ready;
    if (gone || p !== player) return;
    if (first) delay = delay || Number(saved.delays[show()]) || 0;
    let sound = []; try { sound = p.availableAudioTracks || []; } catch { /* released */ }
    const list = tracksOf(p, lang), same = (a, b) => a.length === b.length && a.every((t, i) => t.key === b[i].key);
    if (!first && same(list, inFile)) { inFile.forEach((t, i) => Object.assign(t, list[i])); say(); return; }
    foreign = (!!session.title?.anime && session.audio === 'sub') || (sound.length > 0 && sound.every(t => inAnother(t.language, lang)));
    const was = on; on = null; turn++;
    inFile = list;
    if (was && byHand) {                                    // chosen by hand: the same one again, by its name in another release
      const again = was.src === 'download' ? downloads.find(d => d.key === was.key) : inFile.find(t => t.key === was.key && t.label === was.label) || inFile.find(t => t.label === was.label);
      if (again) { turnOn(again); return; }
      byHand = false;
    }
    if (!byHand) choose();
    else turnOn(null);
  }
  function choose() {
    if (!wanted()) return turnOn(null);
    const like = picked && picked.show === show() && inFile.find(t => t.label === picked.label);
    const best = like || inFile.find(t => t.best) || toRead();
    if (best) return turnOn(best);
    turnOn(null);
    if (!looked) look().then(() => { if (!on && !byHand && player) { if (toRead()) choose(); else log('caps.none', { foreign, inFile: inFile.length, error: error || undefined }); } });
  }
  /** Ones to download: asked for when the file has none in your language, or when the list is opened. */
  async function look() {
    if (looked || looking || !session) return;
    const mine = key, { title, episode, row } = session;
    looking = true; error = ''; say();
    const stop = new AbortController(), timer = setTimeout(() => stop.abort(), 30000);
    try {
      const list = await subtitles.search({ type: title.type, id: episode?.id || title.id, lang, source: row.source, filename: row.subtitle }, stop.signal);
      if (mine !== key) return;
      downloads = list.map(d => ({ ...d, key: 'dl:' + d.id, src: 'download', kind: 'text' })); looked = true;
    } catch (e) { if (mine === key) error = stop.signal.aborted ? 'The search for captions timed out.' : e.message; }
    finally { clearTimeout(timer); if (mine === key) { looking = false; say(); } }
  }
  /** Chosen in the list (null: off). */
  function pick(item) {
    byHand = true; picked = item ? { show: show(), label: item.label } : null; problem = '';
    saved[foreign ? 'foreign' : 'on'] = item ? 'on' : 'off';
    keep(foreign ? WANT_FOREIGN : WANT, item ? 'on' : 'off');
    turnOn(item);
  }
  function turnOn(item) {
    turn++; on = item; loading = null;
    try { player.subtitleTrack = item?.src === 'in-file' ? item.raw : null; } catch { /* released */ }
    if (item) log('caps.on', { src: item.src, kind: item.kind, lang: item.src === 'in-file' ? item.lang : lang, forFile: item.match === 'file' || undefined, byHand: byHand || undefined, foreign: foreign || undefined, delay: delay || undefined });
    if (item?.src === 'download') fetchOne(item);
    say();
  }
  async function fetchOne(item, tries = 0) {
    const mine = turn;
    if (!item.raw) {
      loading = item.key; say();
      const stop = new AbortController(), timer = setTimeout(() => stop.abort(), 20000);
      try { item.raw = await subtitles.load(item.url, stop.signal, item.headers); }
      catch (e) {
        if (mine !== turn) return;
        log('caps.fail', { reason: stop.signal.aborted ? 'timed out' : String(e.message).slice(0, 80) });
        downloads = downloads.filter(d => d !== item); loading = null;
        // that one can't be had: the next best, unless it was asked for by name
        if (!byHand && toRead() && tries < 3) { on = toRead(); say(); return fetchOne(on, tries + 1); }
        problem = stop.signal.aborted ? 'The caption download timed out.' : e.message; on = null; say(); return;
      } finally { clearTimeout(timer); }
      if (mine !== turn) return;
      loading = null;
      let duration = 0; try { duration = player.duration; } catch { /* released */ }
      if (!byHand && SubSync.scrap(item.raw, duration)) {
        item.scrap = true; log('caps.scrap', { lines: item.raw.length });
        const next = toRead(); if (next !== item) { on = next; say(); return fetchOne(on, tries); }
      }
    }
    fit(item); say();
    lineUp(item);
  }
  const fit = item => { const { scale = 1, offset = 0 } = item.fit || {}; item.cues = item.raw.map(c => ({ ...c, start: c.start * scale + offset, end: c.end * scale + offset })); };
  /** A downloaded one may be timed to another release: line it up with the lines inside this file, whatever language those are in. */
  async function lineUp(item) {
    if (item.fit !== undefined && item.fitFor === session.row) return;
    const mine = turn, p = player; item.fitFor = session.row; item.fit = null;
    let result = null, how = 'none', ref = null, whole = false;
    for (let i = 0; i < 40 && mine === turn; i++) {
      const pool = inFile.filter(t => !t.part); ref = pool.find(t => t.own) || [...pool].sort((a, b) => (b.lines || 0) - (a.lines || 0))[0] || null;
      if (!ref) break;
      let r = null; try { r = p.captionTimes?.(ref.id); } catch { /* released */ }
      if (!r) break;
      if (r.at.length >= 12) {
        whole = r.whole; result = SubSync.align(item.raw, r.at.map(start => ({ start })));
        if (result && (whole || result.matched >= 20)) { how = 'track'; break; }
        result = null; if (whole) break;
      }
      await wait(i < 10 ? 1500 : 6000);
    }
    if (mine !== turn) { item.fit = undefined; return; }
    let duration = 0; try { duration = p.duration; } catch { /* released */ }
    if (!result && (result = SubSync.fitToLength(item.raw, duration))) how = 'length';
    log('caps.sync', { how, whole, refKind: ref?.kind, refLang: ref?.lang, offset: result?.offset, scale: result ? Math.round(result.scale * 10000) / 10000 : undefined, matched: result?.matched, of: result?.of });
    if (!result) return;
    item.fit = result;
    if (delay) setDelay(0);                                 // (a delay set by hand for a mistimed one would now push this one off)
    fit(item); say();
  }
  function setDelay(d) {
    delay = Math.round(Math.max(-60, Math.min(60, d)) * 10) / 10;
    const delays = saved.delays || (saved.delays = {}); if (delay) delays[show()] = delay; else delete delays[show()];
    const ids = Object.keys(delays); if (ids.length > 200) delete delays[ids[0]];
    keep(DELAYS, JSON.stringify(delays)); say();
  }
  /** Once a second while it plays: how the drawing goes, for the diagnostics. */
  function beat() {
    if (++beats % 15 || !player || !on) return;
    try { info = player.captionInfo?.() || info; } catch { return; }
    if (info?.error && !info.told) { info.told = true; log('caps.styled.fail', { reason: info.error }); }
  }
  function detach(p) {
    if (p !== player) return;
    if (on && info) log('caps.end', { kind: on.kind, styled: info.styled, drawn: info.drawn, ms: info.ms, fonts: info.fonts, packed: info.tracks?.[last(on.id)]?.packed, error: info.error || undefined });
    player = null; turn++;
  }
  return { open, attach, detach, look, pick, beat, setDelay, close: () => { gone = true; turn++; },
    get state() { return { list: all(), on, delay, foreign, looking, looked, error, problem, loading, cues: on?.src === 'download' ? on.cues || null : null, fit: on?.fit || null }; } };
}
/** What was done to the timing of a downloaded one, in words. */
const fitted = fit => !fit || fit.already ? '' : fit.scale !== 1 ? 'Lined up with this video: made for a release at a different speed.' : `Lined up with this video: moved ${Math.abs(fit.offset).toFixed(1)} s ${fit.offset < 0 ? 'earlier' : 'later'}.`;

module.exports = { filmCaptions, tracksOf, fitted };
