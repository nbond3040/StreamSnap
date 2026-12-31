# StreamSnap

This local fork targets **Linux and Windows** with Electron and **iOS and Android** with a [standalone mobile client](mobile/README.md). See the mobile guide for platform requirements and feature differences.

The desktop app uses **Torrentio + Real-Debrid** and automatically picks the best stream **at each available resolution**, **only in your native language**.

It runs as a desktop app: a small Node server on `127.0.0.1` shown in a native Electron window (after `npm install`). Without Electron it falls back to a Chromium/Chrome/Brave/Edge `--app` window, then your default browser. Closing the window quits the app.

**Install ffmpeg** (`sudo apt install ffmpeg`) for the best experience: it lets StreamSnap check each file's real audio tracks, play the track in your language, and convert audio/video formats browsers can't play (AC3/DTS audio, HEVC video) on the fly.

## Desktop setup

Windows x64 users can extract the entire portable ZIP and run StreamSnap.exe. FFmpeg comes with it (in `resources\ffmpeg`), so Live TV, DVR and format conversion work without installing anything; the first start adds StreamSnap to the Start menu. Settings and data live in `%APPDATA%\StreamSnap`. VLC and mpv are found where their installers put them (Program Files), and an FFmpeg installed with winget, Scoop or Chocolatey is found too. RTX Video Super Resolution on Windows comes from NVIDIA's driver: turn on Super Resolution under RTX Video Enhancement in the NVIDIA app (on Linux it's `bin/install-vsr.sh`).

To build the ZIP from the repository after `npm ci`: `npm install --no-save --package-lock=false resedit` (gives StreamSnap.exe its icon and name), then `python packaging/windows.py` (`--no-ffmpeg` leaves FFmpeg out). The script verifies the Windows Electron archive against the installed package checksums and the FFmpeg build (BtbN's, the shared GPL 9.1 build) against its release's checksums. The ZIP is unsigned. The Windows workflow (`.github/workflows/windows.yml`) runs the tests on Windows, builds the ZIP and starts the packaged app. The release workflow (`release.yml`) builds every package; pushing a tag with package.json's version (`v0.3.0`) publishes them as a GitHub release with that version's part of `NEWS.md`, which is where the apps look for updates.

On Linux install ffmpeg with your package manager. For a source checkout on either platform use Node 22.11+ or 24. The launcher installation command below is Linux-only.

## Run

```sh
npm ci                          # once: installs Electron for the native window with the app icon (optional)
node bin/streamsnap.js          # needs Node 22.12+
./packaging/install.sh          # optional: app-menu launcher + `streamsnap` command
```

Open Settings and enter your Real-Debrid API key (https://real-debrid.com/apitoken). Torrentio has no separate API key: its settings live in its URL, so the key goes into the Torrentio request. If you already have a customised Torrentio install URL, paste it into "Torrentio config URL".

## Install a package

Each package bundles Electron, so it needs no Node.js. Finished ones, with the Windows ZIP and the Android app, are on the [downloads page](https://github.com/nbond3040/StreamSnap-Downloads/releases/latest), a public repository of its own; the one with the code is private. To build them yourself:

```sh
sh packaging/rpm/build.sh                                    # Fedora/RHEL: dist/rpm/RPMS/x86_64/streamsnap-*.rpm  (sudo dnf install ./streamsnap-*.rpm)
APPIMAGETOOL=/path/to/appimagetool sh packaging/appimage/build.sh   # dist/StreamSnap-*-x86_64.AppImage
flatpak-builder --user --install --force-clean build-dir packaging/flatpak/io.github.nbond3040.StreamSnap.yml
```

The Flatpak builds its own ffmpeg; for the RPM and AppImage install `ffmpeg` (Fedora: RPM Fusion's `ffmpeg`) for format conversion, Live TV and DVR.

## Features
- Automatic re-sync: after every skip (and every few seconds) the player compares each displayed frame with the playback clock; if the picture lags it flushes the decoder, then restarts the stream at the same spot, then suggests a lighter quality. `Y` (or the quality menu) re-syncs on demand
- Anime (Discover → Anime): Kitsu catalog with Trending / Popular / Airing / Top rated, genres and search; every cover is marked SUB and/or DUB, and a Subbed / Dubbed filter narrows the list. Releases come from Torrentio's anime providers. In the player a SUB/DUB button (or `A`) switches between Japanese audio with the file's own subtitles and the dub, at the same quality and the same moment. The catalog lists every season as a title of its own; here an anime is one show with all its seasons (`public/animeshow.js`, `src/lib/animeshows.js`): once in lists, search and your library, next season after the last episode of one, films and OVAs listed as related. Settings → Anime audio sets the default
- Diagnostics (Settings → Diagnostics): a rolling log of stalls, what the provider was delivering, server freezes and background work at the time, with a summary of the last 24 hours and a report to save and send when playback misbehaves. Addresses, keys and passwords are never recorded
- Your own Home (Settings → Home, or Customize on Home): a small live preview of Home beside the sections you can put on it. Drag one on, drag them into order, drag one off (or click, or use each section's buttons). It starts with a carousel of popular movies and TV shows, Continue watching, Popular TV shows and Popular movies; there's also new episodes, your library, tonight's game, today's games, your channels right now, anime, and a row for any genre
- Your own menu: drag the icons in the menu on the left into any order (Alt+↑/↓ with the keyboard)
- Controller support (PS5 DualSense or any standard gamepad, wired or Bluetooth): d-pad/stick to navigate, ✕ select, ○ back, △ play, □ search, L1/R1 tabs; full player and Live TV controls; an on-screen keyboard opens when you press ✕ on a text field. Press any button once after launch so the window sees the controller
- Cast and director names on a title's page are links: click one to see everything else they're credited on (movies and series, filterable by directing / acting / writing). With a TMDB key in Settings this is their complete filmography with photo and bio; without one it falls back to Cinemeta's best-known credits
- NBA tab: today's games as matchup cards in the teams' colours, with live and final scores on the card; click one for the best channel to watch it on from your Live TV provider (ranked by measured picture quality, the other channels in a collapsed list, one-click recording), or for the box score once it's over. Below, all 30 teams: each has its record and every game this season, and any played game opens its box score (line score, every player's stats). Data from ESPN's public NBA service
- Downloads for offline viewing (button next to each stream) and a Downloads page; downloads pause while anything is playing so they can never cause buffering
- DVR: record a live channel now (30 min / 1 h / 2 h / this programme) or schedule a programme from the channel guide; recordings play from the Downloads page
- "N new" badges on series with aired episodes you haven't watched, and an Autoplay-next-episode setting with a cancellable countdown
- Catalogs, search, genres and series/episode browsing (Cinemeta, the same metadata source as Stremio)
- Per-resolution auto-selection (4K / 1080p / 720p / 480p), with alternatives per resolution
- Native-language filter: Torrentio language flags, release-name fallback, optional multi/dual-audio, English untagged handling
- Only Real-Debrid-cached streams by default (instant start); CAM/screener releases dropped; HDR policy; oversized-file penalty
- Built-in player: switch quality mid-playback (swaps the underlying stream and keeps your position), captions (see below), an episode/season sidebar, a Next episode button (N), a Skip intro button (S) while a show's opening plays (found by the file's chapters, or by its sound: wherever it comes in an episode; for the first episode of a show you watch, the beginning of the next one is listened to as well, to tell what the two have in common; no button when it isn't recognized), a card that offers the next episode when the credits start (found by the file's chapters, by the sound of the ending song, else by where you went on in earlier episodes), and an "Up next" countdown at the end of an episode when Autoplay next is on
- Captions: the ones inside an MKV are taken from the video as it passes through on its way to the player (`src/lib/mkvsubs.js`), so they are there at once wherever you jump and cost no extra download. Styled anime captions are drawn as made, with the file's own fonts; Blu-ray and DVD picture captions are shown too. The whole dialogue in your language is picked, not a "Signs & Songs" track (`src/lib/subpick.js`). Downloaded captions are lined up with the lines inside the file when their timing is off. Whether captions are on is remembered; when the sound isn't in your language they come on by themselves
- Seven colors, each in dark, light or system mode (Settings → Appearance), cover-art "+" to add to your library, and every available stream is shown (labelled with its audio language) when nothing exists in your language
- Live TV (Settings → Live TV): connect an Xtream Codes IPTV service, browse channels by category, search, favorite, see what's on now, and channel-surf with ↑/↓. Needs ffmpeg; your login stays on the server side and never reaches the page
- Sync with the phone app (Settings → Phone → Turn on syncing; on the phone Settings → This phone → Connect a computer): your library, your place in movies and shows, what you've watched and your favorite channels are the same on both, removals included; whatever changed last counts. The phone finds the computer on the home network and is connected once with a six-digit code. With several computers the phone carries it from one to the next, along with Home's sections and the order of the menu. There is no account and nothing leaves the house; the two talk without encryption, so use it on a network you trust. Logins and keys are never sent: a favorite channel's provider is only named by a fingerprint
- Phone remote (Settings → Phone): scan the QR code and your phone becomes a remote, no app needed: what's playing with play/pause, ±30 s, seeking, volume, captions, fullscreen and channel up/down; browse Continue watching, your library and search to start movies and episodes on the PC; Live TV channels; today's NBA games (the best channel starts on the PC). Pairing by QR code or a 6-digit code, local network only, phones can be forgotten in Settings
- Live TV fetches channels as segmented HLS when the provider offers it (a dropped request resumes at exactly the next segment, failed segments are fetched again), falling back to the continuous stream per channel; Settings → Live TV → Distance from live sets how much is kept ready: Close plays about 30 s behind live, Balanced 45 s, Extra stable 55 s (most of that is in hand, so a gap at the provider or in your Wi-Fi passes unseen)
- The picture plays exactly as the provider sends it; only a format the window can't show, 60 fps on a computer that can't keep up, or a channel the AI enlarges is converted. The better provider for a channel plays first. A copy that is refused, gone or not on yet gives way to the next one at once, and the broadcast you picked comes before anything else: another one (found out by its sound) only stands in when the picture would stop, the player says so, and it goes back by itself when yours answers again. When nothing answers, StreamSnap asks every few seconds (without taking a connection) and starts the channel again by itself
- Updates itself: a few times a day it looks on GitHub for a newer version (Settings → General → Updates, where that can be turned off). When there is one, an Update icon appears in the menu, with what's new and one button that installs it and starts StreamSnap again; nothing is installed without that click, and never in the middle of something playing or recording. A source checkout steps forward with git and gets a new Electron if it needs one (your own changes are never thrown away); the code is private, so that computer has to be signed in to GitHub once (`gh auth login`, HTTPS, and yes to authenticating Git); the Windows folder is replaced from the newest release on the downloads page, checked against its SHA-256. RPM, AppImage and Flatpak link to the download
- Knows your own internet from the provider's: when Live TV stops arriving, StreamSnap asks whether the router and three public name servers (1.1.1.1, 8.8.8.8, 9.9.9.9) can still be reached (a connection is opened, nothing is sent) and how strong the Wi-Fi is. If it's the home connection, it says so, plays what is in hand and goes on with the next piece when it's back, instead of moving to another provider
- Rewind live TV (Settings → Live TV → Rewind): the channel you're watching is kept on disk while you watch, 2 hours by default (about 4 GB an hour, never the last 3 GB of the disk). Pause (Space, ✕ on a controller), go back and forward 15 seconds (J / L, L2 / R2), drag along the programme, start it over (Home) from when you tuned in, and go live again (End). It carries on across a move to the other provider and a dropped connection, survives restarting the channel or half an hour on another one, and is deleted when StreamSnap closes
- Live TV plays through a buffered feed: a few seconds in hand, a dropped provider connection is replaced and joined on without restarting the channel, and playback eases a few percent slower or faster to stay near the live edge
- Two Live TV providers (Settings → Live TV → Add a second provider): both providers' channels in one list. Each network's Lineup row, each game in Events and each NBA game card pick the best copy from either provider, and while you watch, the same channel or game is kept ready on the other one (Backup stream). If the one you're watching stops or keeps stalling, playback moves to the other at the same moment: the two are lined up by their sound, so nothing is skipped or replayed. The player shows which provider is playing; B (or the ⇄ button) switches by hand
- Video conversion on an NVIDIA graphics card (NVDEC + NVENC) when available, with automatic fallback to the processor; each file's start and index are kept in memory so starts and skips cost one request to the provider

- Optional external playback in mpv or VLC
- Audio verification: with ffmpeg installed, candidates whose audio tracks are all in another language are dropped
- Movie pages list the rest of their franchise (sequels, prequels, spin-offs) when you add a free TMDB API key in Settings
- Subtitles in your language (OpenSubtitles addon), library, continue-watching with resume, watched marks
- Keys, usernames and passwords are encrypted: the key to them is held by the system's password storage (KWallet or GNOME Keyring on Linux, the Windows account on Windows), so `~/.config/streamsnap/config.json` or a copy of it shows none of them. On a computer without password storage they stay in that file, readable only by your account, and Settings → Accounts says so. The window never sees them either way

## Third-party
- `public/vendor/jassub`: JASSUB 1.8.8 (libass for the browser), MIT license; the licenses of the libraries inside it (libass, FriBidi, FreeType, HarfBuzz and others) are in `COPYRIGHT` there.
- The phone app draws styled captions with `io.github.peerless2012:ass-kt` 0.5.1 (libass for Android), MIT license; inside it are libass (ISC), FriBidi (LGPL 2.1), FreeType (FTL), HarfBuzz (MIT), Fontconfig (MIT) and libunibreak (zlib).
- `public/vendor/qrcode.js`: QR Code Generator for JavaScript by Kazuhiko Arase, MIT licence (header kept in the file).

## Test

Run `npm test`. `xvfb-run -a node packaging/stream-check.js out node_modules/electron/dist/electron --no-sandbox desktop/main.cjs` plays bad streams in the real app (one to three minutes; every release has to pass it on Linux and Windows). For a three-minute Live TV integration test on Linux, install Playwright locally (`npm install --no-save --package-lock=false playwright`), install Chromium and FFmpeg and run `node test/live-soak.js`. Set `CHROMIUM` if its path differs from /usr/bin/chromium. The test uses generated video and a local rolling HLS playlist, pauses for 70 seconds, forces a stream restart and checks playback progress, buffered duration and session cleanup.

Pausing and going back in Live TV reads from the tape on disk (`src/lib/livetape.js`: what the provider sent, in files of a minute, in `~/.cache/streamsnap/rewind` or `%LOCALAPPDATA%\StreamSnap\rewind`). With Rewind off, a long pause keeps a moving window in memory instead, and playback resumes closer to live.
