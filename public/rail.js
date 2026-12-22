'use strict';
/* The menu on the left in the viewer's own order: drag an icon up or down, on any page (or Alt with the up and down arrows). Settings keeps
   its place at the bottom. Saved in the settings (railOrder), with a copy in the page so the menu is right from the first paint. */
const Rail = (() => {
  const OWN = ['home', 'live', '*', 'discover', 'library', 'downloads'];   // the app's own order; *: the chosen sports
  /** A list fit to save: places there can be, each once. */
  const clean = (list) => (Array.isArray(list) ? list.map(String).filter((k, i, a) => ((k !== '*' && OWN.includes(k)) || /^sports-[a-z]{2,12}$/.test(k)) && a.indexOf(k) === i).slice(0, 40) : []);
  /** The places there are now (`keys`, in the app's own order) in the viewer's order. One the viewer hasn't placed (a sport just chosen)
   *  comes right after the one it follows in the app's own order, wherever that is now. */
  function order(keys, saved) {
    const out = clean(saved).filter((k) => keys.includes(k));
    keys.forEach((k, i) => { if (!out.includes(k)) out.splice(i ? out.indexOf(keys[i - 1]) + 1 : 0, 0, k); });
    return out;
  }

  let saved = [];
  const nav = () => document.querySelector('#top nav');
  const keyOf = (el) => el.dataset.nav || '*';                              // (* the one item the sports share when there's no room for each)
  const own = () => OWN.flatMap((k) => (k === '*' ? SportsView.chosen().map((l) => `sports-${l.key}`) : [k]));
  /** The menu's elements for an order of keys; the sports' shared item stands before the first of them. */
  function elements(keys) {
    const all = new Map([...nav().children].map((el) => [keyOf(el), el])), els = keys.map((k) => all.get(k)).filter(Boolean), shared = all.get('*');
    if (shared) els.splice(Math.max(0, els.findIndex((el) => el.dataset.sport)), 0, shared);
    return els;
  }
  const current = () => [...nav().children].map(keyOf).filter((k) => k !== '*');
  /** Put the menu in order (after its sports were drawn). */
  function apply() { const want = elements(order(own(), saved)); if (want.some((el, i) => nav().children[i] !== el)) want.forEach((el) => nav().append(el)); }
  function use(list) { saved = clean(list); try { localStorage.setItem('ss.rail', JSON.stringify(saved)); } catch { /* optional */ } apply(); }
  function save(keys) {
    use(String(keys) === String(own()) ? [] : keys);
    document.dispatchEvent(new Event('railorder'));
    api('/config', { railOrder: saved }).catch((e) => toast(`The menu’s order wasn’t saved: ${e.message}`));
  }
  const reset = () => save(own());

  /** The order with one item (or the sports that share one) put at a place among the others that are showing. */
  function moved(el, at, others) {
    const mine = keyOf(el) === '*' ? current().filter((k) => /^sports-/.test(k)) : [keyOf(el)];
    const next = others[at], rest = current().filter((k) => !mine.includes(k));
    // before the item it was put in front of (for the shared item: before the first sport)
    const i = !next ? rest.length : keyOf(next) === '*' ? rest.findIndex((k) => /^sports-/.test(k)) : rest.indexOf(keyOf(next));
    return [...rest.slice(0, i), ...mine, ...rest.slice(i)];
  }
  const showing = () => [...nav().children].filter((el) => el.offsetParent !== null);

  function hold(e) {
    const el = e.target.closest('a, button'); if (!el || e.pointerType === 'touch') return;
    const box = nav(), before = current();
    let across, spot, size, gap, off;
    DragSort.grab(e, {
      start() {
        across = getComputedStyle(box).flexDirection === 'row'; gap = parseFloat(getComputedStyle(box).rowGap) || 0;   // (a phone-sized window: the menu lies along the bottom)
        spot = () => (across ? el.offsetLeft : el.offsetTop); size = (x) => (across ? x.offsetWidth : x.offsetHeight);
        const r = el.getBoundingClientRect(); off = across ? e.clientX - r.left : e.clientY - r.top; el.classList.add('held');
      },
      move(x, y) {
        const r = box.getBoundingClientRect(), others = showing().filter((o) => o !== el), end = (across ? box.scrollWidth : box.scrollHeight) - size(el);
        const at = Math.max(0, Math.min(end, across ? x - r.left + box.scrollLeft - off : y - r.top + box.scrollTop - off));
        const keys = moved(el, DragSort.placeAt(others.map(size), at, gap), others);
        if (String(keys) !== String(current())) DragSort.lay(box, elements(keys), el);
        el.style.transform = across ? `translateX(${at - spot()}px)` : `translateY(${at - spot()}px)`;
      },
      end(keep) {
        const from = el.getBoundingClientRect(), after = current();
        el.classList.remove('held'); el.style.transform = '';
        if (!keep) DragSort.lay(box, elements(before));
        else if (String(after) !== String(before)) save(after);
        // it settles into its place
        const to = el.getBoundingClientRect();
        if (keep && !DragSort.calm()) el.animate([{ transform: `translate(${from.left - to.left}px, ${from.top - to.top}px)` }, { transform: 'none' }], { duration: 150, easing: 'ease-out' });
      },
    });
  }
  function key(e) {
    const d = { ArrowUp: -1, ArrowDown: 1 }[e.key], el = e.target.closest('#top nav > *'); if (!d || !e.altKey || !el) return;
    e.preventDefault();
    const all = showing(), i = all.indexOf(el) + d; if (i < 0 || i >= all.length) return;
    const keys = moved(el, i, all.filter((o) => o !== el));
    DragSort.lay(nav(), elements(keys)); el.focus(); save(keys);
  }

  if (typeof document !== 'undefined') {
    try { saved = clean(JSON.parse(localStorage.getItem('ss.rail'))); } catch { /* none yet */ }
    const box = nav();
    box.addEventListener('pointerdown', hold); box.addEventListener('keydown', key); box.addEventListener('dragstart', (e) => e.preventDefault());
    apply();
  }
  return { clean, order, apply, use, reset, changed: () => saved.length > 0 };
})();
if (typeof module !== 'undefined') module.exports = Rail;
