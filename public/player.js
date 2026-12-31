'use strict';
/* In-app video player: quality switching (swaps the underlying stream), captions (captions.js),
   next-episode button and episode sidebar. Uses h()/api()/toast() from app.js at call time. */
const Player = (() => {
  const $ = (s) => document.querySelector(s);
  const root = $('#player'), video = $('#video'), seek = $('#pSeek');
  let ctx, pick, stream, mode, offset = 0, duration = 0, info = {}, fellBack = false;
  let maxH = 1080;   // ceiling for converted (re-encoded) playback; steps down if this computer can't keep up
  let audioDelay = Number(localStorage.getItem('ss.audioDelay') || 0), lastSave = 0, idleTimer, token = 0, opened = 0;

  const fmt = (t) => {
    t = Math.max(0, Math.floor(t || 0));
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
    return (h ? `${h}:${String(m).padStart(2, '0')}` : m) + `:${String(s).padStart(2, '0')}`;
  };
  const ears = Hearing({ log: (type, f) => Diag.log(type, { key: stream ? `vod:${stream.ref}` : '', ...f }) });   // hearing.js: the sound, for lining captions up with it
  const caps = Captions({ video, cur: () => cur(), offset: () => offset, total: () => total(), stream: () => stream, ctx: () => ctx, info: () => info, token: () => token, ears: () => ears, soundAlone });   // captions.js
  const skips = SkipIntro({ button: $('#pSkip'), cur: () => cur(), total: () => total(), seek: (t) => seekTo(t), ears, soundAlone: (from, most) => soundAlone(from, most, true), busy: () => caps.hearing(),   // skipintro.js
    other: { ears: Hearing({ log: (type, f) => Diag.log(type, { other: true, ...f }) }), find: () => otherEpisode(), spare: () => { const b = video.buffered, to = b.length ? offset + b.end(b.length - 1) : 0; return total() && to > total() - 3 ? Infinity : Math.max(0, to - cur()); } },
    onEnding: () => { if (skips.song && !offered && !declined && !going && !over) plan = null; } });
  let rest = null, restTimer = null;   // rest: { at } while a long pause has let go of the stream (see goToRest)
  const cur = () => (rest ? rest.at : offset + (video.currentTime || 0));
  // Where the picture last was, or was sent from here: that is what gets saved. The video's own position can be another one: the desktop's media
  // controls, a keyboard's keys and headphones move it by themselves, also to where nothing is loaded.
  let place = 0, aim = 0;
  let left = null;             // the one before: { at: its place, until }: for how long its place isn't taken for one in this
  const total = () => duration || video.duration || 0;
  const resLabel = (r) => (r === '2160p' ? '4K' : r);

  // ---------- opening / loading ----------
  async function open(c, resolution, startAt, done) {   // (done: the one playing counts as watched)
    const my = ++opened;
    leave(done); ctx = c; ahead = null; earlyEnds = 0; lastEnd = -9; failovers = 0; failedRefs.clear(); $('#pWarn').hidden = true; watch.reset(true);
    maxH = 1080;
    pick = ctx.picks.find((p) => p.resolution === resolution) || ctx.picks[0];
    $('#pTitle').textContent = ctx.title;
    $('#pSub').textContent = ctx.subtitleLine || '';
    if (inPip) { inPip = false; document.exitPictureInPicture().catch(() => {}); }   // something new chosen while one played in the small window
    root.hidden = false; document.body.style.overflow = 'hidden';
    caps.open(); buildMenus();
    $('#pAudio').hidden = !ctx.anime; updateAudioBtn();
    $('#pEps').hidden = !ctx.series;
    $('#pExt').hidden = !(window.APPINFO && (APPINFO.players.mpv || APPINFO.players.vlc));
    if (!ctx.series) closeSide(); else if (!$('#pSide').hidden) renderSide();
    paintNext(); status('spin', 'Loading ' + resLabel(pick.resolution) + '…');
    if (startAt == null) startAt = (await api('/resume?key=' + encodeURIComponent(ctx.key)).catch(() => ({ pos: 0 }))).pos;
    if (my !== opened) return;   // closed, or something else chosen, in the meantime
    wake();
    await load(pick.stream, startAt, true);
  }

  /**
   * What was playing gives way to what was just chosen: its place is kept, and its video goes at once. It used to play on under the new
   * episode's name for the seconds the new one took to load, and whatever it did then counted for the new one: ending there, it had the
   * new episode marked as watched, before it had begun, and the one after it started.
   */
  function leave(done = finishing()) {
    if (ctx && stream) { markProgress(done); left = { at: place, until: 0 }; }
    nowPlaying(null); stopCount(); over = false; going = null; offered = null; declined = null; plan = null; skips.end();
    token++; srcSeq++; stopFeed(); stream = null; duration = 0;
    clearTimeout(restTimer); rest = null; offset = 0;
    if (video.getAttribute('src')) { video.pause(); video.removeAttribute('src'); video.load(); }
    video.removeAttribute('poster');
  }

  async function load(s, at, autoplay) {
    const my = ++token;
    watch.reset(false);
    stream = s; fellBack = false;
    status('spin', 'Loading ' + resLabel(s.resolution) + '…');
    info = await api('/probe?ref=' + s.ref + alParam()).catch(() => ({ mode: 'direct' }));
    if (my !== token) return;
    caps.loaded(my);
    Diag.log('play', { key: `vod:${s.ref}`, title: String(ctx.title || '').slice(0, 80), episode: ctx.subtitleLine ? String(ctx.subtitleLine).slice(0, 60) : undefined, res: s.resolution, mode: info.mode === 'compat' || (audioDelay !== 0 && info.ffmpeg) ? 'compat' : 'direct', video: info.video || '', audio: info.audio || '', copy: !!info.copyVideo, sizeMB: s.size ? Math.round(s.size / 1e6) : null, mins: info.duration ? Math.round(info.duration / 60) : null, at: Math.round(at || 0), anime: ctx.anime ? ctx.anime.kind : undefined });
    duration = info.duration || 0; plan = null;
    skips.begin({ ref: s.ref, show: ctx.series ? ctx.meta.id : '', vid: ctx.key, chapters: info.chapters });
    mode = info.mode === 'compat' || (audioDelay !== 0 && info.ffmpeg) ? 'compat' : 'direct';
    setSource(at, autoplay);
    if (left && !left.until) left.until = Date.now() + 20000;
    updateQuality();
  }

  /** The sound of a video that doesn't pass through our hands on its way: asked for by itself, unless the file is a heavy one (it all has to be read for that). */
  function soundAlone(from = Math.max(0, cur() - 30), most = 420, whole = false) {   // -> false: not now, or not at all
    if (feed || !stream || !info.ffmpeg || ears.reading) return false;
    const kbps = stream.size && total() ? (stream.size * 8) / total() / 1000 : 0;
    if (!kbps || kbps > 15000) return false;
    ears.stream(stream.ref); skips.hear(); ears.fetchFrom(stream.ref, from, most, whole);
  }

  let srcSeq = 0, pendingSeek = 0;
  let feed = null;                 // the MSE feeder of the current converted stream, if one is used
  const mseOff = new Set();        // streams the browser refused through MSE: played the plain way
  const eased = new Set();         // 4K streams played at 1080p, because this computer couldn't keep up with them (onBehind)
  const forceTx = new Set();       // HEVC streams the graphics chip couldn't decode after all: re-encoded on the CPU instead
  function stopFeed() { if (feed) { feed.stop(); feed = null; } }
  /**
   * Point the video at the stream, starting at `at`. A converted stream is not seekable in the browser (it has no length or index),
   * so every jump past what's loaded re-opens it. One that copies the video can only begin on a keyframe, up to several seconds before
   * `at`. Fed by ourselves (msefeed.js) that needs no care: the stream carries the film's own times, so everything lands where it belongs
   * and playing starts at `at` itself. Played the plain way it counts from 0: ask where it will really begin, start it there, then play
   * through the lead-in at high speed (muted by the browser at that speed) so it arrives at `at` within a moment.
   */
  async function setSource(at, play) {
    at = Math.max(0, at || 0);
    rest = null; place = aim = at;
    const seq = ++srcSeq;
    pendingSeek = 0; video.defaultPlaybackRate = 1;
    status('spin', mode === 'compat' ? 'Preparing stream (compatibility mode)…' : 'Buffering…');
    if (mode === 'compat') {
      const compatUrl = (from) => `/api/compat/${stream.ref}?t=${from}&a=${audioDelay / 1000}${alParam()}` + (maxH < 1080 ? `&q=${maxH}` : '') + (forceTx.has(stream.ref) ? '&tx=1' : '');
      // Preferred: feed the stream into the element ourselves (a big buffer, instant seeks inside it, reconnects without a restart)
      const mime = MseFeed.mimeFor(info);
      if (!mseOff.has(stream.ref) && MseFeed.supported(mime)) {
        stopFeed();
        const s0 = stream;
        feed = MseFeed(video, {
          url: (from) => compatUrl(from) + '&c=1', start: at, duration: total(), mime,
          onOpen: () => { if (stream === s0) { ears.stream(s0.ref); skips.hear(); } }, onBytes: (u) => { if (stream === s0) ears.bytes(u); },
          onShort: (end) => { if (stream === s0) { duration = end; plan = null; } },
          onFatal: (e) => {                                   // the browser wouldn't take this stream this way: play it the plain way
            if (stream !== s0 || seq !== srcSeq) return;
            Diag.log('mse.fallback', { key: `vod:${s0.ref}`, error: String(e && e.message || e).slice(0, 120) });
            mseOff.add(s0.ref); setSource(cur() || at, !video.paused || play);
          },
        });
        offset = 0;                                           // (its times are the film's)
        Diag.log('seek.open', { key: `vod:${stream.ref}`, at: Math.round(at), mse: true });
        caps.place();
        if (play) video.play().catch(() => {});
        return;
      }
      stopFeed();
      let start = at;
      if (info.copyVideo && at > 1) {
        const k = await api(`/keyframe?ref=${stream.ref}&t=${at}`).catch(() => null);
        if (seq !== srcSeq) return;
        if (k && Number.isFinite(k.start)) start = k.start;
      }
      offset = start;
      // the lead-in plays at up to 8x, which needs the file 8x faster than normal: only as fast as a ~30 Mbit/s link allows for this
      // file's bitrate, and not at all for heavy files (a 4K stream at 8x would stall); then it simply starts at the keyframe
      const kbps = stream.size && info.duration ? (stream.size * 8) / info.duration / 1000 : 0;
      const rate = kbps ? Math.min(8, Math.floor(30000 / kbps)) : 4;
      if (play && at - start > 0.7 && at - start < 12 && rate >= 2) { pendingSeek = at - start; video.defaultPlaybackRate = rate; watchLeadIn(); }
      Diag.log('seek.open', { key: `vod:${stream.ref}`, at: Math.round(at), start: Math.round(start * 10) / 10, leadIn: Math.round((at - start) * 10) / 10, rate: pendingSeek ? rate : 1, kbps: Math.round(kbps) || null });
      playFrom0(compatUrl(start));
    } else {
      stopFeed();
      offset = 0; playFrom0(`/api/stream/${stream.ref}`);
      video.addEventListener('loadedmetadata', () => { if (at && seq === srcSeq) video.currentTime = at; }, { once: true });   // (one that was given up before it loaded has no say in the next)
    }
    caps.place();
    if (play) video.play().catch(() => {});
  }
  /** (The browser keeps a place asked of a video that never got to load, and begins the next one there: so 0 is said too, here and in msefeed.js.) */
  function playFrom0(url) { video.src = url; video.currentTime = 0; }
  function finishLeadIn() {
    if (!pendingSeek) return;
    if (video.currentTime >= pendingSeek - 0.05 || video.ended) { pendingSeek = 0; video.defaultPlaybackRate = 1; video.playbackRate = 1; }
  }
  video.addEventListener('timeupdate', finishLeadIn);
  function watchLeadIn() {   // checked on every displayed frame, so the fast part stops within a fraction of a second of the target
    if (!video.requestVideoFrameCallback) return;
    const tick = () => { finishLeadIn(); if (pendingSeek) video.requestVideoFrameCallback(tick); };
    video.requestVideoFrameCallback(tick);
  }
  video.addEventListener('pause', () => { if (pendingSeek && video.readyState >= 1) { pendingSeek = 0; video.defaultPlaybackRate = 1; video.playbackRate = 1; } });

  function status(kind, msg, extra) {
    const el = $('#pStatus');
    if (!kind) { el.hidden = true; return; }
    el.hidden = false; el.className = kind === 'err' ? 'err2' : '';
    el.replaceChildren(h('div', {}, kind === 'spin' && h('div', { class: 'spinner' }), h('div', {}, msg), extra || null));
  }

  /** While buffering: say whether the provider or this computer is the bottleneck (and ease the quality down if it's us). */
  let localStrikes = 0;
  function bufferNote(text) {
    const el = $('#pStatus');
    if (el.hidden || el.classList.contains('err2')) return;
    let n = el.querySelector('.p-note');
    if (!n) { n = h('div', { class: 'p-note' }); el.firstElementChild.append(n); }
    n.textContent = text;
  }
  const watchBuffering = () => BufferInfo.start(() => stream && `vod:${stream.ref}`, (r) => {
    if (r.verdict === 'provider') bufferNote(r.text);
    else if (r.verdict === 'local' && mode === 'compat' && ++localStrikes >= 2 && maxH > 480) {
      maxH = maxH > 720 ? 720 : 480; localStrikes = 0;
      toast(`Lowered the converted quality to ${maxH}p because this computer couldn’t keep up.`);
      setSource(cur(), true);
    } else if (r.verdict === 'local') bufferNote(r.text);
  });
  const playingAgain = () => { BufferInfo.stop(); localStrikes = 0; resume.stop(); status(null); };
  const resume = ResumeWatch(video, playingAgain);   // (when 'playing' never comes: watch.js)
  video.addEventListener('playing', playingAgain);
  video.addEventListener('waiting', () => { status('spin', 'Buffering…'); watchBuffering(); resume.start(); });
  video.addEventListener('canplay', () => status(null));
  let choked = { ref: '', at: 0 };   // where a stream last had a picture the window couldn't take
  let retriedFresh = null;   // stream ref we've already retried with a freshly resolved link
  video.addEventListener('error', async () => {
    if (!stream || !video.getAttribute('src')) return;
    if (mode === 'compat' && info.video === 'hevc' && info.copyVideo && !forceTx.has(stream.ref)) {   // passed-through HEVC didn't decode here
      Diag.log('hevc.fallback', { key: `vod:${stream.ref}`, code: video.error ? video.error.code : null }); hevcFailed();
      forceTx.add(stream.ref); info.copyVideo = false; const t = cur(); stopFeed(); return setSource(t, true);
    }
    // A picture the window can't decode, in video that is passed on as it is (a recording of a channel with packets lost, a damaged file).
    // Opened once more from there: that takes a second, and it's enough when the bytes were damaged on their way. If it stops again nearby, it's the
    // file: converted, it's a smear for a moment.
    if (mode === 'compat' && info.copyVideo && video.error && video.error.code === 3 && !forceTx.has(stream.ref)) {
      const t = cur(), again = feed && !(choked.ref === stream.ref && Math.abs(t - choked.at) < 300); choked = { ref: stream.ref, at: t };
      Diag.log(again ? 'decode.again' : 'decode.fallback', { key: `vod:${stream.ref}`, at: Math.round(t), error: String(video.error.message || '').slice(0, 160) });
      if (again) { stopFeed(); return setSource(t, true); }
      forceTx.add(stream.ref); info.copyVideo = false; stopFeed(); return setSource(t, true);
    }
    if (feed) {                                            // fed through MSE and the browser choked on it: play it the plain way
      Diag.log('mse.fallback', { key: `vod:${stream.ref}`, code: video.error ? video.error.code : null });
      mseOff.add(stream.ref); const t = cur(); stopFeed(); return setSource(t, true);
    }
    const my = token, bad = stream;
    if (mode === 'direct' && !fellBack && info.ffmpeg !== false && (window.APPINFO || {}).players?.ffmpeg) {
      // (it had been playing, so the format is fine: it's one picture. Passed on as it is, it would stop at the same one)
      if (video.error && video.error.code === 3 && video.currentTime > 1) { forceTx.add(stream.ref); info.copyVideo = false; Diag.log('decode.fallback', { key: `vod:${stream.ref}`, at: Math.round(cur()), direct: true }); }
      fellBack = true; mode = 'compat'; setSource(cur(), true); return;
    }
    // Find out why before giving up: a stale link is fixed by asking the provider again, and anything else gets a real reason.
    const check = await api('/stream-check?ref=' + bad.ref).catch(() => null);
    Diag.log('play.error', { key: `vod:${bad.ref}`, code: video.error ? video.error.code : null, mode, ok: check ? !!check.ok : null, reason: check && check.reason ? String(check.reason).slice(0, 160) : undefined });
    if (my !== token || stream !== bad) return;
    if (check && check.ok && retriedFresh !== bad.ref) { retriedFresh = bad.ref; fellBack = false; setSource(cur(), true); return; }
    // Real-Debrid can't provide this release (no download link, an archive...): move to the next one at the same quality by itself
    if (check && !check.ok && /no download link|archive|still downloading/i.test(check.reason || '') && failovers < 4) {
      const alt = (pick.alternatives || []).find((x) => x.ref !== bad.ref && !failedRefs.has(x.ref));
      failedRefs.add(bad.ref);
      if (alt) {
        failovers++;
        Diag.log('failover', { from: `vod:${bad.ref}`, to: `vod:${alt.ref}`, res: pick.resolution, reason: String(check.reason).slice(0, 80) });
        toast('That release isn’t available on Real-Debrid any more. Trying another one…');
        const np = { ...pick, stream: alt, alternatives: pick.alternatives.filter((x) => x.ref !== alt.ref) };
        ctx.picks = ctx.picks.map((x) => (x === pick ? np : x)); pick = np; buildMenus();
        return load(alt, cur(), true);
      }
    }
    const actions = [h('button', { class: 'btn', onclick: () => { retriedFresh = null; load(bad, cur(), true); } }, 'Try again')];
    const lower = ctx.picks[ctx.picks.findIndex((x) => x === pick) + 1];
    if (lower) actions.push(h('button', { class: 'btn ghost', onclick: () => switchQuality(lower.resolution) }, `Try ${resLabel(lower.resolution)}`));
    if (APPINFO.players.mpv || APPINFO.players.vlc) actions.push(h('button', { class: 'btn ghost', onclick: openExternal }, 'Open in mpv / VLC'));
    const why = check && !check.ok ? check.reason : (APPINFO.players.ffmpeg ? 'The file loads but its format can’t be played. Try another quality.' : 'Install ffmpeg for automatic format conversion, or try another quality.');
    status('err', 'This stream can’t be played.', h('div', {}, h('div', { class: 'subtle', style: 'margin:8px 0 14px;max-width:46ch' }, why), h('div', { class: 'row', style: 'justify-content:center' }, actions)));
  });
  // The browser says "ended" whenever the data stops, and a converted stream's data also stops when the connection to the provider
  // drops partway through. Only a stop near the real end of the episode counts as finishing it (watched, Up next); anything earlier
  // is an interruption: carry on from the same spot.
  let earlyEnds = 0, lastEnd = -9, failovers = 0;
  const failedRefs = new Set();
  video.addEventListener('ended', () => {
    if (!ctx || !stream) return;
    const d = duration || 0, t = cur();
    const nearEnd = d > 0 && t >= d - Math.min(Math.max(45, d * 0.03), d * 0.1);   // the last 45 s or so (less for a short video)
    Diag.log('ended', { key: `vod:${stream.ref}`, pos: Math.round(t), dur: Math.round(d), nearEnd, mode });
    const same = Math.abs(t - lastEnd) < 1 && t > d * 0.9; lastEnd = t;   // (twice at the same spot: that's where the video ends, whatever the file says)
    if (nearEnd || same) { markProgress(true); atEnd(); return; }
    if (!d) { markProgress(); return; }                                   // length unknown: can't tell, so neither mark it watched nor move on
    markProgress();
    if (++earlyEnds > 3) return status('err', 'The stream keeps stopping before the end of this episode.', h('div', { class: 'row', style: 'justify-content:center;margin-top:12px' },
      h('button', { class: 'btn', onclick: () => { earlyEnds = 0; load(stream, t, true); } }, 'Try again'), ...(ctx.picks.length > 1 ? [h('button', { class: 'btn ghost', onclick: () => $('#pQ').click() }, 'Pick another quality')] : [])));
    toast('The stream stopped early. Picking up where it left off…');
    load(stream, Math.max(0, t - 2), true);
  });
  // ---------- the next episode ----------
  // Offered on a card from the credits on (nextup.js says when), started by itself after a countdown at the real end (Autoplay next), and a
  // button in the bar at any time. Every way to another episode runs through `goTo`, one at a time.
  let going = null;            // a move to another episode under way: what is playing plays on until the new one is found
  let ahead = null;            // the next episode, looked up: { at, promise, ready, failed, warm }
  let count = null, over = false;   // the countdown at the end: { n, timer }; the end was reached
  let plan = null;             // when to offer it: { d, list }
  let offered = null, declined = null;   // the stretch it's being offered in; the one it was turned down in
  const SEEN = 'ss.nextFrom';   // { show: [seconds before the end] }: where the viewer went on by hand
  const seenAll = () => { try { return JSON.parse(localStorage.getItem(SEEN)) || {}; } catch { return {}; } };
  function stretches() {
    const d = total();
    if (!plan || plan.d !== d) plan = { d, list: ctx && ctx.series ? NextUp.plan({ chapters: info.chapters, duration: d, song: skips.song, learned: NextUp.learned(seenAll()[ctx.meta.id]) }) : [] };
    return plan.list;
  }
  /** The credits are on, and nothing comes after them: leaving now is having watched it. */
  const finishing = () => { const w = ctx && stream && NextUp.at(stretches(), rest ? rest.at : place); return !!w && w.to === Infinity; };

  /** The next episode's streams. One that couldn't be found is looked up again: at once when it's asked for, now and then until then. */
  function nextUp(asked) {
    const age = ahead ? Date.now() - ahead.at : 0;
    if (!ahead || (ahead.failed && (asked || age > 30000)) || age > 3600000) {
      const mine = ahead = { at: Date.now(), ready: null, failed: false, warm: false };
      mine.promise = ctx.next.load().then((n) => { if (n && n.picks.length) mine.ready = n; else mine.failed = true; return n; }, (e) => { mine.failed = true; mine.error = e; return null; });
    }
    return ahead.promise;
  }
  /** Another episode to compare this one's opening with: the next, or the one before it where there is none in this season (the next season
   *  has an opening of its own). The smallest copies will do, as the music is the same. -> { vid, refs } | null */
  async function otherEpisode() {
    const c = ctx, i = c.series ? c.series.episodes.findIndex((e) => e.vid === c.vid) : -1, all = c.series ? c.series.episodes : [], alike = (e) => !!(e && e.season === all[i].season && AnimeShow.entryOf(e.vid) === AnimeShow.entryOf(c.vid)), before = i > 0 && alike(all[i - 1]) ? all[i - 1] : null;
    const n = c.next && (alike(all[i + 1]) || !before) ? await nextUp() : before ? await c.series.load(before) : null; if (ctx !== c || !n) return null;
    const kbps = (s) => s.size * 8 / total() / 1000, copies = n.picks.flatMap((p) => [p.stream, ...(p.alternatives || [])]).filter((s) => s.size > 0 && s.cached !== false && kbps(s) > 100 && kbps(s) < 15000);
    return copies.length ? { vid: n.key, refs: copies.sort((x, y) => x.size - y.size).slice(0, 3).map((s) => s.ref) } : null;
  }
  /** Read what's inside its file too, so that it starts at once: when this one has some seconds in hand, or is loaded to its end. */
  function warmUp() {
    if (!ahead || !ahead.ready || ahead.warm || !pick) return;
    const b = video.buffered;
    if (!b.length || offset + b.end(b.length - 1) < Math.min(cur() + 8, total() - 5)) return;
    ahead.warm = true;
    const n = ahead.ready, p = n.picks.find((x) => x.resolution === bestPick(n, pick.resolution));
    api('/probe?ref=' + p.stream.ref + alOf(n)).catch(() => {});
  }

  async function goTo(find, name, how) {
    if (!ctx || !stream || (going && how !== 'list')) return;   // (pressed twice; from the list, the last choice counts)
    const my = going = {}, from = ctx.key, at = cur(), d = total(), w = NextUp.at(stretches(), at), t0 = Date.now(), done = video.ended || !!w;
    stopCount(); paintNext(); status('spin', `Finding ${name}…`);
    if (how !== 'auto' && how !== 'list' && ctx.series && !(w && (w.why === 'chapter' || w.why === 'song'))) {
      const all = seenAll(), id = ctx.meta.id, was = stretches()[0];
      const v = NextUp.learn(all[id], { left: d - at, duration: d, offered: w && was ? d - was.from : 0 });
      delete all[id]; if (v.length) all[id] = v;                // (the latest shows last: the oldest go when it gets long)
      try { localStorage.setItem(SEEN, JSON.stringify(Object.fromEntries(Object.entries(all).slice(-300)))); } catch { /* storage off */ }
    }
    let error = null;
    const next = await Promise.resolve().then(find).catch((e) => { error = e; return null; });
    if (going !== my) return;                                   // closed, or another one chosen, in the meantime
    const ok = !!(next && next.picks.length);
    Diag.log('next', { how, from, at: Math.round(at), dur: Math.round(d), offer: w ? w.why : '', ms: Date.now() - t0, ok, error: error ? String(error.message || error).slice(0, 100) : undefined });
    if (!ok) { going = null; status(null); paintNext(); return toast(error ? `Couldn’t look up ${name}: ${error.message}` : `No streams available for ${name}`); }
    open(next, bestPick(next, pick.resolution), null, done);    // (from where it was left, if it was begun before)
  }
  const playNext = (how) => { if (ctx && ctx.next) return goTo(() => nextUp(true).then((n) => { if (!n && ahead && ahead.error) throw ahead.error; return n; }), ctx.next.label, how); };

  /** The episode is over: "Up next", and with Autoplay next on it starts after a few seconds. Any other action stops that. */
  async function atEnd() {
    if (!ctx.next || going || over) return;                     // (the end can be announced twice: two countdowns would run, and one couldn't be stopped)
    over = true;
    const mine = count = { n: 8, timer: null };
    const cfg = await api('/config').catch(() => ({}));
    if (count !== mine) return;
    declined = null;
    if (!cfg.autoplayNext) { count = null; offer(); return paintNext(); }
    nextUp();
    mine.timer = setInterval(() => { if (--mine.n > 0) return paintNext(); stopCount(); playNext('auto'); }, 1000);
    paintNext();
  }
  function stopCount() { if (count) { clearInterval(count.timer); count = null; } }
  /** Called as time goes by: is this the moment to offer it? */
  function offer() {
    const w = ctx && ctx.next && stream ? NextUp.at(stretches(), cur()) : null;
    if (declined && declined !== w) declined = null;            // (left that stretch, by going back: the next time it's offered again)
    if (w === offered) return;
    if (w && w !== declined) Diag.log('next.offer', { key: `vod:${stream.ref}`, at: Math.round(cur()), dur: Math.round(total()), why: w.why });
    offered = w; paintNext();
  }
  const card = $('#pUpNext'), nextBtn = $('#pNext');
  const nextParts = { top: card.querySelector('small'), name: card.querySelector('b'), go: $('#pUpGo'), no: $('#pUpNo') };
  nextParts.go.onclick = () => { nextParts.go.blur(); playNext('card'); };
  nextParts.no.onclick = notNow;
  function notNow() { stopCount(); declined = NextUp.at(stretches(), cur()); paintNext(); Diag.log('next.declined', { key: stream ? `vod:${stream.ref}` : '' }); }
  /** (only words change here, never the buttons: one replaced between press and release would miss the click) */
  function paintNext() {
    const has = !!(ctx && ctx.next), counting = !!(count && count.timer);
    nextBtn.hidden = !has; nextBtn.disabled = !!going; nextBtn.classList.toggle('busy', !!going);
    if (has) { nextBtn.title = `Next: ${ctx.next.label} (N)`; nextBtn.setAttribute('aria-label', `Next episode: ${ctx.next.label}`); }
    card.hidden = !has || !(going || counting || (offered && offered !== declined));
    if (card.hidden) return;
    nextParts.top.textContent = going ? 'Getting it ready…' : counting ? `Up next in ${count.n} s` : 'Next episode';
    nextParts.name.textContent = ctx.next.label;
    nextParts.go.disabled = !!going; nextParts.no.hidden = !!going;
  }
  nextBtn.onclick = () => { nextBtn.blur(); playNext('button'); };
  const interrupted = () => { if (over && cur() < total() - 3) { over = false; stopCount(); paintNext(); } };   // (back into the episode)
  video.addEventListener('play', interrupted);
  video.addEventListener('seeking', interrupted);
  addEventListener('keydown', (e) => { if (count && e.key === 'Escape') { e.stopImmediatePropagation(); notNow(); } }, true);

  // Chromium can't decode AC3/E-AC3/DTS and plays those files silently without raising an error.
  // If nothing has been decoded a few seconds into playback, switch to the converting stream.
  setInterval(() => {
    // passed-through HEVC that this window can't actually decode plays sound with no picture and raises no error: convert it instead
    if (!root.hidden && !video.paused && mode === 'compat' && info.video === 'hevc' && info.copyVideo && !forceTx.has(stream.ref) && video.currentTime > 3
      && (!video.videoWidth || (video.getVideoPlaybackQuality && video.getVideoPlaybackQuality().totalVideoFrames === 0))) {
      Diag.log('hevc.fallback', { key: `vod:${stream.ref}`, reason: 'no picture' }); hevcFailed();
      forceTx.add(stream.ref); info.copyVideo = false; const t = cur(); stopFeed(); setSource(t, true); return;
    }
    if (root.hidden || video.paused || video.muted || video.currentTime < 3 || mode === 'compat' || fellBack) return;
    if (video.webkitAudioDecodedByteCount === 0) {
      if ((window.APPINFO || {}).players?.ffmpeg) { fellBack = true; mode = 'compat'; toast('Converting audio for playback…'); setSource(cur(), true); }
      else if (!Player.warned) { Player.warned = true; status('err', 'This stream’s audio format isn’t supported by the app window.', h('div', { class: 'subtle', style: 'margin-top:8px' }, 'Install ffmpeg (sudo apt install ffmpeg) to fix this automatically, or pick another quality.')); }
    }
  }, 1500);

  // ---------- playback health: 4K gives way to 1080p, a stream that stalls is opened once more, then a lower quality is suggested ----------
  const warn = $('#pWarn');
  function showWarn(msg, ...actions) {
    warn.replaceChildren(h('span', {}, msg), ...actions, h('button', { class: 'btn ghost sm', onclick: () => (warn.hidden = true) }, 'Dismiss'));
    warn.hidden = false;
  }
  const watch = PlaybackWatch(video, { diag: () => ({ key: stream ? `vod:${stream.ref}` : '', kind: 'vod' }), onBehind: (reason, n) => {
    if (root.hidden || !ctx || !stream) return;
    const lower = ctx.picks[ctx.picks.findIndex((x) => x === pick) + 1];
    // Pictures left out: this computer can't draw them as fast as they come (4K, with the processor busy elsewhere or slowed down to save power).
    // Opening the same stream again changes nothing about that. The graphics card can make 1080p of it, which is a quarter of the work here.
    if (reason === 'dropped' && mode === 'compat' && info.copyVideo && info.height > 1080 && ((window.APPINFO || {}).encoder || {}).inUse) {
      eased.add(stream.ref); forceTx.add(stream.ref); info.copyVideo = false;
      Diag.log('player.ease', { key: `vod:${stream.ref}`, at: Math.round(cur()), from: info.height });
      toast('This computer couldn’t keep up with 4K just now, so it plays at 1080p. Choose 4K under Quality to go back.');
      setSource(cur(), true); updateQuality(); return;
    }
    if (n === 1 && reason !== 'dropped') { toast('Playback was falling behind, so the stream was restarted.'); const t = cur(), paused = video.paused; load(stream, t, !paused); return; }
    if (n === 1 && !lower) return;
    showWarn(`Playback keeps ${reason === 'dropped' ? 'dropping frames' : 'stalling'} at ${resLabel(pick.resolution)}; your computer may be struggling with it.`,
      lower && h('button', { class: 'btn sm', onclick: () => { warn.hidden = true; switchQuality(lower.resolution); } }, `Switch to ${resLabel(lower.resolution)}`));
  }, onDrift: (ms, n) => {
    // the picture is lagging the clock (typically right after a skip): flush the decoder, then restart the stream here, then suggest a lighter quality
    if (root.hidden || !ctx || !stream || video.paused) return;
    // a converted stream can't be seeked inside the browser (a seek there jumps back to where the stream began), so only a direct one
    // gets the gentle flush; either way a stream is restarted only if the lag is still there after that
    if (n === 1) { if (mode === 'direct') { const t = video.currentTime; video.currentTime = Math.max(0, t - 0.05); } return; }
    if (n === 2) { toast('Re-syncing picture and sound…'); load(stream, cur(), true); return; }
    const lower = ctx.picks[ctx.picks.findIndex((x) => x === pick) + 1];
    showWarn(`The picture keeps falling ${Math.round(ms)} ms behind the sound at ${resLabel(pick.resolution)}; your computer may be struggling with it.`,
      h('button', { class: 'btn sm', onclick: () => { warn.hidden = true; load(stream, cur(), true); } }, 'Re-sync'),
      lower && h('button', { class: 'btn sm', onclick: () => { warn.hidden = true; switchQuality(lower.resolution); } }, `Switch to ${resLabel(lower.resolution)}`));
  } });

  // ---------- controls ----------
  function toggle() { if (rest) return wakeFromRest(); video.paused ? video.play().catch(() => {}) : video.pause(); }

  // ---------- a long pause lets go of the stream ----------
  // In two steps. After two minutes only the connection goes: what's loaded stays, up to two minutes of it, so play goes on at once and
  // the rest comes in meanwhile. (It all went at first, and every play after a pause was a new start: 5 to 9 s, fifteen times in two days.)
  // After half an hour, or when the window's memory grows (a paused episode once grew it to gigabytes and took the computer down: desktop/
  // main.cjs keeps an eye on that), the player keeps its place and the picture on screen (a still of the frame) and lets go of the loaded
  // video and the decoder too. Play (from anywhere: the button, a key, the phone) opens it again at the same spot.
  const HOLD_MS = (() => { try { return Number(localStorage.getItem('ss.restMs')) || 2 * 60000; } catch { return 2 * 60000; } })(), REST_MS = HOLD_MS * 15;   // (the setting: testing)
  video.addEventListener('pause', () => { clearTimeout(restTimer); restTimer = setTimeout(letGo, HOLD_MS); });
  video.addEventListener('play', () => { clearTimeout(restTimer); if (rest) wakeFromRest(); else if (feed) feed.go(); });
  function letGo() {
    if (!feed || !video.buffered.length) return goToRest();
    if (!video.paused || video.ended || root.hidden) return;
    Diag.log('player.hold', { key: `vod:${stream.ref}`, at: Math.round(cur()), loaded: Math.round(video.buffered.end(video.buffered.length - 1) - video.currentTime) });
    feed.hold(); restTimer = setTimeout(goToRest, REST_MS - HOLD_MS);
  }
  function goToRest() {
    if (!stream || rest || !video.paused || video.ended || root.hidden || !video.getAttribute('src')) return;
    const at = cur();
    try {   // the frame on screen stays, as a still
      const c = document.createElement('canvas'); c.width = video.videoWidth; c.height = video.videoHeight;
      if (c.width && c.height) { c.getContext('2d').drawImage(video, 0, 0); video.poster = c.toDataURL('image/jpeg', 0.85); }
    } catch { /* no still: a black screen until play */ }
    Diag.log('player.rest', { key: `vod:${stream.ref}`, at: Math.round(at), mode });
    srcSeq++; stopFeed();
    video.removeAttribute('src'); video.load();   // gives back the loaded video and the decoder
    rest = { at };
    paintSeek(at);
  }
  function wakeFromRest() {
    if (!rest) return;
    const at = rest.at;
    Diag.log('player.wake', { key: stream ? `vod:${stream.ref}` : '', at: Math.round(at) });
    setSource(at, true);
  }
  video.addEventListener('playing', () => { if (video.hasAttribute('poster')) video.removeAttribute('poster'); });   // (the still from a rest)
  let lastSeek = { t: -1, at: 0 };
  function seekTo(t) {
    t = Math.min(Math.max(0, t), Math.max(0, total() - 1));
    if (Math.abs(t - lastSeek.t) < 0.5 && Date.now() - lastSeek.at < 400) return;   // one click can arrive twice: don't open two streams
    lastSeek = { t, at: Date.now() }; place = aim = t;
    if (rest) { rest.at = t; paintSeek(t); return; }   // let go of the stream: the new spot is where play will open it
    const here = mode === 'compat' && !!feed && feed.buffered(t - offset, 6);
    Diag.log('seek', { key: stream ? `vod:${stream.ref}` : '', from: Math.round(cur()), to: Math.round(t), mode, loaded: mode === 'compat' ? here : undefined });
    const over = video.ended;   // (back from the end: it plays again, as it does everywhere else)
    if (here) video.currentTime = t - offset;   // already loaded, or about to be: instant
    else if (mode === 'compat') return setSource(t, true);   // otherwise a converted stream is re-opened there
    else video.currentTime = t;
    if (over) video.play().catch(() => {});
  }
  // Moved by something else than this player (see `place`). Where that is loaded the browser does it all. Elsewhere the stream has to be opened
  // there, or it loads for ever while the picture stands still. And a new episode is not sent to where the one before it was: controls that
  // still showed that one did it, and the episode stood still near its end, and counted as watched when it was closed.
  let outside = null;
  video.addEventListener('seeking', () => {
    const t = cur(), b = video.buffered;
    if (!stream || rest || (mode === 'compat' && !feed) || Math.abs(t - aim) < 1 || Math.abs(t - place) < 2) return;
    if (feed && b.length && t >= b.start(0) && t < b.end(b.length - 1) + 5) return;
    const stale = !!left && Date.now() < left.until && Math.abs(t - left.at) < 60, s = stream;
    Diag.log('seek.outside', { key: `vod:${s.ref}`, from: Math.round(place), to: Math.round(t), taken: !stale });
    clearTimeout(outside);
    if (stale) { aim = place; video.currentTime = place - offset; }
    else if (feed) outside = setTimeout(() => { if (stream === s && feed && Math.abs(cur() - t) < 1) seekTo(t); }, 250);   // (one drag of a slider sends many)
    else aim = t;
  });
  video.addEventListener('click', toggle);
  video.addEventListener('dblclick', fullscreen);
  $('#pPlay').onclick = toggle;
  video.addEventListener('play', () => (setIcon($('#pPlay span'), 'pause')));
  video.addEventListener('pause', () => { setIcon($('#pPlay span'), 'play'); markProgress(); });
  $('#pMute').onclick = () => { video.muted = !video.muted; };
  $('#pVol').oninput = (e) => { video.volume = +e.target.value; video.muted = false; };
  video.addEventListener('volumechange', () => {
    setIcon($('#pMute span'), video.muted || !video.volume ? 'mute' : video.volume < 0.5 ? 'volumeLow' : 'volume');
    $('#pVol').value = video.muted ? 0 : video.volume; $('#pVol').style.setProperty('--v', `${(video.muted ? 0 : video.volume) * 100}%`);
  });
  function fullscreen() { document.fullscreenElement ? document.exitFullscreen() : root.requestFullscreen().catch(() => {}); }
  $('#pFull').onclick = fullscreen;
  $('#pBack').onclick = close;

  function frac(e) { const r = seek.getBoundingClientRect(); return Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)); }
  let dragging = false;
  seek.addEventListener('pointerdown', (e) => { dragging = true; seek.setPointerCapture(e.pointerId); paintSeek(frac(e) * total()); });
  seek.addEventListener('pointermove', (e) => {
    const tip = seek.querySelector('.tip'); tip.hidden = false;
    tip.style.left = frac(e) * 100 + '%'; tip.textContent = fmt(frac(e) * total());
    if (dragging) paintSeek(frac(e) * total());
  });
  seek.addEventListener('pointerup', (e) => { if (dragging) { dragging = false; seekTo(frac(e) * total()); } });
  seek.addEventListener('pointerleave', () => { seek.querySelector('.tip').hidden = true; });

  function paintSeek(t) {
    const d = total() || 1;
    seek.querySelector('.fill').style.width = (t / d) * 100 + '%';
    seek.querySelector('.thumb').style.left = (t / d) * 100 + '%';
    $('#pTime').textContent = `${fmt(t)} / ${fmt(total())}`;
  }

  video.addEventListener('timeupdate', () => {
    const t = cur();
    if (stream && !rest && video.readyState >= 2 && !video.seeking) place = t;
    if (!dragging) paintSeek(t);
    const b = video.buffered;
    seek.querySelector('.buf').style.width = b.length && total() ? ((offset + b.end(b.length - 1)) / total()) * 100 + '%' : '0';
    if (Date.now() - lastSave > 10000) markProgress();
    skips.tick();
    // the next episode's streams a little before it's wanted, so it starts straight away
    if (ctx && ctx.next && stream && !going && total()) {
      const first = stretches()[0];
      if (total() - t < 120 || (first && t > first.from - 60)) { nextUp(); warmUp(); }
      offer();
    }
  });
  video.addEventListener('durationchange', () => { if (!duration) paintSeek(cur()); });

  function markProgress(ended) {
    lastSave = Date.now();
    const d = total(); if (!ctx || !stream || !d) return;
    const pos = ended ? d : rest ? rest.at : place;
    if (ended && ctx.series) { const e = ctx.series.episodes.find((x) => x.vid === ctx.vid); if (e) e.watched = true; }   // (its tick in the list)
    // Remember which stream this was so Continue watching can reopen the same one.
    const meta = { ...ctx.meta, stream: { filename: stream.filename, resolution: pick.resolution } };
    api('/progress', { key: ctx.key, pos, dur: d, meta }).catch(() => {});
    nowPlaying(ended ? null : { key: ctx.key, meta, title: ctx.title, sub: ctx.subtitleLine || '', pos: Math.round(pos) });
  }
  // What's playing, kept in the window's own storage: if the app crashes, the next start offers to carry on (see offerRecovery)
  function nowPlaying(v) {
    try { if (v) localStorage.setItem('ss.playing', JSON.stringify({ ...v, at: Date.now() })); else localStorage.removeItem('ss.playing'); } catch { /* storage off */ }
  }

  // ---------- quality ----------
  function buildMenus() {
    const q = $('#pQMenu');
    const out = h('output', {}, '');
    const showDelay = () => { out.textContent = (audioDelay > 0 ? '+' : '') + audioDelay + ' ms'; };
    let t;
    const nudge = (d) => {
      audioDelay = Math.max(-5000, Math.min(5000, audioDelay + d)); showDelay();
      localStorage.setItem('ss.audioDelay', audioDelay);
      clearTimeout(t); t = setTimeout(applySync, 700);
    };
    showDelay();
    q.replaceChildren(h('div', { class: 'mh' }, 'Quality'), ...ctx.picks.map((p) => h('button', {
      'data-res': p.resolution, class: p.resolution === pick.resolution ? 'on' : '',
      onclick: () => switchQuality(p.resolution),
    }, h('span', {}, resLabel(p.resolution)), h('small', {}, [p.stream.size && fmtSize(p.stream.size), p.stream.codec].filter(Boolean).join(', ')))),
      h('div', { class: 'mh' }, 'Audio sync'),
      h('div', { class: 'sync' }, h('span', {}, 'Audio delay'), h('span', { class: 'st' },
        h('button', { class: 'pbtn', title: 'Audio earlier', onclick: () => nudge(-100) }, '−'), out,
        h('button', { class: 'pbtn', title: 'Audio later', onclick: () => nudge(100) }, '+'))),
      h('button', { class: 'resync', onclick: () => { $('#pQMenu').hidden = true; toast('Re-syncing picture and sound…'); load(stream, cur(), video.paused ? false : true); } }, h('span', {}, 'Re-sync picture and sound'), h('small', {}, 'Y')),
      h('div', { class: 'info', id: 'pInfo' }, ''));
    updateQuality();
  }
  /** Re-open the converted stream at the current position so the new audio delay takes effect. */
  function applySync() {
    if (!stream) return;
    if (!(window.APPINFO || {}).players?.ffmpeg) return toast('Install ffmpeg to adjust audio sync');
    const wasPaused = video.paused, t = cur();
    mode = 'compat'; setSource(t, !wasPaused); updateQuality();
  }
  function updateQuality() {
    const i = $('#pInfo');
    if (i && stream) i.textContent = `${mode === 'compat' ? 'Converted' : 'Direct play'}: ${info.video || '?'} / ${info.audio || '?'}${info.duration ? '' : ''}`;
    $('#pQLabel').textContent = !pick ? 'Auto' : stream && eased.has(stream.ref) ? '1080p' : resLabel(pick.resolution);
    $('#pQMenu').querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.res === pick.resolution && !(stream && eased.has(stream.ref))));
  }
  function switchQuality(res) {
    $('#pQMenu').hidden = true;
    const p = ctx.picks.find((x) => x.resolution === res);
    if (!p || (p === pick && !eased.has(p.stream.ref))) return;
    if (eased.delete(p.stream.ref)) forceTx.delete(p.stream.ref);   // (asked for by hand: as it is, then)
    const t = cur(), wasPaused = video.paused;
    pick = p; updateQuality();
    Diag.log('quality', { to: res, at: Math.round(t) });
    load(p.stream, t, !wasPaused).then(() => { if (wasPaused) video.pause(); });
    toast(`Switched to ${resLabel(res)}`);
  }

  const alOf = (c) => (c && c.anime && c.anime.audioLang[c.anime.kind] ? `&al=${c.anime.audioLang[c.anime.kind]}` : ''), alParam = () => alOf(ctx);
  function updateAudioBtn() {
    const b = $('#pAudio'); if (!ctx || !ctx.anime) return;
    const k = ctx.anime.kind;
    $('#pAudioLabel').textContent = k === 'dub' ? 'DUB' : 'SUB';
    b.classList.toggle('dub', k === 'dub'); b.classList.toggle('sub', k !== 'dub');
    const other = k === 'sub' ? 'dubbed' : 'subbed';
    b.title = ctx.anime.available[k === 'sub' ? 'dub' : 'sub'] ? `Switch to ${other} (A)` : `No ${other} version of this episode`;
    b.style.opacity = ctx.anime.available[k === 'sub' ? 'dub' : 'sub'] ? '' : '.5';
  }
  /** Subbed <-> dubbed for the same episode, at the same quality and the same moment. */
  async function switchAudio() {
    if (!ctx || !ctx.anime) return;
    const from = ctx.anime.kind, to = from === 'sub' ? 'dub' : 'sub';
    if (!ctx.anime.available[to]) return toast(`No ${to === 'dub' ? 'dubbed' : 'subbed'} version of this episode`);
    const picks = ctx.anime.variants[to];
    const res = pick ? pick.resolution : null;
    const order = ['2160p', '1440p', '1080p', '720p', '576p', '480p', '360p'];
    const near = picks.find((p) => p.resolution === res) || [...picks].sort((a, b) => Math.abs(order.indexOf(a.resolution) - order.indexOf(res)) - Math.abs(order.indexOf(b.resolution) - order.indexOf(res)))[0];
    if (!near) return;
    ctx.anime.kind = to; ctx.picks = picks; pick = near;
    caps.redo();      // subbed: the file's own captions are turned on once it loads; dubbed: as you have them for your own language
    Anime.setPref(to);
    const t = cur(), wasPaused = video.paused;
    buildMenus(); updateAudioBtn();
    toast(to === 'dub' ? 'Switched to dubbed' : 'Switched to subbed (Japanese audio)');
    await load(near.stream, t, !wasPaused);
    if (wasPaused) video.pause();
  }
  $('#pAudio').onclick = switchAudio;
  $('#pCC').onclick = () => toggleMenu('#pCCMenu');
  $('#pQ').onclick = () => toggleMenu('#pQMenu');
  function toggleMenu(sel) {
    const m = $(sel), show = m.hidden;
    document.querySelectorAll('.menu').forEach((x) => (x.hidden = true));
    m.hidden = !show;
  }
  // ---------- episode sidebar ----------
  function renderSide() {
    const s = ctx.series, seasons = [...new Set(s.episodes.map((e) => e.season))];
    const sel = $('#pSeason'), curSeason = ctx.meta.season;
    sel.replaceChildren(...seasons.map((n) => h('option', { value: n, selected: n === curSeason }, `Season ${n}`)));
    const draw = () => $('#pEpList').replaceChildren(...s.episodes.filter((e) => e.season === +sel.value).map((e) => {
      const here = e.vid === ctx.vid;
      return h('div', { class: 'ep' + (here ? ' on' : ''), tabindex: 0, onclick: () => !here && playEpisode(e) },
        h('span', { class: 'n' }, e.episode), h('span', { class: 'nm' }, e.title), e.watched && h('span', { class: 'w' }, '✓'));
    }));
    sel.onchange = draw; draw();
    $('#pEpList').querySelector('.on')?.scrollIntoView({ block: 'center' });
  }
  const playEpisode = (e) => goTo(() => ctx.series.load(e), e.title, 'list');
  function openSide() { $('#pSide').hidden = false; renderSide(); }
  function closeSide() { $('#pSide').hidden = true; }
  $('#pEps').onclick = () => ($('#pSide').hidden ? openSide() : closeSide());
  $('#pSideClose').onclick = closeSide;

  async function openExternal() {
    try {
      const subs = ctx.subs.map((s) => s.ref);
      const r = await api('/play', { ref: stream.ref, key: ctx.key, title: ctx.title, meta: ctx.meta, subs });
      video.pause(); toast(`Opened in ${r.player}`);
    } catch (e) { toast(e.message); }
  }
  $('#pExt').onclick = openExternal;

  // ---------- chrome: idle hiding, keys, closing ----------
  /** The bar covers the bottom of the picture, and stays while the film is paused: captions move up above it as long as it shows (style.css). */
  function clearOfBar() {
    const v = video.getBoundingClientRect(), need = v.bottom - $('.p-bottom').getBoundingClientRect().top + 10, tall = video.videoWidth ? Math.min(v.height, v.width * video.videoHeight / video.videoWidth) : v.height;
    const up = (n) => Math.round(Math.max(0, Math.min(n, v.height * 0.3))) + 'px';
    root.style.setProperty('--text-up', up(need)); root.style.setProperty('--pic-up', up(need - (v.height - tall) / 2 - tall * 0.03));   // (drawn ones keep a little distance of their own)
  }
  addEventListener('resize', () => { if (!root.hidden) clearOfBar(); }); video.addEventListener('loadedmetadata', clearOfBar);
  function wake() {
    clearOfBar(); root.classList.remove('idle'); clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      const busy = [...document.querySelectorAll('.menu')].some((m) => !m.hidden);
      if (!video.paused && !busy) root.classList.add('idle');
    }, 3000);
  }
  root.addEventListener('mousemove', wake);
  root.addEventListener('click', (e) => { wake(); if (!e.target.closest('.menuwrap')) document.querySelectorAll('.menu').forEach((m) => (m.hidden = true)); });

  // ---- picture in picture: the video in a small always-on-top window, the app free to browse underneath ----
  let inPip = false;
  async function pip() {
    if (document.pictureInPictureElement) { document.exitPictureInPicture().catch(() => {}); return; }
    if (!document.pictureInPictureEnabled || !video.requestPictureInPicture) return toast('Picture in picture isn’t available here');
    try {
      await video.requestPictureInPicture();
      inPip = true; root.hidden = true; document.body.style.overflow = '';
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
    } catch (e) { toast('Couldn’t open picture in picture: ' + e.message); }
  }
  // The small window was left: its close button pauses the video (stop playback), its "back to tab" button doesn't (full player again).
  video.addEventListener('leavepictureinpicture', () => {
    if (!inPip) return;
    inPip = false;
    if (video.paused) { root.hidden = false; close(); }
    else { root.hidden = false; document.body.style.overflow = 'hidden'; wake(); }
  });
  $('#pPip').onclick = pip;

  function close() {
    if (inPip) { inPip = false; document.exitPictureInPicture().catch(() => {}); root.hidden = false; }
    if (root.hidden) return;
    opened++; leave(); paintNext();
    caps.close(); ears.forget();
    root.hidden = true; $('#pWarn').hidden = true; document.body.style.overflow = '';
    if (document.fullscreenElement) document.exitFullscreen();
    if (window.onPlayerClosed) onPlayerClosed();
  }
  addEventListener('keydown', (e) => {
    if (root.hidden || e.target.matches('input[type=text],select')) return;
    wake();
    const k = e.key.toLowerCase();
    if (k === ' ' || k === 'k') { e.preventDefault(); toggle(); }
    else if (k === 'arrowright') seekTo(cur() + 10);
    else if (k === 'arrowleft') seekTo(cur() - 10);
    else if (k === 'l') seekTo(cur() + 30);
    else if (k === 'j') seekTo(cur() - 30);
    else if (k === 'arrowup') { e.preventDefault(); video.volume = Math.min(1, video.volume + 0.05); }
    else if (k === 'arrowdown') { e.preventDefault(); video.volume = Math.max(0, video.volume - 0.05); }
    else if (k === 'f') fullscreen();
    else if (k === 'p') pip();
    else if (k === 'm') video.muted = !video.muted;
    else if (k === 'c') caps.cycle();
    else if (k === 'g') caps.nudge(e.shiftKey ? -1 : -0.25);
    else if (k === 'h') caps.nudge(e.shiftKey ? 1 : 0.25);
    else if (k === 'a' && ctx.anime) switchAudio();
    else if (k === 'y') { toast('Re-syncing picture and sound…'); load(stream, cur(), !video.paused); }
    else if (k === 'n' && ctx.next && !e.repeat) playNext('key');
    else if (k === 's' && !e.repeat && !e.ctrlKey && !e.metaKey) skips.skip('key');
    else if (k === 'e' && ctx.series) $('#pSide').hidden ? openSide() : closeSide();
    else if (k === 'escape') {   // what's open on top closes first, then the player
      const menu = ['#pCCMenu', '#pQMenu'].find((x) => !$(x).hidden);
      if (menu) $(menu).hidden = true; else if (!$('#pSide').hidden) closeSide(); else if (!document.fullscreenElement) close();
    }
  });
  addEventListener('beforeunload', () => { if (!root.hidden) { markProgress(finishing()); nowPlaying(null); } });   // closed on purpose: Continue watching has it

  // what the phone remote (remotectl.js) sees and can do while a movie or episode plays
  const remote = {
    active: () => (!root.hidden || inPip) && !!ctx,
    status: () => ({ kind: 'vod', title: ctx.title, sub: ctx.subtitleLine || '', poster: (ctx.meta && ctx.meta.poster) || '', pos: Math.round(cur()), dur: Math.round(total()),
      paused: video.paused, volume: Math.round(video.volume * 100) / 100, muted: video.muted, captions: caps.any(), captionsOn: caps.isOn(), fullscreen: !!document.fullscreenElement, next: ctx.next ? ctx.next.label : '', skip: skips.label }),
    ctl(action, v) {
      if (action === 'toggle') toggle();
      else if (action === 'skip') seekTo(Math.max(0, cur() + (v || 0)));
      else if (action === 'seek') seekTo(Math.max(0, Math.min(Math.max(0, total() - 2), v || 0)));
      else if (action === 'volume') { video.volume = Math.max(0, Math.min(1, v)); video.muted = video.volume === 0; }
      else if (action === 'mute') video.muted = !video.muted;
      else if (action === 'fullscreen') fullscreen();
      else if (action === 'captions') caps.cycle();
      else if (action === 'next') playNext('remote');
      else if (action === 'skipintro') skips.skip('remote');
      else if (action === 'subdelay') caps.nudge(Number(v) || 0);
      else if (action === 'stop') close();
      wake();
    },
  };

  return { open, close, remote, rest: goToRest, captions: () => caps.state() };
})();
