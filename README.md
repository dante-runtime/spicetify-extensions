# Spicetify extensions

[![made with AI](https://img.shields.io/badge/made_with-AI-8b5cf6?style=flat-square)](https://github.com/topics/made-with-ai)

## true-shuffle.js — a shuffle that is actually random

Spotify's play queue is a rolling window of about 80 entries, and the client refills the tail of that
window from whatever context (playlist, album, …) is loaded. Hand it a whole playlist and it only ever
randomises the first 80 tracks; everything after that plays in playlist order. That is the bug every
"true shuffle" extension exists to fix, and most of them fix it by asking the client to reshuffle the
context — which produces the same order the client was going to produce anyway.

This one owns the window instead of borrowing it:

1. fetch the context's track uris,
2. shuffle them once with **Fisher-Yates** — uniform over all n! permutations, so no positional bias
   and no "the same five songs keep coming back",
3. refill the window from that permutation using `createQueueItem` — the exact call the native
   **Add to queue** action makes — so every entry is a real queue entry owned by the client and never
   re-derived from the context,
4. consume each played track from the permutation and refill before the window runs dry.

The shuffle is verified uniform: 240 000 runs over four tracks produced all 24 orderings with
χ² = 33.1 (df 23, not significant at α = 0.05), and a 2751-track shuffle leaves 2 tracks in their
original position where 1 is expected, and 0 original neighbour pairs where 1 is expected.

### What it attaches to

Nothing fake: it drives the same queue the player UI shows. If you open **Next up** while a session
runs, the entries are real queue entries (`provider: "queue"`), not a context rewrite, and they play
in the shuffled order.

- **Play with True Shuffle** — right-click a playlist, album, artist, or the Liked Songs page.
- **True Shuffle: shuffle the current context** — Spotify menu, shuffles whatever is already playing.
- **True Shuffle: stop** — Spotify menu, drops the session; the queue keeps playing as-is.
- Script hook: `window.__trueShuffle` → `start(ctxUri, label)`, `stop()`, `state()`, `history()`,
  `push()`. `window.__trueShuffleTiming` holds the last write's timings, `history()` is a ring of what
  the extension actually did — the fastest way to answer "why did it do that".

Sessions survive a page reload and an app restart: the permutation is kept in localStorage under
`trueshuffle:v1` and re-adopted only when the restored queue still contains one of its tracks.

### Measured behaviour (Spotify 1.3.8.620)

| step | cost |
|---|---|
| Fisher-Yates, 2751 tracks | < 1 ms |
| fetch 2751 track uris | 2.1 – 4.6 s (network, once per session) |
| queue write, client idle | 115 – 400 ms |
| queue write, just after a context switch | up to 7 s, retried |

Things the extension has to work around, all measured on this build:

- `setQueue` resolves **before** the client applies it, so every write is confirmed by reading the uri
  sequence back; advancing the player before that loses the race and playlist order wins.
- A write issued while the client is switching tracks is silently dropped, and sometimes **merged**
  behind the old window instead of replacing it. The extension waits for a quiet moment, and on a
  merge it takes its own entries out and pushes again (a push onto a window with none of ours always
  replaces). Failed writes back off, so a client that is mid-transition is never hammered.
- `PlayerAPI.updateContext()` wipes the queue. It is never called.
- One queue is shared by every Connect device. Writes require playback to be local, and a write in
  flight is abandoned if playback moves to another device mid-way.
- If the window ever runs dry the client falls back to context order; the extension then drops only
  the track that actually played instead of splicing everything above it, and rebuilds the window.

### Known behaviour under abuse

Holding the skip key for sixty-odd tracks in a row gives the client no quiet moment, so a write can be
merged and the queue briefly shows a stale block in front of the permutation. Nothing repeats by the
time it matters: the merged block is detected, cleared on the retry, and the window heals to a clean
79 within one backoff. Verified by skipping 40 times in 12 seconds and then watching it settle to zero
duplicates. Deleting entries from "Next up" is not honoured — the next refill restores them, because
the window is rebuilt from the permutation.


### Usage notes

When Spotify is minimised, Chrome throttles renderer timers to roughly one per minute, so refills can
lag. Playback is unaffected (the queue is deep), but if you skip fast while minimised, launch Spotify
with `--disable-background-timer-throttling`.

### Install (Arch / /opt/spotify + spicetify-cli)

`spicetify config extensions` appends rather than replacing (verified on spicetify-cli 2.46.7):

```bash
CFG=$HOME/.config/spicetify
install -m 644 true-shuffle.js "$CFG/Extensions/true-shuffle.js"
spicetify config extensions true-shuffle.js
spicetify apply
```

Before applying, back up `/opt/spotify/Apps/xpui/{index.html,extensions}` and check
`ls "$CFG/CustomApps"` against `custom_apps` in the ini — a listed custom app with no source directory
is the only thing `apply` can drop.

Uses the private `PlayerAPI._queue._client.setQueue` / `createQueueItem` API, so a Spotify update can
break it. Failure mode is "does nothing"; the queue is never left in a state the player cannot play.

### Verification

`test/` holds the CDP harness used to check the behaviour on a live client (start, advance, jump,
refill, manual add, remote-device guard, reload). See `test/README.md`.

## shuffle++.js — the earlier attempt

Predecessor of `true-shuffle.js`, kept for reference. Same idea, more accumulated patches; its
permutation and queue handling were folded into the rewrite. Do not run both at once — two extensions
writing the same queue window fight over it.

## queue-fix.js — makes "Add to queue" work at all

Spotify 1.3.8.620 sends a one-track add through the player-service `AddToQueue` RPC. That RPC
resolves without error and changes nothing when the client has no live playback session (paused, idle
after suspend, stale `playbackId`) — the button looks dead and no toast appears. Multi-item adds take a
different path (rebuild `nextTracks` + `setQueue`) and always work.

This extension patches `PlayerAPI.addToQueue` and the queue handle's `addToQueue` so every add takes the
working path: splice `createQueueItem({uri}, true)` in before the last queued-but-not-ours entry and
write the window back with `setQueue`. The native method stays as a fallback. Entries stamped by a
shuffle extension (`spp` from shuffle++, `tsq` from true-shuffle) are treated as the shuffled block, so
a manual add lands in front of it and actually plays.

Loaded by its own `<script>` tag, independent of the shuffle extensions — the problems are different
and neither depends on the other.

```bash
install -m 644 queue-fix.js "$CFG/Extensions/queue-fix.js"
spicetify config extensions queue-fix.js
spicetify apply
```

All extensions here are wrapped in IIFEs: top-level names share one global scope, and two files each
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
- **A hidden renderer throttles timers.** `document.visibilityState === "hidden"` means `setTimeout`
  runs at ~1/60 s and every timing measurement is nonsense. Launch with
  `--disable-background-timer-throttling` or bring the window to the front before measuring.

## License

WTFPL v2. You just DO WHAT THE FUCK YOU WANT TO.
