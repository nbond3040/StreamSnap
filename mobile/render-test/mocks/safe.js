const React = require('react');
const host = n => p => React.createElement(n, p, p.children);
module.exports = { SafeAreaView: host('SafeAreaView'), SafeAreaProvider: host('SafeAreaProvider'), useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) };
