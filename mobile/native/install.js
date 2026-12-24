'use strict';
/* Puts LiveLine.kt into expo-video and connects it, after every npm install. Each change is looked for by its exact text: an expo-video that
   was changed there stops the install here, instead of quietly building a player without it. */
const fs = require('fs');
const path = require('path');

const to = path.join(__dirname, '..', 'node_modules/expo-video/android/src/main/java/expo/modules/video/utils');
const CHANGES = [
  ['  val client = OkHttpClient.Builder().build()\n', '  val client = if (liveOffset(videoSource) != null) LiveLine.client(context) else OkHttpClient.Builder().build()\n'],
  ['    val headers = videoSource.headers\n', '    val headers = withoutLiveHeader(videoSource.headers)\n'],
  ['  val mediaSourceFactory = buildMediaSourceFactory(context, dataSourceFactory)\n  val mediaItem = videoSource.toMediaItem(context)\n  return mediaSourceFactory.createMediaSource(mediaItem)\n',
    '  val mediaSourceFactory = buildMediaSourceFactory(context, dataSourceFactory)\n  val mediaItem = videoSource.toMediaItem(context)\n  liveOffset(videoSource)?.let {\n    mediaSourceFactory.setLoadErrorHandlingPolicy(LivePolicy())\n    return mediaSourceFactory.createMediaSource(liveItem(mediaItem, it))\n  }\n  return mediaSourceFactory.createMediaSource(mediaItem)\n'],
];
const file = path.join(to, 'DataSourceUtils.kt');
let text = fs.readFileSync(file, 'utf8');
for (const [a, b] of CHANGES) {
  if (text.includes(b)) continue;
  if (text.split(a).length !== 2) throw new Error(`expo-video isn’t what native/install.js expects. Look at its DataSourceUtils.kt for:\n${a}`);
  text = text.replace(a, () => b);
}
fs.writeFileSync(file, text);
fs.copyFileSync(path.join(__dirname, 'LiveLine.kt'), path.join(to, 'LiveLine.kt'));
