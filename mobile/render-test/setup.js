'use strict';
// Render harness: runs the mobile screens in Node with the native modules
// replaced by small fakes, so render and event paths execute for real.
const fs = require('fs');
const path = require('path');
const Module = require('module');
const HERE = __dirname;
const MOBILE = path.resolve(HERE, '..');
const ROOT = path.resolve(MOBILE, '..');
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
global.IS_REACT_ACT_ENVIRONMENT = true;
global.__DEV__ = false;

require('@babel/register').default({
  cwd: HERE,
  babelrc: false, configFile: false,
  presets: [[require.resolve('@babel/preset-react'), { runtime: 'classic' }]],
  plugins: [require.resolve('@babel/plugin-transform-modules-commonjs')],
  only: [new RegExp('^' + esc(ROOT) + '/(mobile/(?!node_modules|render-test)|src/)')],
  extensions: ['.js'],
});

const mocks = {
  'react-native': path.join(HERE, 'mocks/react-native.js'),
  'expo-video': path.join(HERE, 'mocks/expo-video.js'),
  'expo-screen-orientation': path.join(HERE, 'mocks/simple.js'),
  'expo-navigation-bar': path.join(HERE, 'mocks/simple.js'),
  'expo-secure-store': path.join(HERE, 'mocks/simple.js'),
  'expo-system-ui': path.join(HERE, 'mocks/simple.js'),
  'expo-network': path.join(HERE, 'mocks/network.js'),
  'expo': path.join(HERE, 'mocks/expo.js'),
  'expo-intent-launcher': path.join(HERE, 'mocks/simple.js'),
  'expo-sharing': path.join(HERE, 'mocks/simple.js'),
  'expo-file-system/legacy': path.join(HERE, 'mocks/fs.js'),
  'expo-file-system': path.join(HERE, 'mocks/fs.js'),
  '@expo/vector-icons/Ionicons': path.join(HERE, 'mocks/icon.js'),
  'react-native-safe-area-context': path.join(HERE, 'mocks/safe.js'),
  '@react-native-async-storage/async-storage': path.join(HERE, 'mocks/storage.js'),
  'react-native-url-polyfill/auto': path.join(HERE, 'mocks/simple.js'),
  'react': require.resolve('react'),
};
const resolve = Module._resolveFilename;
Module._resolveFilename = function (request, parent, ...rest) {
  if (mocks[request]) return mocks[request];
  if (request === 'react/jsx-runtime') return require.resolve('react/jsx-runtime');
  const file = resolve.call(this, request, parent, ...rest), native = file.replace(/\.js$/, '.native.js');
  // (as Metro does on a phone: x.native.js in place of x.js)
  return file.startsWith(path.join(ROOT, 'src')) && !file.endsWith('.native.js') && fs.existsSync(native) ? native : file;
};

module.exports = { MOBILE };
