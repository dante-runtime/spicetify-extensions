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
