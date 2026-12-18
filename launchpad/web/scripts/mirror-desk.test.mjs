// Mirrors on Arc (lib/mirrors.ts): the fee arithmetic a claim relies on, the EIP-712 quote shape
// (must match contracts/src/mirror/MirrorDesk.sol byte for byte or every fill reverts), readable
// reverts, the catalog's integrity, and the claim-as-stock ordering the 2026-10-27 review fixed.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { register } from "node:module";
import { decodeErrorResult, hashTypedData, keccak256, slice, toBytes } from "viem";

// lib/mirrors.ts imports JSON through the app's "@/" alias: resolve both under plain node.
register("data:text/javascript," + encodeURIComponent(`
import { readFileSync } from "node:fs";
const root = ${JSON.stringify(new URL("../", import.meta.url).href)};
export async function resolve(s, c, next) {
  if (s.startsWith("@/")) { let u = root + s.slice(2); if (!/\\.[a-z]+$/.test(u)) u += ".ts"; return { url: u, shortCircuit: true }; }
  if (/^\\.\\.?\\//.test(s) && !/\\.[a-z]+$/.test(s)) return next(s + ".ts", c);
  return next(s, c);
}
export async function load(u, c, next) {
  if (u.endsWith(".json")) return { format: "module", source: "export default " + readFileSync(new URL(u), "utf8"), shortCircuit: true };
  return next(u, c);
}`));

const testnetFlag = process.env.NEXT_PUBLIC_MIRRORS_TESTNET;
process.env.NEXT_PUBLIC_MIRRORS_TESTNET = "1";
const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const M = await import("../lib/mirrors.ts");
const src = (p) => readFileSync(path.join(web, p), "utf8");
const sol = readFileSync(path.join(web, "../contracts/src/mirror/MirrorDesk.sol"), "utf8");

test("a claim's budget covers the USDC leg plus the desk fee, and the leg is the largest that fits", () => {
  for (const fee of [0, 1, 30, 100]) {
    for (const gross of [1n, 99n, 100_000n, 1_234_567n, 10n ** 12n]) {
      const leg = M.usdcLegForBudget(gross, fee);
      assert.ok(leg + (leg * BigInt(fee)) / 10_000n <= gross, `fee ${fee} gross ${gross}: over budget`);
      const next = leg + 1n;
      assert.ok(next + (next * BigInt(fee)) / 10_000n > gross, `fee ${fee} gross ${gross}: leg not maximal`);
    }
  }
  assert.equal(M.usdcLegForBudget(0n, 30), 0n);
});

test("the quote type string is the contract's QUOTE_TYPEHASH preimage (fee included)", () => {
  const m = sol.match(/QUOTE_TYPEHASH = keccak256\(\s*"([^"]+)"\s*\)/);
  assert.ok(m, "typehash in MirrorDesk.sol");
  const fields = M.MIRROR_QUOTE_TYPES.Quote.map((f) => `${f.type} ${f.name}`).join(",");
  assert.equal(`Quote(${fields})`, m[1]);
  assert.match(m[1], /uint16 feeBps/, "the fee the user saw is signed");
  assert.match(sol, /EIP712\("UniPad Mirror Desk", "1"\)/);
});

test("the typed-data hash matches the live testnet desk's quoteHash", { skip: !process.env.MIRROR_LIVE }, async () => {
  const dep = M.mirrorDeploymentFor(5042002);
  const q = { user: "0x00000000000000000000000000000000000000aa", token: dep.stocks[0].token, buy: true, mirrorAmount: 5n, usdcAmount: 7n, feeBps: 30, expiry: 9n, nonce: 11n };
  const local = hashTypedData({ domain: M.mirrorDeskDomain(5042002, dep.desk), types: M.MIRROR_QUOTE_TYPES, primaryType: "Quote", message: q });
  const { createPublicClient, http } = await import("viem");
  const c = createPublicClient({ transport: http("https://rpc.drpc.testnet.arc.io") });
  assert.equal(await c.readContract({ address: dep.desk, abi: M.mirrorDeskAbi, functionName: "quoteHash", args: [q] }), local);
});

test("every desk revert decodes to a named error with words for the user", () => {
  for (const name of ["Expired", "NotAttested", "AlreadyFilled", "DeskHalted", "FeeChanged", "BadSignature", "WrongUser", "NotListed", "ZeroAmount"]) {
    assert.match(sol, new RegExp(`error ${name}\\(`), `${name} exists in the contract`);
    const r = decodeErrorResult({ abi: M.mirrorDeskAbi, data: slice(keccak256(toBytes(`${name}()`)), 0, 4) });
    assert.equal(r.errorName, name);
    assert.ok(M.MIRROR_DESK_ERRORS[name], `${name} has a message`);
  }
});

test("desk v5: every error a fill can hit (oracle band, rate limits included) decodes to words", () => {
  const rl = readFileSync(path.join(web, "../contracts/src/mirror/RateLimit.sol"), "utf8");
  const declared = [...(sol + rl).matchAll(/error (\w+)\(([^)]*)\)/g)].map(([, name, params]) => ({
    name,
    types: params.split(",").map((p) => p.trim().split(/\s+/)[0]).filter(Boolean),
  }));
  const adminOnly = new Set(["OnlyOwner", "FeeTooHigh", "BadBand", "NoPendingLimit", "NotYet", "NotTighter"]);
  const reachable = declared.filter((e) => !adminOnly.has(e.name));
  assert.ok(reachable.some((e) => e.name === "OffPrice") && reachable.some((e) => e.name === "RateLimited") && reachable.some((e) => e.name === "NoPrice"));
  for (const e of reachable) {
    const r = decodeErrorResult({ abi: M.mirrorDeskAbi, data: slice(keccak256(toBytes(`${e.name}(${e.types.join(",")})`)), 0, 4) + "00".repeat(32 * e.types.length) });
    assert.equal(r.errorName, e.name);
    assert.ok(M.MIRROR_DESK_ERRORS[e.name], `${e.name} has a message`);
  }
});

test("pairing: a chain with mirrors offers each as a quote asset (deduped), with the real asset's logo", async () => {
  const C = await import("../lib/chains.ts");
  const L = await import("../lib/pairLogos.ts");
  const dep = M.mirrorDeployments()[0];
  const cfg = C.CHAINS["arc-testnet"] ?? { chainId: dep.chainId, quotes: [{ address: dep.usdc, symbol: "USDC", decimals: 6 }], contracts: { weth: dep.usdc } };
  const q = C.quotesFor({ ...cfg, chainId: dep.chainId });
  const addrs = q.map((x) => x.address.toLowerCase());
  assert.equal(new Set(addrs).size, addrs.length, "no duplicates");
  for (const s of dep.stocks) {
    const row = q.find((x) => x.address.toLowerCase() === s.token.toLowerCase());
    assert.ok(row, `${s.mirrorSymbol} offered`);
    assert.equal(row.symbol, s.mirrorSymbol);
    assert.equal(row.decimals, s.decimals);
    assert.equal(M.mirrorByAddress(s.token)?.symbol, s.symbol);
    if (s.icon) assert.equal(L.pairLogo(s.mirrorSymbol, { chain: "arc-testnet", address: s.token }), s.icon);
  }
  // offered only where the pad allows it: the create page filters by on-chain quoteAllowed
  assert.match(src("lib/client/quoteEligibility.ts"), /quoteAllowed/);
  // the fork proof the pairing rests on exists
  assert.match(readFileSync(path.join(web, "../contracts/test/MirrorPairArcFork.t.sol"), "utf8"), /setQuote\(address\(uni\), true\)/);
});

test("alternates: Robinhood backings for Solana-row stocks, one Uni token per ticker", () => {
  assert.ok(M.MIRROR_ALTERNATES.length >= 10, "the big names route on Robinhood too");
  for (const s of ["TSLA", "NVDA", "AAPL", "SPY"]) {
    const alt = M.MIRROR_ALTERNATES.find((x) => x.symbol === s);
    const primary = M.MIRROR_ASSETS.find((x) => x.symbol === s);
    assert.equal(alt?.source, "robinhood", `${s} has a Robinhood alternate`);
    assert.equal(alt.mirrorSymbol, primary.mirrorSymbol, "same Uni token name");
    assert.match(alt.underlying, /^0x[0-9a-fA-F]{40}$/);
    assert.equal(alt.decimals, 18);
  }
  for (const a of M.MIRROR_ALTERNATES) {
    assert.ok(M.MIRROR_ASSETS.some((x) => x.symbol === a.symbol && x.source === "solana"), `${a.symbol}: an alternate only shadows a Solana row`);
    assert.ok(a.roundTripBps <= 150, `${a.symbol}: routes both ways`);
  }
  // a deployment that chose Robinhood resolves to the Robinhood row (no deployment file sets it on testnet)
  const tsla = M.mirrorDeploymentFor(5042002)?.stocks.find((x) => x.symbol === "TSLA");
  if (tsla) assert.equal(tsla.source, "solana", "testnet TSLA stays on its Solana backing");
  // mainnet chose Robinhood for every ticker: TSLA resolves to its Robinhood alternate
  const mt = M.mirrorDeploymentFor(5042)?.stocks.find((x) => x.symbol === "TSLA");
  if (mt) assert.equal(mt.source, "robinhood", "mainnet TSLA is backed on Robinhood Chain");
  assert.match(src("lib/mirrors.ts"), /f\.source && f\.source !== primary\.source \? MIRROR_ALTERNATES/);
});

test("owner panels never send a wallet batch above the wallet's limit (MetaMask refuses big bundles)", () => {
  const wb = src("lib/client/walletBatch.ts");
  assert.match(wb, /export const MAX_BATCH = 10;/);
  assert.match(wb, /for \(const part of chunk\(p\.calls\)\)/, "every batch is a chunk of at most MAX_BATCH");
  assert.match(wb, /atomic\?\.status === "supported"/, "batches only where the wallet already is a smart account");
  for (const f of ["components/owner/OwnerMirrorPanel.tsx", "components/owner/OwnerMirrorsDeploy.tsx"]) {
    const c = src(f);
    assert.match(c, /sendWalletCalls\(/, `${f} sends through the chunked helper`);
    assert.doesNotMatch(c, /sendCalls\(wagmiConfig/, `${f} has no direct wallet_sendCalls`);
  }
});

test("catalog: Uni-named mirrors of popular stocks (incl. MSTR, CRCL), ETFs, stablecoins, coins and Robinhood stocks, each with a logo", () => {
  const by = new Map(M.MIRROR_ASSETS.map((a) => [a.symbol, a]));
  for (const s of ["TSLA", "NVDA", "AAPL", "MSTR", "CRCL", "COIN", "SPY", "QQQ", "USDT", "PYUSD", "SOL", "ETH"]) assert.equal(by.get(s)?.source, "solana", `${s} via Solana`);
  for (const s of ["ORCL", "TSM", "MU", "INTC"]) assert.equal(by.get(s)?.source, "robinhood", `${s} via Robinhood`);
  const seen = new Set();
  for (const a of M.MIRROR_ASSETS) {
    const key = `${a.source}:${a.underlying.toLowerCase()}`;
    assert.ok(!seen.has(key), `duplicate ${a.symbol}`);
    seen.add(key);
    if (a.source === "solana") assert.match(a.underlying, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
    else { assert.match(a.underlying, /^0x[0-9a-fA-F]{40}$/); assert.equal(a.decimals, 18); assert.ok(a.scaled, "Robinhood Stock Tokens carry uiMultiplier()"); }
    assert.ok(a.icon && /^https:\/\//.test(a.icon), `${a.symbol} has a logo`);
    assert.ok(a.decimals >= 0 && a.decimals <= 18);
    // Stocks/ETFs are never "open": their issuers restrict holders. Coins and stables are.
    assert.equal(a.open, a.category === "stable" || a.category === "crypto", `${a.symbol} open flag`);
    assert.equal(a.mirrorSymbol, `Uni${a.symbol}`, "named Uni + ticker");
    assert.match(a.mirrorName, /^Uni /);
  }
  // One mirror per ticker, and nothing already native on Arc.
  assert.equal(new Set(M.MIRROR_ASSETS.map((a) => a.symbol)).size, M.MIRROR_ASSETS.length);
  for (const native of ["USDC", "EURC", "cirBTC"]) assert.ok(!by.has(native), `${native} is native on Arc`);
});

test("testnet deployment: both hubs, every listed mirror maps to its hub; mainnet is the Robinhood-backed /owner deploy", () => {
  const dep = M.mirrorDeploymentFor(5042002);
  assert.ok(dep, "testnet deployment present with the flag");
  assert.ok(dep.hubs.solana && dep.hubs.robinhood, "a hub per reserve chain");
  assert.ok(dep.stocks.some((s) => s.source === "solana"));
  for (const s of dep.stocks) {
    assert.match(s.token, /^0x[0-9a-fA-F]{40}$/);
    assert.equal(s.hub, dep.hubs[s.source]);
    assert.equal(s.priceToken, s.underlying, "priced as the real token");
    assert.notEqual(s.vaultToken.toLowerCase(), s.underlying.toLowerCase(), "testnet locks a test token");
  }
  // Arc mainnet: listed once the /owner deploy is confirmed (lib/generated/mirrors-mainnet.json pending: false);
  // while a new version (v3, 2026-10-30) is planned but not deployed, it is hidden, never half-live
  const file = JSON.parse(readFileSync(path.join(web, "lib/generated/mirrors-mainnet.json"), "utf8"));
  const main = M.mirrorDeploymentFor(5042);
  if (file.pending) {
    assert.equal(main, null, "a pending mainnet deployment is not listed");
    assert.equal(M.mirrorPairingAssets(5042002).length, dep.stocks.length);
    return;
  }
  assert.ok(main, "mainnet deployment present");
  assert.equal(main.testnet, false);
  assert.deepEqual(Object.keys(main.hubs), ["robinhood"]);
  // focus (owner 2026-10-29): only the most liquid are listed on mainnet
  assert.deepEqual(main.stocks.map((s) => s.symbol).sort(), [...M.MIRROR_FOCUS].sort());
  for (const s of main.stocks) {
    assert.equal(s.source, "robinhood");
    assert.equal(s.hub, main.hubs.robinhood);
    assert.equal(s.vaultToken.toLowerCase(), s.underlying.toLowerCase(), "mainnet locks the real token");
  }
  assert.ok(main.oracle && main.keeper, "oracle + peg keeper");
  assert.equal(M.mirrorPairingAssets(5042).length, M.MIRROR_FOCUS.length);
  assert.equal(M.mirrorPairingAssets(5042002).length, dep.stocks.length, "every testnet mirror is offered as a pairing/reward asset");
});

test("claim as stock: every refusal is checked before the claim, and only what the claim paid out is spent", () => {
  const c = src("components/arc/ClaimAsStock.tsx");
  const prep = c.indexOf("await prepareMirrorTrade(");
  const claim = c.indexOf("await p.claim()");
  const trade = c.indexOf("await tradeMirror(");
  assert.ok(prep > 0 && claim > prep && trade > claim, "prepare -> claim -> trade");
  assert.match(c, /claimed = \(await usdcBalance\(/, "measures the payout on the wallet");
  assert.match(c, /const budget = claimed < p\.claimable \? claimed : p\.claimable/);
  assert.match(c, /is in your wallet/, "a swap that fails after the claim says where the USDC is");
  const client = src("lib/client/mirrorDesk.ts");
  assert.ok(client.indexOf("approveAtLeast(p.chainId") < client.indexOf("await fetchMirrorQuote("), "approve before quoting (no expiry during the approval)");
  assert.match(client, /out < p\.minOut/, "a fill worse than the preview's floor is refused");
});

test("without the testnet flag, only Arc mainnet's deployment is listed", async () => {
  // Re-evaluated in a child so the module reads the env fresh.
  const { execFileSync } = await import("node:child_process");
  const code = `process.env.NEXT_PUBLIC_MIRRORS_TESTNET="";const M=await import(${JSON.stringify(path.join(web, "lib/mirrors.ts"))});console.log(M.mirrorDeployments().map((d)=>d.chainId).join(","))`;
  const out = execFileSync(process.execPath, ["--experimental-strip-types", "--import", "data:text/javascript," + encodeURIComponent(`import{register}from"node:module";register("data:text/javascript,"+encodeURIComponent(${JSON.stringify(`import{readFileSync}from"node:fs";const root=${JSON.stringify(new URL("../", import.meta.url).href)};export async function resolve(s,c,n){if(s.startsWith("@/")){let u=root+s.slice(2);if(!/\\.[a-z]+$/.test(u))u+=".ts";return{url:u,shortCircuit:true}}return n(s,c)}export async function load(u,c,n){if(u.endsWith(".json"))return{format:"module",source:"export default "+readFileSync(new URL(u),"utf8"),shortCircuit:true};return n(u,c)}`)}));`), "--input-type=module", "-e", code], { encoding: "utf8", env: { ...process.env, NEXT_PUBLIC_MIRRORS_TESTNET: "" } });
  const pending = JSON.parse(readFileSync(path.join(web, "lib/generated/mirrors-mainnet.json"), "utf8")).pending;
  assert.equal(out.trim(), pending ? "" : "5042");
});

process.env.NEXT_PUBLIC_MIRRORS_TESTNET = testnetFlag;

test("no platform liquidity for Uni stocks (owner 2026-10-29): no pool seeding, keeper never rebalances by default; relay float panel", () => {
  assert.doesNotMatch(src("app/(site)/owner/page.tsx"), /OwnerMirrorsPools/);
  assert.match(readFileSync(path.join(web, "../contracts/script/mirror-keeper.mjs"), "utf8"), /process\.env\.MIRROR_POOLS !== "1"\) return;/);
  const relay = src("components/owner/OwnerMirrorsRelay.tsx");
  assert.match(relay, /withdrawFloat/);
  assert.match(relay, /disabled=\{[^}]*!ok\}/, "withdraw needs the warning acknowledged");
  const owner = src("app/(site)/owner/page.tsx");
  assert.match(owner, /<OwnerMirrorsRelay \/>/);
});

test("fast mint voucher: the server's digest is the one the hub checks (vector pinned in MirrorFastMint.t.sol)", async () => {
  const { fastInner } = await import("../lib/server/mirrorFast.ts");
  const { hashMessage } = await import("viem");
  const inner = fastInner(5042, "0x00000000000000000000000000000000000000a1", "0x00000000000000000000000000000000000000b2", "0x00000000000000000000000000000000000000c3", 5n * 10n ** 18n, 7n, 1793300000n);
  assert.equal(hashMessage({ raw: inner }), "0x45fbdc9298fc8be70b40ab97a6ce39d82e335cfb5ee0a1a17bb55eb1de1d34a4");
});

test("logos never blank: own icon, then the Uni catalog's, then a per-ticker stock logo (never for coins)", async () => {
  const L = await import("../lib/stockLogo.ts");
  assert.equal(L.baseTicker("TSLAx"), "TSLA");
  assert.equal(L.baseTicker("TSLAon"), "TSLA");
  assert.equal(L.baseTicker("UniNVDA"), "NVDA");
  assert.equal(L.baseTicker("NFLX"), "NFLX", "a real trailing X stays");
  const u = L.stockLogoUrls("TSLA", null);
  assert.ok(u.length >= 2 && u.at(-1) === "https://financialmodelingprep.com/image-stock/TSLA.png", JSON.stringify(u));
  assert.ok(!L.stockLogoUrls("SOL", null, false).some((x) => x.includes("financialmodelingprep")), "a coin never gets a company's logo");
  for (const f of ["components/stocks/StockBits.tsx", "components/mirrors/MirrorBits.tsx", "app/(site)/portfolio/page.tsx"]) assert.match(src(f), /RemoteImgChain/, f);
});

test("deploy panel says what blocks each chain, in numbers, before anything is clicked", () => {
  const d = src("components/owner/OwnerMirrorsDeploy.tsx");
  assert.match(d, /What blocks the deploy right now/);
  assert.match(d, /needs about \$\{n\.amount\} \$\{n\.unit\}, the owner wallet has/);
  assert.match(d, /4663: \{ amount: 0\.008, unit: "ETH" \}/);
  assert.match(d, /const needNow = \(id: number\): number =>/, "asks only for what the steps not yet done need");
  assert.match(d, /0\.01 - Number\(formatEther\(relayFloat/, "the float step counts what the relay already holds");
  assert.match(d, /timeout: 240_000/);
});

test("focus: the keeper keeps the same 16 current, pushes the REAL market only when two reads agree; owner step retires the rest", async () => {
  const k = readFileSync(path.join(web, "../contracts/script/mirror-keeper.mjs"), "utf8");
  const list = k.match(/MIRROR_FOCUS \|\| "([A-Z,]+)"/)[1].split(",");
  assert.deepEqual(list.sort(), [...M.MIRROR_FOCUS].sort(), "keeper and site list the same names");
  assert.match(k, /realMarket\(/);
  assert.match(k, /not confirmed, not pushed/); // CNBC alone never pushes: a non-CNBC confirmation is required (audit K1)
  assert.match(k, /rhPub\.readContract\(\{ address: r\.underlying, abi: multAbi, functionName: "uiMultiplier" \}\)/); // multiplier from the chain (K2)
  // v3 lists only the focus stocks (nothing left to retire)
  assert.match(src("lib/mirrorsDeploy.ts"), /planned\.filter\(\(a\) => \(MIRROR_FOCUS as readonly string\[\]\)\.includes\(a\.symbol\)\), \.\.\.MIRROR_ADDED/);
  assert.match(src("lib/server/mirrors.ts"), /realStockPrices\(/);
});
