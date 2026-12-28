'use strict';
/* "Skip intro": a button while the opening of an episode plays, and only when it is known where that is: the file says so (its chapters), or
   the sound was recognized (tunes.js; hearing.js listens as the video loads, a minute or two ahead of the viewer). Otherwise there is none:
   the old one went by when the opening came in earlier episodes, or by a guess, and was wrong whenever an episode was built differently.
   Nothing is ever skipped by itself. The same listening tells where the ending song is, for the next-episode card (nextup.js). */
function SkipIntro({ button, cur, total, seek, ears, soundAlone = () => {}, busy = () => false, onEnding = () => {} }) {
  const KEEP = 3, OPEN_FOR = 10000;                         // (no button for the last 3 s; after 10 s it comes and goes with the bar)
  let of = null, shown = null, calm = null, memory = { id: '', state: null, get: null, read: false };
  const key = () => (of ? `vod:${of.ref}` : ''), sec = (n) => Math.round(n * 10) / 10;

  /** A video begins to load. `show`: the id of its show ('' for a movie: nothing to compare it with), `vid`: which episode. */
  function begin({ ref, show = '', vid = '', chapters = [] }) {
    end();
    const duration = total();
    of = { ref, show, vid, duration, chapters: Tunes.chapters(chapters, duration), found: { intro: [], ending: [] }, heard: { intro: 0, ending: 0 }, following: false, asked: false, moved: null, list: [], said: '', used: '' };
    renew();
    if (!show || !(duration > 300)) return;
    if (memory.id !== show) { const mine = memory = { id: show, state: null, get: null, read: false }; mine.get = api('/tunes?id=' + encodeURIComponent(show)).then((s) => { mine.state = s; mine.read = true; }, () => {}); }
  }
  /** Its sound comes by (called for every stretch of it that is opened). */
  function hear() {
    const mine = of; if (!mine || mine.following || !mine.show || !(mine.duration > 300)) return;
    mine.following = ears.follow({ vid: mine.vid, duration: mine.duration, now: Date.now() }, (m) => { if (of === mine) heard(m); });
    if (mine.following) memory.get.then(() => { if (of === mine && memory.state) ears.recall(memory.state); });
  }
  function heard({ tunes, heard: h, keep }) {
    of.found = tunes; of.heard = h;
    if (keep && memory.read) {                              // (couldn't read what was there: then nothing is written over it)
      memory.state = keep; api('/tunes?id=' + encodeURIComponent(of.show), keep).catch(() => {}); }
    const text = JSON.stringify(['intro', 'ending'].map((k) => tunes[k].filter((x) => x.sure).map((x) => [x.from, x.to, x.end, x.how, x.n])));
    if (text !== of.said) { of.said = text; for (const k of ['intro', 'ending']) for (const x of tunes[k]) if (x.sure) Diag.log('tune', { key: key(), what: k, from: sec(x.from), to: sec(x.to), end: x.end, how: x.how, n: x.n, at: Math.round(cur()) }); }
    renew(); onEnding();
    // heard by itself only for this: no more of it than needed
    const i = tunes.intro.find((x) => x.sure && x.end); if (of.asked && i && h.intro > i.to + 15 && !busy()) ears.stop(true);
  }
  function renew() {
    const named = of.chapters.find((c) => c.what === 'intro'), recap = of.chapters.filter((c) => c.what === 'recap');
    const sound = of.found.intro.filter((x) => x.sure).map((x) => ({ from: x.from, to: x.to, what: 'intro', why: x.how }));
    of.list = [...recap, ...(named && named.firm ? [named] : sound.length ? sound : named ? [named] : [])]; tick();
  }
  /** Time goes by. */
  function tick() {
    if (!of) return;
    const t = cur(), w = of.list.find((x) => t >= x.from && t < x.to - KEEP) || null;
    if (!of.following && !of.asked && of.show && t < 480) {   // it doesn't pass through our hands: asked for by itself, once it plays well
      if (of.moved == null) of.moved = t; else if (t > of.moved + 5) of.asked = soundAlone(0, Math.round(Tunes.spans(of.duration).intro[1])) !== false;
      else if (t < of.moved) of.moved = t;
    }
    if ((w && w.what) !== (shown && shown.what)) {
      clearTimeout(calm); button.classList.remove('calm'); button.hidden = !w;
      if (w) { button.lastChild.textContent = w.what === 'recap' ? 'Skip recap' : 'Skip intro'; calm = setTimeout(() => button.classList.add('calm'), OPEN_FOR); }
    }
    shown = w;
  }
  function skip(how) {
    if (!shown) return false;
    const w = shown; Diag.log('skip', { key: key(), what: w.what, why: w.why || 'chapter', from: sec(cur()), begins: sec(w.from), to: sec(w.to), by: how });
    of.used = how; seek(w.to); tick(); return true;
  }
  /** Something else plays from now on, or nothing. */
  function end() {
    if (of && of.following && of.heard.intro > 60) {
      const s = memory.state || {}, any = (k) => of.found[k].filter((x) => x.sure).length;
      Diag.log('tunes', { key: key(), introHeard: Math.round(of.heard.intro), endingHeard: Math.round(of.heard.ending), intro: any('intro'), ending: any('ending'), chapter: of.chapters.some((c) => c.what === 'intro'), known: (s.tunes || []).length, episodes: (s.heads || []).length, used: of.used });
    }
    of = null; shown = null; clearTimeout(calm); button.hidden = true;
  }
  button.onclick = () => { button.blur(); skip('button'); };
  return { begin, hear, tick, skip, end, get label() { return shown ? button.lastChild.textContent : ''; },
    /** Where the ending song is, if that's known: { from, to } */
    get song() { const l = of ? of.found.ending.filter((x) => x.sure).sort((a, b) => (b.to - b.from) - (a.to - a.from)) : []; return l.length ? { from: l[0].from, to: l[0].to } : null; } };
}
if (typeof module !== 'undefined') module.exports = { SkipIntro };
