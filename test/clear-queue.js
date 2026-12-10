(async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const P = Spicetify.Platform;
  const T = window.__shufflepp;
  const q = () => P.PlayerAPI._queue;
  const w = () => (q()._queue.nextTracks || []).map((t) => t.contextTrack?.uri || t.uri);
  const stamped = () =>
    (q()._queue.nextTracks || []).filter((t) => /^(spp|tsq):/.test(String(t.contextTrack?.uid || ""))).length;
  const R = { pass: [], fail: [] };
  const check = (n, ok, d) => (ok ? R.pass : R.fail).push(d === undefined ? n : `${n}: ${JSON.stringify(d)}`);
  const BIG = "spotify:playlist:1NsLXe9qBUE11g5v0q561z";

  await T.start(BIG, "clear-test");
  await wait(5000);
  check("T7 session armed", !!T.state() && stamped() > 60, { win: w().length, stamped: stamped() });

  // Exactly what the UI's "Clear queue" does to the model. The client sometimes
  // refuses the write mid-transition, so retry until our entries are gone; the
  // question is what the extension does once it sees a window it does not own.
  let emptied = false;
  for (let i = 0; i < 8 && !emptied; i++) {
    await Promise.resolve(
      q()._client.setQueue({ nextTracks: [], prevTracks: q()._queue.prevTracks, queueRevision: q()._queue.queueRevision }),
    );
    await wait(700);
    emptied = stamped() === 0;
  }
  check("T7 clear removed our entries", emptied, { stamped: stamped(), win: w().length });

  let cameBack = false;
  for (let i = 0; i < 12; i++) {
    await wait(1000);
    if (stamped() > 6) {
      cameBack = true;
      break;
    }
  }
  check("T7 shuffled entries do not come back", !cameBack, { stamped: stamped(), win: w().length });
  check("T7 session ended on clear", T.state() === null, T.state());
  check(
    "T7 ended for the right reason",
    T.history().some((h) => h.kind === "finish" && /cleared by hand/.test(h.reason)),
    T.history().filter((h) => h.kind === "finish").slice(-2),
  );
  R.hist = T.history().slice(-6);
  return JSON.stringify(R);
})()
