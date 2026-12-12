const path = require('node:path');
const { getDefaultConfig } = require('expo/metro-config');
const config = getDefaultConfig(__dirname);
// Shared with the desktop app: src/lib, and the subtitle timing fix in public/subsync.js.
config.watchFolders = [path.resolve(__dirname, '../src/lib'), path.resolve(__dirname, '../public')];
// The Node render tests have their own React; keep them out of the app bundle.
config.resolver.blockList = [].concat(config.resolver.blockList || [], /\/mobile\/render-test\/.*/);
module.exports = config;
