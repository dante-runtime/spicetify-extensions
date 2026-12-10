// Evaluate an expression in Spotify's renderer over the DevTools protocol.
//   node cdp-eval.js "<expression>" [port]
// Launch Spotify with --remote-debugging-port=9222 first. Expressions should
// return JSON-able values; queueRevision is a BigInt, so never return a queue
// snapshot directly (wrap it in String() or pick fields out of it).
const port = process.argv[3] || '9222';
const expr = process.argv[2];
(async () => {
  const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const page = list.find((t) => t.type === 'page' && t.url.includes('xpui')) || list.find((t) => t.type === 'page');
  if (!page) {
    console.error('no page target');
    process.exit(1);
  }
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let id = 0;
  const pending = new Map();
  const call = (method, params) =>
    new Promise((res, rej) => {
      const mid = ++id;
      pending.set(mid, { res, rej });
      ws.send(JSON.stringify({ id: mid, method, params }));
    });
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pending.has(m.id)) {
      pending.get(m.id).res(m);
      pending.delete(m.id);
    }
  };
  await new Promise((r) => (ws.onopen = r));
  const out = await call('Runtime.evaluate', {
    expression: expr,
    awaitPromise: true,
    returnByValue: true,
    userGesture: true,
  });
  const r = out.result;
  if (r.exceptionDetails) {
    console.error('EXCEPTION', JSON.stringify(r.exceptionDetails.exception?.description || r.exceptionDetails.text));
    process.exit(2);
  }
  console.log(typeof r.result.value === 'string' ? r.result.value : JSON.stringify(r.result.value, null, 1));
  ws.close();
  process.exit(0);
})().catch((e) => {
  console.error('ERR', e.message);
  process.exit(1);
});
