# Android-Background-Player

FM-DX Webserver plugin that adds Android media player controls and keeps audio playing in the background.

**Status: in development (0.1.3, test build).** On a Galaxy S25, Chrome shows the Android media player with title and
Pause (seen with 0.1.1). Samsung Internet does not show it yet; the cause is not known. Playback with the screen locked
has not been confirmed. See the [phone test](docs/PHONE_TEST.md) and the [lab results](docs/LAB_RESULTS.md).

## How it works

The standard FM-DX player decodes audio in JavaScript and plays it through Web Audio. This plugin adds a second,
optional mode that plays the server's existing MP3 stream through a regular `<audio>` element, which Android
browsers can keep playing and show in the system media controls.

| Mode | Audio path | Use |
| --- | --- | --- |
| Background: off (default) | Original player: native MP3 or the OPUS plugin, unchanged | Tuning, low delay |
| Background: on | Native MP3 encoder → HTTP → `<audio>` | Listening with the screen off |

- Works with the native FM-DX audio engine. The OPUS plugin is optional and is not modified.
- Shows the image of the Station Logo plugin in the media controls, when that plugin is installed.
- Starts no additional encoder and changes no FM-DX file.
- If the server part is missing or the core is not compatible, the switch disappears and the original player stays in use.

## Installation

1. Copy the contents of `plugins/` into the `plugins/` folder of FM-DX Webserver.
2. Restart the server, enable **Android Background Player** in the admin panel, then restart it again.
3. Open the receiver on an Android phone, tap **Background: off** above the bottom bar to turn it on, then tap Play.

To remove it, disable the plugin, delete `AndroidBackgroundPlayer.js` and `AndroidBackgroundPlayer/`, and restart.

## Limitations

- Audio is MP3 in this mode, also when the OPUS plugin is active, and its delay is longer.
- Equalizer, VU meter, analyser and recorder plugins that read the original player get no signal in this mode.
- The switch appears only in Android browsers. Add `?abpDebug=1` to the address to show it elsewhere and to add a
  **Save log** button. The log holds timings, events and the browser identification; it has no addresses or RDS text.
- In Samsung Internet, enable **Useful features > Background play** in the browser first.
- The station name in the media controls may become outdated while Android suspends the page.

## Server limits

`GET /android-background-player/live.mp3` applies the FM-DX ban lists, refuses embedding from other sites, and allows
50 listeners in total and 4 per public address. A client more than 16 seconds behind is disconnected. Embedding cannot be detected on plain
HTTP behind a proxy that does not send `X-Forwarded-Host`. Like the
FM-DX audio WebSocket, the stream needs no login, so any player that knows the address can open it.

## Development

`npm test` runs the test suite with Node.js 20 or newer. There are no dependencies.
