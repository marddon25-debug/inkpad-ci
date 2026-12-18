// The STARKPad account's signing guard (lib/starknet/signPolicy.ts) on EVERY call list the app builds (2026-12-10,
// owner: "no alerts unless something wrong"): each flow below is the exact shape the app hands the account, built with
// the app's own builders where they are pure, and must sign with NO confirm sheet. The negative cases must still show
// it. Also pinned: Layerswap's Starknet deposit as a known pair, the bridge server's refusals (checkDeposit out), the
// browser's destination check before a bridge-out, and the sheet's wording. Throwaway addresses; no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { register, registerHooks } from "node:module";
registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

process.env.NEXT_PUBLIC_STARKPAD_ROUTER = "0x0888";
process.env.NEXT_PUBLIC_STARKPAD_LP_LOCK = "0x0999";
const P = await import("../lib/starknet/signPolicy.ts");
const L = await import("../lib/starknet/layerswap.ts");
const VP = await import("../lib/client/virtualSignPolicy.ts");
const VA = await import("../lib/client/virtualArrivals.ts");
const OC = await import("../lib/client/bridgeOutCheck.ts");
const EK = await import("../lib/starknet/ekubo.ts");
const AG = await import("../lib/starknet/aggregator.ts");
const CP = await import("../lib/starknet/curvePad.ts");
const MV = await import("../lib/starknet/moveAll.ts");
const LT = await import("../lib/starknet/lpTimeLock.ts");
const V2M = await import("../lib/starknet/v2.ts");
const C = await import("../lib/starknet/constants.ts");
const { LAUNCHY_FACTORY } = await import("../lib/starknet/launchyFactory.ts");
const { QUBYT_LAUNCHERS } = await import("../lib/starknet/qubytSource.ts");
const B = await import("../lib/server/starknet/bridge.ts");
const { hash } = await import("starknet");

const SELF = "0x035f0be25541a471ff10cbbfbc1a2e1ee7b52ba9e81cd01b60a54ec5c73aab6c";
const EVIL = "0x0666";
const STRK = C.STRK.address;
const USDC = "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb";
const FEE = V2M.V2.platformRecipient; // 0x06c9…3ae5: the fee wallet in the owner's case
const TOKEN = "0x0123456789abcdef";
const DEP = L.LAYERSWAP_SN_DEPOSIT_WALLETS[0];
const WATCHDOG = L.LAYERSWAP_SN_WATCHDOG;
const SEQ = 30_306_704n; // a STARKPad account's Starknet -> Solana swap, read on chain 2026-12-10
const E18 = 10n ** 18n;
const h = (n) => "0x" + BigInt(n).toString(16);
const u = (n) => [h(BigInt(n) & ((1n << 128n) - 1n)), h(BigInt(n) >> 128n)];
const call = (contract_address, entry_point, calldata) => ({ contract_address, entry_point, calldata });
const policy = (o = {}) => VP.starkpadSignPolicy(SELF, o.linked ?? [], o.feeLike ?? []);
const yes = (calls, label, pol = policy()) => { const r = P.reviewCalls(calls, pol); assert.equal(r.auto, true, `${label}: ${JSON.stringify(r.reviews.filter((x) => !x.ok).map((x) => `${x.entry}: ${x.why}`))}`); return r; };
const no = (calls, label, pol = policy()) => { const r = P.reviewCalls(calls, pol); assert.equal(r.auto, false, `${label}: must show the sheet`); return r; };

// ── Layerswap: constants confirmed against /networks + the doc + on-chain deposits ──────────────────────────────────
test("Layerswap's Starknet watchdog and deposit wallets are the confirmed full addresses", () => {
  assert.equal(L.LAYERSWAP_SN_WATCHDOG, "0x022993789c33e54e0d296fc266a9c9a2e9dcabe2e48941f5fa1bd5692ac4a8c4");
  assert.deepEqual([...L.LAYERSWAP_SN_DEPOSIT_WALLETS], ["0x019252b1deef483477c4d30cfcc3e5ed9c82fafea44669c182a45a01b4fdb97a", "0x04c3c8a1c1c100b76688433d0e35ad1830b72c1757dca5d3ce4bea4ad28120a9"]);
  // the same facts as docs/STOCK_ROUTE_B_LAYERSWAP.md §3 and stock route B's own constants
  const doc = read("../docs/STOCK_ROUTE_B_LAYERSWAP.md");
  assert.ok(doc.includes("0x022993789c33e54e0d296fc266a9c9a2e9dcabe2e48941f5fa1bd5692ac4a8c4.watch"));
  assert.ok(doc.includes("0x019252b1deef483477c4d30cfcc3e5ed9c82fafea44669c182a45a01b4fdb97a"));
  const rb = read("lib/starknet/stockRouteB.ts");
  assert.match(rb, /LS_SN_WATCHDOG = "0x022993789c33e54e0d296fc266a9c9a2e9dcabe2e48941f5fa1bd5692ac4a8c4"/);
  // the sheet showed it as 0x22993789…a8c4 (leading zero dropped): the same felt
  assert.ok(L.isLayerswapWatchdog("0x22993789c33e54e0d296fc266a9c9a2e9dcabe2e48941f5fa1bd5692ac4a8c4"));
  assert.ok(L.isLayerswapDepositWallet("0x19252b1deef483477c4d30cfcc3e5ed9c82fafea44669c182a45a01b4fdb97a"));
  // Circle's Starknet contracts in the client policy = the server's
  assert.match(read("lib/server/starknet/cctpOut.ts"), new RegExp(`SN_TOKEN_MESSENGER = "${VP.SN_CCTP_TOKEN_MESSENGER}"`));
  assert.match(read("lib/server/starknet/cctp.ts"), new RegExp(`SN_MESSAGE_TRANSMITTER = "${VP.SN_CCTP_MESSAGE_TRANSMITTER}"`));
});

// ── the server's deposit (checkDeposit, out of Starknet) ───────────────────────────────────────────────────────────
const SRC = { symbol: "USDC", decimals: 6, contract: USDC, logo: "", priceUsd: 1 };
const NET = { name: "SOLANA_MAINNET", display: "Solana", type: "solana", chainId: null, logo: "", nodes: [], explorerTx: "", native: "SOL", tokens: [], depositMethods: ["wallet"] };
const lsAction = ({ to = DEP, token = USDC, raw = 9_847_452n, watchTo = WATCHDOG, seq = SEQ, extra = [] } = {}) => ({
  type: "transfer", step: "deposit", to_address: to, amount: Number(raw) / 1e6, amount_in_base_units: String(raw),
  call_data: JSON.stringify([{ contractAddress: token, entrypoint: "transfer", calldata: [to, String(raw), "0"] }, { contractAddress: watchTo, entrypoint: "watch", calldata: [String(seq)] }, ...extra]),
});
const deposit = (a = lsAction(), sequence = Number(SEQ)) => B.checkDeposit(a, { direction: "out", useDepositAddress: false, src: SRC, raw: 9_847_452n, chainId: null, network: NET, sequence });
const refused = (fn, why) => assert.throws(fn, (e) => e.status === 502 && e.message === `the bridge's deposit didn't check out (${why}) - nothing was sent`, why);

test("server: Layerswap's deposit passes only with the known recipient, the watchdog and THIS swap's sequence number", () => {
  const d = deposit();
  assert.equal(d.kind, "starknet");
  assert.deepEqual(d.calls.map((c) => c.entry_point), ["transfer", "watch"]);
  assert.equal(BigInt(d.calls[0].calldata[0]), BigInt(DEP));
  assert.equal(BigInt(d.calls[1].contract_address), BigInt(WATCHDOG));
  assert.equal(BigInt(d.calls[1].calldata[0]), SEQ);
  // the sequence number as Layerswap's record carries it (an int64 number, or a decimal string)
  assert.equal(deposit(lsAction(), String(SEQ)).kind, "starknet");
  assert.equal(deposit(lsAction({ to: L.LAYERSWAP_SN_DEPOSIT_WALLETS[1] })).kind, "starknet");
});
test("server refuses: an unknown transfer recipient", () => refused(() => deposit(lsAction({ to: EVIL })), "deposit address"));
test("server refuses: a watch on another contract", () => refused(() => deposit(lsAction({ watchTo: EVIL })), "watch contract"));
test("server refuses: a watch argument that isn't the swap's sequence number", () => refused(() => deposit(lsAction({ seq: SEQ + 1n })), "swap id"));
test("server refuses: no sequence number to compare with", () => {
  refused(() => deposit(lsAction(), null), "swap id");
  refused(() => deposit(lsAction(), 0), "swap id");
});
test("server still refuses what it refused before: call count, token, amount, watch shape", () => {
  refused(() => deposit(lsAction({ extra: [{ contractAddress: EVIL, entrypoint: "x", calldata: [] }] })), "call count");
  refused(() => deposit(lsAction({ token: STRK })), "token transfer");
  refused(() => deposit(lsAction({ raw: 9_847_453n })), "amount");
  const a = lsAction();
  a.call_data = a.call_data.replace('"watch"', '"look"');
  refused(() => deposit(a), "watch call");
});
test("server: createBridge reads the sequence number from the create answer, else reads the swap back", () => {
  const s = read("lib/server/starknet/bridge.ts");
  assert.match(s, /let sequence: unknown = d\.swap\?\.metadata\?\.sequence_number;/);
  assert.match(s, /if \(p\.direction === "out" && layerswapSequence\(sequence\) === null\)\n\s+sequence = await ls<[^>]+>\(`\/swaps\/\$\{encodeURIComponent\(/);
  assert.match(s, /checkDeposit\(a, \{ direction: p\.direction, useDepositAddress, src, raw, chainId: network\.chainId, network, sequence \}\)/);
});

// ── 1. bridge out via Layerswap: the owner's case and every shape around it ─────────────────────────────────────────
const feeT = (token, raw) => call(token, "transfer", [h(FEE), ...u(raw)]);
test("flow: Bridge page USDC -> Solana from the STARKPad account (the owner's 3 calls) signs with no sheet", () => {
  // createOutLeg: [STARKPad 1% fee] + Layerswap's checked deposit
  const calls = [feeT(USDC, 99_469n), ...deposit().calls];
  const r = yes(calls, "owner's case");
  assert.equal(r.reviews.length, 3);
});
test("flow: token-page sell to another network / chained route leg 1: swap, then the Layerswap deposit", () => {
  // AVNU swap (no second fee, beneficiary = the user) then the deposit of the swap's minimum
  const AV = "0x04270219d365d6b017231b52e92b3fb5d7c8378b05e9abc97724537a80e93b0f";
  const avnu = [call(STRK, "approve", [AV, ...u(100n * E18)]),
    call(AV, "multi_route_swap", [STRK, ...u(100n * E18), USDC, ...u(9_900_000n), ...u(9_847_452n), SELF, "0x0", "0x0", "0x1", "0x0"])];
  yes([feeT(STRK, E18), ...avnu, ...deposit().calls], "AVNU + Layerswap");
  // Ekubo split through Ekubo's router (lib/starknet/aggregator.ts), as read on chain from a STARKPad chained route
  const ek = AG.ekuboRouterCalls(C.EKUBO.router, { tokenIn: TOKEN, tokenOut: USDC, amountIn: 100n * E18, minOut: 9_847_452n, recipient: SELF, paths: [{ amountIn: 100n * E18, hops: [{ venue: "ekubo", pool: "0x1", tokenOut: USDC, params: ["0x1", "0x2", "0x3"] }] }] });
  yes([feeT(TOKEN, E18), ...ek, ...deposit().calls], "Ekubo split + Layerswap");
  // Ekubo single pool (lib/starknet/ekubo.ts swapCalls)
  const key = { token0: TOKEN, token1: USDC, fee: 1n, tickSpacing: 1, extension: "0x0" };
  yes([feeT(TOKEN, E18), ...EK.swapCalls({ key, tokenIn: TOKEN, tokenOut: USDC, amountIn: 100n * E18, minOut: 9_847_452n, recipient: SELF }), ...deposit().calls], "Ekubo + Layerswap");
  // StarkPad Router
  yes([feeT(TOKEN, E18), ...AG.routerCalls("0x0888", { tokenIn: TOKEN, amountIn: 100n * E18, tokenOut: USDC, minOut: 9_847_452n, recipient: SELF, deadline: 1, paths: [{ amountIn: 100n * E18, hops: [{ venue: "ekubo", pool: "0x1", tokenOut: USDC, params: [] }] }] }), ...deposit().calls], "Router + Layerswap");
});

// ── 2. bridge out via Circle CCTP ───────────────────────────────────────────────────────────────────────────────────
const cctpOut = ({ burn = 9_000_000n, maxFee = 150_000n, recipient = "0x" + "ab".repeat(20) } = {}) => [
  call(USDC, "approve", [VP.SN_CCTP_TOKEN_MESSENGER, ...u(burn)]),
  // lib/server/starknet/cctpOut.ts cctpOutCalls: amount, domain, mint_recipient, burn_token, destination_caller, max_fee, finality, hook ByteArray
  call(VP.SN_CCTP_TOKEN_MESSENGER, "deposit_for_burn_with_hook", [...u(burn), "0x6", ...u(BigInt(recipient)), USDC, ...u(0n), ...u(maxFee), h(1000), "0x0", h(BigInt("0x" + "636374702d666f7277617264".padEnd(62, "0"))), "0x1f", "0x1f"]),
];
test("flow: bridge out via Circle CCTP (fee + burn with forwarding), with or without a swap first", () => {
  yes([feeT(USDC, 90_909n), ...cctpOut()], "CCTP");
  const key = { token0: STRK, token1: USDC, fee: 1n, tickSpacing: 1, extension: "0x0" };
  yes([feeT(STRK, E18), ...EK.swapCalls({ key, tokenIn: STRK, tokenOut: USDC, amountIn: 100n * E18, minOut: 9_000_000n, recipient: SELF }), ...cctpOut()], "swap + CCTP");
});

// ── 3. Pay-with / bridge-in follow-ups ──────────────────────────────────────────────────────────────────────────────
test("flow: bridge-in arrival swap (AVNU at the bridge's 1% rate), plus a STRK gas reserve swap in the same transaction", () => {
  const AV = "0x04270219d365d6b017231b52e92b3fb5d7c8378b05e9abc97724537a80e93b0f";
  const sw = (out, amt, bps) => [call(USDC, "approve", [AV, ...u(amt)]), call(AV, "multi_route_swap", [USDC, ...u(amt), out, ...u(10n), ...u(9n), SELF, h(bps), bps ? FEE : "0x0", "0x1", "0x0"])];
  yes([...sw(STRK, 1_000_000n, 100), ...sw(TOKEN, 8_000_000n, 100)], "arrival swap + gas reserve");
});
test("flow: bridge-in fee on what arrived (its own transaction) signs once the browser noted the arrival", () => {
  const cut = 99_000n; // 1% of 9.9 USDC delivered
  const lone = [call(USDC, "transfer", [h(FEE), ...u(cut)])];
  no(lone, "a fee with nothing behind it");
  VA.noteVirtualArrival(USDC, 9_900_000n);
  yes(lone, "fee on a noted arrival");
  no(lone, "the arrival counts for ONE signature");
  VA.noteVirtualArrival(USDC, 1_000_000n);
  no(lone, "never more than 2% of what arrived");
  const e = read("components/starknet/bridgeInEngine.ts");
  assert.match(e, /noteVirtualArrival\(l\.token, arrived\);\n\s+const fh = await executeStarknet\(conn!/);
});
test("flow: finishing a Circle transfer into Starknet (receive_message, gas only)", () => {
  yes([call(VP.SN_CCTP_MESSAGE_TRANSMITTER, "receive_message", ["0x2", "0xabc", "0xdef", "0x0", "0x0", "0x1", "0x123", "0x0", "0x0"])], "CCTP mint");
});

// ── 4. swaps, curve buy/sell (v1 and a v3 pad), orders execution ────────────────────────────────────────────────────
test("flow: swaps (AVNU, Ekubo, StarkPad Router) and curve buy/sell on every pad, as orders execute them too", () => {
  const key = { token0: STRK, token1: TOKEN, fee: 1n, tickSpacing: 1, extension: "0x0" };
  yes([feeT(STRK, 3n * E18 / 1000n), ...EK.swapCalls({ key, tokenIn: STRK, tokenOut: TOKEN, amountIn: E18, minOut: 5n, recipient: SELF })], "Ekubo with the 0.3% app fee");
  yes(AG.routerCalls("0x0888", { tokenIn: STRK, amountIn: E18, tokenOut: TOKEN, minOut: 5n, recipient: SELF, deadline: 1, paths: [{ amountIn: E18, hops: [{ venue: "ekubo", pool: "0x1", tokenOut: TOKEN, params: [] }] }] }), "Router");
  const pads = [CP.CURVE.pad, "0x0c3"]; // the live pad and a v3 pad (CURVE_V3 joins the policy when configured)
  const pol = { ...policy(), contracts: { ...policy().contracts, "0x0c3": "curvePad" } };
  for (const pad of pads) {
    yes([CP.approveCall(STRK, pad, E18), CP.buyExactInCall(pad, TOKEN, E18, 7n, SELF)], `curve buy ${pad}`, pol);
    yes([CP.approveCall(TOKEN, pad, 5n * E18), CP.sellCall(pad, TOKEN, 5n * E18, 3n)], `curve sell ${pad}`, pol);
  }
  const v = read("lib/client/virtualSignPolicy.ts");
  for (const k of ["CURVE.pad", "CURVE_V2?.pad", "CURVE_V3?.pad"]) assert.ok(v.includes(`add(${k}, "curvePad")`), k);
  // orders: managing them is a signed message the account allows; firing one is the trade above
  assert.match(read("lib/client/virtualStarknet.ts"), /const TYPED_OK = new Set\(\[[^\]]*"ManageOrders"/);
});

// ── 5. launch create: fee-locker launch (v2 pad family) and the curve pad ───────────────────────────────────────────
const V6 = V2M.V6;
function feeLockerLaunch({ allocations = [], devBuy = 5n * E18, platformShare = true } = {}) {
  const v = { protectSecs: 300, maxWalletBps: 200, maxTxBps: 100, holdersBps: 5000, exempt: [FEE], locker: V6.locker, platformFeeBps: 100, taxBps: 0, burnBps: 0 };
  const supply = 1_000_000_000n * E18, pooled = 800_000_000n * E18, salt = "0x77";
  const ctor = V2M.tokenCtorV2("Moon", "MOON", supply, SELF, STRK, v);
  const token = "0x" + BigInt(hash.calculateContractAddressFromHash(hash.computePedersenHash(SELF, salt), V2M.tokenClassFor(V6.locker), ctor, C.UDC)).toString(16).padStart(64, "0");
  const key = BigInt(token) < BigInt(STRK) ? { token0: token, token1: STRK, fee: 1n, tickSpacing: 1000, extension: V6.locker } : { token0: STRK, token1: token, fee: 1n, tickSpacing: 1000, extension: V6.locker };
  const allocs = [...(platformShare ? [{ to: FEE, raw: 10_000_000n * E18 }] : []), ...allocations];
  const calls = EK.launchCalls({ creator: SELF, name: "Moon", symbol: "MOON", supplyRaw: supply, pooledRaw: pooled, salt, token, price: { key, tokenIsToken0: key.token0 === token, initialTick: 0, lower: 0, upper: 1000, startMcapUsd: 1 }, quote: STRK, nftId: 1n, devBuyRaw: devBuy, allocations: allocs, v2: v });
  if (devBuy) calls.push(call(STRK, "transfer", [h(FEE), ...u(devBuy * 30n / 10_000n)])); // the 0.3% app fee on the opening buy
  return { calls, token };
}
test("flow: launch create on the fee locker (deploy, STARKPad's supply share, pooled supply, launch, opening buy, app fee)", () => {
  assert.ok(V6, "the fee locker is configured");
  const { calls } = feeLockerLaunch();
  assert.deepEqual(calls.map((c) => c.entry_point), ["deploy_contract", "transfer", "transfer", "launch", "transfer", "swap", "clear_minimum_to_recipient", "clear", "transfer"]);
  yes(calls, "fee-locker launch");
  yes(feeLockerLaunch({ devBuy: 0n, platformShare: false }).calls, "no opening buy, no share");
  yes(feeLockerLaunch({ allocations: [{ to: SELF, raw: E18 }] }).calls, "an allocation to the creator's own wallet");
});
test("flow: curve launch (create, approve, dev buy) and a bundle to the creator's own wallets", () => {
  const pad = CP.CURVE.pad, token = "0x0abcdef";
  const create = CP.createCall(pad, { name: "Moon", symbol: "MOON", metadataUri: "https://starkpad.fun", quote: STRK, salt: "0x1", virtualQuote: 10n ** 22n, launchFeeBps: 0, launchFeeWindow: 0, maxBuyBps: 0, maxBuyWindow: 0, allowlistWindow: 0, terms: { protocolFeeBps: 100, creatorFeeBps: 50, lpCreatorShareBps: 0 }, allowlist: [] });
  yes([create], "create alone");
  yes([create, CP.approveCall(STRK, pad, 3n * E18), CP.buyExactInCall(pad, token, 3n * E18, 99n, SELF)], "create + dev buy");
  const W1 = "0x0aaa1", W2 = "0x0aaa2";
  const withBundle = [create, CP.approveCall(STRK, pad, 5n * E18), CP.buyExactInCall(pad, token, 3n * E18, 99n, SELF), CP.bundleCall(pad, token, [{ to: W1, quoteIn: E18, minOut: 5n }, { to: W2, quoteIn: E18, minOut: 5n }]), call(STRK, "transfer", [h(FEE), ...u(2n * E18 * 30n / 10_000n)])];
  yes(withBundle, "bundle to the creator's own (linked) wallets", policy({ linked: [W1, W2] }));
  const r = no(withBundle, "bundle to wallets the account doesn't know");
  assert.deepEqual(r.reviews.filter((x) => !x.ok).map((x) => x.why), ["Buys tokens for wallets that aren't yours"]);
});

// ── 6. claims, creator fees, the lockers ────────────────────────────────────────────────────────────────────────────
test("flow: claim rewards, creator fees, curve community claim and LP fee collection", () => {
  yes([call(V6.locker, "collect", ["0x5"]), call(TOKEN, "claim", [])], "RewardsCard claim");
  yes([call(V2M.V2.locker, "collect", ["0x5"])], "pay out");
  yes([call(TOKEN, "claim", []), call("0x0123", "claim", [])], "ClaimAllRewards");
  yes([CP.claimCall(CP.CURVE.pad, TOKEN, 1, SELF, 10n, ["0x1", "0x2"])], "curve community claim");
  yes([CP.collectLpFeesCall(CP.CURVE.pad, TOKEN)], "curve LP fees");
  yes([call(LAUNCHY_FACTORY, "withdraw_creator_fees", [TOKEN, SELF])], "Launchy creator fees");
  yes([call(QUBYT_LAUNCHERS[0], "collect_fees", [TOKEN]), call(QUBYT_LAUNCHERS[0], "claim_creator_fees", [TOKEN, SELF])], "Qubyt creator fees");
});
test("flow: the LP time-lock (add and lock, claim, extend, withdraw) and the vault (lock tokens / LP, withdraw)", () => {
  const key = { token0: STRK, token1: TOKEN, fee: 1n, tickSpacing: 1000, extension: "0x0" };
  yes(LT.addAndLockCalls({ lock: "0x0999", key, bounds: { lower: -1000, upper: 1000 }, amount0: E18, amount1: 5n * E18, minLiquidity: 1n, unlockAt: 2_000_000_000 }), "add and lock");
  yes([call("0x0999", "claim_fees", ["0x1"])], "claim fees");
  yes([call("0x0999", "extend", ["0x1", h(2_100_000_000)])], "extend");
  yes([call("0x0999", "withdraw", ["0x1"])], "withdraw");
  const vault = V2M.V2.vault;
  yes([call(TOKEN, "approve", [vault, ...u(E18)]), call(vault, "lock_tokens", [TOKEN, ...u(E18), h(2_000_000_000), SELF])], "vault lock tokens");
  yes([call(C.EKUBO.positionsNft, "approve", [vault, ...u(42n)]), call(vault, "lock_nft", [C.EKUBO.positionsNft, ...u(42n), h(2_000_000_000), SELF])], "vault lock LP");
  yes([call(vault, "withdraw", ["0x1"])], "vault withdraw");
});

// ── 7. bundle funding and "Move everything" ─────────────────────────────────────────────────────────────────────────
test("flow: bundle funding (own wallets + referrer fee) and moving everything to the user's own account", () => {
  const W1 = "0x0aaa1", W2 = "0x0aaa2", REF = "0x0bbb";
  const fee = (20n * E18 * 50n) / 10_000n;
  yes([call(STRK, "transfer", [W1, ...u(10n * E18)]), call(STRK, "transfer", [W2, ...u(10n * E18)]), call(STRK, "transfer", [h(FEE), ...u((fee * 8n) / 10n)]), call(STRK, "transfer", [REF, ...u((fee * 2n) / 10n)])], "bundle funding", policy({ linked: [W1, W2], feeLike: [REF] }));
  const NEW = "0x0777aaa";
  const moves = MV.moveAllCalls([{ address: STRK, raw: String(5n * E18) }, { address: USDC, raw: "4000000" }], NEW, SELF, { [STRK]: 5n * 10n ** 15n }, STRK);
  yes(moves, "move everything to the user's own account", policy({ linked: [NEW] }));
  // Recover (the earlier account -> the wallet's one account) signs with its own key and its own all-transfers-to-one guard
  const rc = read("lib/client/virtualRecover.ts");
  assert.match(rc, /if \(!onlyTransfersTo\(calls, to\)\) throw/);
  assert.doesNotMatch(rc, /confirmVirtualCalls/);
});

// ── negatives: these still show the sheet ───────────────────────────────────────────────────────────────────────────
test("negative: a transfer to an unknown address", () => {
  const r = no([call(USDC, "transfer", [EVIL, ...u(1_000_000n)])], "stranger");
  assert.equal(r.reviews[0].why, "Sends tokens to an address that isn't yours or a known STARKPad contract");
});
test("negative: a watch on an unknown contract, or Layerswap's watch / deposit alone or doubled", () => {
  const [t, w] = deposit().calls;
  no([t, call(EVIL, "watch", [h(SEQ)])], "watch on an unknown contract");
  const r = no([feeT(USDC, 99_469n), t], "Layerswap deposit without watch");
  assert.match(r.reviews[1].why, /Pays Layerswap without the call that links it/);
  no([w], "watch without the deposit");
  no([w, t], "watch before the deposit");
  no([t, w, w], "two watches");
  no([t, t, w], "two deposits");
  no([t, call(WATCHDOG, "watch", ["0x0"])], "a zero swap id");
  no([t, call(WATCHDOG, "watch", [h(1n << 63n)])], "a swap id beyond int64");
  no([t, call(WATCHDOG, "upgrade", ["0x1"])], "another function on the watchdog");
});
test("negative: an unlimited approval, an approval left standing, an unknown spender", () => {
  const AV = "0x04270219d365d6b017231b52e92b3fb5d7c8378b05e9abc97724537a80e93b0f";
  const swap = call(AV, "multi_route_swap", [STRK, ...u(E18), TOKEN, ...u(10n), ...u(5n), SELF, "0x0", "0x0", "0x1", "0x0"]);
  no([call(STRK, "approve", [AV, ...u((1n << 256n) - 1n)]), swap], "unlimited approval");
  no([call(STRK, "approve", [AV, ...u(2n * E18)]), swap], "approval above the swap");
  no([call(USDC, "approve", [AV, ...u(E18)]), swap], "approval of a token the swap doesn't sell");
  no([call(STRK, "approve", [EVIL, ...u(E18)]), swap], "unknown spender");
  no([call(USDC, "approve", [VP.SN_CCTP_TOKEN_MESSENGER, ...u(9_000_000n)])], "Circle approval with no burn");
});
test("negative: a payout to another address", () => {
  const AV = "0x04270219d365d6b017231b52e92b3fb5d7c8378b05e9abc97724537a80e93b0f";
  no([call(STRK, "approve", [AV, ...u(E18)]), call(AV, "multi_route_swap", [STRK, ...u(E18), TOKEN, ...u(10n), ...u(5n), EVIL, "0x0", "0x0", "0x1", "0x0"])], "AVNU to someone else");
  const key = { token0: STRK, token1: TOKEN, fee: 1n, tickSpacing: 1, extension: "0x0" };
  no(EK.swapCalls({ key, tokenIn: STRK, tokenOut: TOKEN, amountIn: E18, minOut: 5n, recipient: EVIL }), "Ekubo to someone else");
  no([CP.approveCall(STRK, CP.CURVE.pad, E18), CP.buyExactInCall(CP.CURVE.pad, TOKEN, E18, 7n, EVIL)], "curve buy for someone else");
  no([call(LAUNCHY_FACTORY, "withdraw_creator_fees", [TOKEN, EVIL])], "creator fees to someone else");
  no([call(V2M.V2.vault, "lock_tokens", [TOKEN, ...u(E18), h(2_000_000_000), EVIL]), call(TOKEN, "approve", [V2M.V2.vault, ...u(E18)])], "vault lock for someone else");
  no([call(V6.locker, "set_creator", ["0x5", EVIL])], "creator fees redirected");
  no([CP.claimCall(CP.CURVE.pad, TOKEN, 1, EVIL, 10n, [])], "claim for someone else");
});
test("negative: launch shapes outside a launch, and allocations to wallets the account doesn't know", () => {
  const { calls, token } = feeLockerLaunch({ allocations: [{ to: EVIL, raw: E18 }] });
  const r = no(calls, "allocation to a stranger");
  assert.deepEqual(r.reviews.filter((x) => !x.ok).map((x) => x.why), ["Gives part of the new token to an address that isn't yours"]);
  // no deploy in this transaction: the pooled transfer, the launch and the 0-minimum buy are all refused
  const noDeploy = feeLockerLaunch().calls.slice(1);
  const r2 = no(noDeploy, "launch without its deploy");
  assert.ok(r2.reviews.filter((x) => !x.ok).length >= 3);
  // an existing token (STRK) into the locker
  no([call(STRK, "transfer", [V6.locker, ...u(E18)]), call(V6.locker, "launch", [STRK, STRK, "0x1", "0x1", "0x0", "0x0", "0x1388", "0x0", "0x0", "0x64"])], "STRK into a locker");
  // a 0 minimum anywhere but a launch's opening buy
  const key = { token0: STRK, token1: token, fee: 1n, tickSpacing: 1, extension: "0x0" };
  no(EK.swapCalls({ key, tokenIn: STRK, tokenOut: token, amountIn: E18, minOut: 0n, recipient: SELF }), "0-minimum swap");
  no([call(C.UDC, "deploy_contract", ["0x1234", "0x1", "0x1", "0x0"])], "a class STARKPad doesn't launch");
});
test("negative: Circle's fee as large as the amount, a fee above 2%, unknown calls", () => {
  no([feeT(USDC, 90_909n), ...cctpOut({ maxFee: 9_000_000n })], "max fee = the whole burn");
  no([feeT(USDC, 9_000_000n), ...cctpOut()], "fee above 2%");
  no([call(TOKEN, "transfer_from", [SELF, EVIL, ...u(E18)])], "transfer_from");
  const r = no([call("0x0999abc", "claim", ["0x1"])], "unknown contract");
  assert.equal(r.reviews[0].why, "Calls a contract or function STARKPad doesn't know");
});

// ── 3. the browser's destination check before a bridge-out ──────────────────────────────────────────────────────────
const SOL_DEST = "GvTGoGupJyEEexampleSo1anaAddre55111111111";
const SWAP_ID = "0f4c3a1e-1111-4222-8333-944455556666";
const made = { id: SWAP_ID, calls: [feeT(USDC, 99_469n), ...deposit().calls] };
const answer = (status, body) => async () => ({ ok: status === 200, status, json: async () => body });
test("destination check: Layerswap's record matching the address entered passes; a different one stops the send", async () => {
  const rec = (dest, seq = Number(SEQ)) => ({ data: { swap: { id: SWAP_ID, destination_address: dest, metadata: { sequence_number: seq } } } });
  assert.equal(await OC.outDestinationProblem(made, { dest: SOL_DEST, type: "solana" }, answer(200, rec(SOL_DEST))), "");
  assert.equal(await OC.outDestinationProblem(made, { dest: SOL_DEST, type: "solana" }, answer(200, rec("AttackerSo1anaAddre55111111111111111111"))), OC.OUT_DEST_MISMATCH);
  assert.equal(await OC.outDestinationProblem(made, { dest: SOL_DEST, type: "solana" }, answer(200, rec(SOL_DEST, Number(SEQ) + 1))), OC.OUT_DEST_MISMATCH);
  // EVM addresses compare case-blind
  assert.equal(await OC.outDestinationProblem(made, { dest: "0x" + "AB".repeat(20), type: "evm" }, answer(200, rec("0x" + "ab".repeat(20)))), "");
  assert.equal(await OC.outDestinationProblem(made, { dest: "0x" + "ab".repeat(20), type: "evm" }, answer(200, rec("0x" + "cd".repeat(20)))), OC.OUT_DEST_MISMATCH);
  // networks with several valid spellings of one address (TON, bech32) never block on spelling; the swap id still counts
  assert.equal(await OC.outDestinationProblem(made, { dest: "EQAbc", type: "ton" }, answer(200, rec("UQAbc"))), "");
  assert.equal(await OC.outDestinationProblem(made, { dest: "EQAbc", type: "ton" }, answer(200, rec("EQAbc", Number(SEQ) + 1))), OC.OUT_DEST_MISMATCH);
});
test("destination check: an unreadable record (app-scoped 404, timeout, network error) never alerts", async () => {
  assert.equal(await OC.outDestinationProblem(made, { dest: SOL_DEST, type: "solana" }, answer(404, { error: { code: "NOT_FOUND" } })), "");
  assert.equal(await OC.outDestinationProblem(made, { dest: SOL_DEST, type: "solana" }, async () => { throw new TypeError("Failed to fetch"); }), "");
  assert.equal(await OC.outDestinationProblem(made, { dest: SOL_DEST, type: "solana" }, answer(200, { data: null })), "");
  let asked = 0;
  assert.equal(await OC.outDestinationProblem({ id: "cctp", calls: [feeT(USDC, 1n)] }, { dest: SOL_DEST, type: "solana" }, async () => { asked++; return answer(200, {})(); }), "");
  assert.equal(asked, 0, "no Layerswap watch: nothing to read");
});
test("destination check: a Circle burn must mint to the address entered (read from the calldata, no network)", async () => {
  const to = "0x" + "ab".repeat(20);
  assert.equal(OC.cctpMintRecipient(cctpOut({ recipient: to })), to);
  assert.equal(await OC.outDestinationProblem({ id: "cctp", calls: cctpOut({ recipient: to }) }, { dest: "0x" + "AB".repeat(20), type: "evm" }), "");
  assert.equal(await OC.outDestinationProblem({ id: "cctp", calls: cctpOut({ recipient: "0x" + "cd".repeat(20) }) }, { dest: to, type: "evm" }), OC.OUT_DEST_MISMATCH);
});
test("destination check runs in the bridge-out engine before the wallet is asked; CSP lists Layerswap's API", () => {
  const e = read("components/starknet/bridgeOutEngine.ts");
  const send = e.slice(e.indexOf("async function send()"));
  const at = send.indexOf("await outDestinationProblem(made, { dest, type: net?.type ?? \"\" })");
  assert.ok(at > 0 && at < send.indexOf("executeStarknet(conn, made.calls)"), "checked before signing");
  assert.match(read("next.config.js"), /"https:\/\/api\.layerswap\.io " \+/);
});

// ── 5. the sheet, when it does show ─────────────────────────────────────────────────────────────────────────────────
test("sheet: says plainly what is different, never that the user did something wrong; STARKPad, no emojis, '-' for unknowns", () => {
  const s = read("components/starknet/VirtualSignConfirm.tsx");
  assert.match(s, /One more look before sending/);
  assert.match(s, /STARKPad signs its own trades, bridges and claims for you/);
  assert.match(s, /What&apos;s different/);
  assert.match(s, /Sign and send/);
  assert.doesNotMatch(s, /Check this transaction|check every line|doesn&apos;t sign on its own, so check/);
  assert.doesNotMatch(s, /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u);
  assert.doesNotMatch(s, /unreadable amount|raw units/);
  assert.match(s, /if \(raw < 0n\) return "-";/);
  assert.match(s, /\{r\.entry\} · \{r\.contract \|\| "-"\}/);
});

// ── 6. stocks audit, Starknet M3: the Layerswap pair is no longer signed for any token and any amount ───────────────
const lsPairOf = (token, raw, seq = SEQ, to = DEP) => [call(token, "transfer", [to, ...u(raw)]), call(WATCHDOG, "watch", [h(seq)])];
test("audit M3 reproduction: a Layerswap pair for 1,000,000 USDC or 50,000 STRK goes to the sheet, on both calls", () => {
  P.clearLayerswapExpect();
  for (const [token, raw, label] of [[USDC, 1_000_000n * 1_000_000n, "1,000,000 USDC"], [STRK, 50_000n * E18, "50,000 STRK"]]) {
    const r = no(lsPairOf(token, raw), label);
    assert.deepEqual(r.reviews.map((x) => x.ok), [false, false], label);
    assert.match(r.reviews[0].why, /larger than STARKPad signs without asking/);
    assert.deepEqual(r.reviews[0].amounts, [{ label: "Deposit to Layerswap", token: "0x" + BigInt(token).toString(16), raw }], "the sheet shows the amount");
  }
});
test("audit M3: the per-swap cap is strict (at the cap signs, one unit over asks), and a token with no cap always asks", () => {
  P.clearLayerswapExpect();
  const cap = (t) => P.LS_AUTO_CAPS["0x" + BigInt(t).toString(16)];
  assert.equal(cap(USDC), 2_000_000_000n);
  assert.equal(cap(STRK), 10_000n * E18);
  for (const t of [USDC, STRK]) {
    yes(lsPairOf(t, cap(t)), "at the cap");
    no(lsPairOf(t, cap(t) + 1n), "one unit over");
  }
  no(lsPairOf(TOKEN, 1n), "a token with no cap");
  // the fee transfer beside it doesn't lift the cap
  no([feeT(USDC, 1n), ...lsPairOf(USDC, cap(USDC) + 1n)], "fee + over the cap");
});
test("audit M3: above the cap only the exact deposit the user confirmed signs (account, token, amount, wallet, sequence)", () => {
  P.clearLayerswapExpect();
  const raw = 4_999_000_000n; // a $4,999 stock buy
  const now = Date.now();
  P.expectLayerswapDeposit(SELF, { token: USDC, raw, to: DEP, sequence: SEQ }, now);
  yes(lsPairOf(USDC, raw), "the confirmed deposit");
  yes(lsPairOf(USDC, raw), "asked twice (review, then sign): still the same swap");
  no(lsPairOf(USDC, raw + 1n), "another amount");
  no(lsPairOf(USDC, raw, SEQ + 1n), "another swap");
  no(lsPairOf(USDC, raw, SEQ, L.LAYERSWAP_SN_DEPOSIT_WALLETS[1]), "another deposit wallet");
  no(lsPairOf(STRK, raw * 10n ** 13n), "another token");
  assert.equal(P.reviewCalls(lsPairOf(USDC, raw), VP.starkpadSignPolicy("0x0123", [], [])).auto, false, "another account");
  // it lapses
  P.clearLayerswapExpect();
  P.expectLayerswapDeposit(SELF, { token: USDC, raw, to: DEP, sequence: SEQ }, now - P.LS_EXPECT_TTL_MS - 1);
  no(lsPairOf(USDC, raw), "expired");
  // the policy's own list works the same way
  yes(lsPairOf(USDC, raw), "policy.layerswapExpect", { ...policy(), layerswapExpect: [{ token: USDC, raw, to: DEP, sequence: SEQ }] });
  no(lsPairOf(USDC, raw + 1n), "policy.layerswapExpect, another amount", { ...policy(), layerswapExpect: [{ token: USDC, raw, to: DEP, sequence: SEQ }] });
  // an expectation never makes anything else sign: a deposit without its watch still asks
  P.expectLayerswapDeposit(SELF, { token: USDC, raw, to: DEP, sequence: SEQ });
  no([lsPairOf(USDC, raw)[0]], "deposit alone");
  P.clearLayerswapExpect();
});
test("audit M3: the stock page tells the policy which deposit it confirmed, after this browser checked it and before signing", () => {
  const s = read("components/starknet/stocks/TradeBox.tsx");
  // the deposit is the transfer right before the watch (the ETH funding path puts a USDC -> ETH swap in front of it)
  const at = s.indexOf("expectLayerswapDeposit(address, { token: pay.contract_address, raw: BigInt(pay.calldata[1]) + (BigInt(pay.calldata[2]) << 128n), to: pay.calldata[0], sequence: watch.calldata[0], ...(fee ? { fee, feeToken: f.contract_address } : {}) })");
  assert.ok(at > 0 && at > s.indexOf("await verifyBuy(") && at < s.indexOf("executeStarknet(conn, v.calls)"));
  assert.match(s, /pay = wi > 0 \? v\.calls\[wi - 1\] : undefined;/);
});

test("owner 2026-12-14: a stock buy's 2.5% STARKPad fee signs with its confirmed deposit, exactly that amount only", () => {
  P.clearLayerswapExpect();
  const gross = 5_000_000n, fee = 125_000n, raw = gross - fee;
  no([feeT(USDC, fee), ...lsPairOf(USDC, raw)], "nothing told: 2.5% is above the 2% rule");
  P.expectLayerswapDeposit(SELF, { token: USDC, raw, to: DEP, sequence: SEQ, fee });
  yes([feeT(USDC, fee), ...lsPairOf(USDC, raw)], "the confirmed fee beside the confirmed deposit");
  no([feeT(USDC, fee + 1n), ...lsPairOf(USDC, raw)], "another fee amount");
  no([feeT(USDC, fee), feeT(USDC, fee), ...lsPairOf(USDC, raw)], "the fee twice");
  P.clearLayerswapExpect();
  P.expectLayerswapDeposit(SELF, { token: USDC, raw, to: DEP, sequence: SEQ, fee: raw });
  no([feeT(USDC, raw), ...lsPairOf(USDC, raw)], "a fee above 5% of the buy is never auto-signed");
  P.clearLayerswapExpect();
});

// ── 7. stocks audit round 2 M-10 (Starknet M3 follow-up): consumed registrations, a rolling cap, the bridge registers ──
test("audit round 2 M-10 reproduction: five capped pairs in a row with nothing registered: only the first signs alone (a rolling 24-hour total)", () => {
  P.clearLayerswapExpect();
  const cap = P.LS_AUTO_CAPS["0x" + BigInt(USDC).toString(16)];
  yes(lsPairOf(USDC, cap, SEQ), "the first, at the cap");
  yes(lsPairOf(USDC, cap, SEQ), "the same swap reviewed again at signing counts once");
  for (let i = 1n; i <= 4n; i++) no(lsPairOf(USDC, cap, SEQ + i), `pair ${i + 1n}: the day's total is used`);
  P.clearLayerswapExpect();
  yes(lsPairOf(USDC, cap / 2n, SEQ), "half");
  yes(lsPairOf(USDC, cap / 2n, SEQ + 1n), "the other half");
  no(lsPairOf(USDC, 1n, SEQ + 2n), "one unit more");
  yes(lsPairOf(STRK, E18, SEQ + 3n), "another token has its own total");
  assert.equal(P.LS_AUTO_WINDOW_MS, 86_400_000);
  P.clearLayerswapExpect();
});
test("audit round 2 M-10 reproduction: a registered deposit is consumed: it signs for the review and the signing, then asks", () => {
  P.clearLayerswapExpect();
  const raw = 4_999_000_000n, t0 = Date.now();
  P.expectLayerswapDeposit(SELF, { token: USDC, raw, to: DEP, sequence: SEQ }, t0);
  yes(lsPairOf(USDC, raw), "review");
  yes(lsPairOf(USDC, raw), "signing, inside the use window");
  // the window is measured from the first use: move it into the past
  const orig = Date.now;
  try {
    Date.now = () => t0 + P.LS_EXPECT_USE_MS + 1_000;
    no(lsPairOf(USDC, raw), "the same registration again after its use: spent");
  } finally { Date.now = orig; }
  P.clearLayerswapExpect();
});
test("audit round 2 M-10: the bridge registers only a Layerswap deposit whose record this browser read and matched, in the chosen token, up to the amount entered", async () => {
  P.clearLayerswapExpect();
  const big = 5_000_000_000n; // 5,000 USDC: over the per-swap cap
  const m = { id: "0f4c3a1e-1111-4222-8333-94445555aaaa", calls: lsPairOf(USDC, big) };
  const rec = (dest, seq = Number(SEQ)) => ({ data: { swap: { id: m.id, destination_address: dest, metadata: { sequence_number: seq } } } });
  no(m.calls, "nothing registered: over the cap asks (the live bridge before the record is read)");
  // the record can't be read (app-scoped swap, 404): nothing is registered, the sheet decides as before
  assert.equal(await OC.outDestinationProblem(m, { dest: SOL_DEST, type: "solana" }, answer(404, {})), "");
  assert.equal(OC.expectVerifiedLayerswap(SELF, m, { token: USDC, maxRaw: big }), false);
  // read and matched
  assert.equal(await OC.outDestinationProblem(m, { dest: SOL_DEST, type: "solana" }, answer(200, rec(SOL_DEST))), "");
  assert.equal(OC.expectVerifiedLayerswap(SELF, m, { token: USDC, maxRaw: big - 1n }), false, "more than the amount entered");
  assert.equal(OC.expectVerifiedLayerswap(SELF, m, { token: STRK, maxRaw: big }), false, "another token than the one chosen");
  assert.equal(OC.expectVerifiedLayerswap(SELF, { ...m, calls: lsPairOf(USDC, big, SEQ + 1n) }, { token: USDC, maxRaw: big }), false, "another sequence than the record's");
  assert.equal(OC.expectVerifiedLayerswap(SELF, m, { token: USDC, maxRaw: big }), true);
  yes(m.calls, "registered: signs without the extra sheet");
  assert.equal(OC.expectVerifiedLayerswap(SELF, m, { token: USDC, maxRaw: big }), false, "a read record registers once");
  P.clearLayerswapExpect();
  // the engine calls it after the destination check and before the wallet is asked
  const e = read("components/starknet/bridgeOutEngine.ts");
  const send = e.slice(e.indexOf("async function send()"));
  const at = send.indexOf("expectVerifiedLayerswap(snAddr, made, { token: tok.address, maxRaw: wantRaw })");
  assert.ok(at > send.indexOf("await outDestinationProblem(") && at < send.indexOf("executeStarknet(conn, made.calls)"));
});
