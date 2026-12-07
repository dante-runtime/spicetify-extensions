# Spicetify extensions

## shuffle++.js — true shuffle for Spotify

Spotify's client queue is a rolling ~80-track window refilled from the playlist context, so any
one-shot "true shuffle" only shuffles the first 80 tracks and then falls back to playlist order.
Shuffle++ keeps the whole permutation and rewrites the queue window on every track change.

**Timing** (3389-track Liked Songs context, measured over CDP): Fisher-Yates 0.3 ms, track fetch
0.7–1.5 s, queue write 0.2 s when the client is idle and up to several seconds right after a context
switch because the client is busy loading the new context. The URI list is cached in localStorage for
30 min, so re-shuffling the same playlist skips the fetch.

Usage: right-click a playlist / album / artist -> **Play with Shuffle++**.
Liked Songs: right-click any track on the Liked Songs page.
Off switch: Spotify menu -> **Shuffle++: stop**.
Script hook: `window.__shufflepp` -> `start(uri)`, `stop()`, `state()`;
`window.__shuffleppTiming` holds the last start's timings.

### Install (Arch / /opt/spotify + spicetify-cli)

```bash
CFG=$HOME/.config/spicetify
install -m 644 shuffle++.js "$CFG/Extensions/shuffle++.js"
sudo install -m 644 -o "$USER" shuffle++.js /opt/spotify/Apps/xpui/extensions/shuffle++.js
# add before </body> in /opt/spotify/Apps/xpui/index.html:
#   <script defer src='extensions/shuffle++.js'></script>
# append to extensions = in $CFG/config-xpui.ini, pipe-separated:
#   extensions = hires-cover.js|shuffle++.js
```

Do not run `spicetify config extensions <file>` (it replaces the list) and do not run
`spicetify apply` if `CustomApps/marketplace` is empty (it drops the Marketplace app).

Requires Spotify desktop + Spicetify. Uses the private `PlayerAPI._queue._client.setQueue` API, so a
Spotify update can break it; failure mode is "does nothing".

## queue-fix.js — makes "Add to queue" work at all

Spotify 1.3.8.620 sends a one-track add through the player-service `AddToQueue` RPC. That RPC
resolves without error and changes nothing when the client has no live playback session (paused, idle
after suspend, stale `playbackId`) — the button looks dead and no toast appears. Multi-item adds take a
different path (rebuild `nextTracks` + `setQueue`) and always work.

This extension patches `PlayerAPI.addToQueue` and the queue handle's `addToQueue` so every add takes the
working path: splice `createQueueItem({uri}, true)` in after the last `provider === "queue"` entry and
write the window back with `setQueue`. The native method stays as a fallback.

Loaded dynamically by `shuffle++.js` (`document.createElement("script")`), because a static tag added
to `xpui/index.html` is not reliably picked up on a cold start — the app can serve a cached document and
cached JS. After any extension edit, Ctrl+R in Spotify once.

Both extensions are wrapped in IIFEs: top-level names share one global scope, and two files each
declaring `function boot()` silently kill each other's init.

```bash
install -m 644 queue-fix.js "$CFG/Extensions/queue-fix.js"
sudo install -m 644 -o "$USER" queue-fix.js /opt/spotify/Apps/xpui/extensions/queue-fix.js
# extensions = hires-cover.js|shuffle++.js|queue-fix.js
```
