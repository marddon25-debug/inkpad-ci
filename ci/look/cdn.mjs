// cdn.mjs <port> <origin>: a stand-in for the CDN in front of the server: keeps what the server allows it to keep (s-maxage, then
// stale-while-revalidate; files with "immutable" for good), hands everything else through and counts what reaches the server.
// GET /__count gives the counts since the last look and starts again.
import http from "node:http";
const port = Number(process.argv[2]), origin = process.argv[3], kept = new Map(), busy = new Map(); let count = {};
const VARY = ["rsc", "next-router-prefetch", "next-router-segment-prefetch", "next-url", "accept"], DROP = new Set(["connection", "keep-alive", "transfer-encoding", "content-encoding", "content-length", "host", "accept-encoding"]);
const route = (m, u) => `${m} ${u.replace(/\?.*$/, "").replace(/^\/launchpad/, "").replace(/\/_next\/.*/, "/_next/…").replace(/0x[0-9a-fA-F]{40}/g, "<token>")}`;
async function ask(req, body) {
  const k = route(req.method, req.url); count[k] = (count[k] ?? 0) + 1;
  const headers = Object.fromEntries(Object.entries(req.headers).filter(([h]) => !DROP.has(h)));
  const r = await fetch(origin + req.url, { method: req.method, headers: { ...headers, "accept-encoding": "identity" }, body, redirect: "manual" });
  return { status: r.status, headers: Object.fromEntries([...r.headers].filter(([h]) => !DROP.has(h))), body: Buffer.from(await r.arrayBuffer()), at: Date.now() };
}
const file = (u) => !/\/api\//.test(u) && /\.(png|svg|ico|jpe?g|webp|avif|woff2?|js|css|json|webmanifest)(\?|$)/.test(u); // (a plain file never reaches the server there)
const span = (r, u) => { if (r.status === 200 && file(u)) return [31_536_000, 0]; const c = r.headers["cache-control"] ?? "", n = (w) => Number(new RegExp(`${w}=(\\d+)`).exec(c)?.[1] ?? 0); if (r.status >= 400 && r.status !== 404 || /no-store|private/.test(c) || r.headers["set-cookie"]) return null; if (/immutable/.test(c)) return [n("max-age") || n("s-maxage"), 0]; return n("s-maxage") ? [n("s-maxage"), n("stale-while-revalidate")] : null; };
http.createServer(async (req, res) => {
  try {
    if (req.url === "/__count") { res.end(JSON.stringify(count)); count = {}; return; }
    const parts = []; for await (const p of req) parts.push(p); const body = parts.length ? Buffer.concat(parts) : undefined;
    const send = (r, how) => { res.writeHead(r.status, { ...r.headers, "x-kept": how }); res.end(r.body); };
    if (req.method !== "GET") return send(await ask(req, body), "PASS");
    const key = `${req.url} ${VARY.map((h) => (h === "accept" ? /image/.test(req.headers.accept ?? "") : req.headers[h] ?? "")).join("|")}`, had = kept.get(key), age = had ? (Date.now() - had.at) / 1000 : Infinity, s = had && span(had, req.url);
    const fresh = () => { if (!busy.has(key)) busy.set(key, ask(req).then((r) => { if (span(r, req.url)) kept.set(key, r); return r; }).finally(() => busy.delete(key))); return busy.get(key); };
    if (s && age <= s[0]) return send(had, "HIT");
    if (s && age <= s[0] + s[1]) { fresh().catch(() => {}); return send(had, "STALE"); }
    send(await fresh(), "MISS");
  } catch (e) { res.writeHead(502); res.end(String(e)); }
}).listen(port, "127.0.0.1", () => console.log(`in front of ${origin} on ${port}`));
