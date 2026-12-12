const path = require('node:path');
const { getDefaultConfig } = require('expo/metro-config');
const config = getDefaultConfig(__dirname);
// Shared with the desktop app: src/lib, and the subtitle timing fix in public/subsync.js.
config.watchFolders = [path.resolve(__dirname, '../src/lib'), path.resolve(__dirname, '../public')];
module.exports = config;
