// The stocks page's own balances (owner 2026-12-14: "load balance from wallet to stock page almost instantly"):
// USDC + S-USDG + every S- stock of route B, in ONE multicall; unread = unknown, never zero; the page and the trade box
// share one URL, polled from the page's first render.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(s, c, n) {
  if (s === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  if (s === "next/server") return n("next/server.js", c);
  return n(s, c);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const SB = await import("../lib/server/starknet/stockBalances.ts");
const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");

test("stock balances: USDC, S-USDG and every S- stock of the config, nothing else", () => {
  const ts = SB.stockBalanceTokens();
  const cfg = JSON.parse(read("lib/starknet/stockRouteB.json"));
  assert.equal(ts[0].symbol, "USDC");
  assert.equal(ts.length, 2 + Object.keys(cfg.stocks).length);
  assert.ok(ts.every((t) => /^0x[0-9a-f]{64}$/.test(t.address)));
});

test("stock balances: the aggregate decodes per token; a short answer leaves the rest unknown (never zero)", () => {
  const ts = [{ address: "0x1", symbol: "USDC", decimals: 6 }, { address: "0x2", symbol: "S-SPY", decimals: 18 }, { address: "0x3", symbol: "S-AAPL", decimals: 18 }];
  const full = SB.decodeAggregate(["0x64", "0x3", "0x2", "0x5", "0x0", "0x2", "0x0", "0x1", "0x2", "0x7", "0x0"], ts);
  assert.equal(full.block, 100);
  assert.deepEqual(full.holdings.map((h) => h.raw), ["5", String(1n << 128n), "7"]);
  assert.equal(full.unknown, undefined);
  const short = SB.decodeAggregate(["0x64", "0x2", "0x2", "0x5", "0x0", "0x2", "0x9", "0x0"], ts);
  assert.deepEqual(short.holdings.map((h) => h.raw), ["5", "9"]);
  assert.deepEqual(short.unknown, ["0x3"]);
});

test("stock balances: page and trade box share ONE url, polled every 8 s from the page's first render", () => {
  const api = read("lib/client/stocksApi.ts");
  assert.match(api, /export const stocksBalancesUrl = \(owner: string\): string => withBase\(`\/api\/starknet\/stock-balances\?owner=\$\{owner\}`\);/);
  assert.match(api, /export const STOCK_BALANCES_EVERY_MS = 8_000;/);
  assert.match(read("components/starknet/stocks/TradeBox.tsx"), /usePoll<.+>\(address \? stocksBalancesUrl\(address\) : null, \{ every: STOCK_BALANCES_EVERY_MS/);
  assert.match(read("components/starknet/stocks/StocksB.tsx"), /usePoll\(address \? stocksBalancesUrl\(address\) : null, \{ every: STOCK_BALANCES_EVERY_MS/);
  assert.match(read("app/api/starknet/stock-balances/route.ts"), /rateLimit\(`sn:sbal:\$\{callerIp\(req\)\}`, 60, 60_000\)/);
});

test("browser checks: a busy provider (429, 5xx, dropped) is read again before a check fails; a real 4xx is not", () => {
  const v = read("lib/client/stocksVerify.ts");
  assert.match(v, /export const READ_TRIES = 3, READ_RETRY_MS = \[700, 1_800\] as const;/);
  assert.match(v, /if \(r && r\.status >= 400 && r\.status < 500 && r\.status !== 429\) return null;/);
});

test("parallel orders: the trade box tracks every signed order side by side and keeps re-quoting; 120 quotes a minute", () => {
  const tb = read("components/starknet/stocks/TradeBox.tsx");
  assert.match(tb, /const \[actives, setActives\] = useState</);
  assert.match(tb, /setActives\(\(a\) => \[\{ hash: answer\.hash, snTx, saved: withTx \}, \.\.\.a\.filter\(\(x\) => x\.hash !== answer\.hash\)\]\.slice\(0, ACTIVE_SHOWN\)\);/);
  assert.match(tb, /useEffect\(\(\) => \{ if \(step\) return; const i = setInterval\(\(\) => \{ if \(!document\.hidden\) void preview\(\); \}, QUOTE_REFRESH_MS\);/, "an order on its way no longer stops the price refresh");
  assert.doesNotMatch(tb, /\bsetActive\(/);
  const api = read("app/api/starknet/stock-route-b/route.ts");
  assert.match(api, /^const QUOTES_PER_MIN = 120;/m);
  assert.match(api, /cheap \? 240 : QUOTES_PER_MIN, 60_000\)/);
});

test("stock chart history: Yahoo closes decoded, gaps dropped (never drawn as zero), too-short answers refused", async () => {
  const { decodeYahoo } = await import("../lib/stockHistoryDecode.ts");
  const j = { chart: { result: [{ timestamp: [1, 2, 3, 4], indicators: { quote: [{ close: [10, null, 0, 12.5] }] }, meta: { chartPreviousClose: 9.5, regularMarketPrice: 12.6 } }] } };
  assert.deepEqual(decodeYahoo(j), { t: [1, 4], c: [10, 12.5], prevClose: 9.5, price: 12.6 });
  assert.equal(decodeYahoo({ chart: { result: [{ timestamp: [1], indicators: { quote: [{ close: [5] }] } }] } }), null);
  assert.equal(decodeYahoo(null), null);
  const srv = read("lib/server/starknet/stockHistory.ts");
  assert.match(srv, /if \(!stockRouteBConfig\(\)\?\.stocks\[T\]\) return Promise\.reject/, "only the route's own tickers are fetched");
  assert.match(srv, /p\.catch\(\(\) => \{ if \(cache\.get\(key\)\?\.p === p\) cache\.delete\(key\); \}\);/, "a failure is never cached");
});

test("stocks page layout (astock.fi style): rail | chart | trade box, positions underneath; the terms gate stays", () => {
  const b = read("components/starknet/stocks/StocksB.tsx");
  assert.match(b, /xl:grid-cols-\[272px_minmax\(0,1fr\)_380px\]/);
  assert.match(b, /<StockChart key=\{stock\.ticker\} stock=\{stock\} market=\{markets\.get\(stock\.token\.toLowerCase\(\)\)\} \/>/);
  assert.match(b, /<Positions stocks=\{stocks\} markets=\{markets\} onPick=\{setPicked\} \/>/);
  assert.match(b, /<details open=\{!ack\}/, "the terms stay open until confirmed");
  const c = read("components/starknet/stocks/StockChart.tsx");
  assert.match(c, /export const CHART_RANGES = \["1D", "1M", "3M", "1Y"\] as const;/);
  assert.match(c, /Price history is unavailable right now\./, "no history = no line, never a made-up one");
  for (const f of ["components/starknet/stocks/StockChart.tsx", "components/starknet/stocks/Positions.tsx", "components/starknet/stocks/StocksB.tsx"]) {
    assert.doesNotMatch(read(f).replace(/^\s*\/\/.*$/gm, ""), /Robinhood/, `${f}: never named to users`);
    assert.doesNotMatch(read(f), /[–—]/, `${f}: no en or em dash`);
  }
});

test("stocks UX polish: sell percent chips, folded fee lines, a link per stock, the phone strip, no blank chart on range change", () => {
  const tb = read("components/starknet/stocks/TradeBox.tsx");
  assert.match(tb, /const SELL_PCTS = \[25, 50, 75, 100\];/);
  assert.match(tb, /v === 100 \? payBal : \(payBal \* BigInt\(v\)\) \/ 100n/, "Max sells the exact balance, a share is rounded down");
  assert.match(tb, /<details className="group border-y[^>]+data-testid="sn-stocks-b-fees">/);
  const b = read("components/starknet/stocks/StocksB.tsx");
  assert.match(b, /new URLSearchParams\(location\.search\)\.get\("stock"\)/);
  assert.match(b, /history\.replaceState\(history\.state, "", u\)/);
  assert.match(b, /<StockStrip stocks=\{stocks\} markets=\{markets\} picked=\{stock\.ticker\} onPick=\{setPicked\} className="xl:hidden" \/>/);
  assert.match(read("components/starknet/stocks/StockChart.tsx"), /const data = fresh \?\? kept\.current;/);
});

test("KyberSwap, two ways in (measured 2026-12-14: the labelled and the plain call have separate limits)", () => {
  const v = read("lib/client/stocksVerify.ts");
  assert.match(v, /export const KYBER_WAYS: readonly RequestInit\[\] = \[\{\}, \{ headers: \{ "x-client-id": "starkpad" \} \}\];/, "the browser asks plainly first: no preflight");
  assert.match(v, /for \(let round = 0; round < 2; round\+\+\)/);
  const sv = read("lib/server/starknet/stockRouteB.ts");
  assert.match(sv, /if \(!retried\) \{ const other = await kyberPlain\(url, init\); if \(other\) return other; \}/, "a 429 tries the other way before any wait");
  assert.match(sv, /if \(paused > 0 && !retried\) \{ const other = await kyberPlain\(url, init\); if \(other\) return other; \}/);
});
