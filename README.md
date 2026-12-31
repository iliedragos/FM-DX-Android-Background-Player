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

## How to

### Install

1. Download this repository (**Code > Download ZIP**) and extract it.
2. Copy the contents of its `plugins/` folder into the `plugins/` folder of FM-DX Webserver. You should have
   `plugins/AndroidBackgroundPlayer.js` and the folder `plugins/AndroidBackgroundPlayer/`.
3. Restart FM-DX Webserver.
4. Open the admin panel, enable **Android Background Player** in the plugin list and save.
5. Restart FM-DX Webserver again. The console should show
   `[Android Background Player] Native MP3 stream available at /android-background-player/live.mp3`.

### Listen on the phone

1. Open the receiver in an Android browser. The switch is at the bottom right, above the bottom bar.
2. Tap **Background: off** so that it shows **Background: on**. The browser remembers this choice.
3. Tap **Play**. Audio starts after about two seconds.
4. Open the notification panel. The player shows the station, RadioText, the station logo and Pause.
5. To return to low-delay audio, for example while tuning, tap **Background: on** again.

### Update

Replace the same files with the new ones, restart FM-DX Webserver and reload the page on the phone.
See the [changelog](CHANGELOG.md).

### Remove

Disable the plugin in the admin panel, delete `AndroidBackgroundPlayer.js` and `AndroidBackgroundPlayer/`, and restart.

### If something does not work

| Problem | What to check |
| --- | --- |
| No **Background** switch | Use an Android browser. Restart the server after enabling the plugin and look for the console line above. |
| No player on a computer | Expected. The notification player is an Android feature. |
| No audio with Background on | Open `/android-background-player/live.mp3` on the receiver's address. If it does not play, check the server or its proxy. |
| No player in Samsung Internet | Known issue, not solved. Enable **Useful features > Background play** and the browser's **Media** notifications, or use Chrome. |
| Station logo missing | Install the Station Logo plugin. Unknown stations show the FM-DX image. |
| Something else | Add `?abpDebug=1` to the address, repeat the problem, tap **Save log** and attach the file to an issue. |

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
