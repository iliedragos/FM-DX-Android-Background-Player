# Lab results, 0.1.4

31 December 2026. Real FM-DX Webserver processes on Linux with a generated audio source and no tuner. Browser: headless
desktop Chrome 159 with an Android user agent. **This is not a phone test.** It cannot confirm background playback,
the lock screen, the Android media controls or audible quality. On a phone, Chrome has shown the media player with
title and Pause (0.1.1, Galaxy S25); the remaining phone steps are open.

| Check | FM-DX 1.4.2 native | FM-DX 1.4.2 + OPUS 1.6.9 | FM-DX 1.4.0 native |
| --- | --- | --- | --- |
| Standard player before and after | MP3 | Opus | MP3 |
| Background mode plays, original audio socket closed | Yes | Yes | Yes |
| After 20 switches: open AudioContext / audio sockets | 1 / 1 | 1 / 1 | 1 / 1 |
| Open AudioContext after Stop | 0 | 0 | 0 |

Each count of 20 switches ended in standard mode while playing, so one context and one socket are expected.

## Timing (FM-DX 1.4.2, measured with 0.1.0)

A tone burst every 4 s, locked to the clock, was detected in the browser before the audio output device.

| Measurement | Native, off | OPUS, off | Background on |
| --- | --- | --- | --- |
| Tone bursts | 32 | 32 | 119 |
| Latency, median | 449 ms | 383 ms | 2142 ms |
| Latency, 95th percentile | 449 ms | 430 ms | 2154 ms |
| Start time (tap to `playing`) | not measured | not measured | 2.05 to 2.11 s |
| Latency change, first 10 to last 10 bursts | +8 ms | -52 ms | +12 ms in about 8 min |

Element clock drift in background mode was 11 ms over 428 s. The planned 30-minute run has not been done.

## Failure handling

| Check | Result |
| --- | --- |
| Pause for 310 s, then Play through the registered media handlers (0.1.0) | Resumed on a new live connection |
| Resume, as seen by the operating system (Chrome on Linux, 3 times) | Paused to Playing directly; 0.1.3 closed the player for about 2 s |
| Server stopped and restarted | Recovered automatically after 2 retries |
| Plugin enabled without its server part | Switch hidden, original player works |
| Slow client (automated test) | Disconnected; the other listener received every byte |
