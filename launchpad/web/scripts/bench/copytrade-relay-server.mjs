// The REAL relay module (lib/server/copytradeRelay.ts) behind a minimal SSE server with the route's send /
// backpressure / ping logic, for load tests without a full Next build. LOCAL ONLY.
//   SOLANA_WS_URL=ws://127.0.0.1:8596 SOLANA_WS_PUBLIC=off node scripts/bench/copytrade-relay-server.mjs 3299
import http from "node:http";
import { register } from "node:module";
register(new URL("../ts-esm-hook.mjs", import.meta.url));
const { copytradeRelay } = await import("../../lib/server/copytradeRelay.ts");
const SLOW = 500;
http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.searchParams.has("stats")) { res.end(JSON.stringify({ ...copytradeRelay().stats(), rssMb: Math.round(process.memoryUsage().rss / 1e6) })); return; }
  const w = (u.searchParams.get("w") || "").split(",").filter(Boolean), a = (u.searchParams.get("a") || "").split(",").filter(Boolean);
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
  let detach = null, queued = 0, dead = false;
  const stop = () => { if (dead) return; dead = true; detach?.(); clearInterval(ping); };
  const send = (e) => { if (queued > SLOW) { stop(); res.destroy(); return; } if (!res.write(`data: ${JSON.stringify(e)}\n\n`)) { queued++; res.once("drain", () => { queued = 0; }); } };
  try { detach = copytradeRelay().attach(w, send, a); } catch (e) { res.end(`event: error\ndata: ${JSON.stringify({ error: e.message })}\n\n`); return; }
  res.write(`retry: 2000\nevent: ready\ndata: {}\n\n`);
  const ping = setInterval(() => res.write(": ping\n\n"), 15_000);
  req.on("close", stop);
}).listen(Number(process.argv[2] || 3299), "127.0.0.1");
