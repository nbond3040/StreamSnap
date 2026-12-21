'use strict';
/* Settings: sections listed on the left, and a search over every setting. Each section shows its everyday settings first and
   the rest under Advanced, which opens in place. Everything saves as it's changed; keys and passwords save with their own
   button. Searching finds Advanced settings too, by everyday words as well as their names, and they can be changed right in the
   results; Enter (or the path above a result) opens it in its section.
   #/settings/<section>[/<setting id>]: the setting is brought into view and highlighted (Advanced opened for it). */
const SETTINGS_SECTIONS = [
  ['general', 'General'], ['accounts', 'Accounts'], ['movies', 'Movies & Shows'], ['live', 'Live TV'],
  ['playback', 'Playback'], ['downloads', 'Downloads'], ['remote', 'Phone remote'], ['help', 'Help & diagnostics'],
];
const advOpen = (sec, v) => { try { if (v === undefined) return localStorage.getItem('ss.adv.' + sec) === '1'; localStorage.setItem('ss.adv.' + sec, v ? '1' : '0'); } catch { /* optional */ } return false; };

async function settings(sectionId, focusId) {
  const [cfg, info, vsr] = await Promise.all([api('/config'), api('/info'), api('/vsr').catch(() => null)]);
  const sec = SETTINGS_SECTIONS.some(([id]) => id === sectionId) ? sectionId : 'general';
  const p = info.players;

  // ---- saving: every change at once, with a quiet "Saved" by the heading ----
  const savedEl = h('span', { class: 'set-saved', 'aria-live': 'polite' });
  let savedTimer = null;
  const saved = (text, bad) => {
    savedEl.textContent = text; savedEl.classList.toggle('bad', !!bad); savedEl.classList.add('on');
    clearTimeout(savedTimer); savedTimer = setTimeout(() => savedEl.classList.remove('on'), bad ? 6000 : 2200);
  };
  async function save(patch) {
    Object.assign(cfg, patch);
    try { Object.assign(cfg, await api('/config', patch)); saved('✓ Saved'); return true; }
    catch (e) { saved(e.message, true); return false; }
  }

  // ---- controls ----
  const seg = (key, opts, { onSet, value } = {}) => {
    const el = h('div', { class: 'seg2', role: 'group' });
    const cur = () => (value ? value() : String(cfg[key]));
    const draw = () => el.replaceChildren(...opts.map(([v, label]) => h('button', { type: 'button', class: cur() === v ? 'on' : '', 'aria-pressed': String(cur() === v),
      onclick: async () => { if (onSet) await onSet(v); else await save({ [key]: v }); draw(); } }, label)));
    draw();
    return el;
  };
  const toggle = (key, label, { on = (v) => v === true, to = (b) => b } = {}) => {
    const b = h('button', { type: 'button', class: 'switch', 'aria-label': label });
    const draw = () => b.setAttribute('aria-pressed', String(on(cfg[key])));
    b.onclick = async () => { await save({ [key]: to(!on(cfg[key])) }); draw(); };
    draw();
    return b;
  };
  const select = (key, opts, label, onSet) => {
    const s = h('select', { 'aria-label': label }, Object.entries(opts).map(([v, t]) => h('option', { value: v, selected: v === String(cfg[key]) }, t)));
    s.onchange = () => (onSet ? onSet(s.value) : save({ [key]: s.value }));
    return s;
  };
  const text = (key, label, ph = '') => {
    const i = h('input', { type: 'text', value: cfg[key] || '', placeholder: ph, 'aria-label': label, autocomplete: 'off', spellcheck: false });
    i.onchange = () => save({ [key]: i.value.trim() });
    return i;
  };
  // a key or password: saved with its own button (half-typed keys aren't saved on the way)
  const secret = (key, label, ph, has, extra) => {
    const keep = 'Saved. Type a new one to replace it';
    const i = h('input', { type: 'password', placeholder: has ? keep : ph, 'aria-label': label, autocomplete: 'off' });
    const b = h('button', { type: 'button', class: 'btn sm', onclick: async () => {
      if (!i.value.trim()) return i.focus();
      if (await save({ [key]: i.value.trim() })) { i.value = ''; i.placeholder = keep; render(); }
    } }, 'Save');
    i.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); b.click(); } });
    return h('div', { class: 'set-inline' }, i, b, extra);
  };

  // ---- the theme colour: the presets, or any colour (the whole app changes as the slider moves) ----
  const hueOf = (hex) => {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(hex).trim());
    if (!m) return null;
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(m[1].slice(i, i + 2), 16) / 255), max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
    if (!d) return null;
    const hue = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return Math.round((hue * 60 + 360) % 360);
  };
  const hexOf = (hue) => {
    const a = 0.32, f = (n) => { const k = (n + hue / 30) % 12; return Math.round((0.68 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255).toString(16).padStart(2, '0'); };
    return `#${f(0)}${f(8)}${f(4)}`;
  };
  function colorPicker() {
    const box = h('div', {});
    const chip = (id, name, dot) => h('button', { type: 'button', class: 'set-chip' + (appearance.color === id ? ' on' : ''), 'aria-pressed': String(appearance.color === id),
      onclick: () => { applyAppearance({ color: id }); save({ themeColor: id }); draw(); } }, h('span', { class: 'dot', style: `background:${dot}` }), name);
    function custom() {
      const hue = Number(appearance.hue ?? 200);
      const hex = h('input', { type: 'text', value: hexOf(hue), 'aria-label': 'Accent colour as hex', class: 'set-hex', spellcheck: false });
      const slider = h('input', { type: 'range', min: 0, max: 359, value: hue, class: 'hue', 'aria-label': 'Accent hue' });
      slider.oninput = () => { applyAppearance({ hue: Number(slider.value) }); hex.value = hexOf(Number(slider.value)); };
      slider.onchange = () => save({ themeCustomHue: Number(slider.value) });
      hex.onchange = () => { const v = hueOf(hex.value); if (v == null) { hex.value = hexOf(Number(slider.value)); return toast('Use a colour like #3fa7ff (greys have no hue)'); } slider.value = v; applyAppearance({ hue: v }); save({ themeCustomHue: v }); };
      const pick = window.EyeDropper && h('button', { type: 'button', class: 'btn ghost sm', onclick: async () => {
        try { const r = await new window.EyeDropper().open(); hex.value = r.sRGBHex; hex.onchange(); } catch { /* cancelled */ }
      } }, 'Pick from screen');
      const tint = h('button', { type: 'button', class: 'switch', 'aria-label': 'Tint the background too', 'aria-pressed': String(appearance.tint !== false),
        onclick: () => { const v = appearance.tint === false; applyAppearance({ tint: v }); tint.setAttribute('aria-pressed', String(v)); save({ themeCustomTint: v }); } });
      return h('div', { class: 'set-custom' },
        h('label', { class: 'set-name' }, 'Accent colour', slider),
        h('div', { class: 'set-inline' }, h('span', { class: 'set-hint', style: 'margin:0' }, 'Hex'), hex, pick),
        h('div', { class: 'set-row' }, h('div', { class: 'set-lab' }, h('div', { class: 'set-name' }, 'Tint the background too'), h('div', { class: 'set-hint' }, 'Off: neutral dark grey, only the accent coloured.')), tint));
    }
    function draw() {
      const presets = Object.entries(COLORS).map(([id, c]) => chip(id, c.name, `linear-gradient(135deg, hsl(${c.h} ${Math.max(c.sat, 8)}% 28%) 50%, hsl(${c.ah} 100% 68%) 50%)`));
      box.replaceChildren(h('div', { class: 'set-chips' }, ...presets, chip('custom', 'Custom', 'conic-gradient(hsl(0 90% 62%),hsl(60 90% 55%),hsl(120 80% 50%),hsl(180 85% 50%),hsl(240 90% 66%),hsl(300 85% 62%),hsl(360 90% 62%))')),
        ...(appearance.color === 'custom' ? [custom()] : []));   // (a null here was printed as the word "null")
    }
    draw();
    return box;
  }

  // ---- Live TV providers: a card each, with what the provider says about the account; Edit opens the login ----
  function provider(second) {
    const k = second ? 'xtream2' : 'xtream', set = !!cfg[`${k}Url`], name = cfg[`${k}Name`] || `Provider ${second ? 2 : 1}`;
    const dot = h('span', { class: 'set-dot' }), status = h('div', { class: 'set-hint' });
    const form = h('div', { class: 'set-provform', hidden: true });
    const out = h('span', { class: 'set-hint', style: 'margin:0' });
    const url = h('input', { type: 'text', value: cfg[`${k}Url`] || '', placeholder: second ? 'http://example.org:8080' : 'http://example.com:8080', 'aria-label': 'Server URL', spellcheck: false });
    const user = h('input', { type: 'text', value: cfg[`${k}User`] || '', placeholder: 'Username', 'aria-label': 'Username', autocomplete: 'off', spellcheck: false });
    const pass = h('input', { type: 'password', placeholder: cfg[`has${second ? 'Xtream2' : 'Xtream'}Pass`] ? 'Password saved. Type a new one to replace it' : 'Password', 'aria-label': 'Password', autocomplete: 'off' });
    const test = async (u, us, pw, el, d) => {
      el.textContent = 'Checking…';
      try {
        const r = await api('/live/test', { url: u, user: us, pass: pw, second });
        if (d) d.className = 'set-dot ok';
        el.textContent = [`Connected · ${r.status}`, r.maxConnections && `${r.maxConnections} connection${r.maxConnections > 1 ? 's' : ''}`, r.expires && `expires ${new Date(r.expires).toLocaleDateString()}`].filter(Boolean).join(' · ');
        return true;
      } catch (e) { if (d) d.className = 'set-dot bad'; el.textContent = e.message; return false; }
    };
    form.append(url, user, pass, h('div', { class: 'set-inline' },
      h('button', { type: 'button', class: 'btn sm', onclick: async () => {
        if (!url.value.trim()) return url.focus();
        if (await save({ [`${k}Url`]: url.value.trim(), [`${k}User`]: user.value.trim(), [`${k}Pass`]: pass.value })) render();
      } }, 'Save'),
      h('button', { type: 'button', class: 'btn ghost sm', onclick: () => test(url.value.trim(), user.value.trim(), pass.value, out) }, 'Test connection'),
      set && h('button', { type: 'button', class: 'btn ghost sm', onclick: async () => {
        if (!confirm(`Remove ${name}? ${second ? 'Its channels leave the lists.' : 'Live TV turns off unless a second provider is set up.'}`)) return;
        if (await save({ [`${k}Url`]: '', [`${k}User`]: '' })) render();
      } }, 'Remove'), out));
    const edit = h('button', { type: 'button', class: 'btn ghost sm', 'aria-expanded': 'false', onclick: () => { form.hidden = !form.hidden; edit.setAttribute('aria-expanded', String(!form.hidden)); if (!form.hidden) url.focus(); } },
      set ? 'Edit' : second ? 'Add second provider' : 'Set up');
    if (set) test(cfg[`${k}Url`], cfg[`${k}User`], '', status, dot);
    else status.textContent = second ? 'Optional. Channels from both show together, and the other one is kept ready as a backup while you watch.' : 'Not set up: Live TV is off.';
    return h('div', { class: 'set-provwrap' }, h('div', { class: 'set-prov' }, dot, h('div', { class: 'set-lab' }, h('div', { class: 'set-name' }, set ? name : second ? 'Second provider' : 'Live TV provider (Xtream Codes)'), status), edit), form);
  }

  // ---- Help & diagnostics: what the log says about the last day, and the report to send ----
  function diagnostics() {
    const sum = h('div', { class: 'set-hint' }, 'Loading…');
    api('/diagnostics').then((d) => {
      const s = d.last24h;
      sum.replaceChildren(h('div', {}, `Last 24 hours: ${s.stalls.count} stall${s.stalls.count === 1 ? '' : 's'} (${s.stalls.seconds} s)`),
        h('ul', { class: 'diag-findings' }, s.findings.map((f) => h('li', {}, f))), h('small', {}, `Log file: ${d.file}`));
    }).catch(() => { sum.textContent = 'Couldn’t read the log.'; });
    const report = async () => {
      try {
        const r = await fetch('/api/diagnostics/report?days=7');
        if (!r.ok) { if (r.body) r.body.cancel().catch(() => {}); throw new Error('The report couldn’t be made.'); }
        const blob = new Blob([JSON.stringify(await r.json(), null, 1)], { type: 'application/json' });
        const a = h('a', { href: URL.createObjectURL(blob), download: `streamsnap-diagnostics-${new Date().toISOString().slice(0, 10)}.json` });
        document.body.append(a); a.click(); a.remove();
        toast('Report saved. Send that file to have a problem looked at.');
      } catch (e) { toast(e.message); }
    };
    return h('div', { class: 'set-diag' }, h('div', { class: 'set-inline' },
      h('button', { type: 'button', class: 'btn', onclick: report }, 'Save diagnostics report'),
      h('button', { type: 'button', class: 'btn ghost', onclick: async () => { await api('/diagnostics/clear', {}).catch(() => {}); toast('Diagnostics log cleared'); sum.textContent = 'Nothing recorded yet.'; } }, 'Clear log')), sum);
  }

  // ---- every setting: where it lives, what it's called, the everyday words that find it, and its control ----
  const vsrOn = () => (cfg.liveVsr ? (cfg.liveVsrMode === 'ultra' ? 'ultra' : 'streaming') : 'off');
  const fpsNote = () => (cfg.liveFps === 'auto' && cfg.liveFpsCut
    ? h('span', {}, 'On now: this computer dropped frames on a 60 fps channel, so those play at 30. ', h('button', { type: 'button', class: 'btn ghost sm', onclick: async (e) => { if (await save({ liveFpsCut: false })) e.target.parentNode.textContent = 'It will check again the next time a 60 fps channel plays.'; } }, 'Try 60 fps again'))
    : 'Automatic plays 60 fps channels at 30 once this computer is seen dropping frames (an even 30 looks smoother than a stuttering 60).');
  const restartBtn = () => h('button', { type: 'button', class: 'btn ghost sm', onclick: async () => {
    try { await api('/app/restart', {}); toast('Restarting StreamSnap…'); } catch (e) { toast(e.message); }
  } }, 'Restart now');
  // the sports on the home bar: a chip per league, on or off (kept in the leagues' own order)
  function sportsPicker() {
    const el = h('div', { class: 'sp-picker', role: 'group', 'aria-label': 'Sports on the home bar' });
    SportsView.leagues().then(({ leagues }) => {
      const draw = () => el.replaceChildren(...leagues.map((l) => {
        const on = (cfg.sportsTabs || []).includes(l.key);
        return h('button', { type: 'button', class: 'sp-chip' + (on ? ' on' : ''), 'aria-pressed': String(on), title: l.name,
          onclick: async () => {
            const want = new Set(cfg.sportsTabs || []); on ? want.delete(l.key) : want.add(l.key);
            if (await save({ sportsTabs: leagues.map((x) => x.key).filter((k) => want.has(k)) })) { SportsView.renderNav(cfg.sportsTabs); draw(); }
          } }, on ? '✓ ' : '+ ', l.name);
      }));
      draw();
    }, (e) => el.replaceChildren(h('span', { class: 'subtle' }, e.message)));
    return el;
  }
  const nProv = () => ['xtreamUrl', 'xtream2Url'].filter((k) => cfg[k]).length;
  const S = [
    // General
    { id: 'themeMode', sec: 'general', group: 'Appearance', label: 'Mode', keys: 'dark light system theme night',
      render: () => seg('themeMode', [['dark', 'Dark'], ['light', 'Light'], ['system', 'System']], { value: () => appearance.mode, onSet: async (v) => { applyAppearance({ mode: v }); await save({ themeMode: v }); render(); } }) },
    { id: 'themeColor', sec: 'general', group: 'Appearance', label: 'Colour', wide: true, keys: 'color colour theme accent custom picker hue hex palette', render: colorPicker },
    { id: 'uiRaster', sec: 'general', adv: true, short: 'interface drawing', label: 'Interface drawing', keys: 'flicker flash white bars glitch crash gpu rasterization drawing graphics processor amd',
      hint: () => h('span', {}, 'Processor: steadier (pages flashed white and the window crashed on an AMD laptop chip). Applies after a restart. ', restartBtn()),
      when: () => info.desktop && info.desktop.app && info.desktop.linux, render: () => seg('uiRaster', [['cpu', 'Processor'], ['gpu', 'Graphics card']]) },
    { id: 'windowVideoDecode', sec: 'general', adv: true, short: 'video decoding in the window', label: 'Video decoding in the window', keys: 'flicker flash white vaapi va-api decode hardware gpu video',
      hint: () => h('span', {}, 'Processor (the default): the window decodes the video StreamSnap sends it on the processor, a few percent of one core. Decoding it on the graphics chip made the whole window flash white on Linux. StreamSnap\'s own conversions use the graphics card either way. ',
        cfg.windowDrawNote ? h('b', {}, 'Changed by StreamSnap: ' + cfg.windowDrawNote + '. ') : '', 'Applies after a restart. ', restartBtn()),
      when: () => info.desktop && info.desktop.app && info.desktop.linux, render: () => seg('windowVideoDecode', [['auto', 'Processor'], ['gpu', 'Graphics chip']], { value: () => (cfg.windowVideoDecode === 'gpu' ? 'gpu' : 'auto') }) },
    { id: 'windowCompositing', sec: 'general', adv: true, short: 'window compositing', label: 'Window compositing', keys: 'flicker flash white compositing gpu processor',
      hint: () => h('span', {}, 'Graphics chip (the default). StreamSnap moves this to the processor by itself if the window keeps failing to draw frames. Applies after a restart. ', restartBtn()),
      when: () => info.desktop && info.desktop.app && info.desktop.linux, render: () => seg('windowCompositing', [['gpu', 'Graphics chip'], ['cpu', 'Processor']]) },
    { id: 'windowSystem', sec: 'general', adv: true, short: 'window system', label: 'Window system', keys: 'wayland x11 xwayland flicker scaling blurry window',
      hint: () => h('span', {}, 'X11 (the default) is the dependable one. Native Wayland can be sharper with display scaling, but on some laptops with two graphics chips its graphics process fails and everything is drawn on the processor. Applies after a restart. ', restartBtn()),
      when: () => info.desktop && info.desktop.app && info.desktop.wayland, render: () => seg('windowSystem', [['x11', 'X11 (XWayland)'], ['wayland', 'Native Wayland']], { onSet: (v) => save({ windowSystem: v, windowSystemSet: true }) }) },
    { id: 'sportsTabs', sec: 'general', group: 'Home bar', label: 'Sports', wide: true, hint: 'A tab on the home bar for each: games, scores, teams and where to watch on your Live TV.',
      keys: 'sports nba nfl football college basketball cfb cbb ncaa hockey nhl baseball mlb wnba tabs home bar navigation', render: sportsPicker },
    { id: 'pureBlack', sec: 'general', group: 'Appearance', label: 'True black background', hint: 'Dark mode only. Saves power on OLED screens.', keys: 'oled amoled black dark',
      when: () => document.documentElement.dataset.mode === 'dark',
      render: () => { const b = toggle('pureBlack', 'True black background'); b.addEventListener('click', () => applyAppearance({ black: !appearance.black })); return b; } },
    // Accounts
    { id: 'realDebridKey', sec: 'accounts', group: 'Streaming', label: 'Real-Debrid API key', keys: 'rd token api key debrid account login',
      hint: () => (cfg.hasRealDebridKey ? `Saved (ends ${cfg.realDebridKeyHint}). Stored only on this computer.` : 'From real-debrid.com/apitoken. Stored only on this computer.'),
      render: () => secret('realDebridKey', 'Real-Debrid API key', 'Paste your API token', cfg.hasRealDebridKey) },
    { id: 'tmdbKey', sec: 'accounts', group: 'Streaming', label: 'TMDB API key (optional)', keys: 'tmdb movie database collection sequels filmography key',
      hint: 'Adds a collection row (sequels, prequels, spin-offs) to movie pages and full filmographies. A free TMDB account gives you a key.',
      render: () => secret('tmdbKey', 'TMDB API key', 'themoviedb.org/settings/api', cfg.hasTmdbKey,
        cfg.hasTmdbKey && h('button', { type: 'button', class: 'btn ghost sm', onclick: async () => { if (await save({ tmdbKey: '', clearTmdbKey: true })) render(); } }, 'Remove')) },
    { id: 'torrentioUrl', sec: 'accounts', adv: true, short: 'Torrentio config', label: 'Torrentio config URL', keys: 'torrentio manifest addon providers sources',
      hint: 'Torrentio has no API key. Leave blank to use the defaults.', render: () => text('torrentioUrl', 'Torrentio config URL', 'https://torrentio.strem.fun/…/manifest.json') },
    // Movies & Shows
    { id: 'nativeLanguage', sec: 'movies', group: 'Choosing a stream', label: 'My language', hint: 'Only streams with this audio are chosen.', keys: 'audio language dub english native',
      render: () => select('nativeLanguage', info.languages, 'My language', async (v) => { await save({ nativeLanguage: v }); render(); }) },
    { id: 'preferredResolution', sec: 'movies', group: 'Choosing a stream', label: 'Starting quality', hint: 'Used by the Play button. You can change it any time in the player.', keys: 'resolution 4k 2160p 1080p 720p hd uhd quality',
      render: () => seg('preferredResolution', [['2160p', '4K'], ['1080p', '1080p'], ['720p', '720p'], ['480p', '480p']]) },
    { id: 'animeAudio', sec: 'movies', group: 'Choosing a stream', label: 'Anime', hint: 'What Play starts with. You can switch while watching.', keys: 'anime sub dub subbed dubbed japanese',
      render: () => seg('animeAudio', [['sub', 'Subbed'], ['dub', 'Dubbed']], { onSet: async (v) => { await save({ animeAudio: v }); Anime.setPref(''); } }) },
    { id: 'subtitles', sec: 'movies', group: 'While watching', label: 'Captions in my language', hint: 'Fetched for every title; off until you turn them on in the player.', keys: 'subtitles captions cc srt',
      render: () => toggle('subtitles', 'Captions in my language') },
    { id: 'autoplayNext', sec: 'movies', group: 'While watching', label: 'Autoplay next episode', hint: 'Starts after a short countdown you can cancel.', keys: 'binge next episode autoplay countdown',
      render: () => toggle('autoplayNext', 'Autoplay next episode') },
    { id: 'includeMultiAudio', sec: 'movies', adv: true, short: 'multi-audio releases', label: 'Accept multi-audio releases', hint: 'Releases with several audio tracks, one of them in my language.', keys: 'multi dual audio tracks language',
      render: () => toggle('includeMultiAudio', 'Accept multi-audio releases') },
    { id: 'assumeUntaggedNative', sec: 'movies', adv: true, short: 'untagged = English', label: 'Treat untagged releases as English', hint: 'Most releases without a language tag are English.', keys: 'untagged english language tag',
      when: () => cfg.nativeLanguage === 'en', render: () => toggle('assumeUntaggedNative', 'Treat untagged releases as English') },
    { id: 'verifyAudio', sec: 'movies', adv: true, short: 'verify audio', label: 'Verify the audio language', hint: 'Reads each candidate’s audio tracks with ffmpeg, so releases without my language are never picked. Slightly slower.', keys: 'verify check audio language ffprobe',
      render: () => toggle('verifyAudio', 'Verify the audio language') },
    { id: 'allowUncached', sec: 'movies', adv: true, short: 'uncached streams', label: 'Allow streams not cached on Real-Debrid', hint: 'Slow to start: Real-Debrid has to download them first.', keys: 'uncached cache real-debrid download slow',
      render: () => toggle('allowUncached', 'Allow streams not cached on Real-Debrid') },
    { id: 'hdrPolicy', sec: 'movies', adv: true, short: 'HDR / Dolby Vision', label: 'HDR / Dolby Vision', hint: 'Avoid picks an SDR version when there is one.', keys: 'hdr dolby vision dv sdr colour color picture quality',
      render: () => seg('hdrPolicy', [['allow', 'Allow'], ['avoid', 'Avoid'], ['only', 'HDR only']]) },
    // Live TV
    { id: 'providers', sec: 'live', group: 'Providers', label: 'Providers', bare: true, keys: 'xtream iptv provider server url username password login second backup connection test',
      render: () => h('div', { class: 'set-provs' }, provider(false), cfg.xtreamUrl ? provider(true) : null) },
    { id: 'livePlayback', sec: 'live', group: 'Watching', label: 'Playback', keys: 'simple full mode direct backup conversion stutter smooth stalls buffering hls',
      hint: 'Simple plays the provider’s stream as it is, the way the phone app does: smoothest, with no backup copy and no switching. Full keeps the other provider’s copy ready to switch to and converts every channel (needed for RTX Video Super Resolution and for lowering the quality).',
      render: () => seg('livePlayback', [['simple', 'Simple'], ['full', 'Full']], { onSet: async (v) => { await save({ livePlayback: v }); render(); } }) },
    { id: 'liveDelay', sec: 'live', group: 'Watching', label: 'Live delay', hint: 'More rides out hiccups at the provider; less keeps you closer to live.', keys: 'delay buffer behind live latency stutter buffering',
      render: () => seg('liveDelay', [['low', 'Low · 4 s'], ['balanced', 'Balanced · 8 s'], ['stable', 'Extra stable · 20 s']]) },
    { id: 'liveVsr', sec: 'live', group: 'Watching', label: 'RTX Video Super Resolution',
      hint: () => (vsr && !vsr.available && vsr.installed ? h('span', {}, h('b', {}, 'Not working right now: '), vsr.reason || vsr.detail, ' ', h('button', { type: 'button', class: 'btn ghost sm', onclick: async (e) => {
        e.target.disabled = true; e.target.textContent = 'Checking…';
        try { Object.assign(vsr, await api('/vsr/recheck', {})); } catch { /* the reason stays */ }
        render();
      } }, 'Check again')) : 'NVIDIA’s AI model enlarges channels under 1080p on your graphics card. Also the AI button, or U, in the player.'),
      keys: 'vsr rtx nvidia ai upscale upscaling super resolution sharpen picture quality', when: () => !!(vsr && (vsr.available || vsr.installed)),
      render: () => seg('liveVsr', [['off', 'Off'], ['streaming', 'Streaming ultra'], ['ultra', 'Ultra']], { value: vsrOn, onSet: (v) => save(v === 'off' ? { liveVsr: false } : { liveVsr: true, liveVsrMode: v }) }) },
    // Windows: the NVIDIA driver enlarges video in Chromium windows itself (StreamSnap's included): nothing to install, one switch
    { id: 'liveVsrWin', sec: 'live', group: 'Watching', label: 'RTX Video Super Resolution', keys: 'vsr rtx nvidia ai upscale upscaling super resolution sharpen picture quality',
      hint: 'On Windows NVIDIA’s driver does this for StreamSnap’s window: in the NVIDIA app, Graphics > Global settings > RTX Video Enhancement, turn on Super Resolution. It enlarges anything under the window’s size, Live TV and films alike.',
      when: () => !!(info.desktop && info.desktop.windows && info.encoder && info.encoder.nvenc && !(vsr && vsr.available)), render: () => h('span', { class: 'subtle' }, 'In the NVIDIA app') },
    { id: 'liveTextSize', sec: 'live', group: 'Browsing channels', label: 'Text size', keys: 'font text size big large guide readable',
      render: () => seg('liveTextSize', [['standard', 'Standard'], ['large', 'Large'], ['xlarge', 'Extra large']], { onSet: async (v) => { document.documentElement.dataset.livesize = v; await save({ liveTextSize: v }); } }) },
    { id: 'liveLayout', sec: 'live', group: 'Browsing channels', label: 'Category list', keys: 'layout categories sidebar dropdown drill menu',
      render: () => seg('liveLayout', [['dropdowns', 'Top bar'], ['grouped', 'Sidebar'], ['drilldown', 'Drill-down']]) },
    { id: 'liveFps', sec: 'live', adv: true, short: 'frame rate', label: 'Frame rate', hint: fpsNote, keys: 'fps 60fps 30fps frames smooth stutter dropped frame rate picture quality',
      render: () => seg('liveFps', [['auto', 'Automatic'], ['30', 'Always 30'], ['original', 'Original']], { onSet: async (v) => { await save({ liveFps: v, liveFpsCut: false }); } }) },
    { id: 'liveFormat', sec: 'live', adv: true, short: 'stream format', label: 'Stream format', hint: 'Segmented (HLS) streams pick up exactly where a dropped connection left off.', keys: 'hls ts format segmented continuous stream',
      render: () => seg('liveFormat', [['auto', 'Automatic (HLS)'], ['ts', 'Continuous .ts']]) },
    { id: 'liveBackup', sec: 'live', adv: true, short: 'backup stream', label: 'Backup stream', hint: 'With two providers: keeps the other provider’s copy ready for an instant switch at the same moment. Uses twice the data.', keys: 'backup standby failover switch second provider data',
      when: () => nProv() > 1 && cfg.livePlayback === 'full', render: () => toggle('liveBackup', 'Backup stream', { on: (v) => v !== 'off', to: (b) => (b ? 'on' : 'off') }) },
    { id: 'providerNames', sec: 'live', adv: true, short: 'provider names', label: 'Provider names', hint: 'Shown on categories and in the player, to tell the two apart.', keys: 'name label provider rename',
      when: () => nProv() > 1, render: () => h('div', { class: 'set-inline' }, text('xtreamName', 'Provider 1 name', 'Provider 1'), text('xtream2Name', 'Provider 2 name', 'Provider 2')) },
    { id: 'liveTidyNames', sec: 'live', adv: true, short: 'tidy names', label: 'Tidy channel names', hint: 'Remove country prefixes like “US|” (the category already shows the country).', keys: 'channel names prefix tidy clean us',
      render: () => toggle('liveTidyNames', 'Tidy channel names', { on: (v) => v !== false }) },
    // Playback
    { id: 'player', sec: 'playback', group: 'Player', label: 'Player', keys: 'mpv vlc external player built-in',
      hint: `Detected: ${[p.mpv && 'mpv', p.vlc && 'VLC', p.ffmpeg && 'ffmpeg'].filter(Boolean).join(', ') || 'nothing'}.` + (p.ffmpeg ? '' : ' Install ffmpeg so the built-in player can convert formats it can’t play.'),
      render: () => select('player', { browser: 'Built-in (quality switching, captions, next episode)', auto: 'External: mpv, else VLC', mpv: 'External: mpv', vlc: 'External: VLC' }, 'Player') },
    { id: 'videoEncoder', sec: 'playback', adv: true, short: 'video conversion', label: 'Video conversion', hint: encoderNote(info.encoder), keys: 'gpu nvenc nvidia cpu encoder transcode convert graphics card',
      when: () => !!p.ffmpeg, render: () => seg('videoEncoder', [['auto', 'Graphics card when available'], ['cpu', 'Processor only']]) },
    // Downloads
    { id: 'downloadDir', sec: 'downloads', group: 'Where they go', label: 'Downloads & recordings folder', hint: 'Absolute path. Leave blank for ~/Videos/StreamSnap.', keys: 'folder path directory save recordings dvr disk',
      render: () => text('downloadDir', 'Downloads & recordings folder', '~/Videos/StreamSnap') },
    // Phone remote
    { id: 'remote', sec: 'remote', group: '', label: 'Phone remote', bare: true, keys: 'phone remote control qr pair mobile', render: () => remoteCard({ title: false }) },
    { id: 'remotePairing', sec: 'remote', group: 'Pairing', label: 'Require a pairing code', keys: 'pin code pairing security phone remote password lock',
      hint: 'Off: any phone on your home network that opens the remote can control StreamSnap. On: a phone needs the QR code or the 6-digit code shown here, once.',
      render: () => { const b = toggle('remotePairing', 'Require a pairing code', { on: (v) => v === 'code', to: (x) => (x ? 'code' : 'open') }); b.addEventListener('click', () => setTimeout(render, 300)); return b; } },
    // Help
    { id: 'diagReport', sec: 'help', group: 'Diagnostics', label: 'Diagnostics report', bare: true, keys: 'report log diagnostics stalls buffering problem bug crash', render: diagnostics },
    { id: 'diagnostics', sec: 'help', adv: true, short: 'keep a diagnostics log', label: 'Keep a diagnostics log', hint: 'Records stalls, how fast your provider delivers, and what the app was doing at the time. No web addresses, keys or passwords.', keys: 'log diagnostics privacy',
      render: () => toggle('diagnostics', 'Keep a diagnostics log') },
  ];
  const secName = (id) => SETTINGS_SECTIONS.find(([s]) => s === id)[1];
  const live = () => S.filter((it) => !it.when || it.when());
  const hay = (it) => [it.label, typeof it.hint === 'string' ? it.hint : '', it.keys, it.group, secName(it.sec)].join(' ').toLowerCase();
  const STATUS = {
    accounts: () => (cfg.hasRealDebridKey ? 'Real-Debrid connected' : 'Add your Real-Debrid key to start streaming'),
    movies: () => 'What Play picks, and what happens while you watch',
    live: () => { const n = nProv(); return !n ? 'Not set up' : cfg.livePlayback !== 'full' ? `${n} provider${n > 1 ? 's' : ''} · simple playback` : n > 1 ? `2 providers · ${cfg.liveBackup === 'off' ? 'backup off' : 'the other one kept ready as a backup'}` : '1 provider'; },
  };

  function row(it) {
    const hint = typeof it.hint === 'function' ? it.hint() : it.hint;
    if (it.bare) return h('div', { class: 'set-row wide', 'data-id': it.id }, it.render());
    return h('div', { class: 'set-row' + (it.wide ? ' wide' : ''), 'data-id': it.id },
      h('div', { class: 'set-lab' }, h('div', { class: 'set-name' }, it.label), hint && h('div', { class: 'set-hint' }, hint)), it.render());
  }

  // ---- the page ----
  const search = h('input', { type: 'search', placeholder: 'Search settings', 'aria-label': 'Search settings', autocomplete: 'off', spellcheck: false });
  const nav = h('nav', { class: 'set-nav', 'aria-label': 'Settings sections' });
  const main = h('div', { class: 'set-main' });
  const chevron = () => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('width', '16'); s.setAttribute('height', '16'); s.setAttribute('aria-hidden', 'true'); s.innerHTML = '<path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2.2"/>'; return s; };

  function drawNav(counts) {
    nav.replaceChildren(...SETTINGS_SECTIONS.map(([id, name]) => {
      const n = counts && counts[id];
      return h('a', { href: `#/settings/${id}`, class: (id === sec && !counts ? 'on' : '') + (counts && !n ? ' none' : ''), 'aria-current': id === sec && !counts ? 'page' : null }, name, n ? h('b', {}, String(n)) : null);
    }));
  }

  function render() {
    const q = search.value.trim();
    if (q) return renderSearch(q);
    drawNav();
    const items = live().filter((it) => it.sec === sec);
    const groups = [...new Set(items.filter((it) => !it.adv).map((it) => it.group))];
    const out = [h('div', { class: 'set-head' }, h('div', {}, h('h1', {}, secName(sec)), STATUS[sec] && h('p', {}, STATUS[sec]())), savedEl)];
    for (const g of groups) out.push(h('section', { class: 'set-card' }, g && h('h2', {}, g), ...items.filter((it) => !it.adv && it.group === g).map(row)));
    const adv = items.filter((it) => it.adv);
    if (adv.length) {
      const open = advOpen(sec) || adv.some((it) => it.id === focusId);
      const body = h('div', { class: 'set-advbody', hidden: !open }, adv.map(row));
      const btn = h('button', { type: 'button', class: 'set-advbtn', 'aria-expanded': String(open) }, chevron(), 'Advanced',
        h('span', {}, ` · ${adv.length} setting${adv.length > 1 ? 's' : ''}: ${adv.map((it) => it.short || it.label.toLowerCase()).join(', ')}`));
      btn.onclick = () => { const o = body.hidden; body.hidden = !o; btn.setAttribute('aria-expanded', String(o)); advOpen(sec, o); };
      out.push(h('section', { class: 'set-adv' }, btn, body));
    }
    main.replaceChildren(...out);
    if (focusId) {
      const el = main.querySelector(`[data-id="${CSS.escape(focusId)}"]`);
      focusId = null;
      if (el) requestAnimationFrame(() => { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 1800); });
    }
  }

  function renderSearch(q) {
    const words = q.toLowerCase().split(/\s+/).filter(Boolean), ql = q.toLowerCase();
    const hits = live().filter((it) => { const t = hay(it); return words.every((w) => t.includes(w)); })
      .sort((a, b) => Number(b.label.toLowerCase().includes(ql)) - Number(a.label.toLowerCase().includes(ql)));
    const counts = {}; for (const it of hits) counts[it.sec] = (counts[it.sec] || 0) + 1;
    drawNav(counts);
    const open = (it) => { location.hash = `#/settings/${it.sec}/${it.id}`; };
    main.replaceChildren(
      h('div', { class: 'set-head' }, h('h1', { class: 'sm' }, hits.length ? `${hits.length} setting${hits.length > 1 ? 's' : ''} match “${q}”` : `Nothing matches “${q}”`),
        hits.length ? h('span', { class: 'set-hint', style: 'margin:0' }, '↑ ↓ to move · Enter opens it in its section · Esc clears') : savedEl),
      ...hits.map((it) => {
        const card = h('section', { class: 'set-hit', tabindex: 0 },
          h('div', { class: 'set-crumb' }, h('a', { href: `#/settings/${it.sec}/${it.id}` }, `${secName(it.sec)} › ${it.adv ? 'Advanced' : it.group || it.label}`), it.adv && h('span', { class: 'set-badge' }, 'Advanced')),
          row(it));
        card.addEventListener('keydown', (e) => {
          if (e.target !== card) return;
          if (e.key === 'Enter') { e.preventDefault(); open(it); }
          else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); const sib = e.key === 'ArrowDown' ? card.nextElementSibling : card.previousElementSibling; (sib && sib.classList.contains('set-hit') ? sib : search).focus(); }
          else if (e.key === 'Escape') { search.value = ''; search.focus(); render(); }
        });
        return card;
      }),
      ...(hits.length ? [] : [h('p', { class: 'set-hint' }, 'Try a word like fps, 4K, subtitles, upscale or delay.')]));
    const first = hits[0];
    search.onkeydown = (e) => {
      if (e.key === 'Escape') { search.value = ''; render(); }
      else if (e.key === 'Enter' && first) { e.preventDefault(); open(first); }
      else if (e.key === 'ArrowDown') { const c = main.querySelector('.set-hit'); if (c) { e.preventDefault(); c.focus(); } }
    };
  }
  search.addEventListener('input', () => { if (!search.value.trim()) search.onkeydown = null; render(); });

  view.replaceChildren(h('div', { class: 'set-wrap' },
    h('aside', { class: 'set-side' }, h('label', { class: 'set-search' }, (() => { const i = h('span', { class: 'ic' }); setIcon(i, 'search'); return i; })(), search, h('kbd', {}, '/')), nav),
    main));
  render();
}

// "/" jumps to the settings search (while on Settings and not typing somewhere)
document.addEventListener('keydown', (e) => {
  if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey || document.body.dataset.page !== 'settings') return;
  if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName) || document.activeElement.isContentEditable) return;
  const s = document.querySelector('.set-search input');
  if (s) { e.preventDefault(); s.focus(); }
});
