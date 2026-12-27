'use strict';
/* Which of a file's own caption tracks to show, and what to call them. A release often has several in one language: the whole dialogue,
   one with only the signs and songs (for the dub), one for the parts spoken in another language, one that also describes sounds. They are
   told apart by their name, their flags, and by how many lines they have. Used by the desktop app and the phone app alike.
   A track: { lang, title, forced, default, sdh, lines (how many, if known), ... } */
const { LANGS, tagMatches, isUnknownTag } = require('./language');

const SIGNS = /\bsigns?\b|\bsongs?\b|\bkaraoke\b|\blyrics\b|\bs\s?[&+\/]\s?s\b|\bforced\b|\bforeign\b/i;
const FULL = /\bfull\b|\bdialog(?:ue)?s?\b|\bcomplete\b/i;
const SOUNDS = /\bsdh\b|\bcc\b|\bhearing\b|\bcaptions?\b/i;
const ASIDE = /\bcommentary\b/i;
const OWN = { es: ['español'], fr: ['français', 'francais'], pt: ['português', 'brasileiro', 'brazilian'], it: ['italiano'], de: ['deutsch'], ru: ['русский'], ja: ['日本語'], zh: ['中文'], ko: ['한국어'], ar: ['العربية'] };
const NAMES = Object.entries(LANGS).map(([code, l]) => [code, [l.name.toLowerCase(), ...l.tokens.filter((t) => t.length > 3), ...(OWN[code] || [])]]);

/** Is this track in the viewer's language? true, false, or null: it doesn't say. */
function mine(t, lang) {
  if (!isUnknownTag(t.lang)) return tagMatches(lang, String(t.lang).split('-')[0]) || tagMatches(lang, t.lang);
  const title = String(t.title || '').toLowerCase(), named = NAMES.filter(([, words]) => words.some((w) => title.includes(w))).map(([code]) => code);
  return named.length ? named.includes(lang) : null;
}
/**
 * The tracks with what is known about each: { ...track, mine, part (only signs, songs or foreign parts), sounds, best, label }.
 * `best` is the one to show when captions are wanted: the viewer's language, all of the dialogue, the plain one before the one with sounds.
 */
function describe(tracks, lang) {
  const list = tracks.map((t) => ({ ...t, mine: mine(t, lang) }));
  // (a track that says nothing counts as the viewer's when none says it is: the only one in an anime release often has no label at all)
  const known = list.some((t) => t.mine === true);
  const most = (t) => Math.max(...list.filter((x) => (x.lang || '') === (t.lang || '')).map((x) => x.lines || 0));
  for (const t of list) {
    const title = t.title || '';
    t.part = !FULL.test(title) && (!!t.forced || SIGNS.test(title) || (t.lines > 0 && most(t) > 60 && t.lines < most(t) * 0.3));
    t.sounds = !!t.sdh || SOUNDS.test(title);
    t.own = t.mine === true || (t.mine === null && !known);
    t.rank = (t.own ? 0 : 100) + (ASIDE.test(title) ? 50 : 0) + (t.part ? 20 : 0) + (t.sounds ? 4 : 0) + (t.default ? 0 : 1);
  }
  const best = [...list].sort((a, b) => a.rank - b.rank)[0];
  const names = new Map();
  for (const t of list) {
    t.best = t === best && t.own && !t.part && !ASIDE.test(t.title || '');
    const code = isUnknownTag(t.lang) ? null : Object.keys(LANGS).find((k) => tagMatches(k, t.lang) || tagMatches(k, String(t.lang).split('-')[0]));
    const language = code ? LANGS[code].name : isUnknownTag(t.lang) ? (t.mine === true ? LANGS[lang].name : '') : t.lang;
    // the file's own name for it, unless that is only the language again
    const extra = String(t.title || '').trim().slice(0, 60), said = language && extra.toLowerCase() === language.toLowerCase() ? '' : extra;
    const what = said || (t.part ? 'signs and foreign parts only' : t.sounds ? 'with sounds' : '');
    t.label = [language, what].filter(Boolean).join(' · ') || 'Captions';
    const n = (names.get(t.label) || 0) + 1; names.set(t.label, n); if (n > 1) t.label += ` ${n}`;
  }
  return list;
}
/** Is what's heard in another language than the viewer's? Only when the file says so. */
const foreign = (audioLang, lang) => !isUnknownTag(audioLang) && !tagMatches(lang, String(audioLang).split('-')[0]) && !tagMatches(lang, audioLang);

module.exports = { describe, mine, foreign };
