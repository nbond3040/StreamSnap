'use strict';
/* What plays when a live channel is picked, and what happens when it stops. The desktop app's rules (src/lib/livesession.js) for a player
   with no backup running behind it, without a screen: LivePlayer.js draws what this says, and test/mobile-live.test.js runs it.

   A channel is a list of copies: a network's copies in the Lineup, or a game's feeds, from both providers. The best one plays, by
   what each was seen to send and how its provider has been doing; neither provider is "the main one". When it dies:
     - no such channel, or a "coming up" card: the next copy at once
     - every connection of the account in use: it waits for a free one (mostly the app's own last channel, still being counted), and
       after 8 seconds plays the other provider's copy instead
     - the provider answers but the player gave up: started once more, then the next copy
     - nobody answers: a card that asks every few seconds (that takes no connection) and starts the channel again by itself
     - the phone has no internet itself: the same card, saying so. No copy is left or passed over for it, and no provider blamed
   When it plays but comes in slower than it plays (pace.js measures that): first over several lines at once, which nobody sees; then the
   other provider's copy, whose way may be better, or a lighter one. Not away from a copy the viewer chose, and nobody is blamed.
   The other provider's copies come first, one that failed isn't tried again for 5 minutes, and it moves at most 4 times in 10
   minutes. It only ever moves between copies of what was picked, never to another channel. */
const marks = require('../src/lib/chanmarks');
const history = require('../src/lib/livehistory');
const lineup = require('../src/lib/lineup');
const ways = require('./pace');

const TRIED_MS = 5 * 60000, MAX_MOVES = 4, MOVES_MS = 10 * 60000, BAD_MS = 3 * 60000;
const STUCK_MS = 5000, FROZEN_MS = 20000, DEAD_MS = 6000, SOFT_GAP_MS = 3 * 60000, GIVE_UP_FROZEN_MS = 40000;
const SLOW_START_MS = 12000, NO_START_MS = 25000;
const WAIT_MS = 90000, ELSEWHERE_MS = 8000, OUTAGE_MS = 15 * 60000, MOVED_MS = 10000;
const PLACEHOLDER = 'This feed is only showing a “coming up” card. The event isn’t on it yet.';
const ENDED = 'This broadcast has ended.';
const WHAT = { frozen: 'froze', stopped: 'stopped sending', refused: 'refused the stream', failed: 'stopped' };
let toldLight = false;       // that mobile data gets the 720p copy: said once each time the app runs

const answers = new Map();   // channel id -> { kind, at }: how its provider last answered for it
const noHls = new Map();     // channel id -> until: sends only the continuous stream
const silent = new Map();    // provider -> when it last didn't answer at all (its other copies would be no different)
const bad = (id, now) => { const a = answers.get(id); return !!a && now - a.at < BAD_MS && a.kind !== 'live'; };

/** The copies of a channel as they stand right now, best first. @param where  { net, light }: the network the phone is on (pace.js) */
function rank(copies, now = Date.now(), where = {}) {
  return copies.map((c, i) => ({ c, i, s: lineup.copyScore({ id: c.id, name: c.name }) + ways.points(c, where, now) - (bad(c.id, now) ? 200 : 0) - (marks.placeholderSince(c.id, 600000) ? 150 : 0) }))
    .sort((a, b) => b.s - a.s || a.i - b.i).map((x) => x.c);
}
/** A game's feeds keep the order they came in (the likeliest broadcast first), but not the ones that just failed. */
function demote(feeds, now = Date.now(), where = {}) {
  const off = (c) => (bad(c.id, now) || marks.placeholderSince(c.id, 600000) ? 1000 : 0) - ways.points(c, where, now);
  return feeds.map((c, i) => ({ c, i, off: off(c) })).sort((a, b) => a.off - b.off || a.i - b.i).map((x) => x.c);
}

/**
 * @param ask         async (channel, signal) => { kind: live | placeholder | refused | missing | not-hls | error | network, status, active, max }
 * @param connections async (channel, signal) => { active, max } | null   the account's count; null or a throw: no answer
 * @param online      async (signal) => true | false | null: has this phone any internet? (null: can't tell)   @param inside  (channel) => it comes from the home network
 * @param way         () => { net, light }: what the phone is on ('mobile', 'wifi', …), and whether 720p is wanted there
 * @param more        () => true when more lines at once were taken up just now, false when there are no more to be had
 * @param change      (state) => void, called with every new state:
 *   { view: 'tune' | 'play' | 'wait' | 'outage' | 'error', channel, ts, run, attempt, since, active, max, both, home, text, moved, lag }
 *   Only 'play' has a player on screen. A new `run` is a new player.
 */
function createEngine({ ask, connections, online = async () => null, inside = () => false, way = () => ({}), more = () => false, change, log = () => {}, label = (c) => c.label || c.name, provider = (c) => `Provider ${c.slot + 1}`, failover = () => true,
  android = true, clock = { now: () => Date.now(), set: (fn, ms) => setTimeout(fn, ms), clear: (t) => clearTimeout(t) } }) {
  const now = () => clock.now();
  let st = { view: 'tune', channel: null, ts: false, run: 0, attempt: 0, moved: null, lag: null };
  let copies = [], fo = fresh(), epoch = 0, timer = null, movedTimer = null, asking = null, surfed = 0, dead = false, asleep = false;
  let waits = new Map(), outage = null, blame = null, autos = [], stall = null, startedAt = 0, frames = 0, lag = null, roam = false;

  function fresh() { return { origin: null, tried: new Map(), moves: [], softAt: 0, sameAt: 0, endedAt: 0, ended: false, missing: 0, slow: false, retries: 0, stay: null }; }
  const set = (next) => { if (!dead) { st = { ...st, ...next }; change(st); } };
  /** Everything still under way (a timer, a question to the provider) belongs to the state it was started in. */
  function settle() { epoch++; clock.clear(timer); if (asking) asking.abort(); asking = null; stall = null; }
  const later = (ms, fn) => { const mine = epoch; clock.clear(timer); timer = clock.set(() => { if (mine === epoch && !dead) fn(); }, ms); };
  const question = async (fn, c) => { const mine = epoch, ctrl = new AbortController(); asking = ctrl; let r = null; const t = clock.set(() => ctrl.abort(), 9000); try { r = await fn(c, ctrl.signal); } catch { /* no answer */ } clock.clear(t); return mine === epoch && !dead ? { r } : null; };

  function play(channel, extra = {}) {
    settle();
    startedAt = now(); frames = 0; lag = null;
    set({ view: 'play', lag: null, channel, ts: android && (noHls.get(channel.id) || 0) > now(), run: st.run + 1, text: '', since: 0, ...extra });
  }
  /** Starts it doesn't ask for: three quickly, then with growing pauses, and none after 6 in 2 minutes. */
  function auto(fn, delay = 0) {
    autos = autos.filter((t) => now() - t < 120000);
    if (autos.length >= 6) return false;
    const recent = autos.filter((t) => now() - t < 30000).length;
    autos.push(now());
    const wait = Math.max(delay, recent >= 3 ? 2000 * 2 ** (recent - 3) : 0);
    if (wait) later(wait, fn); else fn();
    return true;
  }
  const usable = (c) => !bad(c.id, now()) && !marks.placeholderSince(c.id, 3600000) && now() - (silent.get(c.slot) || 0) > 30000;
  /** Copies left to try instead of `mine`, best first. */
  function others(mine, other = false) {
    const t = now();
    return [fo.origin, ...copies].filter((c, i, a) => c && c.id !== mine.id && a.findIndex((x) => x && x.id === c.id) === i
      && t - (fo.tried.get(c.id) || -Infinity) >= TRIED_MS && (!other || c.slot !== mine.slot));
  }
  function move(mine, why, playedS = 0, other = false, to = null) {
    if (!failover()) return false;
    if (!fo.origin) fo.origin = mine;
    fo.tried.set(mine.id, now());
    fo.moves = fo.moves.filter((t) => now() - t < MOVES_MS);
    const list = others(mine, other), ok = list.filter(usable);
    const next = fo.moves.length < MAX_MOVES && (to || ok.find((c) => c.slot !== mine.slot) || (other ? null : ok[0]));
    if (!next) { log('live.failover', { from: label(mine), slot: mine.slot + 1, why, to: null, reason: !list.length ? 'no other copy to try' : !ok.length ? 'the other copies failed lately' : 'moved 4 times in 10 minutes' }); return false; }
    fo.moves.push(now());
    if (why === 'frozen') fo.softAt = now();
    blame = why === 'slow' || why === 'mobile' ? null : { p: mine.slot, kind: why === 'frozen' ? 'silent' : why === 'refused' ? 'refused' : 'fail', at: now() };
    const cross = mine.slot !== next.slot;
    log('live.failover', { from: label(mine), to: label(next), slot: mine.slot + 1, toSlot: next.slot + 1, why, playedS });
    // (said only when a picture was lost: a copy that never started is nobody's business)
    if (why === 'slow' || why === 'mobile') say(mine, why === 'mobile' ? 'You’re on mobile data.' : `Only ${ways.mbit(lag.kbps)} of the ${ways.mbit(lag.need)} Mbit/s this needs came in.`,
      `Now on ${why === 'mobile' ? 'the 720p copy' : ways.needs(next) > lag.need * 0.8 ? (cross ? provider(next) : 'another copy of it') : `a lighter copy${cross ? ` from ${provider(next)}` : ''}`}.`, 'Go back');
    else if (playedS || why === 'frozen') say(mine, `${cross ? provider(mine) : label(mine)} ${WHAT[why] || 'stopped'}.`, `Now on ${cross ? provider(next) : label(next) === label(mine) ? 'another copy of it' : label(next)}.`, `Go back${cross ? ` to ${provider(mine)}` : ''}`);
    play(next, { attempt: st.attempt + 1 });
    return true;
  }
  function say(from, title, text, back) {
    clock.clear(movedTimer);
    set({ moved: { title, text, back, from } });
    movedTimer = clock.set(() => set({ moved: null }), MOVED_MS);
  }
  const fail = (text) => { settle(); log('live.problem', { ch: st.channel && label(st.channel), text }); set({ view: 'error', text }); };

  // ---- what the player reports ----
  /** The first picture. @param ms  how long it took   @param info  { height, fps, kbps } */
  function playing(ms) {
    const c = st.channel;
    fo.ended = false; fo.missing = 0; fo.retries = 0; frames = now();
    answers.set(c.id, { kind: 'live', at: now() }); silent.delete(c.slot);
    marks.played(c.id);
    waits.delete(c.id);
    if (outage) { log('live.outage.end', { ch: label(c), secs: Math.round((now() - outage.since) / 1000), back: true }); outage = null; }
    if (st.attempt <= 1 && !st.ts && ms > 0) history.answered(c.slot, ms);
    // (counted against a provider only once another one plays: not when it was the phone's own connection)
    if (blame && now() - blame.at < BAD_MS && blame.p !== c.slot) history.incident(blame.p, blame.kind);
    blame = null; stall = null;
    if (roam) roamed();
  }
  /** What it really sends, once it has played a few seconds. */
  const seen = (info) => { if (st.channel && info.height >= 100) marks.record(st.channel.id, info, 'watched'); };
  const watched = (ms) => st.channel && history.watched(st.channel.slot, ms);
  /** The picture stood still for `ms` and went on again. */
  function hiccup(ms) { stall = null; if (ms >= 1500 && st.channel && !lag) history.stall(st.channel.id); }
  /** What comes in against what this copy needs, about once a second. @param p  pace.js's measurement (null: not known yet)
   *  → true: more lines were taken up, what was measured before is over */
  function pace(p) {
    if (st.view !== 'play' || !p) return false;
    const mine = st.channel, { net } = way();
    if (p.sure) ways.note(net, mine.slot, p.kbps, now());
    if (!p.arriving) return false;   // (nothing at all is another matter: waiting())
    if (p.ratio >= 0.95) { if (p.ratio >= 1) { lag = null; if (st.lag) set({ lag: null }); } return false; }
    lag = { at: now(), kbps: p.kbps, need: p.need || ways.needs(mine) };
    if (more()) { log('live.lines', { ch: label(mine), slot: mine.slot + 1, kbps: lag.kbps, need: lag.need, net }); return true; }
    if (!p.sure || p.hand > 5 || p.trying) return false;    // (enough loaded, or more lines being tried: wait and see)
    if (fo.stay !== mine.id && ease(mine, frames ? Math.round((now() - frames) / 1000) : 0)) return false;
    if (!st.lag || Math.abs(st.lag.kbps - lag.kbps) > 300) set({ lag: { kbps: lag.kbps, need: lag.need } });
    return false;
  }
  const slowNow = (ms = 15000) => !!lag && now() - lag.at < ms;
  function ease(mine, playedS) {
    const to = failover() && ways.easier(mine, others(mine).filter(usable), { net: way().net, kbps: lag.kbps, need: lag.need }, now());
    return !!to && move(mine, 'slow', playedS, false, to);
  }
  /** On mobile data with a sharper copy than wanted there: the 720p one, if there is one. */
  function smaller(mine) {
    if (!way().light || !failover() || fo.stay === mine.id || !(ways.height(mine) > 720)) return null;
    return others(mine).filter(usable).find((c) => ways.height(c) && ways.height(c) <= 720) || null;
  }
  /** The phone went from Wi-Fi to mobile data: on to the 720p copy. (While the app is asking why the line died: as soon as it plays again.) */
  function roamed() {
    roam = st.view === 'tune';
    const to = st.view === 'play' && smaller(st.channel);
    if (to) move(st.channel, 'mobile', frames ? Math.round((now() - frames) / 1000) : 0, false, to);
  }

  /** Asked every second while there is no picture. @param ms  how long it has been  @param played  there was one
   *  @param loaded  the player says it plays, with picture in hand, and yet it stands still: that's the player, and no connection's doing */
  async function waiting(ms, played, loaded = false) {
    if (st.view !== 'play') return;
    const mine = st.channel;
    if (!played) {
      if (ms >= SLOW_START_MS && !fo.slow && others(mine, true).some(usable)) { fo.slow = true; return failed({ reason: 'Slow to start', slow: true }); }
      if (ms >= NO_START_MS) failed({ reason: 'Nothing arrived' });
      return;
    }
    if (loaded && ms >= STUCK_MS) return failed({ reason: 'Stuck', playedS: Math.max(1, Math.round((now() - ms - frames) / 1000)), stuck: true });
    if (slowNow(4000)) return;   // (it keeps arriving, only slowly: starting again would throw away what is there)
    const playedS = Math.max(1, Math.round((now() - ms - frames) / 1000));
    // stopped, and the provider isn't answering at all (asked twice, by its account call: that takes no connection): not worth 20 s
    if (ms >= DEAD_MS && (!stall || (!stall.busy && now() - stall.at >= 3000))) {
      stall = stall || { fails: 0 }; stall.busy = true;
      const s = stall, a = await question(async (c, signal) => { const up = here(c, signal); return await connections(c, signal).catch(() => null) || { cut: (await up) === false }; }, mine);
      if (!a || stall !== s) return;
      if (a.r && a.r.cut) return cutOff(mine, playedS);
      s.busy = false; s.at = now(); s.fails = a.r && a.r.cut == null ? 0 : s.fails + 1;
      if (s.fails >= 2) return failed({ reason: 'The provider stopped answering', playedS, network: true });
    }
    if (st.view !== 'play') return;
    if (ms >= FROZEN_MS && now() - fo.softAt >= SOFT_GAP_MS && failover() && others(mine).some(usable)) return failed({ reason: 'Frozen', playedS, frozen: true });
    if (ms >= GIVE_UP_FROZEN_MS) failed({ reason: 'Frozen', playedS });
  }

  /**
   * The player gave up.
   * @param reason   for the log   @param error  the player's own words   @param playedS  seconds of picture before (0: none)
   * @param ended    the provider finished the playlist   @param frozen / slow / network / stuck  see waiting()
   */
  async function failed({ reason = '', error = '', playedS = 0, ended = false, frozen = false, slow = false, network = false, stuck = false } = {}) {
    if (st.view !== 'play') return;
    const mine = st.channel, ts = st.ts;
    settle();
    log('live.down', { ch: label(mine), slot: mine.slot + 1, reason, playedS, ts: ts || undefined });
    set({ view: 'tune', busy: true });
    if (ended) {
      const again = now() - fo.endedAt > 60000;
      fo.ended = true;
      if (again) { fo.endedAt = now(); return play(mine, { attempt: st.attempt + 1 }); }   // (some finish one by mistake and carry on)
      return move(mine, 'stopped', playedS) || fail(ENDED);
    }
    const small = playedS && smaller(mine);   // (it died as the phone left Wi-Fi)
    if (small && move(mine, 'mobile', playedS, false, small)) return;
    if (playedS && !stuck && slowNow() && fo.stay !== mine.id && ease(mine, playedS)) return;   // (it fell so far behind that the player gave up)
    // The next piece was off the provider's list before the player asked for it: nothing is wrong there. On from where the list is now.
    if (playedS && (stuck || /BEHIND_LIVE/.test(error)) && auto(() => play(mine, { attempt: st.attempt + 1 }))) return;
    if (slow) {
      const a = await question((c, signal) => here(c, signal), mine);
      if (!a) return;
      if (a.r === false) return cutOff(mine, 0);
      return move(mine, 'failed', 0, true) || play(mine);
    }
    if (frozen && move(mine, 'frozen', playedS)) return;
    if (network) { silent.set(mine.slot, now()); return move(mine, 'stopped', playedS, true) || offline(mine); }
    const a = await question(async (c, signal) => {
      const up = here(c, signal), d = await ask(c, signal).catch(() => null) || { kind: 'network' };
      return d.kind === 'network' ? { ...d, cut: (await up) === false } : d;
    }, mine);
    if (!a) return;
    if (a.r && a.r.cut) return cutOff(mine, playedS);
    const d = a.r || { kind: 'network' }, full = d.max > 0 && d.active >= d.max;
    answers.set(mine.id, { kind: d.kind, at: now() });
    if (d.kind === 'network' && !full) silent.set(mine.slot, now()); else silent.delete(mine.slot);
    log('live.why', { ch: label(mine), slot: mine.slot + 1, kind: d.kind, status: d.status, active: d.active, max: d.max, error: d.error });
    if (d.kind === 'placeholder') { marks.markPlaceholder(mine.id); return move(mine, 'failed', playedS) || fail(fo.ended ? ENDED : PLACEHOLDER); }
    if (d.kind === 'missing' || d.kind === 'not-hls') {
      if (d.kind === 'missing') marks.failed(mine.id, `answered ${d.status}`);
      if (playedS) return move(mine, 'stopped', playedS) || fail('The provider dropped this channel.');
      // (a dead copy, mostly: the next one. Two in a row and it's the provider that has no HLS)
      if (++fo.missing <= 2 && move(mine, 'failed')) return;
      if (android && !ts) { noHls.set(mine.id, now() + 15 * 60000); return play(mine, { attempt: st.attempt + 1 }); }
      return move(mine, 'failed') || fail('The provider doesn’t have this channel any more.');
    }
    // every connection in use explains a dropped line too (the provider answers, only not for the stream)
    if (d.kind === 'refused' || (d.kind === 'network' && full)) {
      const w = waits.get(mine.id) || { n: 0, since: now() };
      waits.set(mine.id, w);
      // Taken while this played, or refused again after a wait: the other provider's copy has a connection of its own. (The first
      // refusal is mostly this app's own last channel, which clears in seconds.)
      if ((playedS || w.n) && move(mine, 'refused', playedS, true)) return;
      if (w.n++ < 3 && now() - w.since < 120000) return connection(mine, d, now(), others(mine, true).some(usable));
      return fail(refusal(mine, d));
    }
    if (d.kind === 'network') return move(mine, playedS ? 'stopped' : 'failed', playedS, true) || offline(mine);
    // The provider sends it, only the player let go of it (a cut line, a hiccup in the stream): once more as it was
    if (d.kind === 'live' && (playedS >= 10 || /\b4\d\d\b/.test(error)) && now() - fo.sameAt > 60000) { fo.sameAt = now(); return auto(() => play(mine, { attempt: st.attempt + 1 })) || fail(trouble()); }
    if (move(mine, playedS ? 'stopped' : 'failed', playedS)) return;
    if (fo.retries < 2) {
      fo.retries++;
      const tsNow = android && !ts && !playedS && fo.retries === 2;   // (the continuous stream of a channel whose HLS won't play)
      return auto(() => { if (tsNow) noHls.set(mine.id, now() + 5 * 60000); play(mine, { attempt: st.attempt + 1 }); }, 1500 * fo.retries) || fail(trouble());
    }
    noHls.delete(mine.id);
    fail(d.kind === 'live' ? 'Your provider lists this channel, but its picture isn’t coming through.' : 'The provider stopped sending this channel.');
  }
  const trouble = () => 'The channel keeps failing to start. The provider may be having trouble.';
  const refusal = (c, d) => `${provider(c)} is refusing the stream${d.max ? ` (${d.active} of ${d.max} connection${d.max === 1 ? '' : 's'} in use)` : ''}. Another device, or StreamSnap on your computer, may be using it.`;

  function connection(mine, d, since, elsewhere) {
    const waited = now() - since;
    if (elsewhere && waited >= ELSEWHERE_MS) { if (move(mine, 'refused', 0, true)) return; elsewhere = false; }
    if (waited > WAIT_MS) { log('live.wait', { ch: label(mine), freed: false, waitedS: Math.round(waited / 1000) }); return fail(refusal(mine, d)); }
    set({ view: 'wait', channel: mine, since, active: d.active, max: d.max, elsewhere });
    later(3000, async () => {
      const a = await question(connections, mine);
      if (!a) return;
      const n = a.r, s = Math.round((now() - since) / 1000);
      // (a provider that doesn't count them: simply another try after a while)
      if (n && n.max > 0 ? n.active < n.max : now() - since >= 12000) { log('live.wait', { ch: label(mine), freed: true, waitedS: s }); return play(mine, { attempt: st.attempt + 1 }); }
      connection(mine, n || d, since, elsewhere);
    });
  }

  /** (what comes from the home network plays without the internet) */
  const here = (c, signal) => (inside(c) ? Promise.resolve(true) : Promise.resolve(online(signal)).catch(() => null));
  /** This phone has no internet. Whoever sent the channel isn't to blame, and the others are as far away: it stays, and goes on by itself. */
  function cutOff(mine, playedS) {
    const near = others(mine).find((c) => inside(c) && usable(c));
    log('live.cutoff', { ch: label(mine), playedS, near: near ? label(near) : undefined });
    if (near && failover()) return play(near, { attempt: st.attempt + 1 });
    offline(mine, false, true);
  }
  /** The internet (`home`: this phone's own), or every provider that has this channel, is down. */
  function offline(mine, busy = false, home = false) {
    const to = home ? mine : fo.origin || mine;
    if (!outage) { outage = { since: now(), n: 0 }; log('live.outage', { ch: label(to), home }); }
    if (now() - outage.since > OUTAGE_MS) { log('live.outage.end', { ch: label(to), back: false }); outage = null; return fail('Couldn’t reach your provider. Check the connection.'); }
    const sides = [to, ...copies].filter((c, i, a) => a.findIndex((x) => x.slot === c.slot) === i);   // one copy of it on each provider
    set({ view: 'outage', channel: to, since: outage.since, both: sides.length > 1, home });
    const check = async () => {
      const a = await question(async (c, signal) => { const up = here(c, signal), list = await Promise.all(sides.map((x) => connections(x, signal).catch(() => null))); return { list, cut: !list.some(Boolean) && (await up) === false }; }, to);
      if (!a) return;
      const i = a.r ? a.r.list.findIndex(Boolean) : -1;
      if (i < 0) return offline(mine, false, a.r ? a.r.cut : home);
      outage.n++;   // (it answers, but the stream may still not come: each try after that waits longer)
      log('live.outage.back', { ch: label(to), slot: sides[i].slot + 1, secs: Math.round((now() - outage.since) / 1000), attempt: outage.n });
      const was = fo; fo = fresh(); fo.origin = was.origin; autos = []; answers.clear(); silent.clear();
      play(sides[i], { attempt: st.attempt + 1 });
    };
    if (busy) check(); else later(Math.min(30000, 3000 * (outage.n + 1)), check);
  }

  const api = {
    get state() { return st; },
    get copies() { return copies; },
    /** A pick by the viewer. @param feeds  the copies of it   @param ordered  a game's feeds: already best first
     *  @param first  this copy, whatever the ranking says   @param stay  the viewer chose it: no other one for being slow */
    start(channel, feeds = [channel], { ordered = false, first = null, stay = !!first } = {}) {
      settle();
      const quick = now() - surfed < 900; surfed = now();
      fo = fresh(); outage = null; autos = []; blame = null; roam = false; clock.clear(movedTimer);
      const where = way(), order = ordered ? demote : rank;
      copies = order(feeds, now(), where);
      const pick = first || copies[0] || channel, usual = where.light && !first ? order(feeds, now())[0] : pick;
      if (first && stay) fo.stay = first.id;
      if (copies.length > 1) log('live.rank', { ch: label(channel), first: pick.slot + 1, copies: copies.length });
      // going through the channels quickly: each one shows at once, and only the one stopped at is opened
      if (!quick) {
        play(pick, { attempt: 1, moved: null });
        if (usual && usual.id !== pick.id && !toldLight && ways.height(pick) <= 720) { toldLight = true; say(usual, 'On mobile data', 'channels start on their 720p copy.', 'Play the sharpest'); }
        return;
      }
      set({ view: 'tune', busy: false, channel: pick, moved: null, attempt: 1 });
      later(350, () => play(pick));
    },
    playing, seen, watched, hiccup, waiting, failed, pace, roamed,
    /** Another copy, by hand: a feed from the list, "Go back to X", "Switch to X". */
    pick(channel) {
      log('live.moved', { from: st.channel && label(st.channel), to: label(channel), toSlot: channel.slot + 1, by: 'viewer' });
      fo.stay = channel.id; fo.tried.delete(channel.id); if (!fo.origin) fo.origin = channel; fo.retries = 0; outage = null; answers.delete(channel.id);
      play(channel, { moved: null, attempt: 1 });
    },
    /** The best copy on the other provider (null: there is none). */
    get elsewhere() { return st.channel ? copies.find((c) => c.slot !== st.channel.slot) || null : null; },
    refresh() { if (!st.channel) return; log('live.refresh', { ch: label(st.channel) }); autos = []; fo.retries = 0; fo.sameAt = 0; outage = null; waits.delete(st.channel.id); answers.delete(st.channel.id); play(fo.ended && fo.origin ? fo.origin : st.channel, { attempt: 1 }); },
    /** The button on the outage card. */
    tryNow() { if (st.view === 'outage') { settle(); offline(st.channel, true, st.home); } else this.refresh(); },
    /** The app went to the background (the player is let go), and came back. */
    sleep() { if (asleep) return; asleep = true; settle(); },
    wake() {
      if (!asleep) return;
      asleep = false;
      if (st.view === 'error') return;
      if (st.view === 'outage') { outage.since = now(); return offline(st.channel, true, st.home); }
      if (st.channel) play(st.channel, { attempt: 1 });
    },
    stop() { settle(); clock.clear(movedTimer); dead = true; history.flush(); },
    /** The same, for the player of one start (st.run). What it still says after the app has gone on to another copy says nothing about that one. */
    of: (run) => Object.fromEntries(['failed', 'playing', 'hiccup', 'seen', 'watched', 'waiting', 'pace'].map((k) => [k, (...a) => (st.run === run ? api[k](...a) : undefined)])),
  };
  return api;
}

module.exports = { createEngine, rank, demote, PLACEHOLDER, ENDED, _reset() { answers.clear(); silent.clear(); noHls.clear(); marks._reset(); ways._store.reset(); toldLight = false; } };
