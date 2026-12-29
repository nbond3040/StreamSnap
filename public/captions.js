'use strict';
/* Captions in the film player: which there are, which one is on, and drawing it.
   Inside the file: the server takes them from the video as it goes by (lib/mkvsubs.js), so they are timed to it and there wherever you
   jump. They come in three kinds: plain text (drawn by the browser), styled text as anime releases have it (libass, with the fonts from the file)
   and pictures from a Blu-ray or DVD (subpics.js, on a canvas of our own).
   Downloaded: plain text, lined up with the lines inside the file when it has any (subsync.js), otherwise with the voices (hearing.js, speech.js).
   Which one is shown is chosen by itself: the whole dialogue in your language, the file's own first. Whether captions are on is
   remembered; when the sound isn't in your language they are on unless you turned them off. */
const Captions = (host) => {
  const $ = (s) => document.querySelector(s);
  const video = host.video;
  let inFile = [], downloads = [], on = null, chosen = false, delay = 0, turn = 0, timer = null, foreign = false, known = false;
  let picked = null;                       // { show, label } of the last choice made by hand: the next episode has the same track
  const store = (k, v) => { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch { /* storage off */ } return null; };
  const wanted = () => (foreign ? store('ss.captionsForeign') !== 'off' : store('ss.captions') === 'on');
  const key = () => { const s = host.stream(); return s ? `vod:${s.ref}` : ''; };

  // ---------- the list ----------
  /** In the order of the menu: the file's own in your language, downloads, the rest of the file's. */
  const all = () => { const own = inFile.filter((t) => t.own).sort((a, b) => b.best - a.best || a.part - b.part); return [...own, ...downloads, ...inFile.filter((t) => !t.own)]; };
  const fromFile = ({ lines, ...t }) => ({ ...t, count: lines || 0, key: `in:${t.n}:${t.title || ''}`, src: 'in-file', name: t.label + (t.kind === 'pgs' || t.kind === 'dvd' ? ' (picture)' : '') });
  const fromList = (d) => ({ key: `dl:${d.ref}`, src: 'download', name: d.label, ref: d.ref, lang: d.lang, match: d.match, mine: d.mine });
  /** Another title: nothing is known yet. */
  function open() {
    clear(); inFile = []; downloads = (host.ctx().subs || []).map(fromList); on = null; chosen = false; known = false; delay = delayFor(); foreign = false; noStyled = false; menu();
  }
  /** Another file for it (or the first): its own captions, and the downloads for this very file. */
  function loaded(my) {
    const s = host.stream(), info = host.info(), a = host.ctx().anime, still = () => my === host.token() && host.stream() === s;
    foreign = a ? a.kind === 'sub' : !!info.foreign;
    clear(); known = false;
    const was = on; on = null;
    adopt(info.subTracks || [], was);
    // the file's own list, once its header went by: also for files that were looked at before all of this was known
    (async () => {
      for (let i = 0; i < 40 && still(); i++) {
        const r = await api('/insubs?ref=' + s.ref).catch(() => null);
        if (!still()) return;
        if (r && r.known) { known = true; if (r.tracks) adopt(r.tracks, on); else choose(); return; }
        if (i === 5) { known = true; choose(); }          // (don't hold back a downloaded one for it)
        await new Promise((q) => setTimeout(q, i < 10 ? 500 : 2000));
      }
    })();
    downloadsFor(s, still);
  }
  function adopt(list, was) {
    const next = list.map(fromFile);
    if (was && was === on && next.length === inFile.length && next.every((t, i) => t.key === inFile[i].key)) { inFile = inFile.map((t, i) => Object.assign(t, next[i])); menu(); return; }
    inFile = next;
    if (was && chosen) {                                   // chosen by hand: the same one again, by its name in another release
      const same = all().find((t) => t.key === was.key) || all().find((t) => t.src === was.src && t.name === was.name);
      if (same) { if (same !== on) show(same); menu(); return; }
      chosen = false;
    }
    choose();
    menu();
  }
  async function downloadsFor(s, still) {
    const c = host.ctx(); if (!c.type || !c.vid || c.type === 'rec') return;
    const list = await api(`/subtitles?type=${c.type}&id=${encodeURIComponent(c.vid)}&ref=${s.ref}`).catch(() => null);
    if (!list || !still()) return;
    const kept = new Map(downloads.map((d) => [d.key, d]));
    downloads = list.map((d) => { const n = fromList(d), o = kept.get(n.key); return o ? Object.assign(o, n) : n; });
    if (on && on.src === 'download' && !downloads.includes(on)) downloads.push(on);   // keep the one being read
    choose(); menu();
  }
  /** Without a choice made by hand: the best there is, if captions are wanted. */
  function choose() {
    if (chosen) return;
    if (!wanted()) { if (on) show(null); return; }
    const like = picked && picked.show === showKey() && all().find((t) => t.src === 'in-file' && t.name === picked.name);
    const best = like || inFile.find((t) => t.best) || (known || !inFile.length ? toRead() : null);
    if (best && best !== on) show(best);
  }
  const toRead = () => { const mine = downloads.filter((d) => d.mine !== false); return mine.find((d) => !d.scrap) || mine[0]; };   // (not one in another language; a scrap only when there is nothing else)
  const showKey = () => { const c = host.ctx(); return (c && c.meta && c.meta.id) || ''; };
  /** Chosen in the menu, with C, or from the phone. */
  function pick(t) {
    $('#pCCMenu').hidden = true;
    chosen = true; picked = t ? { show: showKey(), name: t.name } : null;
    store(foreign ? 'ss.captionsForeign' : 'ss.captions', t ? 'on' : 'off');
    show(t);
  }
  function menu() {
    const m = $('#pCCMenu'), list = all(), entry = (t) => h('button', { class: t === on ? 'on' : '', onclick: () => pick(t) }, t ? t.name : 'Off');
    const own = list.filter((t) => t.src === 'in-file'), got = list.filter((t) => t.src === 'download');
    m.replaceChildren(h('div', { class: 'mh' }, 'Captions'), entry(null), ...(own.length && got.length ? [h('div', { class: 'mh' }, 'In this file')] : []), ...own.map(entry), ...(own.length && got.length ? [h('div', { class: 'mh' }, 'Downloaded')] : []), ...got.map(entry));
    if (!list.length) m.append(h('div', { class: 'mh' }, 'No captions found'));
    else m.append(h('div', { class: 'mh' }, 'Caption timing'),
      h('div', { class: 'sync' }, h('span', {}, 'Delay'), h('span', { class: 'st' },
        h('button', { class: 'pbtn', title: 'Captions earlier (G)', onclick: () => nudge(-0.25) }, '−'), h('output', { id: 'pSubDelay' }, delayText()),
        h('button', { class: 'pbtn', title: 'Captions later (H)', onclick: () => nudge(0.25) }, '+'))),
      h('button', { class: 'resync', onclick: () => nudge(-delay) }, h('span', {}, 'Reset timing'), h('small', {}, 'G / H')));
    $('#pCC').classList.toggle('on', !!on);
  }
  function cycle() {
    if (on) return pick(null);
    const list = all(), like = picked && list.find((t) => t.name === picked.name), best = like || inFile.find((t) => t.best) || toRead() || list[0];
    if (best) pick(best); else toast('No captions found');
  }

  // ---------- the one that's on ----------
  function clear() { turn++; clearTimeout(timer); wipe(); stopStyled(); stopPictures(); }
  function show(t) {
    clear(); on = t; menu();
    if (!t) return;
    t.lines = t.src === 'download' ? t.lines || [] : [];
    Diag.log('subs.on', { key: key(), source: t.src, kind: t.kind || 'text', forFile: t.match === 'file' || undefined, byHand: chosen || undefined, delay: delay || undefined });
    if (t.src === 'in-file') follow(t); else fetchOne(t);
  }
  /** Its lines as the file goes by: those so far, then on as the player loads more. */
  function follow(t) {
    const my = turn, s = host.stream(), t0 = performance.now(); let after = 0, told = false, warned = false;
    hurry = 12;
    const step = async () => {
      const r = await api(`/insub?ref=${s.ref}&n=${t.n}&after=${after}&t=${Math.round(host.cur())}`).catch(() => null);
      if (my !== turn) return;
      if (r && !r.wait) {
        if (r.next < after) { after = 0; t.lines = []; clearDrawn(); timer = setTimeout(step, 50); return; }   // (forgotten there: from the start)
        if (r.head != null) t.head = r.head;
        if (r.kind) t.kind = r.kind;
        after = r.next;
        const more = !!r.fonts && r.fonts.length > (t.fonts || []).length; t.fontsWait = !!r.fontsWait;
        if (r.fonts) t.fonts = r.fonts;
        if (r.list.length) { t.lines.push(...r.list); take(t, r.list); }
        else if (more && cast && styles) { fonts(t); if (video.paused) refresh(); }   // (they come beside the video, some seconds after the first lines)
        const now = host.cur();
        if (!told && t.lines.some((x) => x.start > now - 60)) { told = true; Diag.log('subs.lines', { key: key(), kind: t.kind, ms: Math.round(performance.now() - t0), lines: t.lines.length }); }
        if (r.error && !warned) { warned = true; toast(r.error); Diag.log('subs.lines.fail', { key: key(), reason: String(r.error).slice(0, 100) }); }
      }
      timer = setTimeout(step, r && r.list && r.list.length ? 600 : hurry-- > 0 ? 400 : 2000);
    };
    step();
  }
  let hurry = 0;
  video.addEventListener('seeking', () => { hurry = 12; });
  const take = (t, list) => { if (t.kind === 'pgs' || t.kind === 'dvd') pictures(t); else if (t.kind === 'ass') styled(t, list); else write(t, list); };
  const clearDrawn = () => { wipe(); stopStyled(); stopPictures(); };
  async function fetchOne(t) {
    const my = turn;
    if (!t.lines.length) {
      try {
        const r = await fetch(`/api/sub/${t.ref}.vtt`);
        if (!r.ok) { if (r.body) r.body.cancel().catch(() => {}); throw new Error(`answer ${r.status}`); }
        const lines = parseVtt(await r.text()); if (!lines.length) throw new Error('nothing in it');
        t.lines = lines;
      } catch (e) {
        if (my !== turn) return;
        Diag.log('subs.get.fail', { key: key(), reason: String(e.message).slice(0, 80) });
        // that one can't be had: the next best, unless it was asked for by name
        const i = downloads.indexOf(t); downloads = downloads.filter((x) => x !== t);
        if (!chosen && downloads.length && i < 3) return show(downloads[Math.min(i, downloads.length - 1)]);
        toast('Couldn’t load captions'); on = null; menu(); return;
      }
      if (my !== turn) return;
      if (!chosen && SubSync.scrap(t.lines, host.total())) {
        t.scrap = true; Diag.log('subs.scrap', { key: key(), lines: t.lines.length });
        const next = toRead(); if (next !== t) return show(next);
      }
    }
    write(t, t.lines);
    lineUp(t);
  }
  function parseVtt(text) {
    const cues = [], ts = (s) => s.replace(',', '.').split(':').reduce((a, b) => a * 60 + parseFloat(b), 0);
    for (const block of text.replace(/\r/g, '').split(/\n\n+/)) {
      const lines = block.split('\n'), i = lines.findIndex((l) => l.includes('-->')); if (i < 0) continue;
      const [a, b] = lines[i].split('-->').map((x) => x.trim().split(' ')[0]), txt = lines.slice(i + 1).join('\n').trim();
      if (txt) cues.push({ start: ts(a), end: ts(b), text: txt });
    }
    return cues;
  }

  // ---------- where a line belongs on the player's clock ----------
  // Line times are the film's. The automatic line-up (downloads only), your own delay, and where a converted stream began come on top.
  const fit = () => (on && on.fit) || { scale: 1, offset: 0 };
  const at = (x) => x * fit().scale + fit().offset + delay - host.offset();
  /** Something of that changed: put everything where it belongs now. */
  function place() {
    if (!on) return;
    if (cast) cast.timeOffset = host.offset() - delay;
    else if (cast === false) { /* being made: it takes the place it finds */ }
    else if (on.kind !== 'pgs' && on.kind !== 'dvd') { wipe(); write(on, on.lines || []); }
    drawn = null; if (cast && video.paused) refresh();
  }

  // ---------- text, drawn by the browser ----------
  let track = null;                                       // (one track for all: tracks made from script can never be taken off a video again)
  const page = () => track || (track = video.addTextTrack('subtitles', '', ''));
  function wipe() { if (!track) return; track.mode = 'hidden'; for (const c of [...(track.cues || [])]) track.removeCue(c); track.mode = 'disabled'; }
  function write(t, list) {
    const p = page(); p.mode = 'showing';
    for (const x of list) {
      const a = at(x.start), b = at(x.end); if (!(b > 0) || !(b > a)) continue;
      const { text, top } = t.kind === 'ass' ? plain(x.text) : clean(x.text); if (!text) continue;
      const c = new VTTCue(Math.max(0, a), b, text); if (top) c.line = 0;
      p.addCue(c);
    }
  }
  const clean = (s) => ({ text: s.replace(/\r/g, '').replace(/\{\\[^}]*\}/g, '').trim(), top: /\{\\an[789]\}/.test(s) });
  /** A styled line without its styling; drawings and lines set somewhere in the picture (signs) can't be shown this way. */
  function plain(s) {
    const x = s.split(',').slice(8).join(',');
    if (/\\p[1-9]|\\pos\(|\\move\(/.test(x)) return { text: '' };
    return { text: x.replace(/\{[^}]*\}/g, '').replace(/\\[Nn]/g, '\n').replace(/\\h/g, ' ').replace(/</g, '‹').trim(), top: /\\an[789]/.test(x) };
  }

  // ---------- styled text (libass) ----------
  let cast = null, styles = null, waiting = [], got = new Set(), noStyled = false;
  const clock = (x) => { const c = Math.max(0, Math.round(x * 100)); return `${Math.floor(c / 360000)}:${String(Math.floor(c / 6000) % 60).padStart(2, '0')}:${String(Math.floor(c / 100) % 60).padStart(2, '0')}.${String(c % 100).padStart(2, '0')}`; };
  const load = (src) => new Promise((ok, no) => { const el = document.createElement('script'); el.src = src; el.onload = ok; el.onerror = () => no(new Error('not loaded')); document.head.append(el); });
  // (scripts the drawing font has no letters for, when the file brings none along: the browser knows more fonts)
  const FOREIGN_LETTERS = /[\u0590-\u06ff\u0900-\u0dff\u0e00-\u0e7f\u1100-\u11ff\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]/;
  function styled(t, list) {
    if (noStyled || (!cast && !(t.fonts || []).length && !t.fontsWait && t.lines.slice(0, 60).filter((x) => FOREIGN_LETTERS.test(x.text)).length > 15)) return write(t, list);
    if (cast === null) return start(t);
    if (!styles) { waiting.push(...list); return; }
    fonts(t); for (const x of list) add(x);
    if (video.paused) refresh();
  }
  async function start(t) {
    const my = turn; cast = false;                         // (being made)
    try {
      if (typeof JASSUB === 'undefined') await load('/vendor/jassub/jassub.umd.js');
      if (my !== turn) return;
      let head = String(t.head || '').replace(/\r/g, '').trimEnd();
      if (!/^\[Events\]/im.test(head)) head += '\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text';
      const lines = t.lines.map((x) => { const f = x.text.split(','); return `Dialogue: ${f[1] || 0},${clock(x.start)},${clock(x.end)},${f.slice(2, 8).join(',')},${f.slice(8).join(',')}`; });
      waiting = []; got = new Set(t.fonts || []);
      const base = `/api/insub/${host.stream().ref}/font/`;
      const c = new JASSUB({ video, subContent: `${head}\n${lines.join('\n')}\n`, workerUrl: '/vendor/jassub/jassub-worker.js', wasmUrl: '/vendor/jassub/jassub-worker-modern.wasm', modernWasmUrl: '/vendor/jassub/jassub-worker-modern.wasm',
        fonts: [...got].map((_, i) => location.origin + base + i), availableFonts: { 'liberation sans': location.origin + '/vendor/jassub/default.woff2' }, fallbackFont: 'liberation sans', useLocalFonts: false,
        timeOffset: host.offset() - delay, maxRenderHeight: 1440, libassMemoryLimit: 128 });
      const size = c.resize.bind(c); c.resize = (...a) => { if (video.videoWidth) size(...a); };   // (between two sources the video has no size: nothing to fit to)
      cast = c;
      c.addEventListener('error', (e) => { if (cast === c) giveUp(t, (e.error && e.error.message) || e.message || 'error'); });
      const slow = setTimeout(() => { if (cast === c && !styles) giveUp(t, 'slow'); }, 15000);
      c.addEventListener('ready', () => c.getStyles((err, list) => {
        clearTimeout(slow); if (cast !== c) return;
        if (err || !list) return giveUp(t, 'styles');
        styles = new Map(list.map((x, i) => [x.Name, i]));
        for (const x of waiting.splice(0)) add(x);
        fonts(t); if (video.paused) refresh();
      }));
    } catch (e) { if (my === turn) giveUp(t, e.message); }
  }
  function add(x) {
    const f = x.text.split(','), n = (v) => parseInt(v, 10) || 0, name = (f[2] || '').replace(/^\*+/, '');
    cast.createEvent({ Start: Math.round(x.start * 1000), Duration: Math.round((x.end - x.start) * 1000), ReadOrder: n(f[0]), Layer: n(f[1]), Style: styles.get(name) ?? styles.get('Default') ?? 0, Name: f[3] || '', MarginL: n(f[4]), MarginR: n(f[5]), MarginV: n(f[6]), Effect: f[7] || '', Text: f.slice(8).join(',') });
  }
  const fonts = (t) => (t.fonts || []).forEach((name, i) => { if (!got.has(name)) { got.add(name); cast.addFont(`${location.origin}/api/insub/${host.stream().ref}/font/${i}`); } });
  const refresh = () => { if (cast && styles && video.videoWidth) cast.resize(0, 0, 0, 0, true); };
  function giveUp(t, why) {                                 // can't be drawn here: at least the words
    Diag.log('subs.styled.fail', { key: key(), reason: String(why).slice(0, 100) });
    noStyled = true; stopStyled(); if (on === t) write(t, t.lines);
  }
  function stopStyled() { const c = cast; cast = null; styles = null; waiting = []; if (c) { try { c.destroy(); } catch { /* gone already */ } } }
  video.addEventListener('seeked', () => { if (video.paused) refresh(); });

  // ---------- pictures ----------
  let canvas = null, beat = null, raw = new Map(), drawn = null;
  function pictures(t) {
    if (beat) { drawn = null; return; }
    if (!canvas) { canvas = document.createElement('canvas'); canvas.className = 'cap-pics'; canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none'; video.after(canvas); }
    canvas.hidden = false;
    beat = setInterval(() => tick(t), 80);
  }
  const data = (t, x) => { let p = raw.get(x.id); if (!p) { const s = host.stream(); p = fetch(`/api/insub/${s.ref}/${t.n}/${x.id}`).then((r) => (r.ok ? r.arrayBuffer() : null)).then((b) => b && new Uint8Array(b)).catch(() => null); raw.set(x.id, p); while (raw.size > 60) raw.delete(raw.keys().next().value); } return p; };
  /** The one for this moment: the last that began; its pictures may stand in ones before it. */
  async function tick(t) {
    if (document.hidden || !t.lines.length) return;
    if (t.sorted !== t.lines.length) { t.lines.sort((a, b) => a.start - b.start); t.sorted = t.lines.length; }
    const now = video.currentTime; let lo = 0, hi = t.lines.length;
    while (lo < hi) { const m = (lo + hi) >> 1; if (at(t.lines[m].start) <= now) lo = m + 1; else hi = m; }
    const i = lo - 1, x = t.lines[i], next = t.lines[lo];
    if (next && at(next.start) - now < 20) data(t, next);
    const gone = !x || x.clear || (x.stop != null && now > at(x.start + x.stop)) || (x.end != null && now > at(x.end)) || now - at(x.start) > 30;
    const size = `${video.clientWidth}x${video.clientHeight}x${video.videoWidth}`, want = gone ? 'none' : `${x.id}|${size}`;
    if (drawn === want) return;
    drawn = want;
    if (gone) { canvas.width = canvas.width; return; }
    let from = i; if (t.kind === 'pgs') while (from > 0 && !t.lines[from].fresh && i - from < 40) from--;
    const sets = await Promise.all(t.lines.slice(from, i + 1).map((y) => data(t, y)));
    if (drawn !== want) return;
    if (!sets[sets.length - 1]) { raw.delete(x.id); setTimeout(() => { if (drawn === want) drawn = null; }, 500); return; }
    let p = null; try { p = t.kind === 'pgs' ? SubPics.pgs(sets.filter(Boolean)) : SubPics.dvd(sets[sets.length - 1], t.head); } catch { /* damaged: nothing to show */ }
    if (p && p.stop) x.stop = p.stop;
    paint(p);
  }
  function paint(p) {
    const dpr = window.devicePixelRatio || 1, W = video.clientWidth, H = video.clientHeight;
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    if (!p || !p.pics.length || !video.videoWidth) return;
    // the caption's page is as wide as the picture; a film with its black bars cut off is less high than that page
    const k = Math.min(W / video.videoWidth, H / video.videoHeight), vw = video.videoWidth * k, scale = vw / p.w, x0 = (W - vw) / 2, y0 = (H - p.h * scale) / 2;
    const g = canvas.getContext('2d'); g.imageSmoothingQuality = 'high'; g.scale(dpr, dpr);
    for (const q of p.pics) {
      const c = document.createElement('canvas'); c.width = q.w; c.height = q.h; c.getContext('2d').putImageData(new ImageData(q.rgba, q.w, q.h), 0, 0);
      const w = q.w * scale, hh = q.h * scale, y = Math.max(4, Math.min(y0 + q.y * scale, H - hh - 12));   // (never past the edge of the window)
      g.drawImage(c, x0 + q.x * scale, y, w, hh);
    }
  }
  function stopPictures() { clearInterval(beat); beat = null; raw.clear(); drawn = null; if (canvas) { canvas.width = 1; canvas.hidden = true; } }

  // ---------- timing ----------
  /**
   * A downloaded one may be timed to another release: line it up with this video. What it is compared with are the times of the lines
   * inside the file, in any language, pictures included; most files list those for the whole film, others give them as they go by.
   */
  async function lineUp(t) {
    if (t.fit !== undefined || typeof SubSync === 'undefined') { if (t.listen) listen(t); return; }
    t.fit = null;
    const my = turn, s = host.stream(), live = () => my === turn && host.stream() === s;
    let result = null, how = null, ref = null, whole = false;
    for (let i = 0; i < 40 && live(); i++) {
      const pool = inFile.filter((e) => !e.part); ref = pool.find((e) => e.own) || pool.sort((a, b) => b.count - a.count)[0] || null;
      if (!ref && known) break;
      const r = ref && await api(`/insub/starts?ref=${s.ref}&n=${ref.n}`).catch(() => null);
      if (!live()) { t.fit = undefined; return; }
      if (r && r.at.length >= 12) {
        whole = r.whole; result = SubSync.align(t.lines, r.at.map((start) => ({ start })));
        if (result && (whole || result.matched >= 20)) { how = 'track'; break; }
        if (whole) break;
      }
      await new Promise((q) => setTimeout(q, i < 10 ? 1500 : 6000));
    }
    if (!live()) { t.fit = undefined; return; }
    if (result) how = 'track'; else { result = SubSync.fitToLength(t.lines, host.total()); if (result) how = 'length'; }
    Diag.log('subs.autosync', { key: key(), how: how || 'none', ref: ref ? 'in-file' : 'none', whole, refKind: ref ? ref.kind : undefined, refLang: ref ? ref.lang : undefined, scale: result ? Math.round(result.scale * 10000) / 10000 : undefined, offset: result ? result.offset : undefined, matched: result && result.matched, of: result && result.of, already: !!(result && result.already), forFile: t.match === 'file' });
    if (how !== 'track') { t.listen = true; listen(t); }
    if (!result) return;
    t.fit = result;
    if (delay) nudge(-delay, true);                        // (a delay set by hand for an earlier, mistimed one would now push this one off)
    place();
    if (!result.already) toast(`Captions lined up with this video (${result.scale !== 1 ? 'adjusted for a different frame rate' : `moved ${Math.abs(result.offset)} s ${result.offset < 0 ? 'earlier' : 'later'}`})`);
  }
  /** Nothing inside the file to compare a download with: by when people speak. It looks again whenever more was heard; two looks in a row have to
      say the same, clearly. Then now and then again, for the ones that drift. One moved by hand stays where it was put. */
  const SPEEDS = [1, 23.976 / 25, 25 / 23.976, 24 / 25, 25 / 24];
  async function listen(t) {
    const ears = host.ears && host.ears(), my = turn; if (!ears || t.ear === my || t.byHand || !ears.start()) return;
    t.ear = my;
    const s = host.stream(), live = () => my === turn && host.stream() === s && !t.byHand && !ears.broken, t0 = performance.now();
    const apart = (r, f) => { const x = (host.cur() - r.offset) / r.scale; return x * (r.scale - f.scale) + r.offset - f.offset; };   // how much later `r` puts the line of now than `f`
    let last = null, looked = 0, found = !!(t.fit && t.fit.heard), top = 0;
    host.soundAlone();
    while (live()) {
      if (ears.secs >= 60 && ears.secs >= looked + (found ? 120 : 20)) {
        looked = ears.secs;
        const r = await ears.lineUp(t.lines, host.cur(), { scales: SPEEDS }); if (!live()) break;
        const sure = r && r.sure; if (r && r.lines >= 10) top = Math.max(top, r.margin);
        if (sure && last && Math.abs(apart(r, last)) < 0.3) {
          const now = fit(), by = Math.round((apart(r, now) - delay) * 100) / 100;
          if (!found || Math.abs(by) >= 0.4) Diag.log('subs.heard', { key: key(), sure: true, offset: r.offset, scale: Math.round(r.scale * 10000) / 10000, by, delay: delay || undefined, margin: r.margin, agree: `${r.agree}/${r.parts}`, lines: r.lines, secs: r.secs, ms: Math.round(performance.now() - t0), forFile: t.match === 'file' || undefined });
          // (who makes captions sets them a little before or after the voice: less than this is taste)
          if (Math.abs(by) >= 0.4) {
            t.fit = { scale: r.scale, offset: r.offset, heard: true };
            if (delay) nudge(-delay, true);
            place(); if (!found) toast(`Captions lined up with the voices (${Math.abs(by)} s ${by < 0 ? 'earlier' : 'later'})`);
          }
          if (!found) ears.stop();
          found = true;
        }
        last = sure ? r : null;
      }
      await new Promise((q) => setTimeout(q, 2000));
    }
    if (t.ear === my) t.ear = null;
    if (!on || !on.ear) ears.stop();
    if (!found && looked) Diag.log('subs.heard', { key: key(), sure: false, margin: top, secs: Math.round(looked) });
  }
  // a delay set by hand, remembered for the show or movie (G earlier, H later)
  let delayLog;
  const delayKey = () => { const c = host.ctx(); return (c && c.meta && c.meta.id) || (c && c.key) || ''; };
  const delays = () => { try { return JSON.parse(store('ss.subDelay')) || {}; } catch { return {}; } };
  const delayFor = () => Number(delays()[delayKey()]) || 0;
  const delayText = () => (delay === 0 ? '0 s' : `${delay > 0 ? '+' : '−'}${Math.abs(delay)} s`);
  function nudge(d, quiet) {
    delay = Math.round(Math.max(-60, Math.min(60, delay + d)) * 100) / 100;
    const list = delays(); if (delay) list[delayKey()] = delay; else delete list[delayKey()];
    store('ss.subDelay', JSON.stringify(list));
    place();
    const out = $('#pSubDelay'); if (out) out.textContent = delayText();
    if (quiet) return;
    if (on && on.src === 'download') { on.byHand = delay !== 0; if (!on.byHand && on.listen) listen(on); }
    toast(delay === 0 ? 'Caption timing reset' : `Captions ${Math.abs(delay)} s ${delay > 0 ? 'later' : 'earlier'}`);
    clearTimeout(delayLog);
    delayLog = setTimeout(() => Diag.log('subs.delay', { key: key(), delay, source: on ? on.src : 'none', forFile: !!(on && on.match === 'file') }), 3000);
  }
  function close() { clear(); on = null; chosen = false; }

  return { hearing: () => !!(on && on.ear), open, loaded, place, cycle, nudge, close, redo: () => { chosen = false; }, any: () => all().length > 0, isOn: () => !!on, state: () => ({ on: on && on.name, kind: on && on.kind, lines: on && on.lines ? on.lines.length : 0, styled: !!(cast && styles), list: all().map((t) => t.name) }) };
};
