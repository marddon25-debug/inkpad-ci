// STARKPad bridge, both directions, when a provider is down (2026-12-08). Layerswap answered "Route not found" for
// EVERY pair (Base USDC -> Starknet, Starknet -> Base, even ETH -> Arbitrum) and retired /sources + /destinations,
// which emptied the out-of-Starknet network list. These pin: one mapping per probed route (decimals included), the
// group fallback that keeps the list alive, Arc as a CCTP lane into Starknet, multi-endpoint status reads, the
// "delivered only after the destination receipt" rule, and clear words instead of a blank.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const F = await import("../lib/starknet/bridgeFallback.ts");
const { ARC_LANE, RPC_ALTERNATES } = await import("../lib/cctp.ts");

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const snap = JSON.parse(read("lib/server/starknet/bridgeSnapshot.json"));
const tok = (t) => ({ symbol: t.symbol, decimals: t.decimals, contract: t.contract ?? null, logo: t.logo, priceUsd: 0, ...(t.group ? { group: t.group } : {}) });
const nets = snap.networks.filter((n) => n.name !== "STARKNET_MAINNET").map((n) => ({ name: n.name, type: n.type, chainId: n.chain_id, tokens: n.tokens.map(tok) }));
const sn = snap.networks.find((n) => n.name === "STARKNET_MAINNET").tokens.map(tok);
const OUT = F.pairsByGroup(nets, sn, "out");
const IN = F.pairsByGroup(nets, sn, "in");
const SN_USDC = "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb";
const SN_STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const SN_ETH = "0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7";
const same = (a, b) => BigInt(a) === BigInt(b);

test("snapshot: Starknet's own tokens with the right contracts and decimals", () => {
  const by = (s) => sn.find((t) => t.symbol === s);
  assert.ok(same(by("USDC").contract, SN_USDC)); assert.equal(by("USDC").decimals, 6);
  assert.ok(same(by("STRK").contract, SN_STRK)); assert.equal(by("STRK").decimals, 18);
  assert.ok(same(by("ETH").contract, SN_ETH)); assert.equal(by("ETH").decimals, 18);
  for (const n of snap.networks) for (const t of n.tokens) assert.ok(Number.isInteger(t.decimals) && t.decimals >= 0 && t.decimals <= 36, `${n.name} ${t.symbol}`);
});

// One mapping per route the 2026-12-08 probe covered (from, to, token): the pair exists both ways, with the
// decimals the deposit/receive amounts are scaled by.
const ROUTES = [
  ["ETHEREUM_MAINNET", "USDC", 6], ["ETHEREUM_MAINNET", "ETH", 18], ["ETHEREUM_MAINNET", "STRK", 18],
  ["BASE_MAINNET", "USDC", 6], ["BASE_MAINNET", "ETH", 18],
  ["ARBITRUM_MAINNET", "USDC", 6], ["ARBITRUM_MAINNET", "ETH", 18],
  ["OPTIMISM_MAINNET", "USDC", 6], ["OPTIMISM_MAINNET", "ETH", 18],
  ["POLYGON_MAINNET", "USDC", 6],
  ["AVAX_MAINNET", "USDC", 6],
  ["ARC_MAINNET", "USDC", 6],
  ["BSC_MAINNET", "USDC", 18], // BSC's Binance-Peg USDC is 18 dp: never scaled as 6
  ["SOLANA_MAINNET", "USDC", 6],
];
for (const [network, symbol, decimals] of ROUTES) {
  test(`route ${network} <-> Starknet ${symbol}: pairs both ways, ${decimals} dp on the far side`, () => {
    const o = OUT.find((p) => p.network === network && p.dest.symbol === symbol && p.src.symbol === symbol);
    const i = IN.find((p) => p.network === network && p.src.symbol === symbol && p.dest.symbol === symbol);
    assert.ok(o, `Starknet ${symbol} -> ${network}`);
    assert.ok(i, `${network} ${symbol} -> Starknet`);
    assert.equal(o.dest.decimals, decimals);
    assert.equal(i.src.decimals, decimals);
    assert.equal(o.src.decimals, sn.find((t) => t.symbol === symbol).decimals);
  });
}

test("group pairing: same family only, same symbol first (USDC before USDC.e), never across families", () => {
  const base = IN.filter((p) => p.network === "BASE_MAINNET" && p.src.symbol === "USDC").map((p) => p.dest.symbol);
  assert.deepEqual(base.slice(0, 2), ["USDC", "USDC.e"]);
  for (const p of [...IN, ...OUT]) assert.equal((p.src.group || p.src.symbol).toUpperCase(), (p.dest.group || p.dest.symbol).toUpperCase());
  // A token with no Starknet family (e.g. a chain's own coin) pairs with nothing.
  assert.equal(F.pairsByGroup([{ name: "X", tokens: [{ symbol: "BNB", decimals: 18, contract: null, logo: "", priceUsd: 0 }] }], sn, "in").length, 0);
});

test("out list is never empty while the network list loads: every probed destination has a token", () => {
  for (const n of ["ETHEREUM_MAINNET", "BASE_MAINNET", "ARBITRUM_MAINNET", "BSC_MAINNET", "ARC_MAINNET", "OPTIMISM_MAINNET", "POLYGON_MAINNET", "AVAX_MAINNET", "SOLANA_MAINNET"])
    assert.ok(OUT.some((p) => p.network === n), n);
  const src = read("lib/server/starknet/bridge.ts");
  assert.match(src, /if \(!v\.length\) v\.push\(\.\.\.pairsByGroup\(routes\.out, routes\.starknet, "out"\)\)/);
  assert.match(src, /v\.push\(\.\.\.pairsByGroup\(routes\.into, routes\.starknet, "in"\)\)/);
});

test("cold start with Layerswap's list down: the checked-in snapshot, cached 1 minute only", () => {
  const src = read("lib/server/starknet/bridge.ts");
  assert.match(src, /const all = SNAPSHOT\.networks as unknown as RawNetwork\[\]/);
  // (stored as a degraded answer: the SWR cache asks Layerswap again within a minute, lib/starknet/lsBudget.ts)
  assert.match(src, /if \(all === \(SNAPSHOT\.networks as unknown\)\) return markDegraded\(v\);/);
  assert.match(src, /const routesSwr = new SwrCache<Routes>\(\{ ttlMs: LIST_TTL_MS, staleMs: LIST_STALE_MS, max: 2, degraded: isDegraded \}\)/);
  assert.ok(snap.networks.length >= 50);
});

test("Arc is a CCTP lane INTO Starknet (domain 26, the 6-dp USDC at 0x3600…), once", () => {
  const arc = F.CCTP_INTO_LANES.filter((l) => l.id === 5042);
  assert.equal(arc.length, 1);
  assert.equal(arc[0].domain, 26);
  assert.equal(arc[0].usdc, ARC_LANE.usdc);
  for (const id of [1, 8453, 42161, 10, 137, 43114]) assert.ok(F.CCTP_INTO_LANES.some((l) => l.id === id), `chain ${id}`);
  assert.ok(!F.CCTP_INTO_LANES.some((l) => l.id === 56), "BSC has no CCTP");
  const cctp = read("lib/server/starknet/cctp.ts");
  assert.match(cctp, /CCTP_INTO_LANES\.find\(\(x\) => x\.id === chainId\)/);
  // Nobody answered: keep the last answer, cache nothing (a rate-limited node must not hide the lane for 6 h).
  assert.match(cctp, /if \(r === undefined\) return hit \? \(hit\.ok \? c : null\) : null;/);
});

test("status reads use several endpoints per chain (Arc's public node rate-limits)", () => {
  const arc = F.evmRpcs(ARC_LANE.rpc, 5042);
  assert.equal(arc[0], ARC_LANE.rpc);
  assert.ok(arc.length >= 3 && arc.length <= 5);
  assert.deepEqual(arc.slice(1), RPC_ALTERNATES[5042].slice(0, arc.length - 1));
  assert.deepEqual(F.evmRpcs(["https://a.example", "http://plain.example", "https://a.example"], null), ["https://a.example"]);
  assert.deepEqual(F.evmRpcs(undefined, 999999), []);
  const out = read("lib/server/starknet/cctpOut.ts");
  assert.match(out, /evmReceiptOk\(evmRpcs\(lane\.rpc, lane\.id\), hash\)/);
  assert.match(out, /evmRead<string>\(evmRpcs\(lane\.rpc, lane\.id\), "eth_call"/);
});

test("delivered only after the destination receipt: Layerswap's 'completed' alone is not enough", () => {
  assert.deepEqual(F.deliveredStatus("ls_transfer_pending", null), { status: "ls_transfer_pending" });
  assert.deepEqual(F.deliveredStatus("completed", true), { status: "completed", verified: true });
  assert.deepEqual(F.deliveredStatus("completed", null), { status: "ls_transfer_pending" });
  assert.deepEqual(F.deliveredStatus("completed", false), { status: "ls_transfer_pending" });
  assert.deepEqual(F.deliveredStatus("completed", "unverifiable"), { status: "completed", verified: false });
  assert.deepEqual(F.deliveredStatus("failed", true), { status: "failed" });
  const src = read("lib/server/starknet/bridge.ts");
  assert.match(src, /const output = \(d\.swap\.transactions \?\? \[\]\)\.find\(\(t\) => t\.type === "output"\)/);
  assert.match(src, /return \{ \.\.\.deliveredStatus\(d\.swap\.status, landed\), fail, txs \}/);
  assert.match(src, /rc\.execution_status === "SUCCEEDED"/); // Starknet destination (bridge in)
  // The engines wait for exactly "completed" before showing done.
  assert.match(read("components/starknet/bridgeInEngine.ts"), /if \(status !== "completed"\) throw new Error/);
  assert.match(read("components/starknet/bridgeOutEngine.ts"), /if \(s\.status === "completed"\) \{/);
});

test("clear words when Layerswap is down: never a raw 'bridge: Route not found'", () => {
  const src = read("lib/server/starknet/bridge.ts");
  assert.match(src, /if \(e\?\.code === "ROUTE_NOT_FOUND_ERROR"\) throw Object\.assign\(bad\(LS_NO_ROUTE, 503\), \{ code: e\.code \}\)/);
  assert.match(F.LS_NO_ROUTE, /^Layerswap isn't routing this right now/);
  const hint = F.outFallbackHint("ETH", "Base");
  assert.equal(hint, "Layerswap isn't routing ETH to Base right now - receive USDC instead (Circle CCTP is working), or try again in a few minutes");
  for (const s of [F.LS_NO_ROUTE, hint]) {
    assert.doesNotMatch(s, /\p{Extended_Pictographic}/u);
    assert.doesNotMatch(s, /Pad|UniPad/);
  }
  const out = read("lib/server/starknet/bridgeOut.ts");
  // Layerswap not routing, busy or down (and the coin isn't USDC on a Circle lane): USDC by Circle is named, and offered
  assert.match(out, /const lsDown = errs\.some\(\(e\) => e\.code === "ROUTE_NOT_FOUND_ERROR" \|\| e\.code === "RATE_LIMITED"/);
  assert.match(out, /const cctpDest = cctpOutDest\(p\.net\.type, p\.net\.chainId\)/); // EVM lanes and Solana
  assert.match(out, /p\.destToken !== "USDC" && cctpDest && lsDown && !opts\.noChain\)/);
  assert.match(out, /throw Object\.assign\(bad\(outFallbackHint\(p\.destToken, p\.net\.display\), 503\), \{ code: "NO_ROUTE", suggest: "USDC" \}\)/);
});

test("optional Layerswap partner key is sent as a header, never in the URL", () => {
  const src = read("lib/server/starknet/bridge.ts");
  assert.match(src, /process\.env\.LAYERSWAP_API_KEY/);
  assert.match(src, /\{ "X-LS-APIKEY": key \}/);
  assert.doesNotMatch(src, /apikey=|api_key=/i);
});
