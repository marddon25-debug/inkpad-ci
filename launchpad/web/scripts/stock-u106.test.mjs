// STARKPad stocks u106 (owner 2026-12-15 "cut all the delays", "make sure quoting price is super fast", "it still
// shows that i own the stock", "add top volume, gainers and losers"). No network, no key, no store: every chain and
// feed is mocked or the code is read as text. Run: node --experimental-strip-types --test scripts/stock-u106.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register, registerHooks, stripTypeScriptTypes } from "node:module";
registerHooks({ resolve(s, c, n) {
  if (s === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (s === "next/server") return n("next/server.js", c);
  return n(s, c);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
Object.assign(process.env, { KV_REST_API_URL: "", KV_REST_API_TOKEN: "" });
for (const k of ["STARKNET_STOCK_ROUTE_B", "STOCK_ROUTE_B_ROLE", "STOCK_ROUTE_B_RH_RPC", "MULTICHAIN_STARKNET_RELAYER_ACCOUNT_MAINNET", "MULTICHAIN_STARKNET_RELAYER_KEY_MAINNET"]) delete process.env[k];
const R = await import("../lib/server/starknet/stockRouteB.ts");
const RL = await import("../lib/server/starknet/stockRouteBRelay.ts");
const S = await import("../lib/ownerStats.ts");
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
/** One exported function from a .tsx file, types stripped, as plain JS (its free names come from `scope`). */
function fnFrom(file, name, scope = {}, until) {
  const s = src(file), i = s.indexOf(`export function ${name}`), j = until ? s.indexOf(until, i) : s.indexOf("\nexport ", i + 10);
  const js = stripTypeScriptTypes(s.slice(i, j).replace("export function", "function")); // these helpers hold no JSX
  return new Function(...Object.keys(scope), `${js}; return ${name};`)(...Object.values(scope));
}

// ───────────────────────────── 1. stock-chain reads fall back ─────────────────────────────
test("reads use two public fallbacks with a 2 s limit; sends stay on our endpoint", () => {
  assert.deepEqual(RL.rhReadRpcs(["https://rpc.mainnet.chain.robinhood.com"]), ["https://rpc.mainnet.chain.robinhood.com", "https://robinhood.drpc.org", "https://4663.rpc.thirdweb.com"]);
  assert.deepEqual(RL.rhReadRpcs(["https://robinhood.drpc.org"]), ["https://robinhood.drpc.org", "https://4663.rpc.thirdweb.com"], "no endpoint twice");
  assert.equal(RL.RH_READ_TIMEOUT_MS, 2_000);
  const s = src("lib/server/starknet/stockRouteBRelay.ts");
  assert.match(s, /export const rhClient = \(\) => \(pc \?\?= createPublicClient\(\{ pollingInterval: 100, transport: fallback\(rhReadRpcs\(\)/);
  assert.match(s, /createWalletClient\(\{ account, transport: fallback\(RH_RPC\(\)\.map/, "the wallet client (sends) never uses the public fallbacks");
});

// ───────────────────────────── 2. the quote's steps run at once ─────────────────────────────
test("allInOrder runs steps at once and reports the FIRST listed failure (the gate), never a later one", async () => {
  const order = [];
  const slow = (v, ms) => new Promise((r) => setTimeout(() => { order.push(v); r(v); }, ms));
  const t0 = Date.now();
  assert.deepEqual(await R.allInOrder([slow("a", 40), slow("b", 40), slow("c", 40)]), ["a", "b", "c"]);
  assert.ok(Date.now() - t0 < 110, "at once, not one after another");
  const gate = new Error("held: validators"), later = new Error("rate limit");
  await assert.rejects(R.allInOrder([new Promise((_, j) => setTimeout(() => j(gate), 30)), Promise.reject(later)]), (e) => e === gate);
  await assert.rejects(R.allInOrder([Promise.resolve(1), Promise.reject(later)]), (e) => e === later);
  assert.equal(R.unsettle(await R.settled(Promise.resolve(7))), 7);
  await assert.rejects(async () => R.unsettle(await R.settled(Promise.reject(later))), (e) => e === later);
});
test("the buy quote's USDC-path reads start early but are used only when that path is picked", () => {
  const q = src("lib/server/starknet/stockRouteB.ts");
  const buy = q.slice(q.indexOf("export async function stockRouteBQuote"), q.indexOf('if (b.side === "sell")', q.indexOf("export async function stockRouteBQuote")));
  assert.match(buy, /const usdcLim = settled\(withinLimits\("in", net6\)\), usdcQ = settled\(lsQuote\("in", net6\)\);/);
  assert.match(buy, /if \(pick\.path === "usdc"\) \[limits, q\] = await allInOrder\(\[usdcLim\.then\(unsettle\), usdcQ\.then\(unsettle\)\] as const\);/);
  assert.ok(buy.indexOf("kyberPreview(USDG, s.token, kin)") > buy.indexOf("buyAmountIn(q.receive"), "the stock price is read for the exact amount the bridge delivers");
});

// ───────────────────────────── 3. delivery log ─────────────────────────────
test("a failed delivery logs the full reason and the relayer's public status; never the key", () => {
  const long = new Error(`RPC: starknet_estimateFee with params {${"x".repeat(900)}}`);
  const l = RL.failLine("0xabcdef0123456789", long, { address: "0x0154", deployed: false, strk: "50.0000" });
  assert.match(l, /\[route-b keeper\] delivery 0xabcdef0123 failed: RPC: starknet_estimateFee with params \{x+/);
  assert.match(l, /\| relayer 0x0154 deployed=false strk=50\.0000$/);
  assert.ok(l.length < 760, "the reason is kept to 600 characters");
  const s = src("lib/server/starknet/stockRouteBRelay.ts");
  const ff = s.slice(s.indexOf("export async function relayerStatus"), s.indexOf("export async function logRelayerStatus"));
  assert.doesNotMatch(ff, /RELAYER_KEY/, "the status reads only the public address");
});
test("another relayer delivering first is not an error", async () => {
  const s = src("lib/server/starknet/stockRouteBRelay.ts");
  assert.match(s, /\} catch \(e\) \{\n(\s+\/\/[^\n]*\n)+\s+if \(await deps\.snDelivered\(ours\[i\]\.id\)\.catch\(\(\) => false\)\) continue;\n\s+v\.error = `The Starknet delivery failed \(\$\{short\(e\)\}\): retrying\.`;\n\s+deps\.logFail\?\.\(ours\[i\]\.id, e\);/);
});

// ───────────────────────────── 4. the page ─────────────────────────────
test("the paused line: an update reads as a short pause, a hold keeps its reason, no 'Checking' line", () => {
  const pausedText = fnFrom("components/starknet/stocks/StocksB.tsx", "pausedText");
  assert.match(pausedText({ enabled: true, deployed: true, keeper: false }, null), /^Trading is updating: back in a few minutes/);
  assert.equal(pausedText({ enabled: true, deployed: true, keeper: true }, "Held: 1 of 4"), "Held: 1 of 4");
  assert.match(pausedText({ enabled: false, deployed: true, keeper: true }, null), /^Trading isn't open right now/);
  const s = src("components/starknet/stocks/StocksB.tsx");
  const code = s.split("\n").filter((l) => !/^\s*(\/\/|\/\*\*|\*)/.test(l)).join("\n"); // comments may name the old line
  assert.doesNotMatch(code, /Checking the stock route/);
  assert.match(s, /\{!live && !blocked && \(health\.data \|\| health\.error\) && \(/);
});
test("holdings refresh on every order step, not only at the end", () => {
  const t = src("components/starknet/stocks/StatusTimeline.tsx");
  assert.match(t, /useEffect\(\(\) => \{ if \(step\) stepFn\.current\?\.\(\); \}, \[step\]\);/);
  assert.match(src("components/starknet/stocks/TradeBox.tsx"), /onFinal=\{\(\) => void bal\.refresh\(\)\} onStep=\{\(\) => void bal\.refresh\(\)\}/);
});
test("the trade box asks 250 ms after typing, refreshes every 10 s, and shows a live-price estimate first", () => {
  const tb = src("components/starknet/stocks/TradeBox.tsx");
  assert.match(tb, /export const QUOTE_DEBOUNCE_MS = 250, QUOTE_REFRESH_MS = 10_000;/);
  const estimateOut = fnFrom("components/starknet/stocks/TradeBox.tsx", "estimateOut", {}, "const TRANSIENT_QUOTE");
  assert.equal(estimateOut("buy", 10_000_000n, 18, 200), "~0.04950");
  assert.equal(estimateOut("sell", 16906221753330555n, 18, 327.68), "~5.48");
  assert.equal(estimateOut("buy", 10_000_000n, 18, null), null);
  assert.equal(estimateOut("buy", 10_000_000n, 18, 0), null);
  assert.match(tb, /\{view \? view\.expected : est \?\? "0\.0"\}/, "the exact quote always wins over the estimate");
});
test("Markets: A-Z, Volume, Gainers, Losers; unknown numbers go last", () => {
  const known = (v) => typeof v === "number" && Number.isFinite(v);
  const railRows = fnFrom("components/starknet/stocks/StockList.tsx", "railRows", { known });
  const st = ["A", "B", "C", "D"].map((t) => ({ token: `0x${t}`, ticker: t }));
  const m = new Map([["0xa", { change24h: 2, volume24hUsd: 10 }], ["0xb", { change24h: -3, volume24hUsd: 500 }], ["0xc", { change24h: null, volume24hUsd: null }], ["0xd", { change24h: 0.5, volume24hUsd: 70 }]]);
  const t = (v) => railRows(st, m, v).map((x) => x.ticker).join("");
  assert.equal(t("az"), "ABCD");
  assert.equal(t("volume"), "BDAC");
  assert.equal(t("gainers"), "ADBC");
  assert.equal(t("losers"), "BDAC");
  const s = src("components/starknet/stocks/StockList.tsx");
  assert.match(s, /\{ id: "az", label: "A-Z" \}, \{ id: "volume", label: "Volume" \}, \{ id: "gainers", label: "Gainers" \}, \{ id: "losers", label: "Losers" \}/);
});

// ───────────────────────────── 5. owner dashboard ─────────────────────────────
test("owner dashboard: the 0.5% route fee counts once an order is delivered (both sides)", () => {
  const now = Date.now();
  const rows = [
    { hash: "0x1", side: "buy", ticker: "AAPL", state: "delivered", created: now - 1000, snTx: "0xa", extraFee6: "0", ls: { amount6: "9750000" }, quote: { costs: { feeUsdg: "47000" } } },
    { hash: "0x2", side: "sell", ticker: "AAPL", state: "delivered", created: now - 1000, quote: { costs: { feeUsdg: "27640" } } },
    { hash: "0x3", side: "sell", ticker: "AAPL", state: "confirmed", created: now - 1000, quote: { costs: { feeUsdg: "99999" } } },
  ];
  const w = S.summarizeStockOrders(rows, now).win[Object.keys(S.summarizeStockOrders(rows, now).win)[0]];
  assert.equal(Math.round(w.feeUsdc * 1e6), 47000 + 27640, "only delivered orders");
  assert.equal(Math.round(w.buyUsdc * 1e6), 9750000, "the route fee is income, not buy volume");
});
