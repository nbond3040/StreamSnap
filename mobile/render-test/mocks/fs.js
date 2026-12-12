module.exports = new Proxy({ documentDirectory: 'file:///docs/', cacheDirectory: 'file:///cache/' },
  { get: (t, k) => k in t ? t[k] : async () => ({ exists: false }) });
