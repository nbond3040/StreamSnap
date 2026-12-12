# StreamSnap for iOS and Android

A standalone React Native app. Playback and provider requests run on the device. No desktop, Node process, FFmpeg server or Metro connection is needed by a release build.

## Build

Use Node 22.11+ or 24 and run these commands from `mobile/`. Keep the full checkout because Metro also bundles the shared provider and ranking modules in `../src/lib`.

```sh
npm ci
npm run bundle
npx expo prebuild --no-install
```

- Android requires a full JDK 17 with `javac` and the Android SDK with Platform 36, Build Tools 35.0.0 and 36.0.0, NDK 27.1.12297006 and CMake 3.22.1. Set `JAVA_HOME` to the JDK and `ANDROID_HOME` to the SDK. Maven Central redirects React Native downloads to `repo.reactnative.dev`, which must be reachable.
- To run on a connected Android phone use `npm run android -- --variant release`. For a standalone APK run `cd android && ./gradlew :app:assembleRelease` (on Windows use `gradlew.bat`). The output is `android/app/build/outputs/apk/release/app-release.apk` relative to the mobile directory. Verify it with `apksigner verify --verbose app-release.apk` in the output directory. The generated template signs local test builds with a debug key. Configure your own release signing before distribution.
- iOS requires macOS, Xcode and CocoaPods. Run `npx pod-install` and open the generated iOS workspace. Select your signing team and a unique bundle identifier, then run the Release scheme on a phone. The app uses AVPlayer.
- For development, run `npm run android` or `npm run ios`. The native directories are generated locally. `npm run bundle` produces Hermes bundles only.
- Run `npm test` from the repository root to test provider parsing, playback recovery and the rest of StreamSnap.

The Expo plugin in `withProviderHttp.js` enables native HTTP transport for user-supplied servers. The native setting applies to the app as a whole. StreamSnap checks the per-provider switch before making Xtream requests or opening a live source. Keep HTTPS for other services. The iOS App Transport Security exception may require justification during App Store review.

## Using version 0.4.1

On Android, install the test APK over 0.3.0 or 0.4.0 with the same package name and signing certificate. Existing provider credentials and numeric channel favorites carry over to the primary provider. Changing one server or username clears only its favorites and recent channels. Uninstalling deletes local app data.

Use the bottom tabs in portrait. On tablets and in landscape, navigation moves to the side. The player has its own controls. Tap the picture to show or hide them.

### Live TV

1. In Settings → Live TV, enter the Xtream server address, including any port the provider supplied. Enter the username and password separately. The app defaults to HTTPS. If your service only supports HTTP, include the `http://` prefix and turn on **Allow HTTP** below the address. This sends the login and stream unencrypted. The switch resets whenever you edit the server and applies only to that provider. Tap **Save settings**. Add a second account if you want backup feeds. Clear the three fields to remove an account. The app stores logins and the Real-Debrid key in SecureStore.
2. Open Live TV. Search by number, name or group, or use the group selector. All includes every provider channel. Lineup groups supported US networks. Events groups matching US event slots. The latter two depend on provider naming. P1 and P2 identify your accounts.
3. Tap a star to save a channel. Long press a channel or use its calendar to see up to 24 current and upcoming programmes. Only visible rows request listings, two requests at a time, with a bounded cache. Opening the player stops those requests.
4. Tap a channel to play. Portrait mode includes a channel list below the picture. Use the list, previous and next controls to surf the current results, the calendar for the guide, the speech bubble for audio and captions, and the swap button for alternate feeds. Rotate for landscape and use the expand button to fill the screen. Refresh reconnects at live.
5. Stable is the default. Stable, Balanced and Low delay request up to 30, 20 and 10 seconds of forward buffer respectively. Android uses a 64 MiB target with playback thresholds of 5, 4 and 2 seconds. Actual buffering depends on native playback policy, available bandwidth and the live window. HLS adapts to available bandwidth.

The app releases the player on background and reconnects on return. A player error, an unexpected end or 30 seconds without timeline progress triggers up to four retries with increasing waits. Pausing disables the watchdog. A minute of healthy playback resets the retry budget. After two failures the app can select a matching alternative, preferring another provider. Android can then try continuous MPEG-TS. iOS needs compatible HLS. Only one player is kept active. A switch can jump forward or repeat a few seconds. Observations of resolution and recent failures help rank copies within the session.

Settings → Playback diagnostics shows up to 48 recent interruptions from this session. You can share the report from your device. It includes timestamps, provider slots, formats and reasons. It omits channel titles, addresses and credentials.

### Discover, player and library

- Browse movies and series by genre, search and load more results. Anime has Trending, Popular, Airing and Top rated lists from Kitsu, with subbed or dubbed release filters. Tap a poster for details, My list, seasons and episode controls.
- Requesting sources sends your Real-Debrid key to Torrentio. Configure language, multi-audio, maximum resolution, HDR preference and anime audio in Settings. A warning identifies results in other languages. The player supports native audio and subtitle tracks, 15-second skips, tap-to-seek, resync and switching sources at the current position.
- Library holds Continue, My list, Downloads and History. Positions and watched marks are per episode. The next available episode can start after an eight-second countdown. Disable Autoplay next episode in Settings to decide manually. Clearing history leaves your list and downloads intact.
- Use the download icon beside a source for offline viewing of authorized media. Keep the app open. One file downloads at a time. Playback pauses the transfer, which resumes if the server supports it. Interrupted transfers may need to be restarted. Completed files stay in app storage until deleted or uninstalled. The app stores library metadata locally and does not persist signed stream URLs.
- NBA shows today's games, suggested channels, team records, schedules, results, quarter scores and player stats. Refresh for updated scores. Broadcast suggestions use channel names and team information, so regional restrictions or schedule changes can affect availability.

### Differences from desktop

Playback uses the device's codecs and native tracks. Desktop FFmpeg conversion, sample-aligned backup switching, DVR and scheduled recording, external subtitle search, remote pairing, external players and desktop-specific controller and GPU features are unavailable. Mobile also lacks some desktop discovery and appearance options, including full filmography and franchise links, anime season grouping and themes. Library and history are local to each installation.

## Device checks

With an authorized provider, play a high-motion channel for at least two hours, monitor memory and decoder counts, change channels repeatedly, interrupt Wi-Fi for 15 and 45 seconds, rotate the screen and background/resume. Verify one active player, recovery without overlapping audio, and no provider connection left after Back. Repeat with Android's TS fallback and iOS HLS. Verify voice and picture sync and check the highest stable rendition on each network.
