(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const P = Spicetify.Platform;
  const T = window.__shufflepp;
  const q = () => P.PlayerAPI._queue._queue;
  const w = () => (q().nextTracks || []).map((t) => t.contextTrack?.uri || t.uri);
  const R = { pass: [], fail: [] };
  const check = (n, ok, d) => (ok ? R.pass : R.fail).push(d === undefined ? n : `${n}: ${JSON.stringify(d)}`);
  const settle = async (min = 70, budget = 15000) => {
    const end = Date.now() + budget;
    while (Date.now() < end) {
      if (T.state() && w().length >= min) return true;
      await wait(250);
    }
    return false;
  };
  const BIG = "spotify:playlist:1NsLXe9qBUE11g5v0q561z";
  const SMALL = "spotify:playlist:1Am5xpCmlef1yIrreh51Ou";

  try {
    // ---------- T1 start
    const ok1 = await T.start(SMALL, "helldive");
    const settled1 = await settle(70, 12000);
    const s1 = T.state();
    check("T1 start returned true", ok1 === true);
    check("T1 window settled to ~79", settled1, { win: w().length, left: s1 && s1.left });
    // the head played; the track that was already playing is not queued again when it
    // belongs to this context (it does not when the previous session was elsewhere)
    check("T1 one or two tracks off the permutation at start", !!s1 && [1, 2].includes(s1.total - s1.left), s1 && s1.total - s1.left);
    check("T1 window head is the next permutation track", !!s1 && w()[0] === s1.head[0], { win0: w()[0], head: s1 && s1.head[0] });
    check("T1 no duplicates", w().length === new Set(w()).size, w().length - new Set(w()).size);
    check("T1 queue entries only", q().nextTracks.every((t) => t.provider === "queue"));

    // ---------- T2 advances
    let adv = 0;
    let bad = null;
    for (let i = 0; i < 4; i++) {
      const h = T.state().head[0];
      const nx = T.state().head[1];
      Spicetify.Player.next();
      await wait(1500);
      if (Spicetify.Player.data?.item?.uri === h && T.state()?.head?.[0] === nx) adv++;
      else bad = { want: h, now: Spicetify.Player.data?.item?.uri, head: T.state()?.head?.[0], wantHead: nx };
    }
    check("T2 4/4 advances follow the permutation", adv === 4, bad || adv);

    // ---------- T3 forward jump
    const win = w();
    const target = win[20];
    const skipped = new Set(win.slice(0, 20));
    Spicetify.Player.playUri(target);
    await wait(5000);
    await settle(70, 8000);
    const back = w();
    check("T3 jumped track plays", Spicetify.Player.data?.item?.uri === target, { now: Spicetify.Player.data?.item?.uri });
    // a write right after a jump can be merged by the client; the next refill
    // replaces the window, so give it room to settle before judging
    let clean = false;
    for (let i = 0; i < 25 && !clean; i++) {
      const now = w();
      clean = now.length > 10 && now[0] === win[21] && !now.some((u) => skipped.has(u)) && now.length === new Set(now).size;
      if (!clean) await wait(1000);
    }
    const settled = w();
    check("T3 skipped tracks drop out of the window", !settled.some((u) => skipped.has(u)), settled.filter((u) => skipped.has(u)).slice(0, 3));
    check("T3 head continues after the jump", settled[0] === win[21], { want: win[21], got: settled[0] });
    check("T3 no duplicates after the jump", settled.length === new Set(settled).size, settled.length - new Set(settled).size);

    // ---------- T4 rapid skipping
    await T.start(BIG, "classic-metal");
    await settle(70, 15000);
    const left0 = T.state().left;
    let plays = 0;
    const onPlay = () => plays++;
    Spicetify.Player.addEventListener("songchange", onPlay);
    for (let i = 0; i < 40; i++) {
      Spicetify.Player.next();
      await wait(300);
    }
    Spicetify.Player.removeEventListener("songchange", onPlay);
    const refilled = await settle(70, 20000);
    const st4 = T.state();
    check("T4 session survived rapid skipping", !!st4, st4);
    // during a burst the client can skip queue entries itself; those are dropped from
    // the permutation too, so consumption is >= plays (never less, never repeats)
    check("T4 consumption covers every play", !!st4 && left0 - st4.left >= plays, { left0, left: st4 && st4.left, plays });
    check("T4 window refilled after settling", refilled && w().length >= 70, { win: w().length });
    // a write that lands mid-burst can be merged by the client; the next successful
    // write replaces the window, so allow it to heal
    let healed = false;
    for (let i = 0; i < 40 && !healed; i++) {
      healed = w().length === new Set(w()).size && w().length >= 70;
      if (!healed) await wait(1000);
    }
    check("T4 window heals to a clean full window", healed, { win: w().length, dup: w().length - new Set(w()).size });

    // ---------- T5 foreign manual add
    const seen = new Set(JSON.parse(Spicetify.LocalStorage.get("shufflepp:v2")).seen);
    const other = await P.PlaylistAPI.getContents(SMALL, { limit: 90 });
    const manual = other.items.map((t) => t.uri).find((u) => !seen.has(u));
    await Promise.race([P.PlayerAPI.addToQueue([{ uri: manual }]), wait(5000)]);
    await wait(2000);
    check("T5 manual add reaches the window", w().includes(manual), { manual, head: w().slice(0, 3) });
    await T.push();
    await wait(1500);
    // "Add to queue" puts the track next, so by the time we look it may already be
    // playing: both outcomes are the feature working.
    const playedIt = Spicetify.Player.data?.item?.uri === manual;
    const after = w();
    check("T5 manual add survives a rewrite (or has played)", after.includes(manual) || playedIt, {
      head: after.slice(0, 3),
      playedIt,
    });
    check("T5 manual add sits ahead of the shuffled block", playedIt || (after.indexOf(manual) >= 0 && after.indexOf(manual) < after.indexOf(T.state().head[0])), {
      at: after.indexOf(manual),
      block: after.indexOf(T.state().head[0]),
    });
    check("T5 no duplicates after keep", after.length === new Set(after).size, after.length - new Set(after).size);

    // ---------- T6 remote guard
    const clientRef = P.PlayerAPI._queue._client;
    const realSet = clientRef.setQueue.bind(clientRef);
    let writes = 0;
    clientRef.setQueue = (...a) => {
      writes++;
      return realSet(...a);
    };
    const desc = Object.getOwnPropertyDescriptor(P.ConnectAPI, "state");
    try {
      await wait(3000);
      writes = 0;
      Object.defineProperty(P.ConnectAPI, "state", {
        configurable: true,
        get: () => ({ activeDevice: { id: "phone", isLocal: false, isActive: true }, devices: [] }),
      });
      const l0 = T.state().left;
      Spicetify.Player.next();
      await wait(6000);
      check("T6 zero writes while remote", writes === 0, { writes });
      check("T6 remote play consumes exactly one", T.state().left === l0 - 1, { l0, left: T.state().left });
    } finally {
      clientRef.setQueue = realSet;
      if (desc) Object.defineProperty(P.ConnectAPI, "state", desc);
      else delete P.ConnectAPI.state;
    }
    // a failed write backs off for seconds, so the refill after re-arming can take
    // a few ticks
    let t6Refilled = false;
    for (let i = 0; i < 30 && !t6Refilled; i++) {
      t6Refilled = w().length >= 70;
      if (!t6Refilled) await wait(1000);
    }
    check("T6 re-arms when local again", !!T.state() && !T.state().remote);
    check("T6 window refilled after re-arm", t6Refilled, { win: w().length });

    R.state = T.state();
  } catch (e) {
    R.error = String((e && (e.stack || e)) || e);
  }
  R.timing = window.__shuffleppTiming;
  R.histTail = T.history().slice(-4);
  return JSON.stringify(R);
})()
