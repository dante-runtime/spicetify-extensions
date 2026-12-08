# Spicetify extensions

[![made with AI](https://img.shields.io/badge/made_with-AI-8b5cf6?style=flat-square)](https://github.com/topics/made-with-ai)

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

Standard CLI path — `config extensions` appends (verified on spicetify-cli 2.46.7), `apply` copies the
files and rewrites `index.html`:

```bash
CFG=$HOME/.config/spicetify
install -m 644 shuffle++.js "$CFG/Extensions/shuffle++.js"
spicetify config extensions shuffle++.js
spicetify apply
```

`spicetify config extensions` with no value prints the current list. Before applying, back up
`/opt/spotify/Apps/xpui/{index.html,extensions}` and check `ls "$CFG/CustomApps"` against `custom_apps`
in the ini — a listed custom app with no source directory is the only thing `apply` can drop.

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

Loaded by its own `<script>` tag, independent of `shuffle++.js` — the two extensions solve different
problems and neither depends on the other.

```bash
install -m 644 queue-fix.js "$CFG/Extensions/queue-fix.js"
spicetify config extensions queue-fix.js
spicetify apply
```

Both extensions are wrapped in IIFEs: top-level names share one global scope, and two files each
declaring `function boot()` silently kill each other's init.

Diagnosis traps, in order of how much time they cost:

- **A failed single add is buffered, not dropped.** Spotify writes unacknowledged queue operations to
  `~/.cache/spotify/Users/<user>-user/list_player_queue_operations` and replays them on every launch.
  Reproduced queue additions keep reappearing after a restart until that file is removed with the app
  closed. Clear the queue, then delete the file, then relaunch.
- **Right-click automation can carry a stale multi-selection.** A context-menu "Add to queue" on 16
  selected rows sends one call with 16 uris; it looks exactly like a code bug that duplicates tracks.
  Clear the selection (Escape, then click a neutral area) before trusting a click test.
- **Kill the app with the right pattern.** `pkill -f '^/opt/spotify/spotify$'` does not match an instance
  launched with extra args (a debug port), so a "restart" leaves the old process running and every
  measurement is read from stale code. Use `'^/opt/spotify/spotify($| )'` and verify the pid changed.

## License

WTFPL v2. You just DO WHAT THE FUCK YOU WANT TO.
