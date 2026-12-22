'use strict';
/* Putting things in order by dragging: the menu's icons (rail.js) and the sections of Home (homeedit.js). By the pointer's own events, not
   the browser's drag and drop: what's held is moved for real while it's held, and the others make room. */
const DragSort = (() => {
  /** The place nearest to something whose top (or left) edge is held at `at`: before the first of the others whose middle is past it.
   *  `sizes` are the others', in order, without the held one, so the answer can't flip back and forth as that takes up its room. */
  function placeAt(sizes, at, gap = 0) {
    let from = 0;
    for (let i = 0; i < sizes.length; i++) { if (at < from + sizes[i] / 2) return i; from += sizes[i] + gap; }
    return sizes.length;
  }
  const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

  /** `box` gets exactly these children, in this order; those that move slide there (except `held`, which follows the pointer), new ones
   *  fade in. Only what's out of place is touched, so nothing else loads or loses its scroll position. */
  function lay(box, want, held = null) {
    const was = new Map([...box.children].map((el) => [el, el.getBoundingClientRect()]));
    for (const el of [...box.children]) if (!want.includes(el)) el.remove();
    want.forEach((el, i) => { if (box.children[i] !== el) box.insertBefore(el, box.children[i] || null); });
    if (calm()) return;
    for (const el of want) {
      if (el === held) continue;
      const from = was.get(el), to = el.getBoundingClientRect(), x = from ? from.left - to.left : 0, y = from ? from.top - to.top : 0;
      if (!from && was.size) el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160 });
      else if (Math.abs(x) > 1 || Math.abs(y) > 1) el.animate([{ transform: `translate(${x}px, ${y}px)` }, { transform: 'none' }], { duration: 190, easing: 'cubic-bezier(.2,.8,.2,1)' });
    }
  }

  /** Follow the pointer from this pointerdown. Nothing happens until it has moved a little (a click stays a click); then start(), move(x, y)
   *  as it goes, and end(true) when it's let go, or end(false) on Esc and whenever the drag is cut short. scroll: near the top or the
   *  bottom of the window the page moves along. */
  let busy = false;
  function grab(e, { start, move, end, scroll = false }) {
    if (e.button || !e.isPrimary || busy) return;
    let x = e.clientX, y = e.clientY, on = false, frame = 0;
    const x0 = x, y0 = y, edge = 80;
    const roll = () => {
      const by = y < edge ? -(edge - y) / 5 : y > innerHeight - edge ? (y - innerHeight + edge) / 5 : 0, was = scrollY;
      if (by) { scrollBy({ top: by, behavior: 'instant' }); if (scrollY !== was) move(x, y); }
      frame = requestAnimationFrame(roll);
    };
    const go = (ev) => {
      if (ev.pointerId !== e.pointerId) return;
      x = ev.clientX; y = ev.clientY;
      if (!on) { if (Math.hypot(x - x0, y - y0) < 6) return; on = busy = true; document.body.classList.add('dragging'); start(); if (scroll) frame = requestAnimationFrame(roll); }
      move(x, y);
    };
    const finish = (keep) => {
      for (const [type, fn, opt] of heard) removeEventListener(type, fn, opt);
      if (!on) return;
      busy = false; cancelAnimationFrame(frame); document.body.classList.remove('dragging');
      // (letting go is also a click on whatever is under the pointer: not meant)
      const no = (ev) => { ev.preventDefault(); ev.stopPropagation(); }; addEventListener('click', no, { capture: true, once: true }); setTimeout(() => removeEventListener('click', no, true), 0);
      end(keep);
    };
    const up = (ev) => { if (ev.pointerId === e.pointerId) finish(true); }, stop = () => finish(false);
    const key = (ev) => { if (on && ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); finish(false); } };
    const heard = [['pointermove', go], ['pointerup', up], ['pointercancel', stop], ['blur', stop], ['hashchange', stop], ['keydown', key, true]];
    for (const [type, fn, opt] of heard) addEventListener(type, fn, opt);
  }

  return { placeAt, lay, grab, calm };
})();
if (typeof module !== 'undefined') module.exports = DragSort;
