const store = {};
module.exports = new Proxy({
  OrientationLock: { LANDSCAPE: 'LANDSCAPE', PORTRAIT_UP: 'PORTRAIT_UP', DEFAULT: 'DEFAULT' },
  getItemAsync: async k => store[k] ?? null, setItemAsync: async (k, v) => { store[k] = v; }, deleteItemAsync: async k => { delete store[k]; },
  _calls: [],
}, { get: (t, k) => k in t ? t[k] : (...a) => { t._calls.push([k, ...a]); return Promise.resolve(); } });
