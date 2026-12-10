# Live tests

These scripts drive a real Spotify client over the DevTools protocol and assert on what the player
actually does. Nothing here is mocked.

## Setup

1. Package the extension into Spotify: `spicetify apply`, then launch Spotify with a debug port:

   ```bash
   /opt/spotify/spotify --ozone-platform=x11 --remote-debugging-port=9222 \
     --disable-background-timer-throttling
   ```

2. For a visible GUI session you need the real session environment; read it off a live GUI process
   instead of guessing:

   ```bash
   pid=$(pgrep -u "$USER" -f plasmashell | head -1)
   tr '\0' '\n' < /proc/$pid/environ | grep -E '^(DISPLAY|WAYLAND_DISPLAY|XAUTHORITY|DBUS_SESSION_BUS_ADDRESS)='
   ```

3. A hidden renderer throttles `setTimeout` to about one call per minute, which turns every wait in
   these tests into nonsense. Either bring the window to the front or keep
   `--disable-background-timer-throttling` on the launch.

## Running

```bash
node cdp-eval.js "$(cat suite.js)"       # full behavioural suite
node cdp-eval.js "$(cat realistic.js)"   # start + five normal skips, no abuse
node cdp-eval.js "$(cat jump.js)"        # forward jump out of the queue
node cdp-method.js Page.bringToFront '{}'  # arbitrary CDP call, for raising the window
```

Each prints a JSON object with `pass` and `fail` arrays. `suite.js` covers start, ordered advances,
forward jump, rapid skipping, manual queue adds, and the remote-device guard.

## Notes

- The suites hardcode playlist uris from the machine they were written on; swap them for any long
  playlist you own. `1NsLXe9qBUE11g5v0q561z` (2751 tracks) is the interesting case — anything under
  ~80 never exercises the window cap.
- Tests start real playback. They are loud.
- `location.reload()` between runs is a valid way to exercise session resume: the permutation is
  restored from `trueshuffle:v1` and the queue should come back unchanged.
- If a run leaves the client in a strange state (writes merging instead of replacing), restart the
  app. The queue model lives in the player service, not the renderer, so reloading the page alone does
  not reset it.
