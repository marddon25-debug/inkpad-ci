// Builds lib/generated/mirrors.json: the assets UniPad mirrors onto Arc (lib/mirrors.ts), each a
// real Solana token the vault can lock. Nothing is typed in by hand without being checked:
//   * stocks/ETFs come from lib/generated/stocks.json (already verified on chain by
//     scripts/stocks-catalog.mjs), preferring the xStocks token over Backpack's when both exist;
//   * coins are named here by mint and must (1) exist on chain with the stated token program and
//     decimals, and (2) be on Jupiter's verified list under the expected symbol;
//   * Robinhood Stock Tokens (reserve on Robinhood Chain, reached over CCIP via Base) are added for
//     tickers not already mirrored from Solana, each from the same verified catalog;
//   * EVERY asset must route both ways for $50 right now (Jupiter on Solana, KyberSwap on Robinhood
//     Chain), since the desk prices and restocks through that route. Anything that fails is left out.
//
// Mirrors are named Uni + the real ticker: UniTSLA "Uni Tesla", UniUSDT "Uni Tether USD".
//
//   node scripts/mirrors-catalog.mjs          (writes lib/generated/mirrors.json)
//   node scripts/mirrors-catalog.mjs --alternates-only   (keeps `assets`, rebuilds `alternates` only)
//
// `alternates`: a Robinhood Stock Token backing for a ticker whose catalog row is a Solana token
// (TSLA, NVDA, …), under the same two-way route rule. One Uni token per ticker either way: a
// deployment picks ONE backing per ticker (script/mirror-mainnet.mjs prefers Robinhood, which needs
// no Solana vault) and records it, so lib/mirrors.ts resolves the row it actually deployed.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ALT_ONLY = process.argv.includes("--alternates-only");
const RPCS = ["https://solana-rpc.publicnode.com", "https://api.mainnet-beta.solana.com"];
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const T22 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Popular stocks and ETFs, in display order. CRCL = Circle, MSTR = Strategy (MicroStrategy).
const STOCKS = [
  ["TSLA", "stock"], ["NVDA", "stock"], ["AAPL", "stock"], ["MSFT", "stock"], ["GOOGL", "stock"], ["AMZN", "stock"],
  ["META", "stock"], ["MSTR", "stock"], ["CRCL", "stock"], ["COIN", "stock"], ["HOOD", "stock"], ["PLTR", "stock"],
  ["AVGO", "stock"], ["AMD", "stock"], ["NFLX", "stock"], ["GME", "stock"], ["BRK.B", "stock"], ["LLY", "stock"],
  ["SPY", "etf"], ["QQQ", "etf"], ["GLD", "etf"],
];
// Coins with no native version on Arc (Arc has USDC, EURC and cirBTC already).
const COINS = [
  { symbol: "USDT", name: "Tether USD", mint: "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", category: "stable" },
  { symbol: "PYUSD", name: "PayPal USD", mint: "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo", category: "stable" },
  { symbol: "USDS", name: "Sky Dollar", mint: "USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA", category: "stable" },
  { symbol: "USDe", name: "Ethena USDe", mint: "DEkqHyPN7GMRJ5cArtQFAWefqbZb33Hyf6s5iCwjEonT", category: "stable" },
  { symbol: "SOL", name: "Solana", mint: "So11111111111111111111111111111111111111112", category: "crypto" },
  { symbol: "ETH", name: "Ether (Wormhole)", mint: "7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs", category: "crypto" },
  { symbol: "JitoSOL", name: "Jito Staked SOL", mint: "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn", category: "crypto" },
  { symbol: "JUP", name: "Jupiter", mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN", category: "crypto" },
  { symbol: "BONK", name: "Bonk", mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", category: "crypto", jupSymbol: "Bonk" },
  { symbol: "WIF", name: "dogwifhat", mint: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm", category: "crypto", jupSymbol: "$WIF" },
  { symbol: "TRUMP", name: "Official Trump", mint: "6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN", category: "crypto" },
  { symbol: "PYTH", name: "Pyth Network", mint: "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3", category: "crypto" },
  { symbol: "RAY", name: "Raydium", mint: "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R", category: "crypto" },
];

async function rpc(method, params) {
  for (let a = 0; a < 4; a++) {
    for (const url of RPCS) {
      const j = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })
        .then((r) => r.json()).catch(() => null);
      if (j && !j.error) return j.result;
    }
    await sleep(1500 * (a + 1));
  }
  throw new Error(`${method} failed`);
}
async function jget(url) {
  for (let i = 0; i < 6; i++) {
    const r = await fetch(url).catch(() => null);
    if (r && r.status === 429) { await sleep(2500); continue; }
    return r && r.ok ? r.json() : null;
  }
  return null;
}

/** Owner program and decimals as the chain reports them. */
async function mintFacts(mint) {
  const r = await rpc("getAccountInfo", [mint, { encoding: "jsonParsed" }]);
  const v = r?.value;
  if (!v) return null;
  const info = v.data?.parsed?.info;
  if (v.data?.parsed?.type !== "mint" || !info?.isInitialized) return null;
  const ext = info.extensions ?? [];
  // The vault moves tokens with a plain TransferChecked: an active transfer hook would need extra
  // accounts it never passes, so such a mint can't be locked or released. Refuse it here.
  const hook = ext.find((e) => e.extension === "transferHook")?.state?.programId;
  if (hook) return { hook };
  return { tokenProgram: v.owner, decimals: info.decimals, scaled: ext.some((e) => e.extension === "scaledUiAmountConfig") };
}

/** Both directions route for ~$50 (USDC 6 dp). Returns the raw out of the buy leg. */
async function routes(mint, decimals, priceUsd) {
  const usd = 50_000_000;
  const buy = await jget(`https://lite-api.jup.ag/swap/v1/quote?inputMint=${USDC}&outputMint=${mint}&amount=${usd}&slippageBps=100&restrictIntermediateTokens=true`);
  if (!buy?.outAmount || buy.outAmount === "0") return null;
  await sleep(600);
  const sell = await jget(`https://lite-api.jup.ag/swap/v1/quote?inputMint=${mint}&outputMint=${USDC}&amount=${buy.outAmount}&slippageBps=100&restrictIntermediateTokens=true`);
  if (!sell?.outAmount || sell.outAmount === "0") return null;
  const roundTripBps = Math.round((1 - Number(sell.outAmount) / usd) * 10_000);
  return { roundTripBps, unitPriceUsd: 50 / (Number(buy.outAmount) / 10 ** decimals), priceUsd };
}

const stocks = JSON.parse(readFileSync(path.join(web, "lib/generated/stocks.json"), "utf8")).stocks.filter((s) => s.chain === "solana");
const file = path.join(web, "lib/generated/mirrors.json");
const out = ALT_ONLY ? JSON.parse(readFileSync(file, "utf8")).assets : [];
const dropped = [];
if (!ALT_ONLY) {

for (const [ticker, category] of STOCKS) {
  const cands = stocks.filter((s) => s.symbol.replace(/x$/, "").toUpperCase() === ticker.toUpperCase());
  const pick = cands.find((s) => s.issuer === "xstocks") ?? cands.find((s) => s.issuer === "backpack") ?? cands[0];
  if (!pick) { dropped.push(`${ticker}: not in the verified stock catalog`); continue; }
  const facts = await mintFacts(pick.address);
  if (!facts || facts.hook || facts.decimals !== pick.decimals) { dropped.push(`${ticker}: mint check failed${facts?.hook ? " (transfer hook)" : ""}`); continue; }
  const r = await routes(pick.address, facts.decimals);
  if (!r) { dropped.push(`${ticker}: no two-way Jupiter route`); continue; }
  const nm = pick.name.replace(/ ?xStock$/i, "").trim();
  out.push({
    symbol: ticker, mirrorSymbol: `Uni${ticker}`, mirrorName: `Uni ${nm}`, name: nm, category, open: false, source: "solana",
    underlying: pick.address, decimals: facts.decimals, tokenProgram: facts.tokenProgram, icon: pick.icon || null,
    issuer: pick.issuer, scaled: facts.scaled, roundTripBps: r.roundTripBps,
  });
  console.log("ok", ticker, pick.issuer, pick.address, `${r.roundTripBps} bps round trip`);
  await sleep(500);
}

for (const c of COINS) {
  const facts = await mintFacts(c.mint);
  if (!facts || facts.hook || ![TOKEN, T22].includes(facts.tokenProgram)) { dropped.push(`${c.symbol}: mint check failed${facts?.hook ? " (transfer hook)" : ""}`); continue; }
  const j = await jget(`https://lite-api.jup.ag/tokens/v2/search?query=${c.mint}`);
  const t = Array.isArray(j) ? j.find((x) => x.id === c.mint) : null;
  if (!t || !t.isVerified || t.symbol !== (c.jupSymbol ?? c.symbol) || t.decimals !== facts.decimals) {
    dropped.push(`${c.symbol}: not verified on Jupiter as ${c.jupSymbol ?? c.symbol} (${t ? `${t.symbol}, verified ${t.isVerified}` : "unknown"})`);
    continue;
  }
  const r = await routes(c.mint, facts.decimals);
  if (!r) { dropped.push(`${c.symbol}: no two-way Jupiter route`); continue; }
  out.push({
    symbol: c.symbol, mirrorSymbol: `Uni${c.symbol}`, mirrorName: `Uni ${c.name}`, name: c.name, category: c.category, open: true, source: "solana",
    underlying: c.mint, decimals: facts.decimals, tokenProgram: facts.tokenProgram, icon: t.icon || null,
    issuer: null, scaled: facts.scaled, roundTripBps: r.roundTripBps,
  });
  console.log("ok", c.symbol, c.mint, `${r.roundTripBps} bps round trip`);
  await sleep(500);
}

} // !ALT_ONLY (Solana)

// ---------------------------------------------------------------- Robinhood Chain (via Base)
const KYBER = "https://aggregator-api.kyberswap.com/robinhood/api/v1/routes";
const USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168"; // 6 dp, lib/stocks.ts PAY_ASSETS
const RH_MAX_ROUND_TRIP_BPS = 150;
async function kyberOut(tokenIn, tokenOut, amountIn) {
  for (let i = 0; i < 5; i++) {
    const r = await fetch(`${KYBER}?tokenIn=${tokenIn}&tokenOut=${tokenOut}&amountIn=${amountIn}`, { headers: { "x-client-id": "unipad" } }).catch(() => null);
    if (r?.status === 429) { await sleep(2500); continue; }
    const j = r?.ok ? await r.json().catch(() => null) : null;
    const out = j?.data?.routeSummary?.amountOut;
    return out && out !== "0" ? out : null;
  }
  return null;
}
const have = new Set(out.map((a) => a.symbol.toUpperCase()));
const rhAll = JSON.parse(readFileSync(path.join(web, "lib/generated/stocks.json"), "utf8")).stocks.filter((s) => s.chain === "robinhood");
const rh = ALT_ONLY ? [] : rhAll.filter((s) => !have.has(s.symbol.toUpperCase()));
/** Two-way $50 KyberSwap round trip in bps, or null when it doesn't route. */
async function rhRoundTrip(address) {
  const usd = 50_000_000n;
  const got = await kyberOut(USDG, address, usd);
  await sleep(400);
  const back = got ? await kyberOut(address, USDG, got) : null;
  await sleep(400);
  return back ? Math.round((1 - Number(back) / Number(usd)) * 10_000) : null;
}
for (const st of rh) {
  const usd = 50_000_000n;
  const got = await kyberOut(USDG, st.address, usd);
  await sleep(400);
  const back = got ? await kyberOut(st.address, USDG, got) : null;
  await sleep(400);
  if (!back) { dropped.push(`${st.symbol} (Robinhood): no two-way KyberSwap route`); continue; }
  const rt = Math.round((1 - Number(back) / Number(usd)) * 10_000);
  if (rt > RH_MAX_ROUND_TRIP_BPS) { dropped.push(`${st.symbol} (Robinhood): ${rt} bps round trip, too thin`); continue; }
  const etf = /\bETF\b|Trust|Fund|iShares|SPDR|Invesco/i.test(st.name);
  out.push({
    symbol: st.symbol, mirrorSymbol: `Uni${st.symbol}`, mirrorName: `Uni ${st.name}`, name: st.name, category: etf ? "etf" : "stock", open: false, source: "robinhood",
    underlying: st.address, decimals: st.decimals, tokenProgram: null,
    // Robinhood Stock Tokens carry no logo URI: use the ticker's public logo.
    icon: st.icon || `https://financialmodelingprep.com/image-stock/${encodeURIComponent(st.symbol)}.png`, issuer: "robinhood", scaled: true, roundTripBps: rt,
  });
  console.log("ok", st.symbol, "robinhood", st.address, `${rt} bps round trip`);
}

// ---------------------------------------------------------------- alternates: other chains' backing for Solana-row stocks
// Robinhood Stock Tokens (KyberSwap robinhood, USDG 6 dp) and BNB Chain bStocks (KyberSwap bsc, USDT
// 18 dp; the beacon family lib/payoutAssets.ts verified: same beacon, no transfer allowlist, and the
// same uiMultiplier() as Robinhood's). Each also carries its $50k round trip (`rt50kBps`): a deployment
// backs a ticker with the DEEPEST row it can (script/mirror-mainnet.mjs).
const BSTOCKS = {
  AAPL: "0x431a3BEE82E2ca41e49895CbECE5bB0F76A89b7A", NVDA: "0x02Fca66C1D1aFB4E2A7884261eB00F63598a7436",
  TSLA: "0x5b1910eAaD6450E50f816082Aa078C41F10C292f", GOOGL: "0x3F53De71c126BdaBAe20f9cD64848d317f6C3238",
  MSFT: "0x80106cb3EAD06659A5ad19DF39D9b4733863B9b0", META: "0x7425889FE94F9d693E8daefE88BCCed6AcFEf4c0",
  QQQ: "0x205812CdBed920aFf76C6580abD681a46D11efc7",
};
/** BNB alternates must hold up at size: bStocks pools are deep for a few names and thin for the rest. */
const BSC_MAX_50K_BPS = 50;
async function kyberRt(chain, dollar, dollarDec, address, usd) {
  const amt = BigInt(usd) * 10n ** BigInt(dollarDec);
  const k = `https://aggregator-api.kyberswap.com/${chain}/api/v1/routes`;
  const one = async (a, b, n) => {
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${k}?tokenIn=${a}&tokenOut=${b}&amountIn=${n}`, { headers: { "x-client-id": "unipad" } }).catch(() => null);
      if (r?.status === 429) { await sleep(2500); continue; }
      const j = r?.ok ? await r.json().catch(() => null) : null;
      const o = j?.data?.routeSummary?.amountOut;
      return o && o !== "0" ? o : null;
    }
    return null;
  };
  const got = await one(dollar, address, amt);
  await sleep(400);
  const back = got ? await one(address, dollar, got) : null;
  await sleep(400);
  return back ? Math.round((1 - Number(back) / Number(amt)) * 10_000) : null;
}
const USDT_BSC = "0x55d398326f99059fF775485246999027B3197955";
const alternates = [];
for (const a of out.filter((x) => x.source === "solana" && (x.category === "stock" || x.category === "etf"))) {
  const st = rhAll.find((s) => s.symbol.toUpperCase() === a.symbol.toUpperCase());
  if (st) {
    const rt = await rhRoundTrip(st.address);
    if (rt === null || rt > RH_MAX_ROUND_TRIP_BPS) dropped.push(`${a.symbol} (Robinhood alternate): ${rt === null ? "no two-way route" : `${rt} bps round trip`}`);
    else {
      const rt50k = await kyberRt("robinhood", USDG, 6, st.address, 50_000);
      alternates.push({
        ...a, source: "robinhood", underlying: st.address, decimals: st.decimals, tokenProgram: null,
        icon: a.icon || st.icon || `https://financialmodelingprep.com/image-stock/${encodeURIComponent(st.symbol)}.png`, issuer: "robinhood", scaled: true, roundTripBps: rt, rt50kBps: rt50k,
      });
      console.log("alt", a.symbol, "robinhood", st.address, `${rt} bps round trip, ${rt50k} at $50k`);
    }
  }
  const b = BSTOCKS[a.symbol];
  if (b) {
    const rt = await kyberRt("bsc", USDT_BSC, 18, b, 50);
    const rt50k = rt === null ? null : await kyberRt("bsc", USDT_BSC, 18, b, 50_000);
    if (rt === null || rt50k === null || rt50k > BSC_MAX_50K_BPS) { dropped.push(`${a.symbol} (BNB bStocks alternate): ${rt50k === null ? "no two-way route" : `${rt50k} bps at $50k`}`); continue; }
    alternates.push({ ...a, source: "bsc", underlying: b, decimals: 18, tokenProgram: null, issuer: "bstocks", scaled: true, roundTripBps: rt, rt50kBps: rt50k });
    console.log("alt", a.symbol, "bsc", b, `${rt} bps round trip, ${rt50k} at $50k`);
  }
}
writeFileSync(file, JSON.stringify({ verifiedAt: new Date().toISOString().slice(0, 10), assets: out, alternates }, null, 1) + "\n");
console.log(`\n${out.length} assets -> ${path.relative(web, file)}`);
if (dropped.length) console.log("dropped:\n  " + dropped.join("\n  "));
