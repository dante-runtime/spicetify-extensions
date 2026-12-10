(() => {
  // NAME: Shuffle++
  // DESCRIPTION: Fisher-Yates shuffle wired into Spotify's native play queue.
  //
  // Spotify keeps ~80 entries in `_queue.nextTracks` and refills the tail from
  // whatever context is loaded. Handing the client a whole playlist therefore
  // randomises only the first 80 tracks; the rest plays in playlist order.
  //
  // This extension owns the window instead of borrowing it:
  //   1. fetch the context's track uris,
  //   2. shuffle them once with Fisher-Yates (uniform over all n! orderings),
  //   3. fill the window from that permutation with `createQueueItem` — the exact
  //      call "Add to queue" makes — so every entry is a real queue entry owned by
  //      the client and never re-derived from the context,
  //   4. consume each played track from the permutation and refill before the
  //      window runs dry, so playlist order is never reached.
  //
  // Everything below was measured on Spotify 1.3.8.620, not assumed:
  //   `setQueue` resolves before the client applies it, and a write issued while
  //   the client is switching tracks is dropped or merged behind the old window.
  //   `updateContext` wipes the queue — it is never called.
  //   One queue is shared by every Connect device, so writes require local
  //   playback; a remote device's queue is never touched.
  //   `contextTrack.metadata` is rewritten by the client on write; `uid` survives
  //   a plain write and is the reliable "is this mine" marker, with uri membership
  //   as the fallback.

  "use strict";

  /* ------------------------------------------------------------------ config */

  // The client keeps ~80 entries in total, the playing track included, so 79 is a
  // full window. (80 makes the client drop 30 during playback; measured.)
  const WINDOW = 79;
  const LOW = 50; // refill once fewer than this many of ours are still queued
  const TICK_MS = 3000; // background top-up cadence
  const QUIET_MS = 900; // do not write this soon after a track change
  const STORE = "shufflepp:v2";
  const STAMP = "spp";
  const FOREIGN_STAMP = /^(spp|tsq):/; // ours, plus leftover entries from the old build
  const RESUME_MAX_AGE = 12 * 3600 * 1000;
  const PAGE = 50; // graphql album page size
  const MAX_RELEASES = 30; // artist discography cap, keeps the fetch bounded
  const FETCH_TIMEOUT = 60000;

  /* ------------------------------------------------------------------- state */

  let session = null; // { ctx, label, nonce, remaining[], seen:Set, pendingStart }
  let gen = 0; // bumped by start/stop; in-flight work bails when it changes
  let chain = Promise.resolve(); // serialises every queue write
  let starting = false; // true while start() is fetching and attaching
  let remote = null; // last observed remote state
  let snapshot = []; // uris in the window as this extension last knew it
  let lastChangeAt = 0; // when the player last changed track
  let lastWriteAt = 0; // when we last wrote the window (our own clears count)
  let failCount = 0; // consecutive failed writes
  let lastFailAt = 0; // when a write last failed, for clear detection
  let nextPushAt = 0; // backoff deadline after a failed write
  const timers = { tick: null, settle: null, resume: null, persist: null };
  const menuItems = []; // registered Menu/ContextMenu items, for teardown
  const timing = {};
  // Bounded ring of what the extension actually did, readable from the console.
  const history = [];
  function note(kind, data) {
    try {
      history.push({ at: Date.now(), kind, ...data });
      if (history.length > 60) history.shift();
    } catch {}
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const log = (...a) => console.log("[shuffle++]", ...a);
  const uriOf = (t) => t?.contextTrack?.uri ?? t?.uri ?? null;
  const isStamped = (t) => FOREIGN_STAMP.test(String(t?.contextTrack?.uid ?? ""));

  function withTimeout(promise, ms, what) {
    let timer;
    const guard = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
    });
    return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
  }

  async function waitForTrack(uri, budgetMs) {
    const deadline = performance.now() + budgetMs;
    while (performance.now() < deadline) {
      if (Spicetify.Player.data?.item?.uri === uri) return true;
      await sleep(100);
    }
    return Spicetify.Player.data?.item?.uri === uri;
  }

  /* ----------------------------------------------------------------- sources */

  async function playlistUris(uri) {
    const res = await Spicetify.Platform.PlaylistAPI.getContents(uri, { limit: 9999999 });
    return (res?.items || []).filter((t) => t.isPlayable !== false && t.uri).map((t) => t.uri);
  }

  async function likedUris() {
    const res = await Spicetify.Platform.LibraryAPI.getTracks({ limit: 9999999 });
    return (res?.items || []).filter((t) => t.isPlayable !== false && t.uri).map((t) => t.uri);
  }

  async function localUris() {
    const res = await Spicetify.Platform.LocalFilesAPI.getTracks();
    return (res || []).map((t) => t?.uri).filter(Boolean);
  }

  async function albumUris(uri) {
    const queryAlbumTrackUris = Spicetify.GraphQL?.Definitions?.queryAlbumTrackUris;
    if (!queryAlbumTrackUris) throw new Error("Spotify GraphQL API unavailable — restart Spotify");
    const out = [];
    for (let offset = 0; offset < 5000; offset += PAGE) {
      const { data, errors } = await Spicetify.GraphQL.Request(queryAlbumTrackUris, {
        uri,
        offset,
        limit: PAGE,
      });
      if (errors?.length) throw errors[0].message;
      if (data?.albumUnion?.playability?.playable === false) throw new Error("album is not playable");
      const items = data?.albumUnion?.tracksV2?.items || data?.albumUnion?.tracks?.items || [];
      for (const it of items) {
        if (it?.track?.playability?.playable === false) continue;
        const u = it?.track?.uri || it?.uri;
        if (u) out.push(u);
      }
      if (items.length < PAGE) break;
    }
    return out;
  }

  // A discography repeats tracks across singles and compilations, so it is deduped
  // here; playlists are left alone, where a deliberate duplicate must survive.
  async function artistUris(uri) {
    if (!Spicetify.GraphQL?.Request) throw new Error("Spotify GraphQL API unavailable — restart Spotify");
    const query = Spicetify.GraphQL.Definitions?.queryArtistDiscographyAll ?? {
      name: "queryArtistDiscographyAll",
      operation: "query",
      sha256Hash: "9380995a9d4663cbcb5113fef3c6aabf70ae6d407ba61793fd01e2a1dd6929b0",
      value: null,
    };
    const { data, errors } = await Spicetify.GraphQL.Request(query, { uri, offset: 0, limit: 50 });
    if (errors?.length) {
      const msg = String(errors[0]?.message ?? errors[0]);
      if (/PersistedQueryNotFound/i.test(msg)) throw new Error("artist discography query is stale — update the extension");
      throw new Error(msg);
    }
    const releases =
      data?.artistUnion?.discography?.all?.items?.flatMap((g) => g?.releases?.items || []) || [];
    const seen = new Set();
    const out = [];
    for (const release of releases.slice(0, MAX_RELEASES)) {
      if (!release?.uri) continue;
      try {
        for (const u of await albumUris(release.uri)) {
          if (!seen.has(u)) {
            seen.add(u);
            out.push(u);
          }
        }
      } catch (e) {
        log("release skipped", release.uri, String(e));
      }
    }
    return out;
  }

  // Spicetify's URI helpers come from the app's own modules and are occasionally
  // missing for a whole session (the wrapper comes up half-initialised). Ask them
  // lazily, at use time, instead of refusing to load at boot.
  function uriType(uri) {
    try {
      return Spicetify.URI.fromString(uri)?.type ?? null;
    } catch {
      return null;
    }
  }

  function contextSupported(uri) {
    const t = uriType(uri);
    const Type = Spicetify.URI?.Type;
    if (!t || !Type) return false;
    return [Type.PLAYLIST, Type.PLAYLIST_V2, Type.ALBUM, Type.ARTIST, Type.COLLECTION].includes(t);
  }

  async function urisFor(uri) {
    const o = Spicetify.URI.fromString(uri);
    if (!o) throw new Error(`not a spotify uri: ${uri}`);
    const { Type } = Spicetify.URI;
    switch (o.type) {
      case Type.PLAYLIST:
      case Type.PLAYLIST_V2:
        return playlistUris(uri);
      case Type.ALBUM:
        return albumUris(uri);
      case Type.ARTIST:
        return artistUris(uri);
      case Type.COLLECTION:
        return o.category === "local-files" ? localUris() : likedUris();
      default:
        throw new Error(`unsupported context: ${o.type}`);
    }
  }

  /* ------------------------------------------------------------------- queue */

  // Re-read through these every time: the client replaces the queue handle and its
  // client object, so a reference captured before an await can be stale.
  function queueHandle() {
    return Spicetify.Platform?.PlayerAPI?._queue;
  }
  function queueState() {
    return queueHandle()?._queue || null;
  }
  function windowUris() {
    return (queueState()?.nextTracks || []).map(uriOf);
  }

  // Spotify keeps one queue per session, shared by every Connect device, and this
  // renderer keeps receiving songchange events while a phone is the active player.
  // A missing ConnectAPI is the only case treated as "cannot tell": when state is
  // there, anything that is not the local device counts as remote.
  function localIsActive() {
    try {
      const st = Spicetify.Platform?.ConnectAPI?.state;
      if (st) {
        if (st.activeDevice) return st.activeDevice.isLocal === true;
        const self = (st.devices || []).find((d) => d && d.id === "local_device");
        if (self) return self.isActive === true;
        // A device list that does not name us is not evidence of a remote player;
        // treating it as remote would silently stop every write.
        return true;
      }
      const ps = Spicetify.Platform?.PlayerAPI?.getState?.();
      if (ps && typeof ps.isLocal === "boolean") return ps.isLocal;
      return true; // nothing to go on: behave like a lone desktop
    } catch {
      return true;
    }
  }

  // Which queued entries are ours? The uid stamp, not uri membership: `seen` holds
  // every track of the context, so once the permutation is shorter than the window
  // the client's own tail refill would be counted as ours and every poll would look
  // like a violation. Membership is only a fallback for a window whose stamps were
  // re-written out from under us.
  // Stamps only. Falling back to uri membership would count the client's own context
  // tail as ours once the permutation is shorter than the window, which is the
  // rewrite-every-tick spiral. A window with no stamps at all is not ours any more:
  // the clear detector ends the session rather than fighting for it back.
  function ownUris(queue) {
    const items = (queue || queueState())?.nextTracks || [];
    return items.filter(isStamped).map(uriOf).filter(Boolean);
  }

  // The user's own "Add to queue" entries: client queue entries carrying no shuffle
  // stamp, minus leftovers from the session this one replaced (a played entry loses
  // its stamp when the client re-issues it, so `stale` is what keeps an old window
  // from being preserved as if the user had queued it by hand).
  function foreignItems(queue) {
    // Unstamped client queue entries are the user's. Entries left behind by the
    // session this one replaced still carry its stamp and are dropped above; a
    // re-stamped *played* entry cannot sit in nextTracks, so nothing stale survives
    // this test — and excluding by uri ever again would start eating hand-queued
    // tracks from playlists this session happens to share a track with.
    return (queue?.nextTracks || []).filter((t) => t && t.provider === "queue" && uriOf(t) && !isStamped(t));
  }

  // Keep those foreign entries at the front (they are the only thing in the window
  // that is not ours) and rebuild the rest from `remaining`. Dropping them is what
  // makes a manual add vanish; appending them is what makes it land past the ~80
  // entry cap and never play.
  function buildWindow(handle, queue) {
    const prefix = `${STAMP}:${session.nonce}:`;
    const keep = foreignItems(queue);
    const room = Math.max(0, WINDOW - keep.length);
    const mine = [];
    const items = [];
    for (const uri of session.remaining.slice(0, room)) {
      const item = handle.createQueueItem({ uri }, true);
      if (!item) continue; // a dropped item must not leave `mine` out of step
      if (item.contextTrack) item.contextTrack.uid = `${prefix}${mine.length.toString(36)}`;
      mine.push(uri);
      items.push(item);
    }
    return { nextTracks: keep.concat(items), mine, kept: keep.length };
  }

  // Is the window still the head of the permutation, with enough left in it?
  // Returns a reason string (truthy) or false, so the log says why a push happened.
  // Trailing entries are ignored once the permutation is shorter than the window:
  // the client fills the rest from the context, and a full rewrite every tick
  // forever is far worse than a tail that plays out.
  function needsPush() {
    if (!session || !session.remaining.length) return false;
    const want = session.remaining;
    const ours = ownUris();
    // For a moment after a track change the client leaves the track it just
    // started at the head of the window. That is not a broken order, and a write
    // during that moment is dropped, so ignore it.
    const cur = Spicetify.Player.data?.item?.uri;
    if (ours.length > 1 && cur && ours[0] === cur && ours[1] === want[0]) ours.shift();
    for (let i = 0; i < Math.min(ours.length, want.length); i++) {
      if (ours[i] !== want[i]) return "order";
    }
    if (ours.length > want.length) return "stale"; // duplicates of already-played tracks
    if (ours.length < Math.min(LOW, want.length)) return "low";
    return false;
  }

  // `setQueue` resolves before the client applies it and a read straight after is
  // stale, so confirm by the uri sequence that was pushed. Never by queueRevision
  // (a BigInt) and never by uid (re-stamped once a track plays).
  //
  // The client trims the tail of what it was given to its ~80 entry cap, so a
  // 79-entry push reads back as 78, and manual adds in front eat further slots.
  // Requiring the full list is what a "did not land" retry loop actually is.
  async function confirm(pushed, budgetMs) {
    const want = pushed.mine;
    if (!want.length) return { ok: false, why: "empty" };
    const room = Math.max(1, WINDOW - pushed.kept);
    const floor = Math.max(1, Math.min(want.length, room, 40) - 1);
    const deadline = performance.now() + budgetMs;
    let diag = { ok: false, why: "no-head", at: -1, avail: 0, win: 0 };
    while (performance.now() < deadline) {
      await sleep(100);
      const w = windowUris();
      const at = w.indexOf(want[0]);
      if (at < 0) {
        diag = { ok: false, why: "no-head", at, avail: 0, win: w.length };
        continue;
      }
      // Manual adds legitimately sit in front of our block, so only a head far past
      // them means the client merged instead of replacing.
      if (at > pushed.kept + 1) {
        return { ok: false, why: "merged", at, avail: w.length - at, win: w.length };
      }
      const avail = w.length - at;
      if (avail < floor) {
        diag = { ok: false, why: "short", at, avail, win: w.length };
        continue;
      }
      let bad = -1;
      for (let k = 0; k < Math.min(avail, want.length); k++) {
        if (w[at + k] !== want[k]) {
          bad = k;
          break;
        }
      }
      if (bad < 0) return { ok: true, at, avail };
      diag = { ok: false, why: "mismatch", at, avail, bad, win: w.length, got: w[at + bad], want: want[bad] };
    }
    return diag;
  }

  async function writeWindow(attempts, allowRemote) {
    if (!session || !session.remaining.length) return false;
    const my = gen;
    const mySession = session; // identity, not just truthiness, across the awaits
    const started = performance.now();
    let diag = null;
    for (let a = 0; a < attempts; a++) {
      if (a === 0) await sleep(120);
      else {
        // A retry means the client kept something we did not push: a merged window,
        // stale entries behind our head, a partial apply. Taking ours out first
        // makes the next push a plain replace, which the client always honours. If
        // even the clear is ignored it is mid-something, so stop and let the next
        // tick try rather than stacking another copy.
        if (!(await clearWindow(allowRemote))) {
          note("clear-failed", { win: windowUris().length });
          break;
        }
        await sleep(120);
      }

      // Playback may have moved to another device while this was queued. That
      // device's queue is not ours to rewrite.
      if (!allowRemote && !localIsActive()) return false;
      const handle = queueHandle();
      const queue = queueState();
      const client = handle?._client;
      if (!queue || !client || typeof handle.createQueueItem !== "function") {
        diag = { ok: false, why: "no-client" };
        continue;
      }
      if (my !== gen || session !== mySession) return false; // superseded during an await
      const pushed = buildWindow(handle, queue);
      lastWriteAt = Date.now(); // a real write just started; used by clear detection
      try {
        // Never let the client's promise gate the write chain: it can stay pending
        // through a track transition. The confirmation read is the real check.
        const settled = Promise.resolve(
          client.setQueue({
            nextTracks: pushed.nextTracks,
            prevTracks: queue.prevTracks,
            queueRevision: queue.queueRevision,
          }),
        ).catch((e) => log("setQueue threw", e));
        await Promise.race([settled, sleep(600)]);
      } catch (e) {
        diag = { ok: false, why: "throw", msg: String(e) };
        continue;
      }
      if (my !== gen || session !== mySession) return false; // superseded mid-write
      diag = await confirm(pushed, 900);
      if (diag.ok && my === gen && session === mySession) {
        timing.write = Math.round(performance.now() - started);
        timing.pushed = pushed.mine.length;
        timing.kept = pushed.kept;
        timing.attempts = a + 1;
        delete timing.failed;
        window.__shuffleppTiming = timing;
        failCount = 0;
        nextPushAt = 0;
        snapshot = windowUris();
        lastWriteAt = Date.now();
        note("write", {
          pushed: pushed.mine.length,
          kept: pushed.kept,
          attempts: a + 1,
          ms: timing.write,
          head: pushed.mine[0],
        });
        return true;
      }
      log(`write did not land (${a + 1}/${attempts})`, JSON.stringify(diag));
    }
    timing.lastWrite = Math.round(performance.now() - started);
    timing.failed = true;
    window.__shuffleppTiming = timing;
    // Back off instead of hammering a client that is mid-transition: each retry is
    // a full window rewrite, and a rewrite loop is what desyncs it.
    failCount += 1;
    lastFailAt = Date.now();
    nextPushAt = Date.now() + Math.min(60000, 4000 * failCount);
    note("write-failed", {
      ms: timing.lastWrite,
      left: session?.remaining.length ?? 0,
      win: windowUris().length,
      diag,
      backoff: nextPushAt - Date.now(),
    });
    return false;
  }

  // Take our entries out of the up-next window, keeping the user's manual adds.
  // Playback is untouched; a following push then replaces instead of merging.
  async function clearWindow(allowRemote) {
    if (!allowRemote && !localIsActive()) return false;
    const queue = queueState();
    const client = queueHandle()?._client;
    if (!queue || !client) return false;
    const next = queue.nextTracks || [];
    if (!next.some(isStamped)) return true; // nothing of ours to clear
    const keep = foreignItems(queue);
    try {
      await Promise.race([
        Promise.resolve(
          client.setQueue({ nextTracks: keep, prevTracks: queue.prevTracks, queueRevision: queue.queueRevision }),
        ).catch(() => {}),
        sleep(500),
      ]);
    } catch {}
    for (let i = 0; i < 12; i++) {
      if (!(queueState()?.nextTracks || []).some(isStamped)) return true;
      await sleep(100);
    }
    return false;
  }

  function ensureWindow(force = false) {
    const run = () => ensureWindowNow(force);
    chain = chain.then(run, run);
    return chain;
  }

  // Queue every write through one chain so two of them can never share a
  // queueRevision and land on top of each other.
  function runExclusive(fn) {
    chain = chain.then(fn, fn);
    return chain;
  }

  async function ensureWindowNow(force) {
    if (!session) return false;
    if (!force && !localIsActive()) return false;
    const why = force ? "force" : needsPush();
    if (!why) return false;
    const ours = ownUris().length;
    // An empty window is either the user's "Clear queue" or another context taking
    // over. Refilling it is the loop that was rejected: only an explicit force
    // (start / resume) may write into a window with none of our entries.
    if (!force && ours === 0) return false;
    // A write issued while the client is switching tracks is dropped or, worse,
    // merged behind the old window, so normally wait for a quiet moment. Holding
    // the skip key offers no quiet moment at all, and a drained window hands the
    // next track to the context — that is worse than a write that has to retry.
    const critical = ours > 0 && ours <= 12 && session.remaining.length > ours;
    if (!force && !critical && Date.now() - lastChangeAt < QUIET_MS) return false;
    if (!force && !critical && Date.now() < nextPushAt) return false;
    if (why !== "force") {
      note("push", { why, ours, left: session.remaining.length });
    }
    return writeWindow(2, false);
  }

  /* ------------------------------------------------------------------ events */

  // Right after a track change the client is still settling: the track that just
  // started is briefly at the head of the window, and writes issued in that window
  // are dropped. Wait it out and coalesce bursts of changes into one refill.
  let settleForce = false;
  function scheduleEnsure(force, ms = QUIET_MS + 100) {
    settleForce = settleForce || !!force;
    if (timers.settle) clearTimeout(timers.settle);
    timers.settle = setTimeout(() => {
      const f = settleForce;
      settleForce = false;
      timers.settle = null;
      ensureWindow(f).catch((e) => log("refill failed", e));
    }, ms);
  }

  function clearSettle() {
    if (timers.settle) clearTimeout(timers.settle);
    timers.settle = null;
    settleForce = false;
  }

  function onSongChange() {
    if (!session || starting) return; // start() owns the state until it settles
    const cur = Spicetify.Player.data?.item?.uri;
    if (!cur) return;
    lastChangeAt = Date.now();
    const isRemote = !localIsActive();

    if (session.seen.has(cur)) {
      const wasPending = session.pendingStart;
      const idx = session.remaining.indexOf(cur);
      const pos = snapshot.indexOf(cur); // where it sat in the queue before it played
      // A genuine forward jump (clicking further down "Next up", or picking a track
      // in the playlist) makes Spotify drop everything above the click, so those
      // tracks must go too. A track that merely played out of order — a merged
      // window, or a fallback to context — sits under entries already played, and
      // splicing those would throw away real tracks. snapshot[0] is the track that
      // was already playing, hence the slice from 1. A missing position is never a
      // jump: slice(1, -1) would quietly swallow the middle of the window.
      const above = pos > 0 ? snapshot.slice(1, pos) : [];
      const junkAbove = above.filter((u) => !session.remaining.includes(u)).length;
      // idx > 1: a snapshot that lags by one entry can put the played track at pos
      // 2 when it is only the second unplayed track, and treating that as a jump
      // would drop a track that never played. A real forward jump is further.
      const jump = pos > 0 && idx > 1 && above.length > 0 && junkAbove === 0;
      note("play", {
        cur,
        idx,
        pos,
        jump,
        left: session.remaining.length,
        win: windowUris().length,
        head: session.remaining[0],
        pending: wasPending,
        remote: isRemote,
      });
      session.pendingStart = false;
      if (idx >= 0) {
        if (jump) {
          log(`jumped ${idx} ahead, dropping the skipped tracks`);
          session.remaining.splice(0, idx + 1);
        } else {
          session.remaining.splice(idx, 1);
        }
      }
      snapshot = windowUris();
      persist();
      if (isRemote) {
        // Another device is working through our playlist. Remember what it played
        // so nothing repeats here, but write nothing: that queue is not ours.
        return;
      }
      if (!session.remaining.length) return finish("permutation exhausted");
      return scheduleEnsure(wasPending);
    }

    if (isRemote) return; // another device left the context: keep the session armed
    const wasPending = session.pendingStart;
    session.pendingStart = false;
    if (wasPending) {
      log("start did not land on the shuffled head, re-pushing");
      return scheduleEnsure(true);
    }
    const playing = queueState()?.track;
    if (playing && playing.provider === "queue") {
      log("manual queue add is playing, permutation intact");
      return scheduleEnsure();
    }
    const ctxNow = Spicetify.Platform?.PlayerAPI?.getState?.()?.context?.uri || null;
    if (session.baseCtx && ctxNow && ctxNow !== session.baseCtx) {
      return finish("context changed");
    }
    // Nothing of ours is queued and the context is unchanged: the user cleared the
    // queue. That ends the session; it is not a hole to refill with the same
    // permutation (that loop is what "queue cleared" was supposed to stop).
    finish("left the shuffled context");
  }

  function tick() {
    const isRemote = !localIsActive();
    if (remote !== null && isRemote !== remote) {
      log(isRemote ? "another device took playback, holding the queue" : "playback is local, re-arming");
    }
    remote = isRemote;
    if (!session || isRemote || starting) return;
    if (userClearedQueue()) {
      finish("queue cleared by hand");
      return;
    }
    // A suspected clear must not be undone by the same pass that suspected it.
    if (emptyPolls > 0) return;
    ensureWindow().catch((e) => log("top-up failed", e));
  }

  // "Clear queue" is an instruction, not a hole to refill. If every entry of ours
  // is gone while the permutation still has tracks, and we have not written
  // anything for a couple of seconds, the user cleared it: end the session rather
  // than putting the whole window back. Two consecutive quiet polls, so a write
  // in flight (or our own clear immediately before a push) cannot trip it.
  let emptyPolls = 0;
  function userClearedQueue() {
    if (!session || !session.remaining.length) return false;
    // A window that emptied while our own writes were failing is our fault, not the
    // user's: do not end the session over a drain, and give the client time to
    // settle before concluding anything.
    if (Date.now() - lastFailAt < 8000) {
      emptyPolls = 0;
      return false;
    }
    if (Date.now() - lastWriteAt < 2500) {
      emptyPolls = 0;
      return false;
    }
    if (ownUris().length > 0) {
      emptyPolls = 0;
      return false;
    }
    return ++emptyPolls >= 2;
  }

  /* ------------------------------------------------------------- persistence */

  // Thousands of uris stringified on the UI thread at every track change is a
  // visible stutter on a big playlist, so writes are coalesced; stop and finish
  // persist immediately.
  function persistNow() {
    try {
      if (!session) {
        if (typeof Spicetify.LocalStorage.remove === "function") Spicetify.LocalStorage.remove(STORE);
        else Spicetify.LocalStorage.set(STORE, "");
        return;
      }
      Spicetify.LocalStorage.set(
        STORE,
        JSON.stringify({
          ctx: session.ctx,
          label: session.label,
          nonce: session.nonce,
          remaining: session.remaining,
          seen: [...session.seen],
          savedAt: Date.now(),
        }),
      );
    } catch (e) {
      log("persist failed", e);
    }
  }

  function persist() {
    if (!session) return persistNow();
    if (timers.persist) return;
    timers.persist = setTimeout(() => {
      timers.persist = null;
      persistNow();
    }, 1200);
  }

  function stored() {
    try {
      const raw = Spicetify.LocalStorage.get(STORE);
      if (!raw || raw === "null") return null;
      const s = JSON.parse(raw);
      if (!s || !s.nonce || !Array.isArray(s.remaining) || !Array.isArray(s.seen)) return null;
      if (Date.now() - (s.savedAt || 0) > RESUME_MAX_AGE) return null;
      return s;
    } catch {
      return null;
    }
  }

  // Drop every entry this extension queued, keeping the user's manual adds. Without
  // this the old permutation keeps playing inside whatever the user starts next.
  async function dropOursNow() {
    if (!localIsActive()) return false;
    for (let attempt = 0; attempt < 2; attempt++) {
      const queue = queueState();
      const client = queueHandle()?._client;
      if (!queue || !client) return false;
      const next = queue.nextTracks || [];
      if (!next.some(isStamped)) return true; // already clean
      const keep = next.filter((t) => !isStamped(t) && uriOf(t));
      try {
        await Promise.race([
          Promise.resolve(
            client.setQueue({ nextTracks: keep, prevTracks: queue.prevTracks, queueRevision: queue.queueRevision }),
          ).catch(() => {}),
          sleep(800),
        ]);
      } catch {}
      for (let i = 0; i < 8; i++) {
        if (!(queueState()?.nextTracks || []).some(isStamped)) return true;
        await sleep(100);
      }
      await sleep(400); // a drop issued mid-transition gets one more go
    }
    note("drop-failed", { win: windowUris().length });
    return false;
  }

  function finish(reason) {
    if (!session) return;
    log("session over:", reason);
    note("finish", { reason, cur: Spicetify.Player.data?.item?.uri });
    const my = gen;
    session = null;
    starting = false;
    emptyPolls = 0;
    snapshot = [];
    clearSettle();
    if (timers.persist) {
      clearTimeout(timers.persist);
      timers.persist = null;
    }
    persistNow();
    if (starting) return; // start() owns the queue until it settles
    runExclusive(async () => {
      if (session || my !== gen) return false; // a new session took over
      return dropOursNow();
    }).catch(() => {});
  }

  /* ----------------------------------------------------------------- control */

  async function start(ctxUri, label) {
    if (!ctxUri) return false;
    if (starting) {
      Spicetify.showNotification("Shuffle++: already starting");
      return false;
    }
    const my = ++gen;
    emptyPolls = 0;
    snapshot = [];
    const previous = session; // kept intact and stored until the new one commits
    starting = true;
    clearSettle();
    if (timers.resume) {
      clearTimeout(timers.resume);
      timers.resume = null;
    }
    try {
      const t0 = performance.now();
      let fetched;
      try {
        fetched = await withTimeout(urisFor(ctxUri), FETCH_TIMEOUT, "context fetch");
      } catch (e) {
        Spicetify.showNotification(`Shuffle++: ${e?.message || e}`.slice(0, 90));
        return false; // the previous session is untouched and still stored
      }
      if (my !== gen) return false;
      const uris = (fetched || []).filter(Boolean);
      if (!uris.length) {
        Spicetify.showNotification("Shuffle++: nothing playable there");
        return false;
      }
      // The track that is already playing is not queued again: it would replay as
      // soon as the permutation reached its slot.
      const current = Spicetify.Player.data?.item?.uri;
      const shufflable = uris.slice();
      if (current) {
        const at = shufflable.indexOf(current);
        if (at >= 0) shufflable.splice(at, 1);
      }
      if (!shufflable.length) {
        Spicetify.showNotification("Shuffle++: nothing to shuffle");
        return false;
      }
      const o = Spicetify.URI.fromString(ctxUri);
      const isCollection = o?.type === Spicetify.URI?.Type?.COLLECTION;
      session = {
        ctx: isCollection && o.category !== "local-files" ? "spotify:collection:tracks" : ctxUri,
        label: label || ctxUri,
        remaining: fisherYates(shufflable),
        seen: new Set(uris),
        nonce: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        pendingStart: true,
        // What the replaced session actually had queued. Leftovers from it must not
        // be preserved as manual adds, but its whole track list would also cover
        // tracks the user queues by hand later, so only the queued head counts.
        stale: previous ? new Set(previous.remaining.slice(0, WINDOW)) : null,
        // The player context is never changed by this extension, so a change means
        // the user started something else and the session is over.
        baseCtx: Spicetify.Platform?.PlayerAPI?.getState?.()?.context?.uri || null,
      };
      persistNow();
      note("start", { ctx: ctxUri, label: label || ctxUri, tracks: uris.length });
      remote = !localIsActive();
      failCount = 0;
      nextPushAt = 0;
      timing.fetch = Math.round(performance.now() - t0);
      timing.tracks = uris.length;
      log(`shuffled ${shufflable.length} tracks in ${timing.fetch} ms`);

      // The user pressed play here, so this write may take playback over from
      // another device. Clearing first is what makes the push a replace rather
      // than a merge, and both run inside the write chain so no tick interleaves.
      const head = session.remaining[0];
      let touched = false; // did we already empty / rewrite the queue for this one?
      const attach = async () => {
        if (my !== gen || !session) return false;
        touched = true;
        await clearWindow(true);
        if (my !== gen || !session) return false;
        let ok = await writeWindow(2, true);
        if (!ok && my === gen) {
          await sleep(1500);
          if (my !== gen || !session) return false;
          ok = await writeWindow(2, true);
        }
        return ok;
      };
      const landed = await runExclusive(attach);
      if (my !== gen || !session) return false;
      if (!landed) {
        log("giving up: queue never took the shuffled order");
        // Once the old window has been touched it no longer matches `previous`, so
        // restoring that session would leave its permutation out of step with the
        // queue. Drop it instead of pretending it survived.
        session = touched ? null : previous;
        persistNow();
        Spicetify.showNotification("Shuffle++: could not attach to the queue");
        if (touched) runExclusive(() => dropOursNow()).catch(() => {});
        else if (previous) ensureWindow(true).catch(() => {});
        return false;
      }
      // The write landing is not the same as playback starting: right after an app
      // launch the client is still restoring its queue and next() can do nothing.
      // Verify the head is playing, rebuild once, and only then admit success.
      let played = false;
      for (let attempt = 0; attempt < 2 && !played; attempt++) {
        // If the head is already playing (a slow client, a long poll), advancing
        // again would restart the track and count it twice.
        if (Spicetify.Player.data?.item?.uri === head) {
          played = true;
          break;
        }
        if (attempt) {
          await runExclusive(() => writeWindow(2, true));
          if (my !== gen || !session) return false;
        }
        Spicetify.Player.next();
        played = await waitForTrack(head, 2500);
        if (!played && my === gen) {
          Spicetify.Player.play();
          played = await waitForTrack(head, 1500);
        }
      }
      if (my !== gen || !session) return false;
      if (!played) {
        log("head never started playing");
        session = null; // the queue already holds this session's window, not previous's
        persistNow();
        runExclusive(() => dropOursNow()).catch(() => {});
        Spicetify.showNotification("Shuffle++: could not start playback");
        return false;
      }
      // Consume the head here rather than relying on the songchange event: the
      // handler is muted while `starting`, so this keeps the permutation exact.
      if (session.remaining[0] === head) {
        session.remaining.splice(0, 1);
        session.pendingStart = false;
        snapshot = windowUris();
        persistNow();
      }
      if (!Spicetify.Player.isPlaying()) Spicetify.Player.play();
      Spicetify.showNotification(`Shuffle++: ${uris.length} tracks`);
      return true;
    } catch (e) {
      window.__shuffleppError = String((e && (e.stack || e)) || e);
      log("start failed", e);
      if (my === gen) {
        session = null; // never restore a permutation the queue may no longer match
        persistNow();
        Spicetify.showNotification("Shuffle++: could not start");
      }
      return false;
    } finally {
      if (my === gen) starting = false;
    }
  }

  function stop(quiet) {
    gen++;
    starting = false;
    clearSettle();
    if (timers.resume) {
      clearTimeout(timers.resume);
      timers.resume = null;
    }
    failCount = 0;
    nextPushAt = 0;
    finish("stopped");
    if (!quiet) Spicetify.showNotification("Shuffle++ off");
  }

  // Fisher-Yates: every one of the n! orderings is equally likely, and one pass is
  // enough because the range shrinks with every swap.
  function fisherYates(a) {
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const t = a[i];
      a[i] = a[j];
      a[j] = t;
    }
    return a;
  }

  function state() {
    if (!session) return null;
    return {
      label: session.label,
      ctx: session.ctx,
      total: session.seen.size,
      left: session.remaining.length,
      queued: windowUris().filter((u) => u && session.seen.has(u)).length,
      remote: !localIsActive(),
      head: session.remaining.slice(0, 5),
    };
  }

  /* ------------------------------------------------------------------ resume */

  // The player context never changes (updateContext would wipe the queue), so a
  // restart is recognised by the window itself: if any restored queue entry belongs
  // to the stored permutation, that session is still live. The client restores the
  // queue asynchronously after a reload, hence repeated attempts.
  function tryResume() {
    if (session || starting) return false;
    const s = stored();
    if (!s || !s.remaining.length) return false;
    const seen = new Set(s.seen.length ? s.seen : s.remaining);
    const cur = Spicetify.Player.data?.item?.uri;
    const windowIsOurs = windowUris().some((u) => u && seen.has(u));
    if (!windowIsOurs && !(cur && seen.has(cur))) return false;
    const remaining = s.remaining.slice();
    // Only consume the playing track when this window really is ours. If the client
    // restored a context track instead, everything above it in the permutation is
    // still unplayed and must not be dropped.
    if (cur && seen.has(cur)) {
      const i = remaining.indexOf(cur);
      // ours: everything above it already played. Not ours: the client restored a
      // context track and only that one has played, so drop just it.
      if (i >= 0) {
        if (windowIsOurs) remaining.splice(0, i + 1); // everything above it played
        else remaining.splice(i, 1); // only the playing track is spent
      }
    }
    if (!remaining.length) return false;
    session = {
      ctx: s.ctx,
      label: s.label,
      nonce: s.nonce,
      remaining,
      seen,
      pendingStart: false,
      baseCtx: Spicetify.Platform?.PlayerAPI?.getState?.()?.context?.uri || null,
    };
    snapshot = windowUris();
    log(`resumed "${s.label}", ${remaining.length} tracks left`);
    persistNow();
    remote = !localIsActive();
    ensureWindow(true).catch((e) => log("resume push failed", e));
    return true;
  }

  /* ------------------------------------------------------------------ wiring */

  function currentContext() {
    return (
      Spicetify.Player.data?.context?.uri ||
      Spicetify.Platform?.PlayerAPI?.getState?.()?.context?.uri ||
      null
    );
  }

  function dispose() {
    try {
      gen++; // anything in flight for the old instance now sees a new generation
      session = null;
      starting = false;
      emptyPolls = 0;
      if (timers.tick) clearInterval(timers.tick);
      clearSettle();
      if (timers.resume) clearTimeout(timers.resume);
      if (timers.persist) clearTimeout(timers.persist);
      timers.tick = timers.resume = timers.persist = null;
      Spicetify.Player.removeEventListener("songchange", onSongChange);
      for (const item of menuItems) {
        try {
          item?.deregister?.();
        } catch {}
      }
      menuItems.length = 0;
    } catch (e) {
      log("dispose failed", e);
    }
    window.__shuffleppWired = false;
  }

  function wire() {
    // A previous evaluation of this file (Spicetify re-injecting it) has to be torn
    // down, or two instances end up writing the same queue window.
    const ok = (what, fn) => {
      try {
        const item = fn();
        if (item) menuItems.push(item);
        return true;
      } catch (e) {
        log(`could not register ${what}`, e);
        return false;
      }
    };

    let tries = 0;
    const resumeTick = () => {
      if (tryResume()) return;
      if (++tries < 12) timers.resume = setTimeout(resumeTick, 5000);
      else timers.resume = null;
    };
    timers.resume = setTimeout(resumeTick, 6000);

    Spicetify.Player.addEventListener("songchange", onSongChange);
    timers.tick = setInterval(tick, TICK_MS);

    ok("menu: shuffle current", () =>
      new Spicetify.Menu.Item(
        "Shuffle++: shuffle the current context",
        false,
        () => {
          const ctx = currentContext();
          if (!ctx) return Spicetify.showNotification("Shuffle++: nothing playing");
          if (!contextSupported(ctx)) {
            return Spicetify.showNotification("Shuffle++: not a playlist, album or artist");
          }
          start(ctx, Spicetify.Player.data?.context?.metadata?.title || ctx);
        },
        "shuffle",
      ).register(),
    );

    ok("menu: stop", () =>
      new Spicetify.Menu.Item("Shuffle++: stop", false, () => stop(false), "x").register(),
    );

    ok("context menu: play", () =>
      new Spicetify.ContextMenu.Item(
        "Play with Shuffle++",
        (uris) => start(uris[0]),
        (uris) => uris.length === 1 && contextSupported(uris[0]),
        "shuffle",
      ).register(),
    );

    // Right-clicking a single track inside Liked Songs would otherwise shuffle that
    // one track; offer the whole collection instead.
    ok("context menu: liked", () =>
      new Spicetify.ContextMenu.Item(
        "Play Liked Songs with Shuffle++",
        () => start("spotify:collection:tracks", "Liked Songs"),
        (uris) =>
          uris.length === 1 &&
          Spicetify.Platform?.History?.location?.pathname === "/collection/tracks" &&
          uriType(uris[0]) === Spicetify.URI?.Type?.TRACK,
        "heart-active",
      ).register(),
    );

    window.__shuffleppWired = true;
    log("loaded");
  }

  function init() {
    // Tear the previous evaluation down *before* this object replaces it, or the
    // old instance keeps its listener and interval and two engines write one queue.
    try {
      window.__shufflepp?.dispose?.();
    } catch {}
    window.__shufflepp = {
      start,
      stop,
      state,
      history: () => history,
      isOurs: isStamped,
      needsPush,
      windowUris,
      dispose,
      push: () => ensureWindow(true),
    };
    wire();
  }

  function boot(attempt = 0) {
    const ready =
      Spicetify?.Platform?.PlayerAPI &&
      Spicetify?.ContextMenu?.Item &&
      Spicetify?.Menu?.Item &&
      Spicetify?.Player?.addEventListener;
    if (!ready) {
      if (attempt < 200) setTimeout(() => boot(attempt + 1), 300);
      return;
    }
    try {
      init();
    } catch (e) {
      window.__shuffleppError = String((e && (e.stack || e)) || e);
      log("init failed", e);
      if (attempt < 10) setTimeout(() => boot(attempt + 1), 800);
    }
  }

  boot();
})();
