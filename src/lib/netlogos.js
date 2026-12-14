'use strict';
/* One logo per Lineup network (lib/lineup.js NETWORKS), from the community tv-logo/tv-logos collection, pinned to one commit so
   it never changes underneath. Providers' own logos were often wrong for these rows (ESPN2 and ESPNU with another app's logo,
   Big Ten Network with CBS's) or padded and cropped differently on every row. Networks without a correct logo there (FanDuel
   Sports: only the old Bally Sports ones) keep the provider's. */
const FILES = require('./netlogos.json');
const BASE = 'https://raw.githubusercontent.com/tv-logo/tv-logos/d32e347bb7c4c640dceec23957802ad9182f58a6/countries/united-states/';
const url = (name) => (FILES[name] ? BASE + FILES[name] : '');
module.exports = { url, count: Object.keys(FILES).length };
