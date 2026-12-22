module.exports = { ip: '192.168.1.50', type: 'WIFI', getIpAddressAsync: async () => module.exports.ip, getNetworkStateAsync: async () => ({ type: module.exports.type }) };
