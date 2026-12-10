// node /tmp/cdp2.js <Method> '<json params>' [port]
const [method, paramsRaw, portArg] = process.argv.slice(2);
const port = portArg || '9222';
(async () => {
  const list = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
  const page = list.find((t) => t.type === 'page' && t.url.includes('xpui')) || list.find((t) => t.type === 'page');
  if (!page) throw new Error('no page target');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  const id = 1;
  const res = await new Promise((resolve) => {
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id === id) resolve(m);
    };
    ws.send(JSON.stringify({ id, method, params: paramsRaw ? JSON.parse(paramsRaw) : {} }));
  });
  console.log(JSON.stringify(res.result || res.error));
  ws.close();
  process.exit(0);
})().catch((e) => {
  console.error('ERR', e.message);
  process.exit(1);
});
