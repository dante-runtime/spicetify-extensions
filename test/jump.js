(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const P = Spicetify.Platform;
  const T = window.__trueShuffle;
  const q = () => P.PlayerAPI._queue._queue;
  const w = () => (q().nextTracks || []).map((t) => t.contextTrack?.uri || t.uri);
  const R = { pass: [], fail: [] };
  const check = (n, ok, d) => (ok ? R.pass : R.fail).push(d === undefined ? n : `${n}: ${JSON.stringify(d)}`);
  const BIG = "spotify:playlist:1NsLXe9qBUE11g5v0q561z";

  const ok = await T.start(BIG, "classic-metal");
  await wait(3000);
  const s0 = T.state();
  check("start true", ok === true);
  check("arming", !!s0 && s0.total === 2751, s0 && s0.total);
  check("window full + clean", w().length >= 76 && w().length === new Set(w()).size, { win: w().length });
  check("queue entries only", q().nextTracks.every((t) => t.provider === "queue"));
  check("head mirrors permutation", !!s0 && w()[0] === s0.head[0]);

  let skips = 0;
  for (let i = 0; i < 3; i++) {
    const head = T.state().head[0];
    const next = T.state().head[1];
    Spicetify.Player.next();
    await wait(7000);
    if (Spicetify.Player.data?.item?.uri === head && T.state().head[0] === next) skips++;
  }
  check("3/3 skips follow the permutation", skips === 3, skips);

  // genuine jump: user clicks a track 15 rows down the queue
  const win = w();
  const target = win[15];
  const skipped = win.slice(0, 15);
  const expectNext = win[16];
  Spicetify.Player.playUri(target);
  await wait(7000);
  const back = w();
  const st = T.state();
  check("jump: target plays", Spicetify.Player.data?.item?.uri === target, { now: Spicetify.Player.data?.item?.uri });
  check("jump: skipped tracks dropped from the permutation", !skipped.some((u) => (st ? st.head.concat(w()) : []).includes(u)), {
    home: skipped.slice(0, 3),
  });
  check("jump: head continues after the target", back[0] === expectNext, { want: expectNext, got: back[0] });
  check("jump: no duplicates", back.length === new Set(back).size, back.length - new Set(back).size);
  // 1 already-playing track excluded, 1 started, 3 skipped, 16 dropped by the jump
  check("jump: consumed exactly the skipped tracks", !!st && st.left === 2751 - 1 - 1 - 3 - 16, { left: st && st.left });

  R.state = T.state();
  R.timing = window.__trueShuffleTiming;
  R.hist = T.history().slice(-5);
  return JSON.stringify(R);
})()
