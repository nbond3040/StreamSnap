'use strict';
/* Settings: the sections along the top, and a search over every setting. Each section shows its everyday settings first and
   the rest under Advanced, which opens in place. Everything saves as it's changed; keys and passwords save with their own
   button. Searching finds Advanced settings too, by everyday words as well as their names, and they can be changed right in the
   results; Enter (or the path above a result) opens it in its section.
   #/settings/<section>[/<setting id>]: the setting is brought into view and highlighted (Advanced opened for it). */
const SETTINGS_SECTIONS = [
  ['general', 'General'], ['home', 'Home'], ['accounts', 'Accounts'], ['movies', 'Movies and shows'], ['live', 'Live TV'],
  ['playback', 'Playback'], ['downloads', 'Downloads'], ['remote', 'Phone'], ['help', 'Help'],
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
    try { Object.assign(cfg, await api('/config', patch)); saved('Saved'); return true; }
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
  const toggle = (key, label, { on = (v) => v === true, to = (b) => b, onSet } = {}) => {
    const b = h('button', { type: 'button', class: 'switch', 'aria-label': label });
    const draw = () => b.setAttribute('aria-pressed', String(on(cfg[key])));
    b.onclick = async () => { await save({ [key]: to(!on(cfg[key])) }); draw(); if (onSet) onSet(); };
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
    const box = h('div', { class: 'set-colors' });
    const chip = (id, name, dot) => h('button', { type: 'button', class: 'set-chip' + (appearance.color === id ? ' on' : ''), 'aria-pressed': String(appearance.color === id),
      onclick: () => { applyAppearance({ color: id }); save({ themeColor: id }); draw(); } }, h('span', { class: 'dot', style: `background:${dot}` }), name);
    // a hue: a slider, a hex box, and picking one off the screen
    const hueRow = (label, get, set, done) => {
      const hex = h('input', { type: 'text', value: hexOf(get()), 'aria-label': `${label} as hex`, class: 'set-hex', spellcheck: false });
      const slider = h('input', { type: 'range', min: 0, max: 359, value: get(), class: 'hue', 'aria-label': label });
      const to = (v) => { slider.value = v; hex.value = hexOf(v); set(v); };
      slider.oninput = () => to(Number(slider.value)); slider.onchange = () => done(Number(slider.value));
      hex.onchange = () => { const v = hueOf(hex.value); if (v == null) { hex.value = hexOf(get()); return toast('Use a color like #3fa7ff (grays have no hue)'); } to(v); done(v); };
      const pick = window.EyeDropper && h('button', { type: 'button', class: 'btn ghost', onclick: async () => {
        try { const r = await new window.EyeDropper().open(); hex.value = r.sRGBHex; hex.onchange(); } catch { /* cancelled */ }
      } }, 'Pick from screen');
      return h('div', { class: 'set-hue' }, slider, h('div', { class: 'set-inline' }, hex, pick));
    };
    function custom() {
      const SECOND = [['auto', 'Automatic'], ['opposite', 'Opposite'], ['grey', 'Gray'], ['own', 'My own']];
      const SAY = { auto: 'StreamSnap picks one that goes with your color.', opposite: 'The color straight across the wheel from yours.', grey: 'No second color: neutral gray behind everything.', own: 'Any color you like.' };
      const mode = secondMode(appearance);
      const choose = (v) => {
        // (their own starts from what's on screen, not from some other colour)
        const next = v === 'own' && mode !== 'own' ? { second: v, hue2: mode === 'grey' ? partnerOf(hue360(appearance.hue)) : Number(appearance.vars['--h']) } : { second: v };
        applyAppearance(next); save({ themeSecond: v, ...(next.hue2 == null ? {} : { themeSecondHue: next.hue2 }) }); draw();
        const b = box.querySelector('.set-second button.on'); if (b) b.focus({ preventScroll: true });
      };
      return h('div', { class: 'set-custom' },
        h('div', { class: 'set-pair', 'aria-hidden': 'true' }),
        h('div', { class: 'set-pick' }, h('div', { class: 'set-name' }, 'Main color'), h('div', { class: 'set-hint' }, 'The active tab, buttons and highlights.'),
          hueRow('Main color', () => hue360(appearance.hue, 200), (v) => applyAppearance({ hue: v }), (v) => save({ themeCustomHue: v }))),
        h('div', { class: 'set-pick' }, h('div', { class: 'set-name' }, 'Second color'), h('div', { class: 'set-hint' }, `The background and panels. ${SAY[mode]}`),
          h('div', { class: 'seg2 set-second', role: 'group', 'aria-label': 'Second color' }, SECOND.map(([v, label]) => h('button', { type: 'button', class: v === mode ? 'on' : '', 'aria-pressed': String(v === mode), onclick: () => choose(v) }, label))),
          mode === 'own' && hueRow('Second color', () => hue360(appearance.hue2, 235), (v) => applyAppearance({ hue2: v }), (v) => save({ themeSecondHue: v }))));
    }
    function draw() {
      const presets = Object.entries(COLORS).map(([id, c]) => chip(id, c.name, `linear-gradient(105deg, hsl(${c.ah} ${c.asat}% 40%) 50%, hsl(${c.h} ${c.sat}% 24%) 50%)`));
      box.replaceChildren(h('div', { class: 'set-chips' }, ...presets, chip('custom', 'Custom', 'conic-gradient(hsl(0 90% 62%),hsl(60 90% 55%),hsl(120 80% 50%),hsl(180 85% 50%),hsl(240 90% 66%),hsl(300 85% 62%),hsl(360 90% 62%))')),
        ...(appearance.color === 'custom' ? [custom()] : []));   // (a null here was printed as the word "null")
    }
    draw();
    return box;
  }

  // ---- Live TV providers: side by side on their two colours, with their connections in use right now; Edit opens the login ----
  function login(second) {
    const k = second ? 'xtream2' : 'xtream', set = !!cfg[`${k}Url`], name = cfg[`${k}Name`] || `Provider ${second ? 2 : 1}`;
    const out = h('span', { class: 'set-hint', role: 'status' });
    const url = h('input', { type: 'text', value: cfg[`${k}Url`] || '', placeholder: 'http://example.com:8080', 'aria-label': 'Server URL', spellcheck: false });
    const user = h('input', { type: 'text', value: cfg[`${k}User`] || '', placeholder: 'Username', 'aria-label': 'Username', autocomplete: 'off', spellcheck: false });
    const pass = h('input', { type: 'password', placeholder: cfg[`has${second ? 'Xtream2' : 'Xtream'}Pass`] ? 'Password saved. Type a new one to replace it' : 'Password', 'aria-label': 'Password', autocomplete: 'off' });
    const test = async () => {
      out.textContent = 'Checking…';
      try {
        const r = await api('/live/test', { url: url.value.trim(), user: user.value.trim(), pass: pass.value, second });
        out.textContent = [`It works: ${r.status.toLowerCase()}`, r.maxConnections && `${r.maxConnections} connection${r.maxConnections > 1 ? 's' : ''}`, r.expires && `expires ${new Date(r.expires).toLocaleDateString([], { month: 'long', day: 'numeric', year: 'numeric' })}`].filter(Boolean).join(', ') + '.';
      } catch (e) { out.textContent = e.message; }
    };
    return h('form', { class: 'set-login', onsubmit: async (e) => {
      e.preventDefault();
      if (!url.value.trim()) return url.focus();
      if (await save({ [`${k}Url`]: url.value.trim(), [`${k}User`]: user.value.trim(), [`${k}Pass`]: pass.value })) render();
    } }, h('div', { class: 'set-name' }, set ? `${name}’s login` : second ? 'Your second provider' : 'Your Live TV provider (Xtream Codes)'),
    h('div', { class: 'set-fields' }, url, user, pass), h('div', { class: 'set-inline' },
      h('button', { type: 'submit', class: 'btn' }, 'Save'),
      h('button', { type: 'button', class: 'btn ghost', onclick: test }, 'Test connection'),
      set && h('button', { type: 'button', class: 'btn ghost', onclick: async () => {
        if (!confirm(`Remove ${name}? ${second ? 'Its channels leave the lists.' : 'Live TV turns off unless a second provider is set up.'}`)) return;
        if (await save({ [`${k}Url`]: '', [`${k}User`]: '' })) render();
      } }, 'Remove'), out));
  }
  let connTimer = null;
  function connections() {
    const have = [false, true].filter((second) => cfg[second ? 'xtream2Url' : 'xtreamUrl']);
    const forms = h('div', { class: 'set-logins' }), box = h('div', { class: 'set-provs' });
    if (!have.length) { box.append(h('section', { class: 'set-card' }, login(false))); return box; }
    const open = (second, btn) => {
      const now = forms.firstChild && forms.dataset.of === String(second);
      box.querySelectorAll('[aria-expanded]').forEach((b) => b.setAttribute('aria-expanded', 'false'));
      if (now) { forms.replaceChildren(); return; }
      const f = login(second); forms.dataset.of = String(second); forms.replaceChildren(f); btn.setAttribute('aria-expanded', 'true'); f.querySelector('input').focus();
    };
    const cells = have.map((second) => {
      const big = h('b', { class: 'big' }, '·/·'), what = h('span', { class: 'what' }, 'Checking…'), when = h('span', { class: 'when' }, ' ');
      const edit = h('button', { type: 'button', class: 'btn field', 'aria-expanded': 'false', onclick: () => open(second, edit) }, 'Edit login');
      return { idx: second ? 1 : 0, big, what, when, el: h('div', { class: 'conn' }, h('div', { class: 'conn-top' }, h('strong', {}, cfg[`${second ? 'xtream2' : 'xtream'}Name`] || `Provider ${second ? 2 : 1}`), edit), h('div', { class: 'conn-mid' }, big, what), when) };
    });
    const art = h('div', { class: 'conn-art', 'aria-hidden': 'true' });
    if (cells.length > 1) art.innerHTML = '<i></i><svg viewBox="0 0 100 100" preserveAspectRatio="none"><path d="M56 0L47 100" stroke="#fff" stroke-width="4" vector-effect="non-scaling-stroke"/></svg>';
    const add = have.length < 2 && h('button', { type: 'button', class: 'btn field', 'aria-expanded': 'false', onclick: () => open(!have[0], add) }, 'Add a second provider');
    if (add) cells.push({ idx: -1, el: h('div', { class: 'conn conn-add' }, h('span', { class: 'what' }, h('strong', {}, 'With a second provider'), 'the better copy of each channel plays, and the other takes over when one stops.'), add) });
    const paint = async () => {
      let list; try { list = await api('/live/connections'); } catch (e) { for (const c of cells) if (c.idx >= 0) c.what.textContent = e.message; return; }
      const both = list.length > 1;
      for (const c of cells) {
        const p = list.find((x) => x.idx === c.idx); if (!p) continue;
        if (p.error) { c.big.textContent = '–'; c.what.replaceChildren(h('strong', {}, 'Not answering'), p.error); c.when.textContent = ' '; continue; }
        const other = Math.max(0, p.used - p.ours);
        c.big.textContent = `${p.used}/${p.max || '?'}`;
        c.what.replaceChildren(...(p.ours ? [h('strong', {}, 'In use by this computer'), p.playing ? `${p.playing}, playing now` : p.recording ? 'Recording' : 'Kept ready'] : other ? [h('strong', {}, 'In use somewhere else'), 'Another device or app is watching'] : [h('strong', {}, 'Free'), both ? 'Plays any channel it has the better copy of' : 'Ready when you are']));
        const day = p.expires && new Date(p.expires), soon = p.expires && p.expires - Date.now() < 7 * 86400000;
        c.when.textContent = !/^active$/i.test(p.status) ? `The provider says this account is ${p.status.toLowerCase()}` : day ? `${soon ? 'Expires soon: ' : 'Expires '}${day.toLocaleDateString([], { month: 'long', day: 'numeric', year: 'numeric' })}` : 'No end date';
      }
    };
    box.append(h('section', { class: 'conns' + (have.length > 1 ? ' two' : ''), 'aria-label': 'Connections right now' }, art, ...cells.map((c) => c.el)), forms);
    paint(); clearInterval(connTimer);
    connTimer = setInterval(() => { if (!box.isConnected) return clearInterval(connTimer); if (!document.hidden && !document.body.classList.contains('playing')) paint(); }, 20000);
    return box;
  }
  /** What the choices below come to: do channels play as they're sent, or does this computer convert some first? */
  function playSummary() {
    const why = cfg.liveFps === '30' ? 'Because Frame rate is set to 30.' : cfg.liveFps === 'auto' && cfg.liveFpsCut ? 'This computer was dropping frames at 60.' : '';
    const ai = cfg.liveVsr && !!(vsr && vsr.available), two = nProv() > 1;
    return h('div', { class: 'set-sum' + (why ? ' conv' : ''), role: 'status' }, h('strong', {}, why ? '60 fps channels are converted to 30' : 'The picture plays exactly as it’s sent'),
      h('span', {}, why || (ai ? 'Only channels under 1080p go through the AI.' : two && cfg.liveBackup !== 'off' ? 'The better provider plays, with the other one ready behind it.' : two ? 'The better provider plays, and the other one takes over if it fails.' : 'Only a format this window can’t show is converted.')));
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
    : 'Automatic plays them as they’re sent, and goes to an even 30 only if this computer is seen dropping frames. Choose 30 if sports look choppy here.');
  const restartBtn = () => h('button', { type: 'button', class: 'btn ghost sm', onclick: async () => {
    try { await api('/app/restart', {}); toast('Restarting StreamSnap…'); } catch (e) { toast(e.message); }
  } }, 'Restart now');
  // the sports in the menu: a chip per league, on or off (kept in the leagues' own order)
  function sportsPicker() {
    const el = h('div', { class: 'sp-picker', role: 'group', 'aria-label': 'Sports in the menu' });
    SportsView.leagues().then(({ leagues }) => {
      const draw = () => el.replaceChildren(...leagues.map((l) => {
        const on = (cfg.sportsTabs || []).includes(l.key);
        return h('button', { type: 'button', class: 'sp-chip' + (on ? ' on' : ''), 'aria-pressed': String(on), title: l.name,
          onclick: async () => {
            const want = new Set(cfg.sportsTabs || []); on ? want.delete(l.key) : want.add(l.key);
            if (await save({ sportsTabs: leagues.map((x) => x.key).filter((k) => want.has(k)) })) { SportsView.renderNav(cfg.sportsTabs); draw(); }
          } }, l.name);
      }));
      draw();
    }, (e) => el.replaceChildren(h('span', { class: 'subtle' }, e.message)));
    return el;
  }
  // ---- how the logins are kept (src/lib/secrets.js) ----
  const vault = () => cfg.vault || { status: 'file', locked: [] };
  const kept = () => ({ sealed: `Encrypted with ${vault().store}.`, opening: 'Waiting to be unlocked.', locked: 'Locked right now.' }[vault().status] || 'Kept on this computer only.');
  const vaultHint = () => {
    const v = vault(), here = info.desktop && info.desktop.app;
    if (v.status === 'sealed') return `Keys, usernames and passwords are encrypted, and ${v.store} holds the key. The settings file, or a copy of it, shows none of them.`;
    if (v.status === 'opening') return `Waiting for ${v.store}: it may be asking for its own password in another window.`;
    if (v.status === 'locked') return `They’re saved, but couldn’t be unlocked: ${v.reason}. Try again once it’s open. A login you type in now is used, and encrypted later.`;
    return here ? `Not encrypted: ${v.reason || 'this computer has no password storage running'}. They’re in a file only your account can read. With KWallet or GNOME Keyring running, StreamSnap encrypts them by itself at its next start.` : 'In a file only your account can read. The desktop app encrypts them with the system’s password storage.';
  };
  const nProv = () => ['xtreamUrl', 'xtream2Url'].filter((k) => cfg[k]).length;
  const S = [
    // General
    { id: 'themeMode', sec: 'general', group: 'Appearance', label: 'Mode', keys: 'dark light system theme night',
      render: () => seg('themeMode', [['dark', 'Dark'], ['light', 'Light'], ['system', 'System']], { value: () => appearance.mode, onSet: async (v) => { applyAppearance({ mode: v }); await save({ themeMode: v }); render(); } }) },
    { id: 'themeColor', sec: 'general', group: 'Appearance', label: 'Color', wide: true, keys: 'color colour theme accent custom picker hue hex palette', render: colorPicker },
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
    { id: 'sportsTabs', sec: 'general', group: 'Menu', label: 'Sports', wide: true, hint: 'Each gets a place in the menu: games, scores, teams and where to watch on your Live TV. Tonight’s game can be on Home too (Settings > Home).',
      keys: 'sports nba nfl football college basketball cfb cbb ncaa hockey nhl baseball mlb wnba tabs home bar navigation', render: sportsPicker },
    { id: 'railOrder', sec: 'general', group: 'Menu', label: 'Order', hint: 'Drag the icons in the menu on the left into any order. With the keyboard: Alt and the up or down arrow.', keys: 'menu order sidebar rail icons rearrange reorder drag navigation tabs',
      render: () => {
        const b = h('button', { type: 'button', class: 'btn ghost sm', onclick: () => Rail.reset() }, 'Reset order'), draw = () => { b.disabled = !Rail.changed(); };
        draw(); document.addEventListener('railorder', function again() { if (b.isConnected) draw(); else document.removeEventListener('railorder', again); });
        return b;
      } },
    { id: 'pureBlack', sec: 'general', group: 'Appearance', label: 'True black background', hint: 'Dark mode only. Saves power on OLED screens.', keys: 'oled amoled black dark',
      when: () => document.documentElement.dataset.mode === 'dark',
      render: () => { const b = toggle('pureBlack', 'True black background'); b.addEventListener('click', () => applyAppearance({ black: !appearance.black })); return b; } },
    { id: 'updates', sec: 'general', group: 'Updates', label: 'Updates', bare: true, keys: 'update version new upgrade install latest about what changed release', render: () => Updates.panel() },
    { id: 'updateCheck', sec: 'general', group: 'Updates', label: 'Look for updates by itself', hint: 'A few times a day, on GitHub. Nothing is installed until you say so.', keys: 'automatic update check notify', render: () => toggle('updateCheck', 'Look for updates by itself', { on: (v) => v !== false }) },
    // Home
    { id: 'homeSections', sec: 'home', group: 'Home', loose: true, bare: true, label: 'What’s on Home', keys: 'home sections layout customize customise order rows carousel banner popular continue watching genre anime tonight game channels drag preview',
      render: () => HomeEdit.render(cfg, save) },
    // Accounts
    { id: 'realDebridKey', sec: 'accounts', group: 'Streaming', label: 'Real-Debrid API key', keys: 'rd token api key debrid account login',
      hint: () => (cfg.hasRealDebridKey ? `Saved${cfg.realDebridKeyHint ? ` (ends ${cfg.realDebridKeyHint})` : ''}. ${kept()}` : 'From real-debrid.com/apitoken.'),
      render: () => secret('realDebridKey', 'Real-Debrid API key', 'Paste your API token', cfg.hasRealDebridKey) },
    { id: 'tmdbKey', sec: 'accounts', group: 'Streaming', label: 'TMDB API key (optional)', keys: 'tmdb movie database collection sequels filmography key',
      hint: 'Adds a collection row (sequels, prequels, spin-offs) to movie pages and full filmographies. A free TMDB account gives you a key.',
      render: () => secret('tmdbKey', 'TMDB API key', 'themoviedb.org/settings/api', cfg.hasTmdbKey,
        cfg.hasTmdbKey && h('button', { type: 'button', class: 'btn ghost sm', onclick: async () => { if (await save({ tmdbKey: '', clearTmdbKey: true })) render(); } }, 'Remove')) },
    { id: 'vault', sec: 'accounts', group: 'Your logins', label: { sealed: 'Your logins are encrypted', opening: 'Your logins are waiting to be unlocked', locked: 'Your logins are locked' }[vault().status] || 'How your logins are kept', hint: vaultHint, keys: 'password security encryption encrypted keyring kwallet gnome keyring wallet safe secret login lock',
      render: () => (vault().status === 'locked' && info.desktop && info.desktop.app ? h('button', { type: 'button', class: 'btn ghost sm', onclick: async () => { try { await api('/app/restart', {}); toast('Restarting StreamSnap…'); } catch (e) { toast(e.message); } } }, 'Try again') : null) },
    { id: 'torrentioUrl', sec: 'accounts', adv: true, short: 'Torrentio config', label: 'Torrentio config URL', keys: 'torrentio manifest addon providers sources',
      hint: 'Torrentio has no API key. Leave blank to use the defaults.', render: () => text('torrentioUrl', 'Torrentio config URL', 'https://torrentio.strem.fun/…/manifest.json') },
    // Movies & Shows
    { id: 'nativeLanguage', sec: 'movies', group: 'Choosing a stream', label: 'My language', hint: 'Only streams with this audio are chosen.', keys: 'audio language dub english native',
      render: () => select('nativeLanguage', info.languages, 'My language', async (v) => { await save({ nativeLanguage: v }); render(); }) },
    { id: 'preferredResolution', sec: 'movies', group: 'Choosing a stream', label: 'Starting quality', hint: 'Used by the Play button. You can change it any time in the player.', keys: 'resolution 4k 2160p 1080p 720p hd uhd quality',
      render: () => seg('preferredResolution', [['2160p', '4K'], ['1080p', '1080p'], ['720p', '720p'], ['480p', '480p']]) },
    { id: 'animeAudio', sec: 'movies', group: 'Choosing a stream', label: 'Anime', hint: 'What Play starts with. You can switch while watching.', keys: 'anime sub dub subbed dubbed japanese',
      render: () => seg('animeAudio', [['sub', 'Subbed'], ['dub', 'Dubbed']], { onSet: async (v) => { await save({ animeAudio: v }); Anime.setPref(''); } }) },
    { id: 'subtitles', sec: 'movies', group: 'While watching', label: 'Captions in my language', hint: 'Also look for captions online when the file has none. Turn them on or off in the player; it remembers.', keys: 'subtitles captions cc srt',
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
    { id: 'providers', sec: 'live', group: 'Providers', label: 'Providers', bare: true, loose: true, keys: 'xtream iptv provider server url username password login second backup connection test', render: connections },
    { id: 'liveFps', sec: 'live', group: 'Watching', label: 'Frame rate', hint: fpsNote, keys: 'fps 60fps 30fps frames smooth stutter dropped frame rate picture quality original automatic',
      render: () => seg('liveFps', [['auto', 'Automatic'], ['original', 'As sent'], ['30', '30']], { onSet: async (v) => { await save({ liveFps: v, liveFpsCut: false }); render(); } }) },
    { id: 'liveDelay', sec: 'live', group: 'Watching', label: 'Distance from live', hint: 'How much is kept ready: you watch about 30, 45 or 55 seconds behind live, and trouble shorter than that passes unseen. A score on your phone can be ahead of the picture.', keys: 'delay buffer behind live latency stutter buffering wifi spoiler',
      render: () => seg('liveDelay', [['low', 'Close'], ['balanced', 'Balanced'], ['stable', 'Extra stable']]) },
    { id: 'liveRewind', sec: 'live', group: 'Watching', label: 'Rewind', keys: 'rewind pause dvr timeshift start over catch up disk space replay back',
      hint: 'Pause the channel you’re watching, go back, or start a game over from when you tuned in. Kept on this computer’s disk while you watch, about 4 GB an hour, and deleted afterwards.',
      render: () => seg('liveRewind', [['off', 'Off'], ['30m', '30 min'], ['1h', '1 hour'], ['2h', '2 hours'], ['4h', '4 hours']]) },
    { id: 'liveVsr', sec: 'live', group: 'Watching', label: 'AI upscaling',
      hint: () => (vsr && !vsr.available && vsr.installed ? h('span', {}, h('b', {}, 'Not working right now: '), vsr.reason || vsr.detail, ' ', h('button', { type: 'button', class: 'btn ghost sm', onclick: async (e) => {
        e.target.disabled = true; e.target.textContent = 'Checking…';
        try { Object.assign(vsr, await api('/vsr/recheck', {})); } catch { /* the reason stays */ }
        render();
      } }, 'Check again')) : 'Sharpens channels under 1080p on your graphics card (RTX Video Super Resolution). 1080p channels are left alone. Also the AI button, or U, in the player.'),
      keys: 'vsr rtx nvidia ai upscale upscaling super resolution sharpen picture quality', when: () => !!(vsr && (vsr.available || vsr.installed)),
      render: () => seg('liveVsr', [['off', 'Off'], ['streaming', 'Streaming ultra'], ['ultra', 'Ultra']], { value: vsrOn, onSet: async (v) => { await save(v === 'off' ? { liveVsr: false } : { liveVsr: true, liveVsrMode: v }); render(); } }) },
    // Windows: the NVIDIA driver enlarges video in Chromium windows itself (StreamSnap's included): nothing to install, one switch
    { id: 'liveVsrWin', sec: 'live', group: 'Watching', label: 'RTX Video Super Resolution', keys: 'vsr rtx nvidia ai upscale upscaling super resolution sharpen picture quality',
      hint: 'On Windows NVIDIA’s driver does this for StreamSnap’s window: in the NVIDIA app, Graphics > Global settings > RTX Video Enhancement, turn on Super Resolution. It enlarges anything under the window’s size, Live TV and films alike.',
      when: () => !!(info.desktop && info.desktop.windows && info.encoder && info.encoder.nvenc && !(vsr && vsr.available)), render: () => h('span', { class: 'subtle' }, 'In the NVIDIA app') },
    { id: 'liveTextSize', sec: 'live', group: 'The guide', label: 'Text size', keys: 'font text size big large guide readable',
      render: () => seg('liveTextSize', [['standard', 'Standard'], ['large', 'Large'], ['xlarge', 'Extra large']], { onSet: async (v) => { document.documentElement.dataset.livesize = v; await save({ liveTextSize: v }); } }) },
    { id: 'liveFormat', sec: 'live', adv: true, short: 'stream format', label: 'Stream format', hint: 'Segmented (HLS) streams pick up exactly where a dropped connection left off.', keys: 'hls ts format segmented continuous stream',
      render: () => seg('liveFormat', [['auto', 'Automatic (HLS)'], ['ts', 'Continuous .ts']], { onSet: async (v) => { await save({ liveFormat: v }); render(); } }) },
    { id: 'liveBackup', sec: 'live', adv: true, short: 'backup stream', label: 'Backup stream', hint: 'Keeps the other provider’s copy running behind the one you watch, for a switch you hardly see. Uses twice the data. Off, the other copy is only opened once this one fails, which takes a few seconds.', keys: 'backup standby failover switch second provider data',
      when: () => nProv() > 1, render: () => toggle('liveBackup', 'Backup stream', { onSet: () => render(), on: (v) => v !== 'off', to: (b) => (b ? 'on' : 'off') }) },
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
    // Phone
    { id: 'sync', sec: 'remote', group: 'Sync with the phone app', label: 'Sync with the phone app', bare: true, keys: 'sync phone android library favorites progress history watched pair code', render: syncCard },
    { id: 'remote', sec: 'remote', group: 'Phone remote', label: 'Phone remote', bare: true, keys: 'phone remote control qr pair mobile', render: () => remoteCard({ title: false }) },
    { id: 'remotePairing', sec: 'remote', group: 'Phone remote', label: 'Require a pairing code', keys: 'pin code pairing security phone remote password lock',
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
    accounts: () => (vault().locked.includes('realDebridKey') ? 'Your logins are locked right now' : cfg.hasRealDebridKey ? 'Real-Debrid connected' : 'Add your Real-Debrid key to start streaming'),
    movies: () => 'What Play picks, and what happens while you watch',
    live: () => '',
  };

  function row(it) {
    const hint = typeof it.hint === 'function' ? it.hint() : it.hint;
    if (it.bare) return h('div', { class: 'set-row wide', 'data-id': it.id }, it.render());
    return h('div', { class: 'set-row' + (it.wide ? ' wide' : ''), 'data-id': it.id },
      h('div', { class: 'set-lab' }, h('div', { class: 'set-name' }, it.label), hint && h('div', { class: 'set-hint' }, hint)), it.render());
  }

  // ---- the page ----
  const search = h('input', { type: 'search', placeholder: 'Search settings', 'aria-label': 'Search settings', autocomplete: 'off', spellcheck: false });
  const nav = h('nav', { class: 'tabs bare set-nav', 'aria-label': 'Settings sections' });
  const main = h('div', { class: 'set-main' });
  const chevron = () => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('viewBox', '0 0 24 24'); s.setAttribute('width', '16'); s.setAttribute('height', '16'); s.setAttribute('aria-hidden', 'true'); s.innerHTML = '<path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" stroke-width="2.2"/>'; return s; };

  function drawNav(counts) {
    nav.replaceChildren(...SETTINGS_SECTIONS.map(([id, name]) => {
      const n = counts && counts[id];
      return h('a', { href: `#/settings/${id}`, class: 'tab' + (id === sec && !counts ? ' on' : '') + (counts && !n ? ' none' : ''), 'aria-current': id === sec && !counts ? 'page' : null }, name, n ? h('b', {}, String(n)) : null);
    }));
    const on = nav.querySelector('.on'); if (on) requestAnimationFrame(() => { nav.scrollLeft = on.offsetLeft - nav.offsetLeft - (nav.clientWidth - on.offsetWidth) / 2; });   // (a narrow window: the section you're in stays in view)
  }

  function render() {
    const q = search.value.trim();
    if (q) return renderSearch(q);
    drawNav();
    const items = live().filter((it) => it.sec === sec);
    const groups = [...new Set(items.filter((it) => !it.adv).map((it) => it.group))];
    const about = STATUS[sec] && STATUS[sec](), out = about ? [h('p', { class: 'set-about' }, about)] : [];
    for (const g of groups) {
      const its = items.filter((it) => !it.adv && it.group === g);
      if (its.every((it) => it.loose)) { out.push(...its.map(row)); continue; }   // (its own panels, not rows on a card)
      out.push(h('section', { class: 'set-card', 'aria-label': g || secName(sec) }, sec === 'live' && g === 'Watching' ? playSummary() : g && its.length > 1 && h('h2', {}, g), ...its.map(row)));
    }
    const adv = items.filter((it) => it.adv);
    if (adv.length) {
      const open = advOpen(sec) || adv.some((it) => it.id === focusId);
      const body = h('div', { class: 'set-advbody', hidden: !open }, adv.map(row));
      const btn = h('button', { type: 'button', class: 'set-advbtn', 'aria-expanded': String(open) }, chevron(), 'Advanced',
        h('span', {}, `${adv.map((it) => it.short || it.label.toLowerCase()).join(', ')}`));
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
      h('div', { class: 'set-head' }, h('h2', {}, hits.length ? `${hits.length} setting${hits.length > 1 ? 's' : ''} match “${q}”` : `Nothing matches “${q}”`),
        hits.length ? h('span', { class: 'set-hint' }, 'Up and down to move, Enter opens it in its section, Esc clears') : null),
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

  setPage(sec === 'live' ? 'Live TV settings' : sec === 'general' || sec === 'home' ? 'Settings' : secName(sec), nav);
  view.replaceChildren(h('div', { class: 'set-wrap' },
    h('div', { class: 'set-top' }, h('label', { class: 'set-search' }, (() => { const i = h('span', { class: 'ic' }); setIcon(i, 'search'); return i; })(), search, h('kbd', {}, '/')), savedEl),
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
