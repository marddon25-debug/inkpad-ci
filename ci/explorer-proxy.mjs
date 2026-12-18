// CI only. A stand-in for Ink's explorer (Blockscout) in front of the fork node: the site reads event logs from
// <explorer>/api/eth-rpc, and the real explorer cannot see transactions that exist only on a fork. This serves that
// one JSON-RPC path from the fork and answers 404 to everything else (the explorer's REST pages: holders, counters),
// so those figures stay unread, as they would for any token the explorer has not indexed yet.
import http from "node:http";
const FORK = process.env.INK_FORK_RPC || "http://127.0.0.1:8641";
const PORT = Number(process.env.EXPLORER_PROXY_PORT || 8642);
let calls = 0;
const CAP = 1000;
http.createServer((req, res) => {
  if (req.method === "POST" && req.url.startsWith("/api/eth-rpc")) {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", async () => {
      try {
        const body = Buffer.concat(chunks);
        const r = await fetch(FORK, { method: "POST", headers: { "content-type": "application/json" }, body });
        calls++;
        let text = await r.text();
        // like the real explorer (measured on Ink's, 2026-12-18): at most 1,000 logs per call, the oldest in the range
        try {
          const q = JSON.parse(body.toString()), o = JSON.parse(text);
          if (!Array.isArray(q) && q.method === "eth_getLogs" && Array.isArray(o.result) && o.result.length > CAP) {
            console.log(`getLogs capped: ${o.result.length} -> ${CAP}`);
            o.result = o.result.slice(0, CAP); text = JSON.stringify(o);
          }
        } catch {}
        // one line per log read, so a run shows what the site asked the explorer for and what came back
        try {
          const reqs = [JSON.parse(body.toString())].flat(), outs = [JSON.parse(text)].flat();
          reqs.forEach((q, i) => { if (q.method === "eth_getLogs") { const f = q.params?.[0] ?? {}, o = outs[i] ?? {}; console.log(`getLogs ${f.address} topic0 ${String(f.topics?.[0]).slice(0, 12)} topics ${f.topics?.length ?? 0} from ${f.fromBlock} (${parseInt(f.fromBlock, 16)}) to ${f.toBlock} (${parseInt(f.toBlock, 16)}) -> ${Array.isArray(o.result) ? o.result.length + " logs" : "error " + JSON.stringify(o.error).slice(0, 120)}`); } });
        } catch {}
        res.writeHead(r.status, { "content-type": "application/json" });
        res.end(text);
      } catch (e) { res.writeHead(502, { "content-type": "application/json" }); res.end(JSON.stringify({ error: String(e) })); }
    });
    return;
  }
  if (req.url === "/__calls") { res.writeHead(200); res.end(String(calls)); return; }
  res.writeHead(404, { "content-type": "application/json" });
  res.end('{"message":"Not found"}');
}).listen(PORT, "127.0.0.1", () => console.log(`explorer stand-in on ${PORT} -> ${FORK}`));
