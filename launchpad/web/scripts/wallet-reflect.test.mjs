// "What's in the wallet doesn't reflect on the dapp" (owner, 2026-11-11): the token page's network lookup and the
// portfolio's token list, pinned. Reproduced live with a watch-only wallet before the fix:
//   - unipad.club/token/<Arc UNIPAD> in a browser last on Elysium -> "Token not found on any HYPE pool" (the lookup used
//     the feed, which hides the owner's tokens);
//   - /api/wallet?chain=arc-mainnet for a wallet holding 141,333 UNIPAD -> holdings [] (v4 launchers not enumerated).
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const L = await import("../lib/client/tokenChainLookup.ts");
const M = await import("../lib/launchAddresses.ts");
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const UNIPAD = "0xc2FFBCFB814163d7E237d93449E32a04f6AB6c5C";
const VOLTA = "0x7f89cc7bc518ea8fa54c09d0de8d2722d957bc26";
const answers = (map) => async (u) => { for (const [k, v] of Object.entries(map)) if (u.includes(k)) { if (v instanceof Error) throw v; return v; } return null; };

test("a hidden owner launch resolves to its own network (token-info), not the feed", async () => {
  const get = answers({ "/api/token-info": { token: { chain: "arc-mainnet" } }, "/api/elysium/market": null, "/api/discover": { tokens: [] } });
  assert.equal(await L.tokenHrefFor(UNIPAD, get), `/token/${UNIPAD}?chain=arc-mainnet`);
});

test("another Elysium launchpad's token resolves to Elysium through the indexer", async () => {
  const get = answers({ "/api/token-info": null, "/api/elysium/market": { pool: { key: "x" } } });
  assert.equal(await L.tokenHrefFor(VOLTA, get), `/token/${VOLTA}?chain=elysium-mainnet`);
});

test("our own launch wins over an Elysium indexer hit; nothing found -> null (keep the active network)", async () => {
  assert.equal(await L.tokenHrefFor(UNIPAD, answers({ "/api/token-info": { token: { chain: "elysium-mainnet" } }, "/api/elysium/market": { pool: {} } })), `/token/${UNIPAD}?chain=elysium-mainnet`);
  assert.equal(await L.tokenHrefFor(UNIPAD, answers({})), null);
  // a failed read is not an answer, and never throws out of the lookup
  assert.equal(await L.tokenHrefFor(UNIPAD, answers({ "/api/token-info": new Error("503"), "/api/elysium/market": new Error("503") })), null);
});

test("a non-EVM id (Sui coin type) still resolves through the feed", async () => {
  const coin = "0x2::sui::SUI";
  const get = answers({ "/api/discover": { tokens: [{ address: "0xabc", coinType: coin, href: "/token/0xabc?chain=sui-mainnet" }] } });
  assert.equal(await L.tokenHrefFor(coin, get), "/token/0xabc?chain=sui-mainnet");
});

test("the base path is applied to every lookup URL", async () => {
  const seen = [];
  await L.tokenHrefFor(UNIPAD, async (u) => { seen.push(u); return null; }, (p) => `/launchpad${p}`);
  assert.ok(seen.length === 2 && seen.every((u) => u.startsWith("/launchpad/api/")), seen.join(" "));
});

test("token page: the lookup no longer reads the feed, and the Elysium panel waits for its answer", () => {
  const s = src("app/(site)/token/[address]/TokenPageClient.tsx");
  assert.match(s, /tokenHrefFor\(address, /);
  assert.doesNotMatch(s, /fetch\(withBase\("\/api\/discover"\)\)/);
  assert.match(s, /const elysWanted = wanted === "elysium-mainnet" \|\| \(!wanted && lookup === "done" && chain === "elysium-mainnet"\);/);
});

test("portfolio token list: pad launches + every Arc v4 launcher's, once each; an incomplete launcher list is unread", () => {
  const a = "0x" + "11".repeat(20), b = "0x" + "22".repeat(20);
  assert.deepEqual(M.mergeLaunchAddresses([a], [b.toUpperCase().replace("0X", "0x"), a.toUpperCase().replace("0X", "0x"), "junk"]).map((x) => x.toLowerCase()), [a, b]);
  const r = src("lib/server/read.ts");
  const fn = r.slice(r.indexOf("export async function launchedTokens"), r.indexOf("// Same stale-while-revalidate strategy for the single-token page"));
  assert.match(fn, /arcLauncherAddresses\(\)/);
  assert.match(fn, /if \(!v4\.complete\) throw /);
  assert.match(fn, /mergeLaunchAddresses\(padAddrs, v4\.addresses\)/);
  const arc = src("lib/server/arcLauncherRead.ts");
  assert.match(arc, /export async function arcLauncherAddresses\(\): Promise<\{ addresses: Address\[\]; complete: boolean \}>/);
  assert.match(arc, /const \{ addresses: addrs \} = await arcLauncherAddresses\(\);/);
});

test("ElysPad's per-wallet token list is checked before use: addresses only, once each; complete only when it says so", async () => {
  const P = await import("../lib/elysiumWalletTokens.ts");
  const r = P.parseWalletTokens({ tokens: [VOLTA, VOLTA.toUpperCase().replace("0X", "0x"), "junk", 7, "0x" + "ab".repeat(20)], complete: true, scannedTo: 4_806_452 });
  assert.deepEqual(r.tokens.map((t) => t.toLowerCase()), [VOLTA, "0x" + "ab".repeat(20)]);
  assert.equal(r.complete, true);
  assert.equal(r.available, true);
  assert.equal(P.parseWalletTokens({ tokens: [], complete: "yes" }).complete, false);
  assert.throws(() => P.parseWalletTokens({ error: "busy" }), /no token list/);
  assert.throws(() => P.parseWalletTokens(null), /no token list/);
});

test("walletInfo: Elysium reads every token the wallet received; an unfinished walk marks the holdings partial", () => {
  const a = src("lib/server/actions.ts");
  const fn = a.slice(a.indexOf("export async function walletInfo("), a.indexOf("class PartialWallet"));
  assert.match(fn, /c\.cfg\.key === "elysium-mainnet" && forAddress\s*\? await elysiumWalletTokens\(who\)\.catch\(\(\) => null\)/);
  assert.match(fn, /\.\.\.\(found\?\.tokens \?\? \[\]\)\.map\(\(a\) => \(\{ address: a, meta: null/);
  assert.match(fn, /if \(\(missedHolding \|\| !found\?\.complete\) && !unread\.includes\("holdings"\)\) unread\.push\("holdings"\);/);
  const w = src("lib/server/elysiumWalletTokens.ts");
  assert.match(w, /\/api\/wallet\/\$\{w\}\/tokens/);
  // not served yet (404, or the indexer's 200 text/html page fallback) = not available; any other failure throws (unread)
  assert.match(w, /r\.status === 404 \|\| \(r\.ok && !\/json\/i\.test\(r\.headers\.get\("content-type"\) \?\? ""\)\)/);
  assert.match(w, /if \(!r\.ok\) throw new Error/);
});

test("search: an exact address is found beyond the feed (token-info: hidden launches; ElysPad: any Elysium launchpad)", async () => {
  const S = await import("../lib/searchSources.ts");
  const mine = S.hitFromTokenInfo({ address: UNIPAD, chain: "arc-mainnet", name: "UniPad", symbol: "UNIPAD", logoURI: "data:image/webp;base64,xx", priceUsd: 0.0000012, marketCapUsd: 0 });
  assert.equal(mine.href, `/token/${UNIPAD}?chain=arc-mainnet`);
  assert.equal(mine.ours, true);
  assert.equal(mine.logo, "", "a data: logo is not passed to the search list");
  assert.equal(mine.mcapUsd, null, "an unknown figure stays null, never 0");
  assert.equal(S.hitFromTokenInfo({ address: "nope", chain: "arc-mainnet" }), null);
  const volta = S.hitFromElysium({ address: VOLTA, name: "UniPad", symbol: "UNIPAD", priceUsd: 4e-8, mcapUsd: 40, liqUsd: 0, launchpadName: "volta" });
  assert.deepEqual([volta.chain, volta.href, volta.ours, volta.liquidityUsd], ["elysium-mainnet", `/token/${VOLTA}?chain=elysium-mainnet`, false, null]);
  assert.equal(S.hitFromElysium({ address: VOLTA, launchpadName: "UniPad" }).ours, true);
  const t = src("lib/server/tokenSearch.ts");
  assert.match(t, /beyondFeed\(kind, q\)\.catch\(\(\) => \[\] as Raw\[\]\)/);
  assert.match(t, /dedupeHits\(\[\.\.\.mine, \.\.\.beyond, \.\.\.ext\]\)/);
  assert.match(t, /tokenInfoAnyChain\(q\)/);
  assert.match(t, /\/api\/token\/\$\{q\.toLowerCase\(\)\}/);
});

test("the Elysium site's in-app /swap link opens Elysium's swap unless a network is named", async () => {
  const { createRequire } = await import("node:module");
  const require = createRequire(import.meta.url);
  const prev = process.env.NEXT_PUBLIC_BASE_PATH;
  process.env.NEXT_PUBLIC_BASE_PATH = "/launchpad";
  try {
    const p = require.resolve("../next.config.js");
    delete require.cache[p];
    const cfg = require(p);
    const rules = await (typeof cfg === "function" ? await cfg("phase-production-server", {}) : cfg).redirects();
    const inBase = rules.filter((r) => r.source === "/swap" && r.basePath !== false);
    assert.equal(inBase.length, 1, JSON.stringify(rules.filter((r) => r.source === "/swap")));
    const [r] = inBase;
    assert.equal(r.destination, "/swap/elysium");
    assert.ok(r.has.some((h) => h.type === "host" && new RegExp(`^(?:${h.value})$`).test("elysium.unipad.club")));
    assert.ok(!r.has.some((h) => h.type === "host" && new RegExp(`^(?:${h.value})$`).test("unipad.club")), "never on UniPad's own host");
    assert.deepEqual(r.missing, [{ type: "query", key: "chain" }]);
  } finally {
    if (prev === undefined) delete process.env.NEXT_PUBLIC_BASE_PATH; else process.env.NEXT_PUBLIC_BASE_PATH = prev;
  }
});

test("Robinhood: the portfolio reads every catalog stock (a wallet holding 0.0178 TTWO showed none)", async () => {
  const a = src("lib/server/actions.ts");
  const fn = a.slice(a.indexOf("export async function walletInfo("), a.indexOf("class PartialWallet"));
  assert.match(fn, /c\.cfg\.key === "robinhood" \? STOCKS\.filter\(\(st\) => st\.chain === "robinhood"\)\.map\(\(st\) => \(\{ address: st\.address as `0x\$\{string\}`, meta: \{ symbol: st\.symbol, name: st\.name, decimals: st\.decimals \}/);
  const { STOCKS } = await import("../lib/stocks.ts");
  const rh = STOCKS.filter((s) => s.chain === "robinhood");
  assert.ok(rh.length >= 90, `${rh.length} Robinhood stocks`);
  assert.ok(rh.some((s) => s.address.toLowerCase() === "0x5e81213613b6b86eab4c6c50d718d34359459786" && s.symbol === "TTWO"));
  assert.ok(rh.every((s) => /^0x[0-9a-fA-F]{40}$/.test(s.address) && Number.isInteger(s.decimals)));
});

test("walletInfo stays fast for a wallet that received thousands of tokens (3,286 timed the answer out: 502)", () => {
  const a = src("lib/server/actions.ts");
  const fn = a.slice(a.indexOf("export async function walletInfo("), a.indexOf("class PartialWallet"));
  // metadata in Multicall3 batches before the rows, not 3 reads per held token
  assert.match(fn, /await primeTokenMeta\(c, extra\.filter\(\(e, i\) => !e\.meta && \(extraLegs\[i\]\.bal \?\? 0n\) > 0n\)/);
  assert.ok(fn.indexOf("await primeTokenMeta(") < fn.indexOf("const extraRows = await Promise.all("));
  // the per-row launch lookup (1.5 s each) only for featured/tracked tokens, never for the indexer's list or the stocks
  assert.match(fn, /\(found\?\.tokens \?\? \[\]\)\.map\(\(a\) => \(\{ address: a, meta: null as [^)]+\| null, lookup: false \}\)\)/);
  assert.match(fn, /decimals: st\.decimals \} as [^)]+\| null, lookup: false \}\)\)/);
  assert.match(fn, /const ours = e\.lookup && await Promise\.race\(/);
  const helper = a.slice(a.indexOf("async function primeTokenMeta("), a.indexOf("export interface WalletInfo {"));
  assert.match(helper, /functionName: "aggregate3", args: \[calls\.slice\(start, start \+ BALANCE_CHUNK\)\]/);
  assert.match(helper, /meta\.decimals < 0 \|\| meta\.decimals > 36\) return;/);
});

test("portfolio ranking: by value capped at pool liquidity; dust and unpriced spam behind Show all; ours/stocks always shown", async () => {
  const R = await import("../lib/portfolioRank.ts");
  // a spam token's price on a $2 pool is not $40,000 of value
  assert.equal(R.valueOf({ address: "a", balance: 1e9, priceUsd: 4e-5, liqUsd: 2 }), 2);
  assert.equal(R.valueOf({ address: "a", balance: 10, priceUsd: 3, liqUsd: null }), 30);
  assert.equal(R.valueOf({ address: "a", balance: 10, priceUsd: null }), 0);
  const rows = [
    { address: "volta", balance: 160_823, priceUsd: 4e-8 * 72, liqUsd: 500, external: true },     // ~$0.46: shown
    { address: "spam1", balance: 1e12, priceUsd: null, external: true },                           // unpriced: hidden
    { address: "dust", balance: 5, priceUsd: 0.001, external: true },                              // $0.005: hidden
    { address: "ours", balance: 3, priceUsd: 0, external: false },                                 // our launch: shown
    { address: "stock", balance: 0.01, priceUsd: null, external: true, stock: true },              // a stock: shown
    { address: "big", balance: 2, priceUsd: 50, liqUsd: 10_000, external: true },                  // $100: first
  ];
  const r = R.rankHoldings(rows);
  assert.deepEqual(r.shown.map((x) => x.address), ["big", "volta", "ours", "stock"]); // equal value (0): larger balance first
  assert.deepEqual(r.hidden.map((x) => x.address).sort(), ["dust", "spam1"]);
  // at most MAX_SHOWN first; the overflow goes behind Show all, nothing dropped
  const many = Array.from({ length: 40 }, (_, i) => ({ address: `t${i}`, balance: 1, priceUsd: i + 1, external: true }));
  const m = R.rankHoldings(many);
  assert.equal(m.shown.length, R.MAX_SHOWN);
  assert.equal(m.shown.length + m.hidden.length, 40);
  assert.equal(m.shown[0].address, "t39");
});

test("ElysPad's optional per-token stats are read when sent, and only for listed tokens", async () => {
  const P = await import("../lib/elysiumWalletTokens.ts");
  const r = P.parseWalletTokens({ tokens: [VOLTA], complete: true, stats: { [VOLTA]: { priceUsd: 2.9e-6, liqUsd: 540 }, ["0x" + "cd".repeat(20)]: { priceUsd: 1 }, junk: {} } });
  assert.deepEqual(r.stats.get(VOLTA), { priceUsd: 2.9e-6, liqUsd: 540 });
  assert.equal(r.stats.size, 1);
  assert.equal(P.parseWalletTokens({ tokens: [VOLTA], complete: true }).stats.size, 0);
  const a = src("lib/server/actions.ts");
  assert.match(a, /const st = found\?\.stats\?\.get\(e\.address\.toLowerCase\(\)\);/);
  assert.match(a, /if \(holdings\.length > HOLDINGS_MAX\) \{/);
  const pg = src("app/(site)/portfolio/page.tsx");
  assert.match(pg, /const ranked = rankHoldings\(/);
  assert.match(pg, /Show all \(\$\{ranked\.hidden\.length\} more: small or no price\)/);
});

test("token picker: the balance read is chunked under the RPC doors' 256 KiB (714 calls went out as one 298 KB eth_call)", async () => {
  const m = src("components/swap/TokenSelectModal.tsx");
  assert.match(m, /export const PICKER_BATCH_BYTES = 2_048;/);
  assert.match(m, /multicall\(wagmiConfig, \{ chainId, allowFailure: true, contracts: calls, batchSize: PICKER_BATCH_BYTES \}\)/);
  // worst case per raw calldata byte: a 4-byte decimals() is ~320 hex chars on the wire (aggregate3 tuple, hex, JSON)
  assert.ok(2_048 * (320 / 4) < 256 * 1024, "a full chunk of decimals() calls stays under 256 KiB");
});

test("portfolio: another launchpad's Elysium token opens its Elysium token page (the trade box), not the terminal", () => {
  const a = src("lib/server/actions.ts");
  assert.match(a, /c\.cfg\.key === "elysium-mainnet" && !ours \? \{ href: `\/token\/\$\{getAddress\(e\.address\)\}\?chain=elysium-mainnet` \} : \{\}/);
});

test("profile / P&L read each token's trades from the trade store (the chart's tape), not only the direct readers", () => {
  const p = src("lib/server/profiles.ts");
  const fn = p.slice(p.indexOf("async function scanActivity("), p.indexOf("const activityCache = swrCache"));
  // store first; the old readers only when the store is not open or has nothing for the token
  assert.match(fn, /const stored = storeReady\(\) \? \(\(\) => \{ try \{ return padTrades\(cfg\.key, t\.address, null\)\.trades; \} catch \{ return null; \} \}\)\(\) : null;/);
  assert.match(fn, /const trades = stored\?\.length\s*\? stored\.slice\(\)\.sort\(\(a, b\) => a\.time - b\.time\)/);
  // a tape at the store's per-token cap is marked partial (its oldest trades may be missing), never silently short
  assert.match(fn, /const tapeCapped = !!stored && stored\.length >= STORE_TAPE_CAP;/);
  assert.match(fn, /return tapeCapped \? \{ \.\.\.p, partial: true \} : p;/);
  const ix = src("lib/server/tradeIndexer.ts");
  assert.match(ix, /const PAD_LIMIT = 10_000;/, "STORE_TAPE_CAP must follow tradeIndexer's PAD_LIMIT");
  assert.match(p, /const STORE_TAPE_CAP = 10_000;/);
});

test("Elysium other-launchpad trades: parsed oldest first, bad rows dropped, unknown prices null; ours skipped", async () => {
  const T = await import("../lib/elysiumWalletTrades.ts");
  const BOXA = "0xa3c1d6a8648df3978a38ce1478fbc284c75d95d7";
  const d = T.parseWalletTrades({
    trades: [
      { token: VOLTA, side: "sell", tokens: 4_230_100, hype: 0.1733, usd: 12.5, time: 300, tx: "0xbdcd" },
      { token: VOLTA, side: "buy", tokens: 5_000_000, hype: 0.15, usd: null, time: 100, tx: "0xaaaa" },
      { token: BOXA, side: "buy", tokens: 10, hype: 0.01, time: 200, tx: "0xbbbb" },
      { token: "junk", side: "buy", tokens: 1, hype: 1, time: 1 },
      { token: VOLTA, side: "swap", tokens: 1, hype: 1, time: 1 },
      { token: VOLTA, side: "buy", tokens: -1, hype: 1, time: 1 },
    ],
    tokens: { [VOLTA]: { symbol: "UNIPAD", name: "UniPad", decimals: 18, priceHype: 4.1e-8, priceUsd: 3e-6 }, [BOXA]: { symbol: "BOXA", priceHype: 0 } },
    hypeUsd: 72.4, complete: true, truncated: true, limit: 2000,
  });
  assert.deepEqual(d.trades.map((t) => t.time), [100, 200, 300], "oldest first, malformed rows dropped");
  assert.equal(d.tokens.get(VOLTA).priceHype, 4.1e-8);
  assert.equal(d.tokens.get(BOXA).priceHype, null, "a 0 price is unknown, not zero");
  assert.deepEqual([d.hypeUsd, d.complete, d.truncated, d.limit, d.available], [72.4, true, true, 2000, true]);
  const g = T.tradesByToken(d, new Set([BOXA]));
  assert.deepEqual([...g.keys()], [VOLTA], "our own pad's tokens keep their own tapes");
  assert.deepEqual(g.get(VOLTA).map((t) => t.side), ["buy", "sell"]);
  assert.throws(() => T.parseWalletTrades({ error: "busy" }), /no trade list/);
  // the page says how much it saw, never a silent cut
  assert.equal(T.otherLaunchpadsNote([{ chain: "elysium-mainnet", ok: true, truncated: false, otherLaunchpads: { trades: 2000, latest: 2000, complete: false } }]),
    "Other launchpads: showing the latest 2,000 trades. Other launchpads: older trades are still being read.");
  assert.match(T.otherLaunchpadsNote([{ chain: "elysium-mainnet", ok: true, truncated: false, otherLaunchpadsUnread: true }]), /missing, not closed/);
  assert.equal(T.otherLaunchpadsNote([{ chain: "arc-mainnet", ok: true, truncated: false }]), "");
});

test("scanActivity merges Elysium other-launchpad trades (average cost in HYPE, partial when capped or still reading)", () => {
  const p = src("lib/server/profiles.ts");
  const fn = p.slice(p.indexOf("async function scanActivity("), p.indexOf("const activityCache = swrCache"));
  assert.match(fn, /const ext = cfg\.key === "elysium-mainnet" \? await elysiumWalletTrades\(lc\)\.catch\(\(\) => null\) : null;/);
  assert.match(fn, /for \(const \[token, list\] of tradesByToken\(ext, ours\)\)/);
  assert.match(fn, /tokenPnl\(mine, "HYPE", ext\.hypeUsd \?\? 0, ext\.hypeUsd == null\)/);
  assert.match(fn, /ext\.truncated \|\| !ext\.complete \? \{ \.\.\.p, partial: true \} : p/);
  assert.match(fn, /cfg\.key === "elysium-mainnet" && !ext \? \{ otherLaunchpadsUnread: true \}/);
  const w = src("lib/server/elysiumWalletTrades.ts");
  assert.match(w, /\/api\/wallet\/\$\{w\}\/trades/);
  assert.match(w, /r\.status === 404 \|\| \(r\.ok && !\/json\/i\.test/);
  assert.match(src("components/PnlPanel.tsx"), /showing the latest \$\{act\.otherLaunchpads\.latest\.toLocaleString\("en-US"\)\} trades/);
  assert.match(src("components/MyPnl.tsx"), /\{s\.otherNote\}/);
});
