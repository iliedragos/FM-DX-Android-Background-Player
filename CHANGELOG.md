# Changelog

## 1.0.1 - 2026-12-31

- FM-DX Webserver 1.3.9 and older no longer stops when the plugin is enabled. The plugin stays inactive there.
- Listeners are no longer refused while the FM-DX ban list service (fmdx.org) does not answer.
- Level meters and analysers of other plugins fall to zero in background mode, instead of freezing on the last reading.
- Browsers block other sites from playing the stream on plain HTTP too.
- IPv6: the listener limit counts networks (/64) instead of single addresses, and local addresses are recognised.
- The page is recognised as its own site behind a proxy that forwards the host name with the default port.
- A temporary proxy error while the page loads no longer removes the Background switch.
- IPv6 addresses are recognised in every spelling, for bans, limits and local addresses.
- Requests that wait for the ban list check count towards the listener limits.

## 1.0.0 - 2026-12-31

First stable release.

- Android media controls with station name, RadioText, station logo, Play and Pause.
- Audio continues in the background, in Chrome and Samsung Internet.
- Works with the native FM-DX audio engine and with the OPUS plugin, without changes to either.
- Bans, listener limits and slow client handling on the server.

## 0.1.5 - 2026-12-31

- The station name and logo appear as soon as playback starts, instead of the frequency for the first seconds.
- Station details are collected from page load, also while background mode is off.
- After retuning, the name of the previous station is never shown.

## 0.1.4 - 2026-12-31

- Resuming from the notification no longer closes and reopens the Android player: the previous player stays until the
  new live connection is audible. Reconnecting while playing works the same way.
- The Android player also appears in Samsung Internet.

## 0.1.3 - 2026-12-31

- Station name, RadioText and logo are sent to the media controls together, after they stay unchanged for 5 seconds,
  and at most every 20 seconds for the same station. This stops the repeated restarts of the scrolling text.
- Only the RadioText message on air is shown, instead of both RadioText buffers joined.

## 0.1.2 - 2026-12-31

- The image of the Station Logo plugin appears in the media controls.
- The Background switch moved to the bottom right, where the OPUS badge does not cover it.
- The slow client limit follows the configured bitrate: 16 seconds of audio instead of a fixed 256 KiB.
- The audio element is attached to the page.

## 0.1.1 - 2026-12-31

- Forged forwarded addresses can no longer bypass bans and listener limits.
- Network bans are applied to connected listeners too, and a failed or slow ban check cannot stop or block the server.
- Pages from other sites cannot embed the stream, except where the README describes that this cannot be detected.
- Long reconnection delays are no longer cancelled by the stall check, and a recovered stream is not interrupted.
- Repeated Play commands from Android no longer restart the audio.

## 0.1.0 - 2026-12-31

- First version: optional background mode that plays the native FM-DX MP3 stream through an audio element, with
  Android media controls. Works with and without the OPUS plugin and changes no FM-DX file.
