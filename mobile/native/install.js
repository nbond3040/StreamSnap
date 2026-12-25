'use strict';
/* Puts LiveLine.kt and LiveWay.kt into expo-video and connects it, after every npm install. Each change is looked for by its exact text: an expo-video that
   was changed there stops the install here, instead of quietly building a player without it. */
const fs = require('fs');
const path = require('path');

const at = path.join(__dirname, '..', 'node_modules/expo-video/android/src/main/java/expo/modules/video');
const CHANGES = {
  'utils/DataSourceUtils.kt': [
    ['  val client = OkHttpClient.Builder().build()\n', '  val client = if (liveOffset(videoSource) != null) LiveLine.client(context) else OkHttpClient.Builder().build()\n'],
    ['    val headers = videoSource.headers\n', '    val headers = withoutLiveHeader(videoSource.headers)\n'],
    ['  val mediaSourceFactory = buildMediaSourceFactory(context, dataSourceFactory)\n  val mediaItem = videoSource.toMediaItem(context)\n  return mediaSourceFactory.createMediaSource(mediaItem)\n',
      '  val mediaSourceFactory = buildMediaSourceFactory(context, dataSourceFactory)\n  val mediaItem = videoSource.toMediaItem(context)\n  liveOffset(videoSource)?.let {\n    mediaSourceFactory.setLoadErrorHandlingPolicy(LivePolicy())\n    return LiveMeter.listen(mediaSourceFactory.createMediaSource(liveItem(mediaItem, it)))\n  }\n  return mediaSourceFactory.createMediaSource(mediaItem)\n'],
  ],
  // (which kind of error it was: "Source error" alone can be a dead link or a piece that came too late)
  'records/PlaybackError.kt': [
    ['return "A playback exception has occurred: $reason"', 'return "A playback exception has occurred (${exception.errorCodeName}): $reason"'],
  ],
  // (who has the sound: a call or another app pauses the player and nothing starts it again; player-parts.js does)
  'AudioFocusManager.kt': [
    ['  override fun onAudioFocusChange(focusChange: Int) {\n', '  override fun onAudioFocusChange(focusChange: Int) {\n    Sound.changed(focusChange)\n'],
  ],
  // (for liveline.js: what came in and over what kind of network, and how many lines at once)
  'VideoModule.kt': [
    ['    Function("isPictureInPictureSupported") {\n', '    Function("liveLine") { LiveLine.report() }\n    Function("liveLines") { n: Int -> LiveLine.lines(n) }\n\n    Function("isPictureInPictureSupported") {\n'],
  ],
};
for (const [name, changes] of Object.entries(CHANGES)) {
  const file = path.join(at, name);
  let text = fs.readFileSync(file, 'utf8');
  for (const [a, b] of changes) {
    if (text.includes(b)) continue;
    if (text.split(a).length !== 2) throw new Error(`expo-video isn’t what native/install.js expects. Look at its ${name} for:\n${a}`);
    text = text.replace(a, () => b);
  }
  fs.writeFileSync(file, text);
}
for (const name of ['LiveLine.kt', 'LiveWay.kt']) fs.copyFileSync(path.join(__dirname, name), path.join(at, 'utils', name));
