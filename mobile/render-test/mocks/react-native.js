const React = require('react');
const host = name => { const C = React.forwardRef((props, ref) => React.createElement(name, { ...props, ref }, props.children)); C.displayName = name; return C; };
const flat = s => Array.isArray(s) ? Object.assign({}, ...s.map(flat)) : (s || {});
const dims = { width: 400, height: 860 };
const listeners = [];
const still = { start() {}, stop() {} };
module.exports = {
  Animated: { Value: class { interpolate() { return 0; } setValue() {} }, View: host('Animated.View'), loop: () => still, timing: () => still, sequence: () => still },
  Easing: { inOut: f => f, ease: x => x, linear: x => x },
  View: host('View'), Text: host('Text'), ScrollView: host('ScrollView'), Image: host('Image'),
  TextInput: host('TextInput'), ActivityIndicator: host('ActivityIndicator'), Switch: host('Switch'),
  KeyboardAvoidingView: host('KeyboardAvoidingView'),
  Modal: host('Modal'),
  Pressable: React.forwardRef(({ children, style, ...p }, ref) => React.createElement('Pressable',
    { ...p, ref, style: typeof style === 'function' ? style({ pressed: false }) : style },
    typeof children === 'function' ? children({ pressed: false }) : children)),
  FlatList: ({ data = [], renderItem, keyExtractor, ListHeaderComponent, ListEmptyComponent, ListFooterComponent, ...p }) => {
    const el = c => !c ? null : React.isValidElement(c) ? c : React.createElement(c);
    return React.createElement('FlatList', p, el(ListHeaderComponent),
      data.length ? data.map((item, index) => React.createElement(React.Fragment, { key: keyExtractor ? keyExtractor(item, index) : index },
        renderItem({ item, index }))) : el(ListEmptyComponent), el(ListFooterComponent));
  },
  SectionList: host('SectionList'),
  StyleSheet: { create: x => x, flatten: flat, absoluteFill: { position: 'absolute' }, absoluteFillObject: { position: 'absolute' }, hairlineWidth: 1 },
  Platform: { OS: 'android', Version: 34, select: o => o.android ?? o.default },
  AppState: { currentState: 'active', addEventListener: (e, f) => { listeners.push(f); return { remove() { listeners.splice(listeners.indexOf(f), 1); } }; }, _emit: s => listeners.slice().forEach(f => f(s)) },
  BackHandler: { addEventListener: () => ({ remove() {} }) },
  PanResponder: { create: cfg => ({ panHandlers: { _pan: cfg } }) },
  StatusBar: Object.assign(host('StatusBar'), { setHidden: (...a) => { module.exports._log.push(['statusbar', ...a]); } }),
  useWindowDimensions: () => dims, useColorScheme: () => 'dark', Appearance: { getColorScheme: () => 'dark', addChangeListener: () => ({ remove() {} }) }, Dimensions: { get: () => dims, addEventListener: () => ({ remove() {} }) },
  useAnimatedValue: () => 0, Alert: { alert: (...a) => module.exports._log.push(['alert', a[0]]) }, Share: { share: async () => ({}) },
  Linking: { openURL: async () => {} }, Keyboard: { dismiss() {} },
  _dims: dims, _log: [],
};
