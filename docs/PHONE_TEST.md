# Phone test

Open the receiver with `?abpDebug=1`. In Samsung Internet, first enable **Useful features > Background play**. Repeat in Chrome and Samsung Internet, first without and then with the OPUS plugin.

| # | Step | Pass when |
| --- | --- | --- |
| 1 | Turn Background on, tap Play, listen for 30 s | One clean audio source |
| 2 | Open the notification panel | Player visible with a Pause button |
| 3 | Open another app for 60 s | No interruption |
| 4 | Lock the screen for 2 min | No interruption |
| 5 | Pause from the lock screen, keep it locked for at least 5 min, then Play | Current broadcast resumes |
| 6 | Return to the page | No echo, no second source |
| 7 | Tap **Save log** and keep the file | |

Steps 2 to 5 decide whether development continues. Longer runs, calls, Bluetooth and artwork follow after they pass.
