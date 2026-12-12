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
- `render-test/` runs the app's screens in Node with the native modules replaced by fakes: player gestures, source fallback, live stall detection, captions, Home, Live TV and appearance. Run `npm install && npm test` there. No emulator is needed.
- If Gradle fails with HTTP 429 from `repo.maven.apache.org`, Maven Central is rate-limiting you. Retry, or point Gradle at the `repo1.maven.org` mirror with an init script in `~/.gradle/init.d/`.

`withPipActivity.js` lets the activity handle the window changes that picture-in-picture causes, so entering it does not restart the app. The Expo plugin in `withProviderHttp.js` enables native HTTP transport for user-supplied servers. The native setting applies to the app as a whole. StreamSnap checks the per-provider switch before making Xtream requests or opening a live source. Keep HTTPS for other services. The iOS App Transport Security exception may require justification during App Store review.

## Using version 0.5.2

On Android, install the test APK over 0.3.0, 0.4.x or 0.5.x with the same package name and signing certificate. Existing provider credentials and numeric channel favorites carry over to the primary provider. Changing one server or username clears only its favorites and recent channels. Uninstalling deletes local app data.

Use the bottom tabs in portrait. On tablets and in landscape, navigation moves to the side.

### The player

- Tap the picture to show or hide the controls. Double-tap the left or right side to skip 10 seconds; keep tapping to skip further. Drag sideways across the picture, or along the seek bar, to scrub with a time preview. Pinch to switch between fitting and filling the screen.
- Movies and shows open full screen in landscape with the system bars hidden. Use the rotate button to allow portrait. Turn this off in Settings → Player.
- Picture-in-picture: use the PiP button, or leave the app while something plays. Turn this off in Settings → Player.
- The lock button ignores touches until you tap Unlock. Speed runs from 0.5× to 2×. A Next episode button appears in the last 90 seconds.
- If a source fails or never starts, the player moves to the next ranked source at the same position, up to three times. A source that was playing is first resumed once. If they all fail, the error screen lists other sources.
- Audio & captions lists the file's own tracks and subtitles from OpenSubtitles in your language. Ones made for this exact file (matched by its fingerprint) come first. Nudge the timing in half-second steps and pick from three sizes. A subtitle made for a different frame rate is speed-corrected automatically.
- Sources the phone may not decode are ranked last and marked: DTS or TrueHD-only sound, Dolby Vision without an HDR10 fallback, and AV1.

### Live TV

1. In Settings → Live TV, enter the Xtream server address, including any port the provider supplied. Enter the username and password separately. The app defaults to HTTPS. If your service only supports HTTP, include the `http://` prefix and turn on **Allow HTTP** below the address. This sends the login and stream unencrypted. The switch resets whenever you edit the server and applies only to that provider. Tap **Save settings**. Add a second account if you want backup feeds. Clear the three fields to remove an account. The app stores logins and the Real-Debrid key in SecureStore.
2. Open Live TV. Search by number, name or group, or use the group selector. All includes every provider channel. Lineup groups supported US networks. Events groups matching US event slots. The latter two depend on provider naming. P1 and P2 identify your accounts.
3. Tap a star to save a channel. Long press a channel or use its calendar to see up to 24 current and upcoming programmes. Only visible rows request listings, two requests at a time, with a bounded cache. Opening the player stops those requests.
4. Rows show what is on now, with a progress bar, and what is next. The All list shows channel numbers. Use the eye buttons in the group list to hide groups you never watch from All and from search.
5. Tap a channel to play. Portrait mode includes a channel list below the picture. Swipe up or down on the picture, or use the previous and next controls, to surf the current results. Use the calendar for the guide, the speech bubble for audio and captions, and the swap button for alternate feeds. Rotate for landscape and use the expand button to fill the screen. LIVE turns into GO LIVE when you are more than 15 seconds behind (after a pause, or after double-tapping back inside the provider's live window). Tap it to catch up. Refresh reconnects at live.
6. Stable is the default. Stable, Balanced and Low delay request up to 30, 20 and 10 seconds of forward buffer respectively. Android uses a 64 MiB target with playback thresholds of 5, 4 and 2 seconds. Actual buffering depends on native playback policy, available bandwidth and the live window. HLS adapts to available bandwidth.

The app releases the player on background, unless it is in picture-in-picture, and reconnects on return. A player error, an unexpected end, a feed stuck rebuffering (8, 10 or 14 seconds for Low delay, Balanced and Stable) or 30 seconds without timeline progress triggers up to four retries with increasing waits. Pausing disables the watchdog. A minute of healthy playback resets the retry budget. After two failures the app can select a matching alternative, preferring another provider. Android can then try continuous MPEG-TS. iOS needs compatible HLS. Only one player is kept active. A switch can jump forward or repeat a few seconds. Observations of resolution and recent failures help rank copies within the session.

Settings → Playback diagnostics shows up to 48 recent interruptions from this session. You can share the report from your device. It includes timestamps, provider slots, formats and reasons. It omits channel titles, addresses and credentials.

### Discover, player and library

- Discover opens on Home. It shows a banner, Continue watching (including the next unwatched episode of a series you are following), favourite channels, My list (NEW marks an episode out in the last two weeks) and popular movies, series and anime. Long-press a Continue watching card to remove it. The Home search covers movies, series, anime and your live channels at once.
- Browse movies and series by genre, search and load more results. Anime has Trending, Popular, Airing and Top rated lists from Kitsu, with subbed or dubbed release filters. Tap a poster for details: backdrop, My list, seasons and episode controls, director and cast. Long anime runs are grouped in fifties.
- Tap a person to see their other work. Without a key this is their best-known work from Cinemeta, checked against each title's credits. With an optional TMDB key (Settings → On demand) you get their full filmography, cast photos and other films in a franchise.
- Settings → On demand takes an optional Torrentio config URL: the link from Torrentio's Configure page, starting `https://` or `stremio://`. Use it for your own providers, sorting or another debrid service. Your Real-Debrid key is added to it if the config has none. A config with no debrid service only offers torrents, which the phone cannot play.
- Play starts the best source straight away, like the desktop app. That is the top match for your language, resolution and HDR settings, ranked for what the phone can decode. When resuming, it picks the release you were watching. To choose yourself, use the list button beside Play, long-press an episode, or use Change source in the player. Turn this off in Settings → On demand to always see the list. If no release in your language exists, it plays the best other-language one and says so.
- Requesting sources sends your Real-Debrid key to Torrentio. Configure language, multi-audio, maximum resolution, HDR preference and anime audio in Settings. A warning identifies results in other languages.
- Settings → Appearance has the desktop colour presets, a custom colour, Dark, Light or System, and a true black background. Settings other than logins and keys save as soon as you change them.
- Library holds Continue, My list, Downloads and History. Positions and watched marks are per episode. The next available episode can start after an eight-second countdown. Disable Autoplay next episode in Settings to decide manually. Clearing history leaves your list and downloads intact.
- Use the download icon beside a source for offline viewing of authorized media. Keep the app open. One file downloads at a time. Playback pauses the transfer, which resumes if the server supports it. Interrupted transfers may need to be restarted. Completed files stay in app storage until deleted or uninstalled. The app stores library metadata locally and does not persist signed stream URLs.
- NBA shows today's games, suggested channels, team records, schedules, results, quarter scores and player stats. Refresh for updated scores. Broadcast suggestions use channel names and team information, so regional restrictions or schedule changes can affect availability.

### Differences from desktop

Playback uses the device's codecs and native tracks. Some desktop features need FFmpeg or a running server, so the phone doesn't have them: audio conversion for DTS and TrueHD, sample-aligned backup switching, DVR and scheduled recording, the phone remote, external players, automatic subtitle alignment against the file's own subtitles, and GPU upscaling. Library and history are local to each installation.

## Device checks

With an authorized provider, play a high-motion channel for at least two hours, monitor memory and decoder counts, change channels repeatedly, interrupt Wi-Fi for 15 and 45 seconds, rotate the screen and background/resume. Verify one active player, recovery without overlapping audio, and no provider connection left after Back. Repeat with Android's TS fallback and iOS HLS. Verify voice and picture sync and check the highest stable rendition on each network.
