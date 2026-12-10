(() => {
// NAME: Queue Fix
// DESCRIPTION: Restores "Add to queue" when Spotify's single-item queue RPC is silently dropped.
//
// Spotify 1.3.8.620 routes a one-track "Add to queue" through
// PlayerAPI.addToQueue -> player service AddToQueue RPC. That RPC resolves
// without error but changes nothing whenever playback is idle or paused
// (no live playback session), so the button looks dead. Multi-item adds take a
// different path (rebuild nextTracks + setQueue) and always work.
//
// This extension send every add down the working path: splice the new items in
// after the last user-queued entry and write the window back with setQueue.
// Native behaviour is kept as a fallback.

function boot(attempt = 0) {
  const P = Spicetify?.Platform?.PlayerAPI;
  const ready = P?._queue?._client && P?._queue?.createQueueItem;
  if (!ready) {
    if (attempt < 200) setTimeout(() => boot(attempt + 1), 300);
    return;
  }
  try {
    install();
  } catch (e) {
    window.__queueFixError = String((e && (e.stack || e)) || e);
    console.error("[queue-fix] install failed", e);
  }
}

function install() {
  const P = Spicetify.Platform.PlayerAPI;
  const handle = P._queue;
  const proto = Object.getPrototypeOf(P);
  if (proto.__queueFix) return;

  const WINDOW = 80; // client keeps ~80 next tracks

  function uriOf(item) {
    if (!item) return null;
    if (typeof item === "string") return item;
    return item.uri || (item.contextTrack && item.contextTrack.uri) || null;
  }

  // A shuffle extension fills the window with client queue entries of its own,
  // marked by a uid prefix. A manual add has to land in front of that block,
  // otherwise it is spliced past the client's ~80-entry cap and never plays.
  // Both extensions stamp: shuffle++ uses "spp", true-shuffle uses "tsq".
  const isShuffleEntry = (t) => {
    if (/^(spp|tsq)[:-]/.test(String(t?.contextTrack?.uid ?? ""))) return true;
    return !!(window.__shufflepp?.isOurs && window.__shufflepp.isOurs(t));
  };
  const shuffleActive = () => !!(window.__shufflepp?.state?.() || window.__trueShuffle?.state?.());

  function buildPush(items) {
    const q = handle._queue;
    if (!q) return null;
    const uris = (items || []).map(uriOf).filter(Boolean);
    if (!uris.length) return null;
    const next = (q.nextTracks || []).slice();
    const shuffledAt = next.findIndex(isShuffleEntry);
    let at = -1;
    if (shuffledAt >= 0) {
      at = shuffledAt - 1; // insert directly before the shuffled block
    } else if (shuffleActive()) {
      at = -1; // shuffle is running but the uids are gone: front of the window
    } else {
      for (let i = 0; i < next.length; i++) if (next[i].provider === "queue") at = i;
    }
    const added = uris.map((u) => handle.createQueueItem({ uri: u }, true));
    next.splice(at + 1, 0, ...added);
    return {
      nextTracks: next.slice(0, WINDOW),
      prevTracks: q.prevTracks,
      queueRevision: q.queueRevision,
    };
  }

  function wrap(native) {
    return async function (items, options) {
      const payload = buildPush(items);
      if (!payload) return native.call(this, items, options);
      try {
        return await handle._client.setQueue(payload);
      } catch (e) {
        console.warn("[queue-fix] setQueue failed, native fallback", e);
        return native.call(this, items, options);
      }
    };
  }

  proto.addToQueue = wrap(proto.addToQueue);
  const hproto = Object.getPrototypeOf(handle);
  if (hproto && typeof hproto.addToQueue === "function") {
    hproto.addToQueue = wrap(hproto.addToQueue);
  }
  proto.__queueFix = true;
  window.__queueFix = { installed: true, buildPush };
  console.log("[queue-fix] installed");
}

boot();

})();
