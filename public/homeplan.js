'use strict';
/* What Home can show, and in which order it's shown until the viewer chooses (Settings > Home). No DOM: used by the page, the settings
   and the server (which only saves sections that exist).
   A section is an id: one of SECTIONS, or a genre's row, "movies:Comedy" / "series:Crime". */
const HomePlan = (() => {
  // look: the shape it has on Home (the little drawing beside its name). maybe: only there when it has something to show.
  // slow: comes from a web catalog, so it's fetched once it's nearly on screen.
  const SECTIONS = [
    { id: 'popular', group: 'watch', name: 'Popular carousel', look: 'banner', about: 'Big pictures of popular movies and TV shows, taking turns' },
    { id: 'continue', group: 'watch', name: 'Continue watching', look: 'wide', maybe: true, about: 'What you’re in the middle of, and the next episodes', none: 'Shows up here once you’ve started something.' },
    { id: 'series', group: 'watch', name: 'Popular TV shows', look: 'covers', slow: true, about: 'The most watched shows, to scroll through' },
    { id: 'movies', group: 'watch', name: 'Popular movies', look: 'covers', slow: true, about: 'The most watched movies, to scroll through' },
    { id: 'new', group: 'watch', name: 'New episodes', look: 'covers', maybe: true, about: 'Your shows with episodes you haven’t seen', none: 'Shows up here when one of your shows has a new episode.' },
    { id: 'library', group: 'watch', name: 'My library', look: 'covers', maybe: true, about: 'What you’ve saved, latest first', none: 'Shows up here once you’ve added something to your library.' },
    { id: 'game', group: 'live', name: 'Tonight’s game', look: 'game', maybe: true, about: 'The score of a game that’s on, or about to start', none: 'Shows up here when a game is on in one of your sports, or starts within three hours.' },
    { id: 'games', group: 'live', name: 'Today’s games', look: 'wide', maybe: true, about: 'Every game today in your sports', none: 'Shows up here on days with games in your sports.' },
    { id: 'channels', group: 'live', name: 'Your channels right now', look: 'cards', maybe: true, about: 'What’s on the channels you watch', none: 'Shows up here once Live TV is set up.' },
    { id: 'anime', group: 'anime', name: 'Trending anime', look: 'covers', slow: true, about: 'What anime fans are watching now' },
    { id: 'airing', group: 'anime', name: 'Anime airing now', look: 'covers', slow: true, about: 'This season’s shows' },
    { id: 'topanime', group: 'anime', name: 'Top rated anime', look: 'covers', slow: true, about: 'The best rated of all time' },
  ];
  const GROUPS = [['watch', 'Movies and TV shows'], ['live', 'Live TV and sports'], ['anime', 'Anime']];
  const GENRES = ['Action', 'Adventure', 'Animation', 'Comedy', 'Crime', 'Documentary', 'Drama', 'Family', 'Fantasy', 'Horror', 'Mystery', 'Romance', 'Sci-Fi', 'Thriller'];
  const DEFAULT = ['popular', 'continue', 'series', 'movies'];
  const MAX = 20;

  const known = new Map(SECTIONS.map((s) => [s.id, s]));
  /** The section an id stands for, or null when there's no such thing (a list saved by a newer version, or by hand). */
  function get(id) {
    if (known.has(id)) return known.get(id);
    const [type, genre, more] = String(id).split(':');
    if (more !== undefined || !GENRES.includes(genre) || !['movies', 'series'].includes(type)) return null;
    return { id, group: 'genre', type, genre, name: `${genre} ${type === 'movies' ? 'movies' : 'TV shows'}`, look: 'covers', slow: true, about: 'Popular ones first' };
  }
  /** A list fit to use: sections there are, each once, in order. An empty one is a choice; anything that isn't a list is the default. */
  const clean = (list) => (Array.isArray(list) ? list.map(String).filter((id, i, a) => get(id) && a.indexOf(id) === i).slice(0, MAX) : [...DEFAULT]);
  /** The list with a section put at a place (counted without it), whether it was in there already or not. */
  function put(list, id, at) {
    const rest = list.filter((x) => x !== id), i = Math.max(0, Math.min(rest.length, at));
    return clean([...rest.slice(0, i), id, ...rest.slice(i)]);
  }
  const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

  return { SECTIONS, GROUPS, GENRES, DEFAULT, MAX, get, clean, put, same };
})();
if (typeof module !== 'undefined') module.exports = HomePlan;
