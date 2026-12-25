// The player's native add-on (native/LiveLine.kt): null until a test puts one in.
const box = { video: null };
module.exports = { _box: box, requireOptionalNativeModule: () => ({ liveLine: () => box.video?.report(), liveLines: n => box.video?.lines(n) }) };
