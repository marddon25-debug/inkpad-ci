// Node only, not "server-only" (instrumentation.ts imports it; see lib/server/warmBoot.ts for the same shape).
//
// INK Launcher on a machine of its own (not on Vercel, where a server lives for a request). As soon as it listens it asks
// itself for what the first visitors open, so that none of them waits while the pad's history is read or a page's code is
// loaded; after that for the list and the board once a minute, which keeps the history read on. None of it with
// CACHE_WARMER=off, or with TRADE_INDEXER=off (the shared code's word for "nothing here follows a chain by itself").
import { INKPAD } from "../site";

const NEWEST = 20, EVERY_MS = 60_000;
let started = false;
export function bootInkWarmer(): void {
  if (started || process.env.CACHE_WARMER?.trim() === "off" || process.env.TRADE_INDEXER?.trim() === "off") return;
  started = true;
  const flag = process.argv.findIndex((a) => a === "-p" || a === "--port");
  const port = process.env.PORT || (flag >= 0 ? process.argv[flag + 1] : "") || "3000";
  const base = `http://127.0.0.1:${port}${process.env.NEXT_PUBLIC_BASE_PATH || ""}`, on = `chain=${INKPAD.chainKey}`;
  // (as a browser: next.config.js hands a token page made for link previews to anything that calls itself "node")
  const ask = (p: string) => fetch(base + p, { cache: "no-store", headers: { "user-agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(60_000) }).then((r) => (r.ok ? r.text() : "")).catch(() => "");
  const lists = () => Promise.all([ask(`/api/tokens?${on}&listed=1`), ask("/api/ink-board")]);
  const wait = (ms: number) => new Promise<void>((r) => { (setTimeout(r, ms) as unknown as { unref?: () => void }).unref?.(); });
  void (async () => {
    for (let i = 0; i < 40; i++) { await wait(2_000); if (await ask("/api/health")) break; }
    const [list] = await lists();
    let tokens: string[] = [];
    try { tokens = (JSON.parse(list) as { tokens: { address: string }[] }).tokens.slice(0, NEWEST).map((t) => t.address); } catch { /* the chain did not answer: the pages all the same */ }
    for (const p of ["", "/terminal", "/launch", "/portfolio", "/bridge", "/bundle", "/tools", "/docs", ...tokens.slice(0, 1).map((a) => `/token/${a}`)]) await ask(INKPAD.home + p);
    for (const a of tokens) await Promise.all([ask(`/api/token/${a}?${on}`), ask(`/api/token/${a}/trades?${on}&limit=2000`), ask(`/api/token/${a}/market?${on}`)]);
    for (;;) { await wait(EVERY_MS); await lists(); }
  })();
}
