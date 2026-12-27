'use strict';
/* Puts LiveLine.kt, LiveWay.kt, CaptionBook.kt and Captions.kt into expo-video and connects them, after every npm install. Each change is looked for by its exact text: an expo-video that
   was changed there stops the install here, instead of quietly building a player without it. */
const fs = require('fs');
const path = require('path');

const at = path.join(__dirname, '..', 'node_modules/expo-video/android/src/main/java/expo/modules/video');
const CHANGES = {
  'utils/DataSourceUtils.kt': [
    ['  val client = OkHttpClient.Builder().build()\n', '  val client = if (liveOffset(videoSource) != null) LiveLine.client(context) else OkHttpClient.Builder().build()\n'],
    ['    val headers = videoSource.headers\n', '    val headers = withoutLiveHeader(videoSource.headers)\n'],
    ['  val mediaSourceFactory = buildMediaSourceFactory(context, dataSourceFactory)\n  val mediaItem = videoSource.toMediaItem(context)\n  return mediaSourceFactory.createMediaSource(mediaItem)\n',
      '  val mediaSourceFactory = buildMediaSourceFactory(context, dataSourceFactory, captions.takeIf { liveOffset(videoSource) == null })\n  val mediaItem = videoSource.toMediaItem(context)\n  liveOffset(videoSource)?.let {\n    mediaSourceFactory.setLoadErrorHandlingPolicy(LivePolicy())\n    return LiveMeter.listen(mediaSourceFactory.createMediaSource(liveItem(mediaItem, it)))\n  }\n  return mediaSourceFactory.createMediaSource(mediaItem)\n'],
    ['fun buildMediaSourceFactory(context: Context, dataSourceFactory: DataSource.Factory): MediaSource.Factory {\n  return DefaultMediaSourceFactory(context).setDataSourceFactory(dataSourceFactory)\n',
      'fun buildMediaSourceFactory(context: Context, dataSourceFactory: DataSource.Factory, captions: expo.modules.video.utils.Captions? = null): MediaSource.Factory {\n  if (captions != null) return DefaultMediaSourceFactory(dataSourceFactory, captions.extractors)\n  return DefaultMediaSourceFactory(context).setDataSourceFactory(dataSourceFactory)\n'],
    ['fun buildExpoVideoMediaSource(context: Context, videoSource: VideoSource): MediaSource {', 'fun buildExpoVideoMediaSource(context: Context, videoSource: VideoSource, captions: expo.modules.video.utils.Captions? = null): MediaSource {'],
  ],
  // captions (Captions.kt): its readers for a film, its drawing over the video, and what the app asks it
  'records/VideoSource.kt': [
    ['  fun toMediaSource(context: Context): MediaSource? {', '  fun toMediaSource(context: Context, captions: expo.modules.video.utils.Captions? = null): MediaSource? {'],
    ['    return buildExpoVideoMediaSource(context, this)', '    return buildExpoVideoMediaSource(context, this, captions)'],
  ],
  'player/VideoPlayer.kt': [
    ['  private val firstFrameEventGenerator = createFirstFrameEventGenerator()\n', '  val captions = expo.modules.video.utils.Captions(context, player)\n  private val firstFrameEventGenerator = createFirstFrameEventGenerator()\n'],
    ['newSource?.toMediaSource(context)\n', 'newSource?.toMediaSource(context, captions)\n'],
    ['    currentPlayerView.set(playerView)\n', '    currentPlayerView.set(playerView)\n    captions.over(playerView)\n'],
    ['      player.removeListener(playerListener)\n      player.release()\n', '      player.removeListener(playerListener)\n      captions.close()\n      player.release()\n'],
  ],
  // (a track without a language was left out, and every track lost its own name: "Signs", "Full", "Commentary")
  'records/Tracks.kt': [
    ['class SubtitleTrack(\n  @Field val id: String,\n  @Field val language: String?,\n  @Field val label: String?\n)',
      'class SubtitleTrack(\n  @Field val id: String,\n  @Field val language: String?,\n  @Field val label: String?,\n  @Field val name: String? = null,\n  @Field val codec: String? = null,\n  @Field val forced: Boolean = false,\n  @Field val byDefault: Boolean = false\n)'],
    ['      val language = format.language ?: return null\n      val label = Locale(language).displayLanguage\n', '      val language = format.language\n      val label = language?.let { Locale(it).displayLanguage } ?: format.label\n'],
    ['      return SubtitleTrack(\n        id = id,\n        language = language,\n        label = label\n',
      '      return SubtitleTrack(\n        id = id,\n        language = language,\n        label = label,\n        name = format.label,\n        codec = format.codecs ?: format.sampleMimeType,\n        forced = format.selectionFlags and C.SELECTION_FLAG_FORCED != 0,\n        byDefault = format.selectionFlags and C.SELECTION_FLAG_DEFAULT != 0\n'],
    ['class AudioTrack(\n  @Field val id: String,\n  @Field val language: String?,\n  @Field val label: String?\n)', 'class AudioTrack(\n  @Field val id: String,\n  @Field val language: String?,\n  @Field val label: String?,\n  @Field val name: String? = null\n)'],
    ['      return AudioTrack(\n        id = id,\n        language = language,\n        label = label\n', '      return AudioTrack(\n        id = id,\n        language = language,\n        label = label,\n        name = format.label\n'],
    ['import androidx.media3.common.Format\n', 'import androidx.media3.common.C\nimport androidx.media3.common.Format\n'],
  ],
  '../../../../../../build.gradle': [
    ['  def fragment_version = "1.6.2"\n', '  // (libass for Android; its Kotlin library is newer than ours, and not needed)\n  implementation("io.github.peerless2012:ass-kt:0.5.1") { transitive = false }\n\n  def fragment_version = "1.6.2"\n'],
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
    ['      Property("availableSubtitleTracks")\n', '      Function("captionTimes") { ref: VideoPlayer, id: String -> ref.captions.times(id) }\n      Function("captionInfo") { ref: VideoPlayer -> ref.captions.info() }\n      Function("captionLook") { ref: VideoPlayer, size: Double, clear: Double, font: String? ->\n        appContext.mainQueue.launch { ref.captions.look(size, clear, font) }\n        Unit\n      }\n\n      Property("availableSubtitleTracks")\n'],
  ],
};
for (const [name, changes] of Object.entries(CHANGES)) {
  const file = path.join(at, name);
  // (always from the file as it came: npm puts that back, and a second run finds it next to the changed one)
  const asItCame = file + '.orig', done = '// changed by native/install.js\n';
  let text = fs.readFileSync(file, 'utf8');
  if (text.startsWith(done)) text = fs.readFileSync(asItCame, 'utf8'); else fs.writeFileSync(asItCame, text);
  for (const [a, b] of changes) {
    if (text.split(a).length !== 2) throw new Error(`expo-video isn’t what native/install.js expects. Look at its ${name} for:\n${a}`);
    text = text.replace(a, () => b);
  }
  fs.writeFileSync(file, done + text);
}
for (const name of ['LiveLine.kt', 'LiveWay.kt', 'CaptionBook.kt', 'Captions.kt']) fs.copyFileSync(path.join(__dirname, name), path.join(at, 'utils', name));
