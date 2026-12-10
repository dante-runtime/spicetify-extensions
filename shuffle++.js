(() => {
// NAME: Shuffle++
// DESCRIPTION: True shuffle that survives Spotify's rolling queue window.
// Behaviour: shuffles the whole context once, then re-fills the ~80-track
// player queue window from that permutation on every track change, so the
// context tail (playlist order) never gets played.
//
// The window is pushed as real queue entries (createQueueItem, the same call
// "Add to queue" makes) rather than provider:"context" tracks: context entries
// are re-derived from whatever context is loaded, so a shuffled window pushed
// that way keeps getting its tail refilled in playlist order and the Queue
// panel labels it "Next from: <old context>". Queue entries belong to the
// client and are never re-derived.

async function boot(attempt = 0) {
  const ready =
    Spicetify?.CosmosAsync && Spicetify?.Platform && Spicetify?.ContextMenu?.Item && Spicetify?.URI?.fromString;
  if (!ready) {
    if (attempt < 200) setTimeout(() => boot(attempt + 1), 300);
    return;
  }
  try {
    init();
  } catch (e) {
    window.__shuffleppError = String((e && (e.stack || e)) || e);
    console.error("[sticky-shuffle] init failed", e);
    if (attempt < 10) setTimeout(() => boot(attempt + 1), 800);
  }
}

function init() {
  // isOurs/pushedEntries are consts/functions defined further down; wrap them
  // so the export line does not hit the temporal dead zone.
  window.__shufflepp = {
    start,
    stop,
    state,
    pushWindow,
    tryHydrate,
    localIsActive,
    isOurs: (t) => isOurs(t),
    pushedEntries: () => pushedEntries(),
  };

  const WINDOW = 79; // client keeps ~80 next tracks; one slot is the current
  const LOW = 40; // top up when the window drops below this
  const STORE = "shufflepp:v1";
  const UID = "spp"; // prefix stamped on our queue entries; the only marker the client keeps
  const lastTiming = {};
  const log = (...a) => console.log("[shuffle++]", ...a);

  // Spotify keeps ONE queue per session, shared by every Connect device. While
  // another device (phone, speaker) is the active player this renderer still
  // receives songchange events, so an unguarded re-push overwrites the queue
  // the phone is actually using. Only own the queue when playback is local.
  function localIsActive() {
    try {
      const st = Spicetify.Platform?.ConnectAPI?.state;
      if (!st) return true; // cannot tell: keep the old behaviour
      if (st.activeDevice) return st.activeDevice.isLocal === true;
      const self = (st.devices || []).find((d) => d && d.id === "local_device");
      return self ? self.isActive === true : true;
    } catch (e) {
      return true;
    }
  }
  const remotePlayback = () => !localIsActive();
  let remoteWas = null; // last observed remote state, for resume logging

  let session = null; // { ctx, remaining: [uri], label, total }

  /* ---------- helpers ---------- */

  function fisher(arr) {
    for (let i = arr.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
  }

  function save() {
    try {
      Spicetify.LocalStorage.set(
        STORE,
        JSON.stringify(session ? { ...session, savedAt: Date.now() } : null),
      );
    } catch (e) {
      log("save failed", e);
    }
  }

  /* ---------- track fetchers ---------- */

  async function fetchLikedTracks() {
    const res = await Spicetify.Platform.LibraryAPI.getTracks({ limit: 9999999 });
    return res.items.filter((t) => t.isPlayable).map((t) => t.uri);
  }

  async function fetchLocalTracks() {
    const res = await Spicetify.Platform.LocalFilesAPI.getTracks();
    return res.map((t) => t.uri);
  }

  async function fetchPlaylistTracks(id) {
    const res = await Spicetify.Platform.PlaylistAPI.getContents(`spotify:playlist:${id}`, {
      limit: 9999999,
    });
    return res.items.filter((t) => t.isPlayable).map((t) => t.uri);
  }

  async function fetchAlbumTracks(uri) {
    const { queryAlbumTracks } = Spicetify.GraphQL.Definitions;
    const { data, errors } = await Spicetify.GraphQL.Request(queryAlbumTracks, {
      uri,
      offset: 0,
      limit: 100,
    });
    if (errors) throw errors[0].message;
    if (data.albumUnion.playability.playable === false) throw "Album is not playable";
    return (data.albumUnion?.tracksV2 ?? data.albumUnion?.tracks ?? []).items
      .filter(({ track }) => track.playability.playable)
      .map(({ track }) => track.uri);
  }

  async function fetchArtistTracks(uri) {
    const queryArtistDiscographyAll = {
      name: "queryArtistDiscographyAll",
      operation: "query",
      sha256Hash: "9380995a9d4663cbcb5113fef3c6aabf70ae6d407ba61793fd01e2a1dd6929b0",
      value: null,
    };
    const discography = await Spicetify.GraphQL.Request(queryArtistDiscographyAll, {
      uri,
      offset: 0,
      limit: 100,
    });
    if (discography.errors) throw discography.errors[0].message;

    const releases = discography.data.artistUnion.discography.all.items.flatMap(
      ({ releases }) => releases.items,
    );
    const all = [];
    for (const album of releases) {
      try {
        all.push(...(await fetchAlbumTracks(album.uri)));
      } catch (e) {
        log("album skipped", album.uri, e);
      }
    }
    return all;
  }

  async function fetchList(uri) {
    const o = Spicetify.URI.fromString(uri);
    const id = o._base62Id ?? o.id;
    const { Type } = Spicetify.URI;
    switch (o.type) {
      case Type.PLAYLIST:
      case Type.PLAYLIST_V2:
        try {
          return await fetchPlaylistTracks(id);
        } catch (e) {
          log("playlist fetch failed, trying liked songs", e);
          return await fetchLikedTracks();
        }
      case Type.ALBUM:
        return await fetchAlbumTracks(uri);
      case Type.ARTIST:
        return await fetchArtistTracks(uri);
      case Type.COLLECTION:
        return o.category === "local-files" ? await fetchLocalTracks() : await fetchLikedTracks();
      default:
        throw `Unsupported context: ${o.type}`;
    }
  }

  /* ---------- track-list cache ---------- */
  // Fetching 3000+ tracks costs 0.5–1.5 s over the network. Re-shuffling the
  // same context is common, so keep the URI list for 30 min.
  const CACHE_PREFIX = "shufflepp:cache:";
  const CACHE_INDEX = "shufflepp:cacheIndex";
  const CACHE_TTL = 30 * 60 * 1000;
  const CACHE_KEEP = 3;

  function cacheIndex() {
    try {
      const raw = Spicetify.LocalStorage.get(CACHE_INDEX);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch {
      return [];
    }
  }

  function readCache(key) {
    try {
      const raw = Spicetify.LocalStorage.get(CACHE_PREFIX + key);
      if (!raw) return null;
      const c = JSON.parse(raw);
      if (!c || !Array.isArray(c.uris) || !c.uris.length) return null;
      if (Date.now() - (c.at || 0) > CACHE_TTL) return null;
      return c.uris;
    } catch {
      return null;
    }
  }

  function writeCache(key, uris) {
    try {
      Spicetify.LocalStorage.set(CACHE_PREFIX + key, JSON.stringify({ at: Date.now(), uris }));
      const idx = cacheIndex().filter((e) => e.key !== key);
      idx.push({ key, at: Date.now() });
      idx.sort((a, b) => b.at - a.at);
      idx.slice(CACHE_KEEP).forEach((e) => Spicetify.LocalStorage.remove(CACHE_PREFIX + e.key));
      Spicetify.LocalStorage.set(CACHE_INDEX, JSON.stringify(idx.slice(0, CACHE_KEEP)));
    } catch (e) {
      log("cache write failed", e);
    }
  }

  /* ---------- queue window ---------- */

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // Our entries are identifiable by the uid we stamp on them. The client
  // rewrites contextTrack.metadata wholesale on every write, and it re-stamps
  // uid once an entry becomes the playing track, so uid is a debugging hint
  // only — nothing may depend on it. The dependable test is membership: the
  // window is built from `session.remaining`, so an entry whose uri is in
  // `remaining` came from us, and a queue entry that is not is a manual add.
  const isOurs = (t) => String(t?.contextTrack?.uid ?? "").startsWith(UID);
  const uriOfItem = (t) => t?.contextTrack?.uri ?? t?.uri ?? null;

  function pushedEntries() {
    try {
      const nt = Spicetify.Platform.PlayerAPI._queue?._queue?.nextTracks || [];
      if (!session) return [];
      return nt.filter((t) => session.remaining.includes(uriOfItem(t)));
    } catch {
      return [];
    }
  }

  // setQueue is async on the client side; the queue read back immediately is
  // stale and Player.next() will race ahead of it. Confirm by the uri sequence
  // we pushed rather than by uid: the client re-stamps uid when an entry starts
  // playing, and compares against a stale window correctly fail because a
  // consume always moves the head.
  async function pushAndConfirm(timeout = 5000, force = false) {
    if (!session?.remaining.length) return false;
    if (!force && remotePlayback()) {
      lastTiming.push = { skipped: "remote" };
      return false;
    }
    const t0 = performance.now();
    let pushes = 0;
    while (performance.now() - t0 < timeout) {
      const pushed = pushWindow();
      pushes++;
      if (!pushed?.chunk.length) return false;
      for (let i = 0; i < 12; i++) {
        await sleep(50);
        const nt = Spicetify.Platform.PlayerAPI._queue?._queue?.nextTracks || [];
        const got = nt.slice(pushed.at, pushed.at + pushed.chunk.length).map(uriOfItem);
        if (got.length === pushed.chunk.length && got.every((u, k) => u === pushed.chunk[k])) {
          lastTiming.push = { ms: Math.round(performance.now() - t0), pushes };
          return true;
        }
      }
    }
    lastTiming.push = { ms: Math.round(performance.now() - t0), pushes, failed: true };
    log("push never landed after", pushes, "tries");
    return false;
  }

  function pushWindow() {
    if (!session || !session.remaining.length) return null;
    const qh = Spicetify.Platform.PlayerAPI._queue;
    const { _queue, _client } = qh || {};
    if (!_queue || !_client || typeof qh.createQueueItem !== "function") {
      throw new Error("player queue client unavailable");
    }
    // A queue entry whose uri is not in the permutation was added by hand: keep
    // it in front, untouched, and fill the rest with our window — otherwise
    // every re-push eats the manual queue.
    const theirs = (_queue.nextTracks || []).filter(
      (t) => t.provider === "queue" && !session.remaining.includes(uriOfItem(t)),
    );
    const room = Math.max(0, WINDOW - theirs.length);
    const chunk = session.remaining.slice(0, room);
    const stamp = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    const mine = chunk.map((uri, i) => {
      const item = qh.createQueueItem({ uri }, true);
      item.contextTrack.uid = `${UID}${stamp}${i.toString(36)}`;
      return item;
    });
    _client.setQueue({
      nextTracks: [...theirs, ...mine],
      prevTracks: _queue.prevTracks,
      queueRevision: _queue.queueRevision,
    });
    return { chunk, at: theirs.length };
  }

  function consume(uri) {
    if (!session || !uri) return false;
    const i = session.remaining.indexOf(uri);
    if (i === -1) return false;
    // A forward jump in the queue (clicking a track further down "Next up")
    // plays that track and natively drops everything above it. Drop those here
    // too, otherwise the re-push below puts the skipped tracks straight back at
    // the head of the window and the queue looks frozen at the click point.
    if (i > 0) log("jumped", i, "tracks ahead, dropping the skipped ones");
    session.remaining.splice(0, i + 1);
    return true;
  }

  function onSongChange() {
    if (!session) return;
    // A remote device moved the track. Do not consume from the permutation and
    // do not write the queue; keep the session so it can resume locally.
    if (remotePlayback()) return;
    try {
      const cur = Spicetify.Player.data?.item?.uri;
      const track = Spicetify.Platform.PlayerAPI._queue?._queue?.track;
      // Membership, not uid: the client re-stamps uid when a queue entry starts
      // playing, so a uid test reports our own tracks as foreign and the
      // handler stops consuming — the queue then loops on the same head.
      const playedOurs = !!(cur && session.remaining.includes(cur));
      const queuedByHand = !!(track && track.provider === "queue" && !playedOurs);
      if (!playedOurs && !queuedByHand && !session.pendingStart) {
        log("left the shuffled context, stopping", cur);
        session = null;
        save();
        return;
      }
      if (queuedByHand) {
        // A track the user queued by hand is not in our permutation; play it and
        // keep shuffling behind it instead of tearing the session down. If it is
        // also somewhere ahead in the permutation, drop it there so it does not
        // come round a second time.
        const at = session.remaining.indexOf(cur);
        if (at >= 0) {
          session.remaining.splice(at, 1);
          log("manual add was also queued in the shuffle, dropped the later copy");
        }
        save();
        pushAndConfirm().catch((e) => log("re-push failed", e));
        return;
      }
      session.pendingStart = false;
      session.lastPlayed = cur;
      consume(cur);
      if (!session.remaining.length) {
        log("playlist exhausted");
        session = null;
        save();
        return;
      }
      save();
      pushAndConfirm().catch((e) => log("re-push failed", e));
    } catch (e) {
      log("songchange handler failed", e);
    }
  }

  function topUpIfLow() {
    const remote = remotePlayback();
    if (session && remote !== remoteWas) {
      remoteWas = remote;
      log(remote ? "another device took playback, holding the queue" : "playback is local again, re-arming");
      if (!remote) {
        pushAndConfirm().catch((e) => log("re-arm failed", e));
        return;
      }
    }
    if (!session || remote) return;
    try {
      const ours = pushedEntries().length;
      // Only refill when the permutation still holds tracks that are not in the
      // window. A playlist shorter than the window is already fully queued, and
      // re-pushing it every 3 s just churns the queue under the player.
      if (ours < LOW && session.remaining.length > ours) {
        pushAndConfirm().catch((e) => log("top-up failed", e));
      }
    } catch (e) {
      log("top-up check failed", e);
    }
  }

  /* ---------- control ---------- */

  async function start(uri, label) {
    const tStart = performance.now();
    await stop(true);
    const cached = readCache(uri);
    const list = cached ? cached.slice() : await fetchList(uri);
    if (!cached && list.length) writeCache(uri, list.slice());
    const tFetch = performance.now();
    lastTiming.cached = !!cached;
    if (!list.length) {
      Spicetify.showNotification("Shuffle++: nothing playable there");
      return;
    }
    fisher(list);
    const o = Spicetify.URI.fromString(uri);
    const { Type } = Spicetify.URI;
    const ctx =
      o.type === Type.COLLECTION ? "spotify:collection:tracks" : uri;
    session = {
      ctx: ctx.startsWith("spotify:playlist:") ? uri : ctx,
      remaining: list,
      label: label || uri,
      total: list.length,
      lastPlayed: null,
      pendingStart: true,
    };
    save();
    // User explicitly asked to play here: push even if a remote device is still
    // marked active, the next() below takes playback over on this machine.
    const landed = await pushAndConfirm(5000, true);
    if (!landed) {
      log("giving up: queue never took the shuffled order");
      Spicetify.showNotification("Shuffle++: queue did not take");
      return;
    }
    Spicetify.Player.next();
    lastTiming.fetch = Math.round(tFetch - tStart);
    lastTiming.total = Math.round(performance.now() - tStart);
    lastTiming.tracks = list.length;
    window.__shuffleppTiming = lastTiming;
    log("start timings", JSON.stringify(lastTiming));
    Spicetify.showNotification(`Shuffle++: ${list.length} tracks`);
  }

  async function stop(quiet) {
    session = null;
    save();
    if (!quiet) Spicetify.showNotification("Shuffle++ off");
  }

  function state() {
    return session
      ? { ctx: session.ctx, label: session.label, total: session.total, left: session.remaining.length, remote: remotePlayback(), head: session.remaining.slice(0, 5) }
      : null;
  }

  /* ---------- wiring ---------- */

  // After a Spotify restart the session is still on disk. Only adopt it if the
  // player is back on the same context, otherwise it would hijack whatever the
  // user actually pressed play on.
  function hydrate() {
    try {
      const raw = Spicetify.LocalStorage.get(STORE);
      if (!raw) return null;
      const s = JSON.parse(raw);
      if (!s || !s.remaining?.length) return null;
      if (Date.now() - (s.savedAt || 0) > 12 * 3600 * 1000) return null;
      return s;
    } catch {
      return null;
    }
  }

  function tryHydrate() {
    if (session) return false;
    const s = hydrate();
    if (!s) return false;
    const ctx = Spicetify.Platform.PlayerAPI.getState()?.context?.uri;
    const cur = Spicetify.Player.data?.item?.uri;
    const inSession = !!(cur && s.remaining.includes(cur));
    // The client restores the queue after a reload; any entry whose uri is still
    // in the stored permutation proves this window is ours. The player context
    // is useless for this — we never change it (updateContext wipes the queue).
    const nt = Spicetify.Platform.PlayerAPI._queue?._queue?.nextTracks || [];
    const windowIsOurs = nt.some((t) => s.remaining.includes(uriOfItem(t)));
    if (!windowIsOurs && !(ctx && ctx === s.ctx && inSession)) return false;
    const rest = s.remaining.slice();
    if (inSession) rest.splice(0, rest.indexOf(cur) + 1); // that one is already playing
    if (!rest.length) return false;
    session = { ...s, remaining: rest, pendingStart: false };
    log("resumed session,", rest.length, "tracks left");
    save();
    pushAndConfirm().catch(() => {});
    return true;
  }

  // The client restores the queue asynchronously after a reload, so retry
  // instead of betting on one delay.
  let hydrateTries = 0;
  const hydrateTick = () => {
    if (tryHydrate()) return;
    if (++hydrateTries < 12) setTimeout(hydrateTick, 5000);
  };
  setTimeout(hydrateTick, 6000);

  Spicetify.Player.addEventListener("songchange", onSongChange);
  setInterval(topUpIfLow, 3000);

  new Spicetify.Menu.Item("Shuffle++: stop", false, () => stop(false), "shuffle").register();

  const { Type } = Spicetify.URI;

  function eligible(uris) {
    if (uris.length !== 1) return true;
    const t = Spicetify.URI.fromString(uris[0]).type;
    return [Type.PLAYLIST, Type.PLAYLIST_V2, Type.ALBUM, Type.ARTIST, Type.COLLECTION].includes(t);
  }

  function eligibleLiked(uris) {
    return (
      uris.length === 1 &&
      Spicetify.Platform.History.location.pathname === "/collection/tracks" &&
      Spicetify.URI.fromString(uris[0]).type === Type.TRACK
    );
  }

  new Spicetify.ContextMenu.Item(
    "Play with Shuffle++",
    async (uris) => start(uris[0]),
    eligible,
    "shuffle",
  ).register();

  new Spicetify.ContextMenu.Item(
    "Play with Shuffle++",
    async (uris) => start("spotify:collection:tracks", "Liked Songs"),
    eligibleLiked,
    "heart-active",
  ).register();

  log("loaded");
}

boot();

})();
