// The Uni mirror keeper: keeps the on-chain price of every mirror current, and its Arc pools on it.
//
//   every minute:
//     1. read the app's mirror board and the REAL market (CNBC, Yahoo), focus list only, per RAW token
//     2. MirrorOracle.push every price that moved > PUSH_BPS, or is getting old (one batch tx)
//        - a move past the oracle's own bound is NOT pushed: it's logged for the guardian
//          (confirmPrice), which is what the bound is for
//     3. only with MIRROR_POOLS=1: MirrorPegKeeper.rebalance every pool off the oracle by > its trigger
//        (off on mainnet: Uni stocks have no platform liquidity; supply only comes from real buys)
//
//   node script/mirror-keeper.mjs [--once]
// env: MIRROR_BOARD_URL (default the local preview, testnet), MIRROR_APP_FILE (the deployment JSON,
//      default web/lib/generated/mirrors-testnet.json), ARC_RPC_URL, REPORTER_KEY_FILE (a file with
//      0x… or PRIVATE_KEY=0x…; default the Arc testnet deployer), PUSH_BPS (30), REFRESH_S (3600).
// The reporter key only reports prices and pays gas; the oracle bounds what it can move.
import { createRequire } from "node:module";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const contracts = path.resolve(here, "..");
const web = path.resolve(contracts, "../web");
const req = createRequire(path.join(web, "package.json"));
const { createPublicClient, createWalletClient, fallback, http, getAddress, parseAbi, parseEventLogs } = req("viem");
// This Mac's router DNS drops out now and then (ENOTFOUND for minutes, 2026-10-29): resolve through the
// system first and fall back to public resolvers, so a home-DNS blip never stalls the prices.
{
  const dns = await import("node:dns");
  const { Agent, setGlobalDispatcher } = req("undici");
  const pub = new dns.promises.Resolver();
  pub.setServers(["1.1.1.1", "8.8.8.8"]);
  const lookup = (host, opts, cb) => {
    if (typeof opts === "function") { cb = opts; opts = {}; }
    const all = !!opts?.all;
    dns.lookup(host, { family: opts?.family ?? 0, all: true }, async (err, list) => {
      let out = !err && Array.isArray(list) && list.length ? list : null;
      if (!out) {
        try { out = (await pub.resolve4(host)).map((address) => ({ address, family: 4 })); } catch { out = null; }
      }
      if (!out?.length) return cb(err ?? new Error(`no address for ${host}`));
      if (all) cb(null, out); else cb(null, out[0].address, out[0].family);
    });
  };
  setGlobalDispatcher(new Agent({ connect: { lookup } }));
}
const { privateKeyToAccount } = req("viem/accounts");

const app = JSON.parse(readFileSync(process.env.MIRROR_APP_FILE || path.join(web, "lib/generated/mirrors-testnet.json"), "utf8"));
const testnet = app.chainId === 5042002;
const BOARD = process.env.MIRROR_BOARD_URL || `http://localhost:3171/api/mirror/board?chainId=${app.chainId}`;
const RPC = process.env.ARC_RPC_URL || (testnet ? "https://rpc.testnet.arc.network" : "https://rpc.mainnet.arc.io");
const PUSH_BPS = Number(process.env.PUSH_BPS || 30);
const REFRESH_S = Number(process.env.REFRESH_S || 3600);
const keyFile = process.env.REPORTER_KEY_FILE || path.resolve(contracts, "../../arcns/contracts/.env.testnet.local");
const key = readFileSync(keyFile, "utf8").match(/(0x[0-9a-fA-F]{64})/)[1];
const acct = privateKeyToAccount(key);
const once = process.argv.includes("--once");

const chain = { id: app.chainId, name: "Arc", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
// Arc's public RPC rate-limits: reads fall back across hosts with retries; sends stay on one host.
const READ_HOSTS = testnet ? [RPC] : [...new Set([RPC, "https://arc.gateway.tenderly.co", "https://arc.drpc.org", "https://rpc.mainnet.arc.io"])];
const pub = createPublicClient({ chain, batch: { multicall: true }, transport: fallback(READ_HOSTS.map((h) => http(h, { retryCount: 3, retryDelay: 800 }))) });
const wal = createWalletClient({ account: acct, chain, transport: fallback(READ_HOSTS.map((h) => http(h, { retryCount: 2, retryDelay: 800 }))) });
const oracleAbi = parseAbi([
  "function push(address[] tokens, uint128[] prices, uint64[] times)",
  "function priceOf(address token) view returns (uint256 price, uint256 updatedAt, bool fresh)",
  "function maxMoveBps() view returns (uint16)",
  "function reporter(address) view returns (bool)",
  "event PushSkipped(address indexed token, uint256 price, uint8 reason)",
]);
const SKIP = { 1: "unknown feed", 2: "frozen", 3: "bad price", 4: "no first price (guardian)", 5: "window bound (guardian)", 6: "daily bound (guardian)" };
const keeperAbi = parseAbi(["function rebalance(address token) returns (uint256 usdcAmount, uint256 tokenAmount)", "function triggerBps() view returns (uint16)"]);
const log = (...a) => console.log(new Date().toISOString().slice(0, 19), ...a);

if (!app.oracle) throw new Error("no oracle in the deployment file");
if (!(await pub.readContract({ address: app.oracle, abi: oracleAbi, functionName: "reporter", args: [acct.address] }))) {
  throw new Error(`${acct.address} is not a reporter on ${app.oracle}`);
}
const maxMove = Number(await pub.readContract({ address: app.oracle, abi: oracleAbi, functionName: "maxMoveBps" }));
const trigger = app.keeper && process.env.MIRROR_POOLS === "1" ? Number(await pub.readContract({ address: app.keeper, abi: keeperAbi, functionName: "triggerBps" })) : 0;
log(`keeper for chain ${app.chainId}: oracle ${app.oracle}${trigger ? `, pools ${app.keeper}` : ""}, reporter ${acct.address}`);

// Only the most liquid names are kept current (owner 2026-10-29: "focus on the top, most liquid ones":
// <= 0.6% round trip at $5k on Robinhood Chain and the pool within 2% of the real market, measured).
const FOCUS = new Set((process.env.MIRROR_FOCUS || "TSLA,NVDA,AAPL,MSFT,GOOGL,META,SPY,QQQ,MSTR,CRCL,COIN,PLTR,MU,TSM,COST,SGOV").split(",").map((x) => x.trim().toUpperCase()));
const CHECK_BPS = Number(process.env.CHECK_BPS || 100); // two independent real-market reads must agree this close

/** The real market, read HERE (not trusting the board alone): CNBC, and Yahoo where it answers. */
async function realMarket(symbols) {
  const out = new Map();
  for (let i = 0; i < symbols.length; i += 9) {
    const ch = symbols.slice(i, i + 9);
    const j = await fetch(`https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol?symbols=${ch.join("|")}&requestMethod=itv&noform=1&partnerId=2&fund=1&exthrs=1&output=json&events=1`, { headers: { "user-agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(10_000) }).then((r) => r.json()).catch(() => null);
    for (const q of j?.FormattedQuoteResult?.FormattedQuote ?? []) {
      const v = Number(String(q.last ?? "").replace(/,/g, ""));
      if (v > 0) out.set(String(q.symbol).toUpperCase(), { cnbc: v });
    }
  }
  await Promise.all(symbols.map(async (sym) => {
    let j = null;
    for (const host of ["query1", "query2"]) {
      j = await fetch(`https://${host}.finance.yahoo.com/v8/finance/chart/${sym}?range=1d&interval=1d`, { headers: { "user-agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(8_000) }).then((r) => r.json()).catch(() => null);
      if (j?.chart?.result?.[0]?.meta?.regularMarketPrice > 0) break;
    }
    const v = j?.chart?.result?.[0]?.meta?.regularMarketPrice;
    if (v > 0) out.set(sym, { ...(out.get(sym) ?? {}), yahoo: v });
  }));
  return out;
}

const lastMult = new Map();
// symbol -> last price (per raw token) two real sources (CNBC + Yahoo) agreed on; kept across restarts (audit F6)
const LAST_TWO_FILE = process.env.LAST_TWO_FILE || path.join(contracts, "ops/mirrors-mainnet-2026-10-27/run-live/keeper-last-two.json");
const lastTwo = new Map(Object.entries((() => { try { return JSON.parse(readFileSync(LAST_TWO_FILE, "utf8")); } catch { return {}; } })()));
const saveLastTwo = () => { try { writeFileSync(LAST_TWO_FILE, JSON.stringify(Object.fromEntries(lastTwo))); } catch { /* best effort */ } };

// Audit 2026-10-30 (K1/K2): the tokens and their multipliers come from the LOCAL deployment file and Robinhood Chain
// itself, never the public board; and a price is pushed only with a NON-CNBC confirmation (Yahoo within CHECK_BPS, or
// the Robinhood Chain market within VENUE_BPS). The venue only ever confirms, it is never the price.
const VENUE_BPS = Number(process.env.VENUE_BPS || 50); // the venue confirms only when this close (audit F5)
const VENUE_ONLY_MOVE_BPS = Number(process.env.VENUE_ONLY_MOVE_BPS || 200); // and then moves the oracle at most this per push
const RH_RPC = process.env.RH_RPC_URL || "https://rpc.mainnet.chain.robinhood.com";
const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168";
const rhPub = createPublicClient({ transport: fallback([http(RH_RPC, { retryCount: 3, retryDelay: 800 })]) });
const multAbi = parseAbi(["function uiMultiplier() view returns (uint256)"]);
const ROWS = Object.entries(app.assets)
  .filter(([sym, a]) => FOCUS.has(sym.toUpperCase()) && (a.source ?? "robinhood") === "robinhood")
  .map(([symbol, a]) => ({ symbol, token: getAddress(a.token), underlying: getAddress(a.underlying) }));

/** USD per raw token on Robinhood Chain's own market (1 raw-token unit x 1e18 sold for USDG on KyberSwap). */
async function venueUsd(underlying) {
  const j = await fetch(`https://aggregator-api.kyberswap.com/robinhood/api/v1/routes?tokenIn=${underlying}&tokenOut=${USDG}&amountIn=1000000000000000000`, { headers: { "x-client-id": "unipad" }, signal: AbortSignal.timeout(8_000) }).then((r) => r.json()).catch(() => null);
  const out = Number(j?.data?.routeSummary?.amountOut ?? 0);
  return out > 0 ? out / 1e6 : 0;
}

async function tick() {
  const now = Math.floor(Date.now() / 1000);
  const push = [];
  const real = await realMarket(ROWS.map((r) => r.symbol.toUpperCase()));
  for (const r of ROWS) {
    const m = real.get(r.symbol.toUpperCase()) ?? {};
    // the dividend/split multiplier, read from the real token itself; a failed read keeps the last known value, none =
    // not pushed (never 1)
    const live = await rhPub.readContract({ address: r.underlying, abi: multAbi, functionName: "uiMultiplier" }).catch(() => 0n);
    if (live > 0n) lastMult.set(r.symbol, Number(live) / 1e18);
    const mult = lastMult.get(r.symbol);
    if (!mult) { log(`CHECK: ${r.symbol}: multiplier unknown, not pushed`); continue; }
    const off = (a, b) => (Math.abs(a - b) / b) * 10_000;
    if (!(m.cnbc > 0) && !(m.yahoo > 0)) { log(`CHECK: ${r.symbol}: no market read, not pushed`); continue; }
    const ref = m.cnbc > 0 ? m.cnbc : m.yahoo; // per share
    // a non-CNBC confirmation is required (K1): Yahoo, else the venue
    let confirmed = null;
    if (m.cnbc > 0 && m.yahoo > 0) {
      // two real sources: they settle it, or nothing is pushed (a movable pool never breaks their tie: audit F5)
      if (off(m.yahoo, ref) > CHECK_BPS) { log(`CHECK: ${r.symbol}: CNBC ${m.cnbc} vs Yahoo ${m.yahoo} disagree, not pushed`); continue; }
      confirmed = "Yahoo";
    }
    if (!confirmed) {
      const v = await venueUsd(r.underlying); // per raw token = per share x multiplier
      if (v > 0 && off(v / mult, ref) <= VENUE_BPS) confirmed = "Robinhood market";
      else { log(`CHECK: ${r.symbol}: CNBC ${m.cnbc ?? "-"} Yahoo ${m.yahoo ?? "-"} venue ${v ? (v / mult).toFixed(2) : "-"} not confirmed, not pushed`); continue; }
    }
    const p = ref * mult;
    const [op, oat] = await pub.readContract({ address: app.oracle, abi: oracleAbi, functionName: "priceOf", args: [r.token] }).catch(() => [0n, 0n]);
    const old = op > 0n ? Number(op) / 1e8 : 0;
    if (!old) {
      log(`GUARDIAN: ${r.symbol} has no on-chain price yet; its first price needs confirmPrice`);
      continue;
    }
    const moved = (Math.abs(p - old) / old) * 10_000;
    // confirmed only by the (permissionless) venue: small steps only, so a moved pool can't walk the price far
    if (confirmed === "Robinhood market") {
      // venue-confirmed: at most VENUE_ONLY_MOVE_BPS from the last price two REAL sources agreed on (never stepping on)
      const anchor = lastTwo.get(r.symbol);
      if (!anchor) { log(`CHECK: ${r.symbol}: no two-source price yet, a venue-only push is refused`); continue; }
      if ((Math.abs(p - anchor) / anchor) * 10_000 > VENUE_ONLY_MOVE_BPS) { log(`CHECK: ${r.symbol}: ${p.toFixed(2)} vs last two-source ${anchor.toFixed(2)}: venue-only, not pushed`); continue; }
    } else {
      lastTwo.set(r.symbol, p);
      saveLastTwo();
    }
    const stale = !oat || now - Number(oat) > REFRESH_S;
    if (moved < PUSH_BPS && !stale) continue;
    // The oracle anchors each window; a move this big would revert the whole batch. Leave it to the
    // guardian (confirmPrice) and keep everything else current.
    if (moved > maxMove * 0.9) {
      log(`GUARDIAN: ${r.symbol} moved ${(moved / 100).toFixed(2)}% (${old} -> ${p}); needs confirmPrice`);
      continue;
    }
    push.push({ token: r.token, price: BigInt(Math.round(p * 1e8)), sym: r.symbol });
  }
  if (push.length) {
    const h = await wal.writeContract({
      address: app.oracle,
      abi: oracleAbi,
      functionName: "push",
      args: [push.map((x) => x.token), push.map((x) => x.price), push.map(() => BigInt(now - 2))],
    });
    const rc = await pub.waitForTransactionReceipt({ hash: h });
    const skipped = parseEventLogs({ abi: oracleAbi, logs: rc.logs, eventName: "PushSkipped" });
    const sym = new Map(push.map((x) => [x.token.toLowerCase(), x.sym]));
    log(`pushed ${push.length - skipped.length}/${push.length} prices (${rc.status}, gas ${rc.gasUsed}):`, push.map((x) => x.sym).join(" "));
    for (const e of skipped) log(`GUARDIAN: ${sym.get(e.args.token.toLowerCase())} skipped: ${SKIP[e.args.reason] ?? e.args.reason}`);
  }
  if (!app.keeper || process.env.MIRROR_POOLS !== "1") return;
  const board = await fetch(BOARD, { signal: AbortSignal.timeout(90_000) }).then((x) => x.json());
  for (const r of board.rows) {
    if (r.poolDeviationBps === null || Math.abs(r.poolDeviationBps) <= trigger) continue;
    try {
      const { request, result } = await pub.simulateContract({ account: acct, address: app.keeper, abi: keeperAbi, functionName: "rebalance", args: [getAddress(r.token)] });
      const h = await wal.writeContract(request);
      const rc = await pub.waitForTransactionReceipt({ hash: h });
      log(`rebalanced ${r.symbol} pool (${r.poolDeviationBps} bps off): usdc ${result[0]} token ${result[1]} (${rc.status})`);
    } catch (e) {
      log(`rebalance ${r.symbol} skipped: ${e.shortMessage || e.message}`);
    }
  }
}

for (;;) {
  await tick().catch((e) => log("tick failed:", e.shortMessage || e.message));
  if (once) break;
  await new Promise((r) => setTimeout(r, 60_000));
}
