'use strict';
/* Settings > Home: a small picture of Home as it really looks (the same sections, drawn by home.js, in the viewer's own colours), and
   beside it the sections that aren't on it. Drag one onto the picture, drag them there into order, drag one back out to take it away;
   every section also has buttons for the same, for the keyboard and the controller, and a click on one that isn't there adds it at the end.
   Everything is saved as it's done. Uses h()/setIcon()/toast() from app.js at call time. */
const HomeEdit = (() => {
  const W = 1240;                    // how wide Home is drawn before it's made small
  const AWAY = 'off';                // where a held section is when it's over the list of the others
  // each kind of section as a little drawing
  const box = (x, y, w, hh, c, r = 2) => `<rect x="${x}" y="${y}" width="${w}" height="${hh}" rx="${r}" class="${c}"/>`;
  const SKETCH = {
    banner: box(2, 4, 60, 32, 'a', 4) + box(7, 20, 24, 4, 'w') + box(7, 27, 14, 4, 'w'),
    covers: [2, 14.4, 26.8, 39.2, 51.6].map((x, i) => box(x, 9, 10.4, 22, i % 2 ? 'b' : 'a')).join(''),
    wide: [2, 23, 44].map((x, i) => box(x, 11, 18, 18, i % 2 ? 'b' : 'a', 3)).join(''),
    cards: [[2, 7], [33.5, 7], [2, 21.500], [33.5, 21.500]].map(([x, y], i) => box(x, y, 28.5, 11.500, i % 3 ? 'b' : 'a', 3)).join(''),
    game: '<path class="a" d="M6 4h30l-8 32H6a4 4 0 01-4-4V8a4 4 0 014-4z"/><path class="b" d="M38 4h20a4 4 0 014 4v24a4 4 0 01-4 4H30z"/>' + box(9, 15, 9, 11, 'w') + box(47, 15, 9, 11, 'w'),
  };
  const sketch = (look) => { const s = h('span', { class: 'hed-sketch', 'aria-hidden': 'true' }); s.innerHTML = `<svg viewBox="0 0 64 40">${SKETCH[look]}</svg>`; return s; };
  const icon = (name) => { const s = h('span', { style: 'display:contents' }); setIcon(s, name); return s; };

  function render(cfg, save) {
    let list = HomePlan.clean(cfg.homeSections), before = null, genres = 'movies';   // before: the list a reset replaced, until the next change
    const ctx = Home.context({ still: true, limit: 9, width: () => W - 72 });
    const items = new Map();         // id -> its place in the picture, kept: a section that's moved isn't fetched again
    const say = h('div', { class: 'sr-only', role: 'status' });
    const ol = h('ol', { class: 'hed-list', 'aria-label': 'Home, top to bottom' });
    const empty = h('p', { class: 'hed-empty' }, 'Home is empty. Drag a section here, or click one to add it.');
    const reset = h('button', { type: 'button', class: 'btn ghost sm' });
    const tray = h('div', { class: 'hed-tray' });
    const side = h('aside', { class: 'hed-side', 'aria-label': 'Sections to add' }, tray, h('div', { class: 'hed-out', 'aria-hidden': 'true' }, icon('trash'), 'Drop it here to remove it'));
    const nameOf = (id) => HomePlan.get(id).name;

    // ---- the picture ----
    function itemOf(id) {
      if (items.has(id)) return items.get(id);
      const b = (ic, cls, label, fn) => h('button', { type: 'button', class: 'hed-b ' + cls, title: label, 'aria-label': `${label}: ${nameOf(id)}`, onclick: fn }, icon(ic));
      const li = h('li', { class: 'hed-item', 'data-id': id }, h('div', { class: 'hed-view', inert: true }, Home.preview(id, ctx)),
        h('div', { class: 'hed-bar' }, h('b', {}, nameOf(id)), b('up', 'hed-up', 'Move up', () => step(id, -1)), b('down', 'hed-down', 'Move down', () => step(id, 1)), b('close', 'hed-rm', 'Remove', () => take(id)), h('span', { class: 'hed-grip', 'aria-hidden': 'true' }, icon('grip'))));
      li.addEventListener('pointerdown', (e) => { if (!e.target.closest('button')) grab(e, id); });
      items.set(id, li);
      return li;
    }
    const lay = (ids) => { DragSort.lay(ol, ids.map(itemOf)); empty.hidden = ids.length > 0; };
    function draw() {
      lay(list);
      list.forEach((id, i) => {
        const li = itemOf(id); li.setAttribute('aria-label', `${nameOf(id)}, ${i + 1} of ${list.length}`);
        li.querySelector('.hed-up').disabled = !i; li.querySelector('.hed-down').disabled = i === list.length - 1;
      });
      const plain = HomePlan.same(list, HomePlan.DEFAULT);
      reset.textContent = plain && before ? 'Undo reset' : 'Reset'; reset.disabled = plain && !before;
      drawTray();
    }

    // ---- changes: each is saved at once ----
    function set(next, told) {
      if (HomePlan.same(next, list)) return draw();
      before = null; list = next; draw(); say.textContent = told; save({ homeSections: list });
    }
    const full = () => list.length >= HomePlan.MAX && (toast(`Home has room for ${HomePlan.MAX} sections. Remove one first.`), true);
    function add(id) {
      if (full()) return;
      set(HomePlan.put(list, id, list.length), `${nameOf(id)} added at the bottom`);
      const li = itemOf(id); li.scrollIntoView({ block: 'nearest', behavior: DragSort.calm() ? 'auto' : 'smooth' });
      li.classList.add('new'); setTimeout(() => li.classList.remove('new'), 1600);
    }
    /** Up or down by one; the button that was pressed keeps the focus (the other one at either end, where it has nothing left to do). */
    function step(id, d) {
      const cls = document.activeElement.classList.contains('hed-up') ? 'hed-up' : 'hed-down', at = list.indexOf(id) + d;
      set(HomePlan.put(list, id, at), `${nameOf(id)} is now ${at + 1} of ${list.length}`);
      const li = itemOf(id), b = li.querySelector(`.${cls}:not(:disabled)`) || li.querySelector('.hed-up:not(:disabled), .hed-down:not(:disabled)');
      if (b) b.focus({ preventScroll: true });
      li.scrollIntoView({ block: 'nearest', behavior: DragSort.calm() ? 'auto' : 'smooth' });
    }
    function take(id) {
      const at = list.indexOf(id), inside = itemOf(id).contains(document.activeElement);
      set(list.filter((x) => x !== id), `${nameOf(id)} removed`);
      if (inside) { const to = list.length ? itemOf(list[Math.min(at, list.length - 1)]).querySelector('.hed-rm') : tray.querySelector('.hed-add'); if (to) to.focus({ preventScroll: true }); }
    }
    reset.onclick = () => { const was = list; if (before) return set(before, 'Your sections are back'); set([...HomePlan.DEFAULT], 'Home is back to how it came'); before = was; draw(); };

    // ---- the sections that aren't on Home ----
    function drawTray() {
      const chip = (id, small) => {
        const s = HomePlan.get(id);
        const el = h('button', { type: 'button', class: small ? 'chipbtn hed-add' : 'hed-card hed-add', 'data-id': id, title: `Add ${s.name}` }, ...(small ? [s.genre] : [sketch(s.look), h('span', { class: 'hed-what' }, h('b', {}, s.name), h('small', {}, s.about)), h('span', { class: 'hed-plus' }, icon('plus'))]));
        el.addEventListener('pointerdown', (e) => grab(e, id, true));
        el.onclick = () => {
          const all = [...tray.querySelectorAll('.hed-add')], i = all.indexOf(el), inside = document.activeElement === el; add(id);
          if (inside) { const now = tray.querySelectorAll('.hed-add'), to = now[Math.min(i, now.length - 1)]; if (to) to.focus({ preventScroll: true }); }
        };
        return el;
      };
      const free = HomePlan.SECTIONS.filter((s) => !list.includes(s.id));
      const group = (name, ...body) => h('section', { class: 'hed-group', 'aria-label': name }, h('h3', {}, name), ...body);
      const kind = h('div', { class: 'seg2 hed-kind', role: 'group', 'aria-label': 'Movies or TV shows' }, [['movies', 'Movies'], ['series', 'TV shows']].map(([v, label]) =>
        h('button', { type: 'button', class: v === genres ? 'on' : '', 'aria-pressed': String(v === genres), onclick: () => { genres = v; drawTray(); tray.querySelector('.hed-kind .on').focus({ preventScroll: true }); } }, label)));
      const top = tray.scrollTop;
      tray.replaceChildren(h('div', { class: 'hed-head' }, h('h2', {}, 'Add a section'), h('p', { class: 'set-hint' }, 'Drag one onto your Home, or click it.')),
        ...HomePlan.GROUPS.map(([g, name]) => { const its = free.filter((s) => s.group === g); return its.length ? group(name, h('div', { class: 'hed-cards' }, its.map((s) => chip(s.id)))) : ''; }),
        group('A row for a genre', kind, h('div', { class: 'hed-genres' }, HomePlan.GENRES.map((g) => `${genres}:${g}`).filter((id) => !list.includes(id)).map((id) => chip(id, true)))));
      tray.scrollTop = top;
    }

    // ---- dragging: what's held moves through the picture as it will be; Esc, or letting go anywhere else, puts it back ----
    function grab(e, id, isNew = false) {
      if (isNew && list.length >= HomePlan.MAX) return;
      const wrap = ol.closest('.hed'), s = HomePlan.get(id), tag = h('div', { class: 'hed-tag', 'aria-hidden': 'true' }, sketch(s.look), h('b', {}, s.name));
      let now = list;
      /** Where the pointer is: a place in the list, over the other sections, or nowhere. */
      const aim = (x, y) => {
        const p = ol.parentElement.getBoundingClientRect(), t = side.getBoundingClientRect();
        if (x > p.left - 60 && x < p.right + 12 && y > p.top - 60 && y < p.bottom + 90) {
          const held = itemOf(id), rest = [...ol.children].filter((el) => el !== held), at = y - ol.getBoundingClientRect().top, own = held.offsetTop - ol.offsetTop;
          if (held.parentElement === ol && at >= own && at < own + held.offsetHeight) return now.indexOf(id);   // (over its own place: it stays, wherever on it it's held)
          return DragSort.placeAt(rest.map((el) => el.offsetHeight), at);
        }
        return x > t.left && x < t.right && y > t.top && y < t.bottom ? AWAY : null;
      };
      DragSort.grab(e, { scroll: true,
        start() { wrap.classList.add(isNew ? 'adding' : 'moving'); itemOf(id).classList.add('held'); document.body.append(tag); },
        move(x, y) {
          tag.style.transform = `translate(${x + 14}px, ${y + 12}px)`;
          const at = aim(x, y), next = at === null ? list : at === AWAY ? list.filter((z) => z !== id) : HomePlan.put(list, id, at);
          wrap.classList.toggle('leaving', at === AWAY && !isNew);
          if (!HomePlan.same(next, now)) { now = next; lay(now); }
        },
        end(keep) {
          tag.remove(); itemOf(id).classList.remove('held'); wrap.classList.remove('adding', 'moving', 'leaving');
          if (!keep) return lay(list);
          const at = now.indexOf(id); set(now, at < 0 ? `${s.name} removed` : `${s.name} is now ${at + 1} of ${now.length}`);
        } });
    }

    // ---- the page ----
    const rail = h('div', { class: 'hed-rail', 'aria-hidden': 'true' });
    const drawRail = () => rail.replaceChildren(h('i', {}), ...[...document.querySelectorAll('#top nav > *')].filter((x) => x.offsetParent !== null).map((x) => h('span', { class: x.dataset.nav === 'home' ? 'on' : '' }, x.querySelector('.ico').cloneNode(true))));
    drawRail(); document.addEventListener('railorder', function again() { if (rail.isConnected) drawRail(); else document.removeEventListener('railorder', again); });
    const page = h('div', { class: 'hed-page' }, h('div', { class: 'hed-title', 'aria-hidden': 'true' }, h('b', {}, 'Home'), h('i', {})), ol, empty);
    const fit = new ResizeObserver(() => { if (page.clientWidth) page.style.setProperty('--z', (page.clientWidth / W).toFixed(4)); });
    fit.observe(page);
    const el = h('div', { class: 'hed', ondragstart: (e) => e.preventDefault() },
      h('section', { class: 'hed-main', 'aria-label': 'Your Home' },
        h('div', { class: 'hed-head' }, h('h2', {}, 'Your Home'), h('p', { class: 'set-hint' }, 'Drag a section to move it, or out to the list to remove it.'), reset),
        h('div', { class: 'hed-frame' }, rail, page)), side, say);
    draw();
    return el;
  }

  return { render };
})();
