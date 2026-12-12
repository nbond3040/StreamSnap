'use strict';

const { AndroidConfig, withAndroidManifest, withInfoPlist } = require('expo/config-plugins');

// The Xtream host is chosen at runtime. Native transport policies are static,
// so catalog.js checks permission per provider before API and playback requests.
module.exports = function withProviderHttp(config) {
  config = withAndroidManifest(config, mod => {
    const app = AndroidConfig.Manifest.getMainApplicationOrThrow(mod.modResults);
    app.$['android:usesCleartextTraffic'] = 'true';
    return mod;
  });
  return withInfoPlist(config, mod => {
    const ats = mod.modResults.NSAppTransportSecurity || {};
    // iOS ignores NSAllowsArbitraryLoads when the narrower local-only
    // key from Expo's template is present.
    delete ats.NSAllowsLocalNetworking;
    mod.modResults.NSAppTransportSecurity = { ...ats, NSAllowsArbitraryLoads: true };
    return mod;
  });
};
