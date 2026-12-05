'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const lineup = require('../src/lib/lineup');
const events = require('../src/lib/events');

// Made-up names in the styles providers use (none copied from a real list).
const cats = [
  { id: '1', name: 'US| ENTERTAINMENT' }, { id: '2', name: 'US| SPORTS' }, { id: '3', name: 'UK| SPORTS' },
  { id: '4', name: 'US| NBC NETWORK' }, { id: '5', name: 'US| 24/7 CLASSICS' }, { id: '6', name: 'US| NBA PACKAGE' },
  { id: '7', name: 'US| PEACOCK PPV' }, { id: '8', name: 'NA| NEWS' }, { id: '9', name: 'AM| ARMENIA' },
];

test('category kinds', () => {
  const kind = (id) => lineup.categoryKind(cats.find((c) => c.id === id).name);
  assert.equal(kind('1'), 'standard');
  assert.equal(kind('2'), 'standard');
  assert.equal(kind('3'), 'foreign');
  assert.equal(kind('4'), 'local');
  assert.equal(kind('5'), 'loops');
  assert.equal(kind('6'), 'events');
  assert.equal(kind('7'), 'events');
  assert.equal(kind('8'), 'standard');
  assert.equal(kind('9'), 'foreign');   // AM| is Armenia, not America
});

test('names normalize past decorations', () => {
  assert.equal(lineup.normalize('US| ESPN ᴴᴰ'), 'ESPN');
  assert.equal(lineup.normalize('US| ESPN 2 FHD ⁶⁰ᶠᵖˢ'), 'ESPN 2');
  assert.equal(lineup.normalize('US| ESPN (BACKUP)'), 'ESPN');
  assert.equal(lineup.normalize('US: ESPN FHD'), 'ESPN');   // a second provider's style
  assert.equal(lineup.nfkc('ᶜᶦᵗʸ'), 'city');
});

test('local stations are told apart from networks', () => {
  for (const n of ['US| WXYZ ABC DETROIT', 'US| NBC (KXYZ) SPRINGFIELD', 'US| CBS PHILADELPHIA', 'US| FOX 9 MINNEAPOLIS, MN', 'US| ABC7 NEW YORK'])
    assert.equal(lineup.isLocalChannel(n), true, n);
  for (const n of ['US| ESPN HD', 'US| WITH LOVE CHANNEL', 'US| CNN', 'US| FOX NEWS', 'US| WE TV'])
    assert.equal(lineup.isLocalChannel(n), false, n);
});

test('build: one row per network, best copy first, locals listed apart', () => {
  const channels = [
    { id: 10, num: 10, cat: '2', name: 'US| ESPN SD' },
    { id: 11, num: 11, cat: '2', name: 'US| ESPN ᴴᴰ' },
    { id: 12, num: 12, cat: '2', name: 'US| ESPN (BACKUP)' },
    { id: 13, num: 13, cat: '3', name: 'UK| ESPN' },                   // another country's: not a copy
    { id: 14, num: 14, cat: '1', name: 'US| CNN HD' },
    { id: 15, num: 15, cat: '1', name: 'US| CBS PHILADELPHIA' },
    { id: 16, num: 16, cat: '4', name: 'US| NBC 4 NEW YORK' },
    { id: 17, num: 17, cat: '1', name: 'US| ESPN WEST' },              // a different feed, not a copy
  ];
  const { lineup: rows, kinds, localIds } = lineup.build(cats, channels);
  const espn = rows.find((r) => r.name === 'ESPN');
  assert.ok(espn);
  assert.equal(espn.ids[0], 11);                  // HD first
  assert.equal(espn.ids[espn.ids.length - 1], 12); // the backup last
  assert.ok(!espn.ids.includes(13) && !espn.ids.includes(17));
  assert.ok(rows.find((r) => r.name === 'CNN'));
  assert.equal(kinds['4'], 'local');
  assert.deepEqual(localIds, [15]);
  // grouped: every row of a group together
  const seen = []; for (const r of rows) if (seen[seen.length - 1] !== r.group) { assert.ok(!seen.includes(r.group), r.group); seen.push(r.group); }
});

// ---------- events ----------
const NOW = Date.UTC(2026, 11, 3, 23, 0);   // Thu 3 Dec 2026, 6 PM Eastern
const ET = (h, mi = 0, d = 3) => Date.UTC(2026, 11, d, h + 5, mi);   // Eastern (EST, UTC-5) to ms

test('parse: the provider styles', () => {
  let p = events.parse('US (Peacock 007) | Fairfield vs. Lehigh (2026-12-03 19:00:00)', NOW);
  assert.equal(p.title, 'Fairfield vs. Lehigh'); assert.equal(p.start, ET(19)); assert.equal(p.tz, 'paren');
  p = events.parse('US (FLSP 12) | hoops: Alpha vs Beta (2026-12-03 20:30:00)', NOW);
  assert.equal(p.tag, 'hoops'); assert.equal(p.title, 'Alpha vs Beta');
  assert.equal(events.parse('AU (STAN 03) | Something (2026-12-03 20:30:00)', NOW).country, 'AU');
  p = events.parse('Boston Celtics vs San Antonio Spurs @ Dec 3 7:30 PM :NBA 01', NOW);
  assert.equal(p.start, ET(19, 30)); assert.equal(p.tz, 'at');
  p = events.parse('NHL | 06 - 7:30pm Islanders @ Flyers', NOW);
  assert.equal(p.title, 'Islanders @ Flyers'); assert.equal(p.start, ET(19, 30)); assert.equal(p.tz, 'timeonly');
  p = events.parse('NFL | 02 - MNF Packers vs Bears 8:15pm', NOW);
  assert.equal(p.title, 'Packers vs Bears'); assert.equal(p.start, ET(20, 15));
  p = events.parse('Celtics vs. Spurs | Thu 03 Dec 19:30 EST (US) | 8K EXCLUSIVE', NOW);
  assert.equal(p.start, ET(19, 30)); assert.equal(p.tz, 'label-EST');
  p = events.parse('Celtics vs. Spurs | all | 8K EXCLUSIVE', NOW);
  assert.equal(p.start, null); assert.equal(p.title, 'Celtics vs. Spurs');
  assert.equal(events.parse('END | Celtics vs. Spurs | Thu 03 Dec 19:30 EST (US)', NOW).status, 'end');
  for (const empty of ['NO EVENT 04', ':Disney+ USA 259', 'TC+ 81:', 'US| ESPN HD', 'NBA 07:', 'Highlights | all'])
    assert.equal(events.parse(empty, NOW), null, empty);
});

test('teams: pro teams only, two from one league', () => {
  assert.deepEqual(events.teamsOf('Islanders @ Flyers').teams.map((t) => t.abbr), ['NYI', 'PHI']);
  assert.equal(events.teamsOf('MIA - HEAT VS WAS - WIZARDS').league, 'nba');
  assert.equal(events.teamsOf('Boston Celtics vs San Antonio Spurs').league, 'nba');
  assert.equal(events.teamsOf('Springfield Jr. Kings vs Rivertown Jr. Flyers'), null);   // juniors
  assert.equal(events.teamsOf('Maine Celtics vs Austin Spurs G League'), null);
  assert.equal(events.teamsOf('Lakers practice report'), null);                        // one team
});

test('collect: slots merge into one event, ESPN sets the time and drops stale slots', () => {
  const cs = [{ id: '6', name: 'US| NBA PACKAGE' }, { id: '7', name: 'US| PEACOCK PPV' }, { id: '20', name: 'US| NHL PACKAGE' }, { id: '21', name: 'UK| EVENTS' }];
  const channels = [
    { id: 1, num: 1, cat: '6', name: 'Celtics vs Spurs @ Dec 3 7:00 PM :NBA 01' },          // an hour off; ESPN corrects it
    { id: 2, num: 2, cat: '6', name: 'Celtics vs. Spurs | all | 8K EXCLUSIVE' },
    { id: 3, num: 3, cat: '6', name: 'Lakers vs Suns @ Nov 26 9:00 PM :NBA 02' },             // last week's: not on the schedule
    { id: 4, num: 4, cat: '20', name: 'NHL | 06 - 7:30pm Islanders @ Flyers' },
    { id: 5, num: 5, cat: '7', name: 'US (Peacock 007) | Fairfield vs. Lehigh (2026-12-03 19:00:00)' },
    { id: 6, num: 6, cat: '7', name: 'US (Peacock 008) | Weekly Football Preview Show (2026-12-03 17:00:00)' },
    { id: 7, num: 7, cat: '6', name: 'NO EVENT 03' },
    { id: 8, num: 8, cat: '21', name: 'Some Cup Final | Thu 03 Dec 20:00 GMT (UK)' },         // foreign category
  ];
  const g = (home, away, start) => ({ start, state: 'scheduled', home: { nick: home }, away: { nick: away } });
  const schedules = { nba: [g('Spurs', 'Celtics', ET(20))], nhl: null };
  const out = events.collect(cs, channels, { schedules, now: NOW });
  const bos = out.find((e) => e.sport === 'nba');
  assert.equal(out.filter((e) => e.sport === 'nba').length, 1);
  assert.equal(bos.title, 'Boston Celtics vs San Antonio Spurs');
  assert.equal(bos.start, ET(20)); assert.equal(bos.espn, true);
  assert.deepEqual(bos.feeds.sort(), [1, 2]);
  assert.ok(bos.major);
  assert.ok(out.find((e) => e.sport === 'nhl' && e.start === ET(19, 30)));       // no NHL schedule: the slot's own time
  assert.ok(!out.some((e) => /Lakers/.test(e.title)));
  assert.ok(!out.some((e) => /Cup Final/.test(e.title)));
  const show = out.find((e) => /Preview/i.test(e.title));
  assert.ok(!show || !show.major);
  // hidden categories stay out unless asked for everything
  assert.ok(!events.collect(cs, channels, { schedules, now: NOW, hidden: ['20'] }).some((e) => e.sport === 'nhl'));
  assert.ok(events.collect(cs, channels, { schedules, now: NOW, hidden: ['20'], all: true }).some((e) => e.sport === 'nhl'));
});

test('calibrate: a category whose clock runs an hour behind', () => {
  const cs = [{ id: '6', name: 'US| NBA PACKAGE' }];
  const channels = [
    { id: 1, num: 1, cat: '6', name: 'Celtics vs Spurs @ Dec 3 7:00 PM :NBA 01' },
    { id: 2, num: 2, cat: '6', name: 'Knicks vs Heat @ Dec 3 6:30 PM :NBA 02' },
    { id: 3, num: 3, cat: '6', name: 'Bulls vs Bucks @ Dec 3 7:00 PM :NBA 03' },
  ];
  const g = (home, away, start) => ({ start, state: 'scheduled', home: { nick: home }, away: { nick: away } });
  const out = events.calibrate(cs, channels, { nba: [g('Spurs', 'Celtics', ET(20)), g('Heat', 'Knicks', ET(19, 30)), g('Bucks', 'Bulls', ET(20))] }, NOW);
  assert.deepEqual(out, { 6: { min: 60, n: 3 } });
});

test('parse: a sport tag comes off the title, a show name stays', () => {
  assert.equal(events.parse('US (FLSP 3) | wrestling: Alpha vs Beta (2026-12-03 19:00:00)', NOW).title, 'Alpha vs Beta');
  assert.equal(events.parse('US (Peacock 9) | UFC Fight Night: Alpha vs. Beta (2026-12-03 19:00:00)', NOW).title, 'UFC Fight Night: Alpha vs. Beta');
});

test('parse: slot styles seen at a second provider', () => {
  const at = (n) => events.parse(n, NOW);
  let p = at('NBA 04: Hawks (ATL) x Magic (ORL) start:2026-12-04 00:30:00 stop:2026-12-04 03:30:00');
  assert.equal(p.title, 'Hawks vs Magic'); assert.equal(p.start, Date.UTC(2026, 11, 4, 0, 30));
  assert.deepEqual(events.teamsOf(p.title).teams.map((t) => t.abbr), ['ATL', 'ORL']);
  assert.equal(at('wnba: 2 name: Alpha Team x Beta Team start:2026-12-03 23:00:00 stop:2026-12-04 02:00:00').title, 'Alpha Team vs Beta Team');
  p = at('Riverside at Lakeview State @ Dec 3 9:00 PM :Fubo US  12'); assert.equal(p.title, 'Riverside at Lakeview State'); assert.equal(p.start, ET(21));
  p = at('Basketball: North Tech at South Tech @ Dec 3 15:15 PM :MAX US 02'); assert.equal(p.title, 'North Tech at South Tech'); assert.equal(p.start, ET(15, 15));
  assert.equal(at('Morning Show @ 9AM @ Dec 3 06:58 :Service USA  02').title, 'Morning Show @ 9AM');
  p = at('NCAAF 22: 3:30PM North Tech at South Tech'); assert.equal(p.title, 'North Tech at South Tech'); assert.equal(p.start, ET(15, 30));
  assert.equal(at('NCAAF 35: Hill College at Lake College 6pm').start, ET(18));
  p = at('Boxing 3 | Alpha vs Beta     UK 2:00pm'); assert.equal(p.title, 'Alpha vs Beta'); assert.equal(p.start, Date.UTC(2026, 11, 3, 14, 0));
  assert.equal(at('PPV EVENT 05: Fight Night Alpha vs. Beta (12.3 1:00 PM ET)').start, ET(13));
  assert.equal(at('NFL   | 4k - SNF 8:20pm Jets at Bills').title, 'Jets at Bills');
  p = at('Flo (FLSP) 12: 2026 North Bears vs South Hawks - 03/12 11:30'); assert.equal(p.title, 'North Bears vs South Hawks'); assert.equal(p.start, ET(11, 30));
  assert.match(at('Player A vs Player B @ Dec 3 19:00 PM - Winter Trophy :Tennis  01').title, /Winter Trophy$/);
  for (const ch of ['NBA: LEAGUE PASS 3 ᴴᴰ', 'NBA: ATLANTA HAWKS ᴴᴰ', 'US: WNBA ALPHA TEAM', 'NBA 06:', 'WNBA 04 :']) assert.equal(at(ch), null, ch);   // channels and empty slots
});

test('teams: by city when the league is known', () => {
  assert.deepEqual(events.teamsOf('NHL Calgary - Washington').teams.map((t) => t.abbr), ['CGY', 'WSH']);
  assert.equal(events.teamsOf('Boston vs Detroit', 'nhl').league, 'nhl');
  assert.equal(events.teamsOf('Boston vs Detroit'), null);           // which sport? no telling
  assert.equal(events.teamsOf('New York vs Boston', 'nhl'), null);   // New York has two NHL teams
});

test('collect: an event\'s language versions are one event, English first', () => {
  const cs = [{ id: '1', name: 'US| SERVICE PPV' }];
  const ch = (id, name) => ({ id, num: id, cat: '1', name });
  const out = events.collect(cs, [ch(1, 'UFC: Fight Night Alpha em Português @ Dec 3 7:00 PM :Service  07'), ch(2, 'UFC: Fight Night Alpha English @ Dec 3 7:00 PM :Service  06'),
    ch(3, 'UFC: Fight Night Alpha en Español @ Dec 3 7:00 PM :Service  08')], { now: NOW, schedules: {} });
  assert.equal(out.length, 1);
  assert.equal(out[0].title, 'Fight Night Alpha');
  assert.equal(out[0].feeds[0], 2);
});
