'use strict';
// One consistent line-icon set (24px grid, 2px stroke) for the whole UI.
const ICONS = {
  play: '<polygon points="7 4 20 12 7 20 7 4" fill="currentColor" stroke="none"/>',
  pause: '<rect x="6" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none"/><rect x="14" y="4" width="4" height="16" rx="1" fill="currentColor" stroke="none"/>',
  back15: '<path d="M4.5 13a7.5 7.5 0 1 0 2.6-5.7"/><path d="M8.2 3.2L6.6 7.6l4.5 1"/><path d="M9.3 11.6l1.3-.8v5M15.3 10.8h-2.2l-.2 2.2c1.5-.6 2.7.1 2.7 1.3 0 1.4-1.6 2-2.8 1.2" stroke-width="1.4"/>',
  fwd15: '<path d="M19.5 13a7.5 7.5 0 1 1-2.6-5.7"/><path d="M15.8 3.2l1.6 4.4-4.5 1"/><path d="M9 11.6l1.3-.8v5M15 10.8h-2.2l-.2 2.2c1.5-.6 2.7.1 2.7 1.3 0 1.4-1.6 2-2.8 1.2" stroke-width="1.4"/>',
  restart: '<path d="M6 5v14"/><polygon points="19 5 9 12 19 19 19 5" fill="currentColor" stroke-linejoin="round"/>',
  next: '<polygon points="5 5 15 12 5 19 5 5" fill="currentColor"/><path d="M18.5 5v14"/>',
  volume: '<polygon points="11 5 6 9 3 9 3 15 6 15 11 19 11 5" fill="currentColor"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M18.5 5.5a9 9 0 0 1 0 13"/>',
  volumeLow: '<polygon points="11 5 6 9 3 9 3 15 6 15 11 19 11 5" fill="currentColor"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/>',
  mute: '<polygon points="11 5 6 9 3 9 3 15 6 15 11 19 11 5" fill="currentColor"/><line x1="22" y1="9" x2="16" y2="15"/><line x1="16" y1="9" x2="22" y2="15"/>',
  cc: '<rect x="2.5" y="5" width="19" height="14" rx="3"/><path d="M10.5 10.2a2.3 2.3 0 1 0 0 3.6"/><path d="M17.5 10.2a2.3 2.3 0 1 0 0 3.6"/>',
  quality: '<line x1="4" y1="7" x2="20" y2="7"/><line x1="4" y1="17" x2="20" y2="17"/><circle cx="9" cy="7" r="2.5" fill="var(--knob,#000)"/><circle cx="15" cy="17" r="2.5" fill="var(--knob,#000)"/>',
  list: '<line x1="9" y1="6" x2="21" y2="6"/><line x1="9" y1="12" x2="21" y2="12"/><line x1="9" y1="18" x2="21" y2="18"/><circle cx="4.5" cy="6" r="1" fill="currentColor"/><circle cx="4.5" cy="12" r="1" fill="currentColor"/><circle cx="4.5" cy="18" r="1" fill="currentColor"/>',
  pip: '<rect x="2.5" y="4" width="19" height="16" rx="2.5"/><rect x="12" y="11.5" width="7" height="6" rx="1" fill="currentColor" stroke="none"/>',
  fullscreen: '<path d="M8 3H5a2 2 0 0 0-2 2v3M21 8V5a2 2 0 0 0-2-2h-3M16 21h3a2 2 0 0 0 2-2v-3M3 16v3a2 2 0 0 0 2 2h3"/>',
  exitFullscreen: '<path d="M8 3v3a2 2 0 0 1-2 2H3"/><path d="M21 8h-3a2 2 0 0 1-2-2V3"/><path d="M3 16h3a2 2 0 0 1 2 2v3"/><path d="M16 21v-3a2 2 0 0 1 2-2h3"/>',
  external: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><path d="M15 3h6v6"/><path d="M10 14L21 3"/>',
  back: '<path d="M19 12H5"/><path d="M12 19l-7-7 7-7"/>',
  info: '<circle cx="12" cy="12" r="9.5"/><line x1="12" y1="11" x2="12" y2="17"/><circle cx="12" cy="7.5" r="1" fill="currentColor"/>',
  plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
  arrowRight: '<path d="M5 12h14"/><path d="M12 5l7 7-7 7"/>',
  star: '<polygon points="12 2.5 14.9 8.6 21.5 9.4 16.6 14 17.9 20.6 12 17.3 6.1 20.6 7.4 14 2.5 9.4 9.1 8.6 12 2.5" stroke-linejoin="round"/>',
  starFill: '<polygon points="12 2.5 14.9 8.6 21.5 9.4 16.6 14 17.9 20.6 12 17.3 6.1 20.6 7.4 14 2.5 9.4 9.1 8.6 12 2.5" fill="currentColor" stroke-linejoin="round"/>',
  update: '<path d="M20 11a8 8 0 0 0-14.3-4L3 9.5"/><path d="M3 4v5.5h5.5"/><path d="M4 13a8 8 0 0 0 14.3 4l2.7-2.5"/><path d="M21 20v-5.5h-5.5"/>',
  download: '<path d="M12 3v12"/><path d="M7 11l5 5 5-5"/><path d="M4 20h16"/>',
  record: '<circle cx="12" cy="12" r="7" fill="currentColor" stroke="none"/>',
  trash: '<path d="M4 7h16"/><path d="M10 11v6M14 11v6"/><path d="M6 7l1 13h10l1-13"/><path d="M9 7V4h6v3"/>',
  pauseSm: '<rect x="7" y="5" width="3.5" height="14" rx="1" fill="currentColor" stroke="none"/><rect x="13.5" y="5" width="3.5" height="14" rx="1" fill="currentColor" stroke="none"/>',
  up: '<path d="M6 15l6-6 6 6"/>',
  down: '<path d="M6 9l6 6 6-6"/>',
  swap: '<path d="M4 8h13"/><path d="M14 4l4 4-4 4"/><path d="M20 16H7"/><path d="M10 12l-4 4 4 4"/>',
  sync: '<path d="M4 9a8 8 0 0 1 14-3l2 2"/><path d="M20 4v4h-4"/><path d="M20 15a8 8 0 0 1-14 3l-2-2"/><path d="M4 20v-4h4"/>',
  close: '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>',
  home: '<path d="M4 11l8-7 8 7v9h-5v-6H9v6H4z"/>',
  tv: '<path d="M3 7h18v12H3zM8 3l4 4 4-4"/>',
  compass: '<path d="M12 3a9 9 0 100 18 9 9 0 000-18zM15.5 8.5l-2 5-5 2 2-5z"/>',
  library: '<path d="M5 4h4v16H5zM11 4h4v16h-4zM17.2 4.8l3 14.6"/>',
  sliders: '<path d="M4 7h10M18 7h2M4 17h2M10 17h10M14 4.5v5M10 14.5v5"/>',
  // the sports on the rail
  basketball: '<path d="M12 3a9 9 0 100 18 9 9 0 000-18zM3 12h18M12 3v18M5.5 5.8c3.4 3.4 3.4 9 0 12.4M18.5 5.8c-3.4 3.4-3.4 9 0 12.4"/>',
  football: '<path d="M4 20c-1.2-7 2.5-14.5 16-16 1.2 7-2.5 14.5-16 16zM8.5 15.5l7-7M9.8 11.400l2.8 2.8M12 9.200l2.8 2.8"/>',
  hockey: '<path d="M5 3l7.5 14.5c.6 1.2 1.800 2 3.2 2H20v-3.5h-3.2L9 3zM4 19.5h6.5v-3.5H4z"/>',
  baseball: '<path d="M12 3a9 9 0 100 18 9 9 0 000-18zM6.8 4.700c2.6 4.300 2.6 10.300 0 14.600M17.2 4.700c-2.6 4.300-2.6 10.300 0 14.600"/>',
  trophy: '<path d="M7 4h10v5a5 5 0 01-10 0zM7 5.5H4c0 3 1.3 4.700 3.4 5M17 5.5h3c0 3-1.3 4.700-3.4 5M12 14v3.5M8.5 20.5h7"/>',
  chevLeft: '<path d="M14.5 5L8 12l6.5 7"/>',
  chevRight: '<path d="M9.5 5l6.5 7-6.5 7"/>',
  rec: '<path d="M12 4a8 8 0 100 16 8 8 0 000-16z"/><circle cx="12" cy="12" r="3" fill="currentColor"/>',
  search: '<circle cx="11" cy="11" r="7"/><line x1="20" y1="20" x2="16.2" y2="16.2"/>',
  grip: '<g fill="currentColor" stroke="none"><circle cx="8.5" cy="5.5" r="1.9"/><circle cx="15.5" cy="5.5" r="1.9"/><circle cx="8.5" cy="12" r="1.9"/><circle cx="15.5" cy="12" r="1.9"/><circle cx="8.5" cy="18.5" r="1.9"/><circle cx="15.5" cy="18.5" r="1.9"/></g>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
};

/** Fill an element with an icon (trusted static markup only). */
function setIcon(el, name) {
  el.innerHTML = `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;
}
document.querySelectorAll('[data-icon]').forEach((el) => setIcon(el, el.dataset.icon));
