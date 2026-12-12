'use strict';

const { AndroidConfig, withAndroidManifest } = require('expo/config-plugins');

// Entering picture-in-picture changes the window's smallest width. Unless the
// activity handles that change itself, Android recreates it, which restarts
// the app and stops playback.
module.exports = function withPipActivity(config) {
  return withAndroidManifest(config, mod => {
    const activity = AndroidConfig.Manifest.getMainActivityOrThrow(mod.modResults);
    const changes = new Set((activity.$['android:configChanges'] || '').split('|').filter(Boolean));
    for (const c of ['orientation', 'screenSize', 'smallestScreenSize', 'screenLayout']) changes.add(c);
    activity.$['android:configChanges'] = [...changes].join('|');
    activity.$['android:resizeableActivity'] = 'true';
    return mod;
  });
};
