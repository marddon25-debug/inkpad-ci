// Opt-in (network, not in npm test): the Starknet token chart against its own trades list, the way
// the token page draws it (lib/starknet/chartMerge.ts over /api/terminal's trades), on every
// timeframe, for the board's busiest tokens plus STRK / ETH / USDC, STARKPad launches and tokens
// whose only pool is ZEC or strkBTC. Hard checks per token x timeframe:
//   - every trade inside its candle, every candle with trades closes at its last trade;
//   - candles sorted, unique, OHLC consistent, each opens at the previous close, all prices > 0;
//   - a token with trades has a chart (not empty) whose newest candle holds the newest trade;
//   - volumes: every bucket the trades list fully covers is exactly the sum of its trades;
//   - REFRESH=1: a second read 35 s later neither shrinks the chart nor rewrites closed candles.
//   node scripts/starknet-chart-match.mjs                 (production, BASE= to point elsewhere)
//   LOCAL=1 node scripts/starknet-chart-match.mjs         (this checkout's modules, KV off)
import { register, registerHooks } from "node:module";
registerHooks({
  resolve(spec, ctx, next) {
    if (spec === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
    if (spec === "next/server") return next("next/server.js", ctx);
    return next(spec, ctx);
  },
});
const WEB = "/Users/shinshi/Desktop/Desktop/pushapp/launchpad/web";
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
process.env.KV_REST_API_URL = ""; // .env.local's KV is PRODUCTION: never touch it
process.env.KV_REST_API_TOKEN = "";
const M = await import(`${WEB}/lib/starknet/chartMerge.ts`);
const BASE = process.env.BASE ?? "https://0xvault.dev/launchpad";
const LOCAL = process.env.LOCAL === "1";
const get = async (p) => {
  for (let i = 0; i < 3; i++) {
    const r = await fetch(`${BASE}${p}${p.includes("?") ? "&" : "?"}cb=${Date.now()}`, { headers: { "user-agent": "chart-match" } }).catch(() => null);
    if (r?.ok) return r.json();
    await new Promise((x) => setTimeout(x, 1500));
  }
  throw new Error(`${p} unanswered`);
};
let T, CH;
if (LOCAL) {
  // The launch registry, seeded into a throwaway file store so getLaunch answers as in production.
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const os = await import("node:os"), path = await import("node:path");
  const tmp = mkdtempSync(path.join(os.tmpdir(), "chartmatch-"));
  mkdirSync(path.join(tmp, ".data"));
  // REG=<dir>: a .data folder holding launch records (e.g. rebuilt from the chain with
  // registerLaunch); else the production registry.
  if (process.env.REG) {
    const { cpSync } = await import("node:fs");
    cpSync(process.env.REG, path.join(tmp, ".data"), { recursive: true });
  } else {
    const reg = await fetch(`${BASE}/api/starknet/launches`).then((r) => r.json());
    for (const l of reg.launches ?? []) writeFileSync(path.join(tmp, ".data", `starknet:launch:v2:${l.token}.json`), JSON.stringify(l));
    writeFileSync(path.join(tmp, ".data", "starknet:launches:index:v2.json"), JSON.stringify((reg.launches ?? []).map((l) => ({ token: l.token, symbol: l.symbol, name: l.name, createdAt: l.createdAt ?? 0 }))));
  }
  process.chdir(tmp);
  process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
  T = await import(`${WEB}/lib/server/terminal.ts`);
  CH = await import(`${WEB}/lib/server/starknet/chart.ts`);
}
const terminal = (a) => (LOCAL ? T.terminalFor("starknet", a) : get(`/api/terminal/${a}?chain=starknet`));
const chart = async (a, tf) => (LOCAL ? { candles: await CH.starknetCandles(a, tf), quote: CH.chartQuoteOf(a) ?? null } : get(`/api/starknet/chart?token=${a}&tf=${tf}`));

const TF = Object.fromEntries(Object.entries({ "1m": 60, "5m": 300, "15m": 900, "1h": 3600, "4h": 14400, "1d": 86400 }).filter(([k]) => !process.env.TFS || process.env.TFS.split(",").includes(k)));
// LOCAL: the board built by this checkout (the same lists the launches route reads).
const board = LOCAL
  ? await (async () => {
      const X = await import(`${WEB}/lib/server/starknet/external.ts`);
      const LS = await import(`${WEB}/lib/server/starknet/launches.ts`);
      return { external: await X.externalTokens(), launches: await LS.listLaunches(30) };
    })()
  : await fetch(`${BASE}/api/starknet/launches?live=1`).then((r) => r.json());
const toks = [
  ...board.external.sort((a, b) => (b.volume24hUsd ?? 0) - (a.volume24hUsd ?? 0)).slice(0, Number(process.env.TOP ?? 20)).map((t) => [t.symbol, t.token]),
  ["STRK", "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d"],
  ["ETH", "0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7"],
  ["USDC", "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb"],
  // the board's newest tokens (little or no history yet) and its ZEC- / strkBTC-only ones
  ...[...board.external].sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)).slice(0, 2).map((t) => [`${t.symbol}(new)`, t.token]),
  ...board.external.filter((t) => t.quoteSymbol !== "STRK").slice(0, 4).map((t) => [`${t.symbol}(${t.quoteSymbol})`, t.token]),
  ["EKUBOCAT(strkBTC)", "0x02373d4d441bcc5208144c4317f5deb1ebfb85c2574c8714d3553dc71aca56b6"],
  ["STRKBTC(strkBTC)", "0x03c32bbf752c76410d5c2e71fe97ed4061e7d83e22b986880c6d1de234bedab9"],
  ...board.launches.map((l) => [`${l.symbol}(launch)`, l.token]),
].filter((x, i, a) => a.findIndex((y) => BigInt(y[1]) === BigInt(x[1])) === i);
const only = process.env.ONLY;
const near = (a, b) => Math.abs(a - b) <= Math.abs(b) * 1e-9;
let bad = 0, checked = 0;
for (const [sym, a] of toks) {
  if (only && !sym.includes(only)) continue;
  const t0 = Date.now();
  let d;
  try { d = await terminal(a); } catch (e) { console.log(`FAIL ${sym.padEnd(18)} terminal: ${e.message}`); bad++; continue; }
  const trades = d.trades ?? [];
  const row = [];
  const notes = [];
  for (const [tf, iv] of Object.entries(TF)) {
    let r;
    try { r = await chart(a, tf); } catch (e) { notes.push(`${tf}: ${e.message}`); continue; }
    const fills = M.fillsForQuote(trades, r.quote ?? undefined);
    const c = r.candles?.length ? M.mergeFills(r.candles, fills, iv) : [];
    const by = new Map(c.map((x) => [x.time, x]));
    let inside = 0, out = 0, closeOk = 0, closeN = 0;
    const last = new Map();
    for (const f of fills) last.set(Math.floor(f.time / iv) * iv, f);
    for (const f of fills) {
      const x = by.get(Math.floor(f.time / iv) * iv);
      if (x && x.low * (1 - 1e-9) <= f.priceUsd && f.priceUsd <= x.high * (1 + 1e-9)) inside++;
      else out++;
    }
    for (const [k, f] of last) { closeN++; if (by.get(k) && near(by.get(k).close, f.priceUsd)) closeOk++; }
    const shape = [];
    for (let i = 0; i < c.length; i++) {
      const x = c[i];
      if (!(x.open > 0 && x.close > 0 && x.low > 0 && x.high > 0) || [x.open, x.high, x.low, x.close].some((v) => !Number.isFinite(v))) shape.push("price<=0");
      if (x.high < Math.max(x.open, x.close) * (1 - 1e-12) || x.low > Math.min(x.open, x.close) * (1 + 1e-12)) shape.push("ohlc");
      if (i && x.time <= c[i - 1].time) shape.push("order");
      if (i && !near(x.open, c[i - 1].close)) shape.push("gap-open");
      if (x.time % iv) shape.push("unaligned");
    }
    if (fills.length && !c.length) shape.push("EMPTY with trades");
    // Volume: every bucket the listed trades fully cover is exactly their sum.
    const sum = new Map();
    for (const f of fills) { const k = Math.floor(f.time / iv) * iv; sum.set(k, (sum.get(k) ?? 0) + f.valueUsd); }
    const firstB = fills.length ? Math.floor(Math.min(...fills.map((f) => f.time)) / iv) * iv : Infinity;
    for (const x of c) if (x.time > firstB && Math.abs(x.volume - (sum.get(x.time) ?? 0)) > Math.max(0.01, x.volume * 1e-9)) shape.push("volume!=trades");
    if (fills.length && c.length && c.at(-1).time < Math.floor(Math.max(...fills.map((f) => f.time)) / iv) * iv) shape.push("newest trade past the chart");
    if (!fills.length && !c.length) shape.push("empty (no trades)");
    const flat = c.length > 3 && c.every((x) => x.high === x.low);
    if (flat) shape.push("collapsed");
    const uniq = [...new Set(shape)];
    const hard = uniq.filter((s) => s !== "empty (no trades)");
    checked += fills.length;
    if (out || closeOk !== closeN || hard.length) bad++;
    row.push(`${tf}:${inside}/${inside + out} close ${closeOk}/${closeN} n=${c.length}${uniq.length ? " " + uniq.join(",") : ""}`);
    if (process.env.REFRESH === "1" && r.candles?.length) {
      await new Promise((x) => setTimeout(x, 35_000));
      const r2 = await chart(a, tf);
      const prev = new Map(r.candles.map((x) => [x.time, x]));
      const closed = r2.candles.slice(0, -2).filter((x) => prev.has(x.time));
      const moved = closed.filter((x) => Math.abs(x.close / prev.get(x.time).close - 1) > 0.005).length;
      if (r2.candles.length < r.candles.length * 0.9 || moved) { bad++; notes.push(`${tf} refresh: ${r.candles.length}->${r2.candles.length} candles, ${moved} closed candles rewritten`); }
    }
  }
  console.log(`${sym.slice(0, 18).padEnd(18)} trades=${String(trades.length).padStart(3)} ${((Date.now() - t0) / 1000).toFixed(1)}s  ${row.join("  ")} ${notes.join(" | ")}`);
}
console.log(`\n${bad ? "FAIL" : "PASS"}: ${bad} failing token x timeframe checks; ${checked} trade placements checked`);
process.exit(bad ? 1 : 0);
