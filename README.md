# StreamSnap

A Stremio-style streaming app for Linux that uses **Torrentio + Real-Debrid** and automatically picks the best stream **at each available resolution**, **only in your native language**.

It runs as a desktop app: a small Node server on `127.0.0.1` shown in a native Electron window (after `npm install`). Without Electron it falls back to a Chromium/Chrome/Brave/Edge `--app` window, then your default browser. Closing the window quits the app.

**Install ffmpeg** (`sudo apt install ffmpeg`) for the best experience: it lets StreamSnap check each file's real audio tracks, play the track in your language, and convert audio/video formats browsers can't play (AC3/DTS audio, HEVC video) on the fly.

## Run

```sh
npm install                     # once: installs Electron for the native window with the app icon (optional)
node bin/streamsnap.js          # needs Node 20+
./packaging/install.sh          # optional: app-menu launcher + `streamsnap` command
```

Open Settings and enter your Real-Debrid API key (https://real-debrid.com/apitoken). Torrentio has no separate API key: its settings live in its URL, so the key goes into the Torrentio request. If you already have a customised Torrentio install URL, paste it into "Torrentio config URL".

## Install a package

Each package bundles Electron, so it needs no Node.js. Build them yourself (or take them from the *Build packages* workflow artifacts):

```sh
sh packaging/rpm/build.sh                                    # Fedora/RHEL: dist/rpm/RPMS/x86_64/streamsnap-*.rpm  (sudo dnf install ./streamsnap-*.rpm)
APPIMAGETOOL=/path/to/appimagetool sh packaging/appimage/build.sh   # dist/StreamSnap-*-x86_64.AppImage
flatpak-builder --user --install --force-clean build-dir packaging/flatpak/io.github.nbond3040.StreamSnap.yml
```

The Flatpak builds its own ffmpeg; for the RPM and AppImage install `ffmpeg` (Fedora: RPM Fusion's `ffmpeg`) for format conversion, Live TV and DVR.

## Features
- Automatic re-sync: after every skip (and every few seconds) the player compares each displayed frame with the playback clock; if the picture lags it flushes the decoder, then restarts the stream at the same spot, then suggests a lighter quality. `Y` (or the quality menu) re-syncs on demand
- Anime (Discover → Anime): Kitsu catalog with Trending / Popular / Airing / Top rated, genres and search; every cover is marked SUB and/or DUB, and a Subbed / Dubbed filter narrows the list. Releases come from Torrentio's anime providers. In the player a SUB/DUB button (or `A`) switches between Japanese audio with the file's own subtitles and the dub, at the same quality and the same moment. Seasons are folded into one entry per franchise (Season 2, 3… appear on its page with the films and OVAs listed as related). Settings → Anime audio sets the default
- Diagnostics (Settings → Diagnostics): a rolling log of stalls, what the provider was delivering, server freezes and background work at the time, with a summary of the last 24 hours and a report to save and send when playback misbehaves. Addresses, keys and passwords are never recorded
- Controller support (PS5 DualSense or any standard gamepad, wired or Bluetooth): d-pad/stick to navigate, ✕ select, ○ back, △ play, □ search, L1/R1 tabs; full player and Live TV controls; an on-screen keyboard opens when you press ✕ on a text field. Press any button once after launch so the window sees the controller
- Cast and director names on a title's page are links: click one to see everything else they're credited on (movies and series, filterable by directing / acting / writing). With a TMDB key in Settings this is their complete filmography with photo and bio; without one it falls back to Cinemeta's best-known credits
- Calendar: episodes of series in your library plus NBA games (schedule and live scores from ESPN). Click a game for tip-off time, score and the best channel from your Live TV provider to watch it on (highest quality first), with one-click recording
- Downloads for offline viewing (button next to each stream) and a Downloads page; downloads pause while anything is playing so they can never cause buffering
- DVR: record a live channel now (30 min / 1 h / 2 h / this programme) or schedule a programme from the channel guide; recordings play from the Downloads page
- "N new" badges on series with aired episodes you haven't watched, and an Autoplay-next-episode setting with a cancellable countdown
- Catalogs, search, genres and series/episode browsing (Cinemeta, the same metadata source as Stremio)
- Per-resolution auto-selection (4K / 1080p / 720p / 480p), with alternatives per resolution
- Native-language filter: Torrentio language flags, release-name fallback, optional multi/dual-audio, English untagged handling
- Only Real-Debrid-cached streams by default (instant start); CAM/screener releases dropped; HDR policy; oversized-file penalty
- Built-in player: switch quality mid-playback (swaps the underlying stream and keeps your position), captions off by default with a CC menu, an episode/season sidebar, and an "Up next" countdown at the end of an episode when Autoplay next is on
- Seven colors, each in dark, light or system mode (Settings → Appearance), cover-art "+" to add to your library, and every available stream is shown (labelled with its audio language) when nothing exists in your language
- Live TV (Settings → Live TV): connect an Xtream Codes IPTV service, browse channels by category, search, favorite, see what's on now, and channel-surf with ↑/↓. Needs ffmpeg; your login stays on the server side and never reaches the page
- Live TV plays through a buffered feed: a few seconds in hand, a dropped provider connection is replaced and joined on without restarting the channel, and playback eases a few percent slower or faster to stay near the live edge
- Enhance for Live TV (the HD+ button in the player, or `U`): channels with fewer lines than your screen (720p, 1080i on a 1440p/4K display) are cleaned of compression noise, enlarged and gently sharpened on the graphics card (hqdn3d, then ffmpeg's libplacebo filter on Vulkan with a contrast-adaptive sharpening shader, then NVENC) instead of by the browser. Offered only when a startup test passes (NVIDIA encoder + libplacebo); steps down or pauses itself if the card can't keep up
- Video conversion on an NVIDIA graphics card (NVDEC + NVENC) when available, with automatic fallback to the processor; each file's start and index are kept in memory so starts and skips cost one request to the provider

- Optional external playback in mpv or VLC
- Audio verification: with ffmpeg installed, candidates whose audio tracks are all in another language are dropped
- Movie pages list the rest of their franchise (sequels, prequels, spin-offs) when you add a free TMDB API key in Settings
- Subtitles in your language (OpenSubtitles addon), library, continue-watching with resume, watched marks
- Keys stay on the server and in `~/.config/streamsnap/config.json` (mode 0600); the browser never sees them

## Third-party
- `src/shaders/streamsnap-cas.glsl` implements AMD FidelityFX Contrast Adaptive Sharpening (MIT licence).

## Test
`npm test`
