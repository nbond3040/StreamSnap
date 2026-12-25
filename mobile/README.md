# StreamSnap for iOS and Android

A standalone React Native app. Playback and provider requests run on the device. No desktop, Node process, FFmpeg server or Metro connection is needed by a release build.

## Build

Use Node 22.11+ or 24 and run these commands from `mobile/`. Keep the full checkout because Metro also bundles modules shared with the desktop app from `../src/lib` and `../public`.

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
- `render-test/` runs the app's screens in Node with the native modules replaced by fakes: the film player, the live player (moving to another copy, waiting for a connection, outages), Home, Live TV and appearance. Run `npm install && npm test` there. No emulator is needed.
- If Gradle fails with HTTP 429 from `repo.maven.apache.org`, Maven Central is rate-limiting you. Retry, or point Gradle at the `repo1.maven.org` mirror with an init script in `~/.gradle/init.d/`.

`native/install.js` runs after `npm ci` and adds two files to expo-video, which is then built from source. `native/LiveLine.kt`: how far behind live a channel plays, dead lines noticed after five seconds, a new line at once when the phone changes networks, and how much comes in against how much the channel needs. `native/LiveWay.kt`: Live TV asked for encrypted where the server can, and several lines at once when one is too slow: a piece in parts, or several whole pieces from a server that hands out no parts (most live ones). A further line is kept only if more comes in because of it. `native/check/run.sh` tries the second one on a computer against slow, strict and unreliable servers, with the compiler that a build of the app has left behind.

`withPipActivity.js` lets the activity handle the window changes that picture-in-picture causes, so entering it does not restart the app. The Expo plugin in `withProviderHttp.js` enables native HTTP transport for user-supplied servers. The native setting applies to the app as a whole. StreamSnap checks the per-provider switch before making Xtream requests or opening a live source. Keep HTTPS for other services. The iOS App Transport Security exception may require justification during App Store review.

## Using version 0.7.5

On Android, install the APK over any earlier version with the same package name and signing certificate: logins, favorites, history and downloads stay. Changing a provider's server or username clears only that provider's favorites and recent channels. Uninstalling deletes everything.

The app looks and works like the desktop app. On a phone the places are along the bottom: Home, Live TV, Sports, Discover and Library, with Settings behind the gear. On a tablet, or a phone on its side, they move to the left, and every league you follow has its own place there.

### Live TV

1. In Settings → Live TV, enter the server address with its port, the username and the password, and press **Save**. HTTPS is used unless the address starts with `http://`; then you also have to turn on **Allow HTTP for this provider**, because it sends the login and the picture unencrypted. The switch resets when the address changes. Each provider has a card that shows how many of its connections are in use right now.
2. Add a second provider if you have one. Neither is "the main one": each channel starts on the copy that has been sending the best picture and stopping the least.
3. The Lineup is the numbered list of US networks, the same numbers as on the desktop. The other tabs are Games tonight, Favorites, Recent, a tab per kind of channel, and All channels. All channels leaves out event slots, local stations, 24/7 channels and other countries until you turn on **Show every channel** in its group list, where you can also hide groups. On a tablet the guide is a timeline.
4. Press and hold a channel, or open its menu, for its schedule and to add it to your favorites.

What happens when a channel stops (`liveengine.js`):

- One stream plays at a time and nothing runs beside it, so an account with one connection is enough.
- A hiccup is ridden out. The player starts the same channel again before it looks elsewhere.
- When a stream really dies, the app asks the provider why, and moves to another copy of the same channel or game. It says so, and one tap goes back. A copy that failed isn't tried again for 5 minutes, and it moves at most 4 times in 10 minutes. Settings → Live TV turns this off.
- When a channel comes in slower than it plays (`pace.js`), it is fetched over up to four lines at once: in parts, or several whole pieces side by side where the provider's server hands out no parts. Where more lines bring no more, or the provider refuses them, it goes back to one. If that isn't enough, the app moves to the other provider's copy, then to a lighter one, and says how much comes in and how much is needed. What helped is remembered for two weeks, for Wi-Fi and mobile data separately.
- A provider lists only the last minute or so of a channel. When the next piece is gone from that list before it was fetched, Android's player gives up; the app starts again from where the list is now, without asking or blaming the provider. On mobile data a channel plays about 40 seconds behind live at most, so that its pieces stay on the list longer.
- When a call, the assistant or another app takes the sound, Android pauses the player. The button says so, and after a short interruption the channel or film goes on by itself. A player that stands still although video is loaded is started again after five seconds.
- On mobile data a channel starts on its 720p copy if there is one, and so do movies and shows. A channel that is playing when the phone leaves Wi-Fi moves there too. **Play the sharpest** goes back, and Settings turns it off.
- When every connection of the account is in use, it waits for a free one and starts by itself. After 8 seconds it uses the other provider's copy if there is one.
- When the phone itself has no internet, a card says so. No provider is blamed and it moves nowhere: the same channel goes on by itself. To find out, the app asks three big public name servers whether they answer (`net.js`); nothing about you goes there.
- When nobody answers, a card says so, and the channel starts again by itself as soon as a provider does. Asking takes no connection.

Distance from live is how far behind live a channel plays, and so how much is in hand when a provider or the Wi-Fi drops out: about 55 seconds (Extra stable), 45 (Balanced) or 30 (Close), the same as on the computer. A channel still starts after a second and a half. A provider that lists less than that, or sends the channel as MPEG-TS, sets its own limit. Android plays HLS, or continuous MPEG-TS for a channel that has no HLS. iOS needs HLS.

In the player: held upright, the channels are below the picture; on its side, the info bar has the channel's number, what's on and the controls. Swipe up or down on the picture for the next or previous channel. After a pause it shows how far behind live you are; **Go live** catches up. More has Refresh the stream, the other provider and the other copies. The stream stops when you leave the app, unless picture in picture is on, and starts again when you return.

### Sports

The NBA, WNBA, NFL, college football and basketball, NHL and MLB: pick yours in Settings → Sports. Each has yesterday, today and tomorrow (or the week), teams with their records, schedules and results, and box scores. A game lists the channels that carry it, best picture first; **Watch the best feed** starts the first and keeps the others for when it dies. Home shows the game to watch tonight. Channels are matched by the broadcaster and the team names, so a provider's own naming decides what is found.

### Movies, shows and anime

- Add a Real-Debrid key, a Torrentio link, or both in Settings → Movies & shows. The link is the one from Torrentio's Configure page, starting `https://` or `stremio://`. Your key is added to it if it has none. A setup without a debrid service only offers torrents, which the phone can't play. Looking for sources sends the key or setup to Torrentio.
- Play starts the best source: your language, resolution and HDR choice, ranked for what the phone can decode. Resuming picks the release you were watching. To choose yourself, use the list button beside Play or press and hold an episode. Sources the phone may not decode come last and say why: DTS or TrueHD sound only, Dolby Vision without an HDR10 fallback, AV1.
- If a source fails or never starts, the next one takes over at the same place, up to three times. One that was playing is resumed once first.
- Tap the picture for the controls. Double-tap a side to skip 10 seconds, drag across the picture to look for a place, pinch to fill the screen. Speed runs from 0.5× to 2×. Audio and captions has the file's own tracks and OpenSubtitles in your language: ones made for this exact file come first, timing moves in half seconds, and one made for another frame rate is corrected.
- Tap a person for their other work. Without a key that is their best-known work, checked against each title's credits. A free TMDB key adds the full list, photos and the other films in a series.
- Home has Keep watching (with the next unwatched episode) and My list. Library has those, downloads and history. Downloads run one at a time while the app is open. Watched marks are per episode. No signed stream address is stored.

### With the computer

- Settings → This phone → Connect a computer keeps My list, your place in everything, watched marks and favorite channels the same as in StreamSnap on the computer (there: Settings → Phone → Turn on syncing). The phone looks for the computer on the network, or takes the address the computer shows, and is let in with a six-digit code.
- It syncs when the app comes to the front, a few seconds after something changes, and once a minute while the app is open. Away from home it waits. Changes made on both sides meanwhile are put together title by title, the latest one counting.
- Favorite channels are matched when both have the same provider (server and username). Logins, keys, recent channels and downloads stay on the phone.
- The code: `syncbook.js` (the phone's library as the shared document), `sync.js` (the network), `../src/lib/syncdoc.js` (the rules both apps share).

### Updates

- On Android the app looks for a newer version on StreamSnap's [downloads page](https://github.com/nbond3040/StreamSnap-Downloads/releases/latest) on GitHub a few times a day, says so on Home, and downloads it when you ask (Settings → This phone, where looking by itself can be turned off). Android then asks before it installs, and only accepts an app signed with the same key.

### Appearance

Settings → Appearance has the desktop's colors, a main and second color of your own, dark, light or like the phone, and a true black background. Choices are kept the moment you make them; logins and keys once you press Save.

### Diagnostics

Settings → This phone → Playback diagnostics lists what Live TV and the player did and what it means. Sharing it saves a JSON file without addresses, logins or passwords.

### Differences from desktop

The phone plays with its own decoders. What needs FFmpeg or a running server isn't there: sound conversion for DTS and TrueHD, two providers kept in step side by side, rewinding live TV, recording, the phone remote, external players, automatic subtitle alignment and GPU upscaling.

## Device checks

With an authorized provider, play a high-motion channel for at least two hours, monitor memory and decoder counts, change channels repeatedly, interrupt Wi-Fi for 15 and 45 seconds, rotate the screen and background/resume. Verify one active player, recovery without overlapping audio, and no provider connection left after Back. With two providers, block one and check that the channel moves and says so. Repeat with a channel that only has MPEG-TS, and with HLS on iOS. Verify voice and picture sync and check the highest stable rendition on each network.
