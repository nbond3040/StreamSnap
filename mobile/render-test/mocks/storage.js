const store = {};
module.exports = { getItem: async k => store[k] ?? null, setItem: async (k, v) => { store[k] = v; }, removeItem: async k => { delete store[k]; }, multiGet: async ks => ks.map(k => [k, store[k] ?? null]) };
module.exports.default = module.exports;
