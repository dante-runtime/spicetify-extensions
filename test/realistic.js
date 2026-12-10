(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const P = Spicetify.Platform;
  const T = window.__trueShuffle;
  const q = () => P.PlayerAPI._queue._queue;
  const w = () => (q().nextTracks || []).map((t) => t.contextTrack?.uri || t.uri);
  const R = { pass: [], fail: [], steps: [] };
  const check = (n, ok, d) => (ok ? R.pass : R.fail).push(d === undefined ? n : `${n}: ${JSON.stringify(d)}`);
  const BIG = "spotify:playlist:1NsLXe9qBUE11g5v0q561z";

  const ok = await T.start(BIG, "classic-metal");
  await wait(3000);
  const s0 = T.state();
  check("start returns true", ok === true);
  check("session armed with the whole playlist", !!s0 && s0.total === 2751, s0 && { total: s0.total, left: s0.left });
  check("window is full", w().length >= 76, w().length);
  check("window has no duplicates", w().length === new Set(w()).size, w().length - new Set(w()).size);
  check("every window entry is a queue entry", q().nextTracks.every((t) => t.provider === "queue"));
  check("window mirrors the permutation head", !!s0 && w()[0] === s0.head[0], { win0: w()[0], head: s0 && s0.head[0] });

  // realistic skipping: five skips with time to settle between them
  for (let i = 0; i < 5; i++) {
    const head = T.state().head[0];
    const next = T.state().head[1];
    Spicetify.Player.next();
    await wait(8000);
    const st = T.state();
    R.steps.push({
      i,
      playedHead: Spicetify.Player.data?.item?.uri === head,
      headAdvanced: !!st && st.head[0] === next,
      win: w().length,
      dup: w().length - new Set(w()).size,
    });
  }
  check("5/5 skips played the permutation head", R.steps.every((s) => s.playedHead), R.steps);
  check("5/5 skips advanced the head by one", R.steps.every((s) => s.headAdvanced), R.steps);
  check("no duplicates at any point", R.steps.every((s) => s.dup === 0), R.steps.map((s) => s.dup));
  check("window never emptied", R.steps.every((s) => s.win >= 70), R.steps.map((s) => s.win));
  const st = T.state();
  // one track is the one that was already playing (deliberately not queued) plus
  // six that played
  check("consumed exactly the tracks that played", !!st && 2751 - st.left === 7, st && 2751 - st.left);

  // windows in the permutation: mapping back to playlist order must look random
  const pl = await P.PlaylistAPI.getContents(BIG, { limit: 9999999 });
  const idx = new Map();
  pl.items.forEach((t, i) => {
    if (!idx.has(t.uri)) idx.set(t.uri, i);
  });
  const seq = w().slice(0, 78).map((u) => idx.get(u));
  let consecutive = 0;
  for (let i = 1; i < seq.length; i++) if (seq[i] != null && seq[i - 1] != null && seq[i] === seq[i - 1] + 1) consecutive++;
  check("window is not playlist order", consecutive <= 2, { consecutive, sample: seq.slice(0, 10) });

  R.hist = T.history().slice(-6);
  R.timing = window.__trueShuffleTiming;
  R.state = T.state();
  return JSON.stringify(R);
})()
