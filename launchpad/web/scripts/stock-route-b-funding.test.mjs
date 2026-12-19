// STARKPad stock route B, the BUY funding leg (lib/starknet/stockRouteBFunding.ts, lib/server/starknet/stockRouteBFunding.ts):
// the path is chosen from Layerswap's live limits (USDC direct, else USDC -> ETH on Starknet then Layerswap ETH, else a
// refusal naming the live maximum), re-checked at confirm; the ETH path's swap and deposit are checked call by call in
// the browser; a Layerswap refund on it is said to be ETH; the USDC path's calls are unchanged byte for byte. Every
// transport is mocked (no network).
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
Object.assign(process.env, { KV_REST_API_URL: "", KV_REST_API_TOKEN: "" });
delete process.env.STARKNET_STOCK_ROUTE_B;
const B = await import("../lib/starknet/stockRouteB.ts");
const F = await import("../lib/starknet/stockRouteBFunding.ts");
const SF = await import("../lib/server/starknet/stockRouteBFunding.ts");
const S = await import("../lib/server/starknet/stockRouteB.ts");
const V = await import("../lib/client/stocksVerify.ts");
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const U = `0x${"1234".padStart(64, "0")}`;
const SALT = `0x${"abcdef".padStart(64, "0")}`;
const NVDA = "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC";
const SN_USDC = "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb";
const SN_ETH = "0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7";
const EKUBO_ROUTER = "0x0199741822c2dc722f6f605204f35e56dbc23bceed54818168c4c49e4fb8737e";
const WATCHDOG = "0x022993789c33e54e0d296fc266a9c9a2e9dcabe2e48941f5fa1bd5692ac4a8c4";
const SN_DEP = "0x019252b1deef483477c4d30cfcc3e5ed9c82fafea44669c182a45a01b4fdb97a";
const SEQ = 0x1ce6717n;
const h = (x) => `0x${BigInt(x).toString(16)}`;
const lo = (x) => h(BigInt(x) & (2n ** 128n - 1n)), hi = (x) => h(BigInt(x) >> 128n);
const E6 = 1_000_000n;

// limits as Layerswap answered on 2026-12-11 (USDC -> USDG $19, ETH -> USDG 164.615 ETH / $236,434)
const RAW = {
  USDC: { min_amount: 0.35156, max_amount: 19, min_amount_in_usd: 0.3514, max_amount_in_usd: 18.99 },
  ETH: { min_amount: 0.0000738, max_amount: 164.615, min_amount_in_usd: 0.105999, max_amount_in_usd: 236434.158 },
};
const limitsIo = (seq) => { let i = 0; return { limits: async (s) => { const r = seq[Math.min(i, seq.length - 1)]; if (s === "ETH") i++; const v = r[s]; if (v instanceof Error) throw v; return v; } }; };

// ───────────────────────────── choosing the path ─────────────────────────────

test("pick: USDC direct when the order fits its range; ETH when it doesn't; refused with the live maximum otherwise", async () => {
  const l = await SF.readFundingLimits(limitsIo([RAW]));
  assert.deepEqual(l.usdc, { min6: 351_560n, max6: 19n * E6 });
  assert.equal(l.eth.max6, 236_434_158_000n);
  assert.equal(l.eth.minWei, 73_800_000_000_000n);
  assert.equal(l.eth.maxWei, 164_615_000_000_000_000_000n);
  assert.equal(F.pickFunding(10n * E6, l, true).path, "usdc");
  assert.equal(F.pickFunding(19n * E6, l, true).path, "usdc", "at the max: still direct");
  assert.equal(F.pickFunding(19n * E6 + 1n, l, true).path, "eth");
  assert.equal(F.pickFunding(1_000n * E6, l, true).path, "eth");
  // owner 2026-12-15 (unlimited buys): STARKPad's own ceiling is far above the funding leg, so the live ETH maximum
  // (less its 10% headroom) is the largest buy; the ceiling still wins if the leg ever carried more
  assert.equal(F.fundingMaxUsd6(l, true), 212_790_742_200n);
  assert.ok(B.MAX_BUY_USD6 > 212_790_742_200n);
  assert.equal(F.fundingMaxUsd6({ ...l, eth: { ...l.eth, max6: B.MAX_BUY_USD6 * 2n } }, true), B.MAX_BUY_USD6);
  // ETH off (kill switch): only the direct route, and the refusal names its maximum
  assert.deepEqual(F.pickFunding(50n * E6, l, false), { refuse: "Buys are temporarily limited to $19 (Layerswap's limit right now).", maxUsd6: 19n * E6 });
  // both unreadable: no order, no guess
  const none = await SF.readFundingLimits(limitsIo([{ USDC: new Error("down"), ETH: new Error("down") }]));
  assert.match(F.pickFunding(50n * E6, none, true).refuse, /Couldn't read Layerswap's limits/);
  // the ETH route shrinks too: limited to 90% of its dollar maximum (price headroom)
  const thin = await SF.readFundingLimits(limitsIo([{ USDC: RAW.USDC, ETH: { ...RAW.ETH, max_amount: 0.5, max_amount_in_usd: 700 } }]));
  assert.equal(F.fundingMaxUsd6(thin, true), 630n * E6);
  assert.equal(F.pickFunding(630n * E6, thin, true).path, "eth");
  assert.deepEqual(F.pickFunding(631n * E6, thin, true), { refuse: "Buys are temporarily limited to $630 (Layerswap's limit right now).", maxUsd6: 630n * E6 });
  const tiny = await SF.readFundingLimits(limitsIo([{ USDC: { ...RAW.USDC, max_amount: 3 }, ETH: new Error("down") }]));
  assert.match(F.pickFunding(5n * E6, tiny, true).refuse, /Buys are temporarily unavailable: Layerswap carries at most \$3 right now/);
  // the day-1 smoke test switch: a $5 buy that USDC could carry goes through ETH; off = unchanged
  assert.equal(F.pickFunding(5n * E6, l, true, true).path, "eth");
  assert.equal(F.pickFunding(5n * E6, l, true, false).path, "usdc");
  process.env.STOCK_ROUTE_B_FUNDING_FORCE = "eth";
  assert.equal((await SF.pickBuyFunding(limitsIo([RAW]), 5n * E6, true)).pick.path, "eth");
  assert.equal((await SF.pickBuyFunding(limitsIo([RAW]), 5n * E6, false)).pick.path, "usdc", "the kill switch wins");
  delete process.env.STOCK_ROUTE_B_FUNDING_FORCE;
  assert.equal((await SF.pickBuyFunding(limitsIo([RAW]), 5n * E6, true)).pick.path, "usdc");
});

test("limit drops between quote and confirm: the confirm reads the limits again and picks again (USDC -> ETH -> refused)", async () => {
  const io = limitsIo([
    { USDC: { ...RAW.USDC, max_amount: 1651 }, ETH: RAW.ETH }, // the quote (2026-12-09 numbers)
    { USDC: RAW.USDC, ETH: RAW.ETH }, // the confirm: the direct route fell to $19
    { USDC: RAW.USDC, ETH: { ...RAW.ETH, max_amount: 0.05, max_amount_in_usd: 70 } }, // and the ETH route too
  ]);
  assert.equal((await SF.pickBuyFunding(io, 500n * E6, true)).pick.path, "usdc");
  assert.equal((await SF.pickBuyFunding(io, 500n * E6, true)).pick.path, "eth");
  assert.equal((await SF.pickBuyFunding(io, 500n * E6, true)).pick.refuse, "Buys are temporarily limited to $63 (Layerswap's limit right now).");
  // the server: confirm picks from FRESH limits, refuses a path other than the one quoted (409) and does both BEFORE
  // any Layerswap swap or store row is made
  const sv = src("lib/server/starknet/stockRouteB.ts");
  const confirm = sv.slice(sv.indexOf("export async function stockRouteBConfirm"), sv.indexOf("async function callsOf"));
  const pick = confirm.indexOf("await pickBuyFunding(fundingIo, net6)"), refuse = confirm.indexOf('if ("refuse" in pick) throw bad(pick.refuse'),
    changed = confirm.indexOf("b.path !== pick.path) throw bad("), create = confirm.indexOf('lsFetch<LsCreated>("/swaps"'), save = confirm.indexOf("await saveOrder(o)");
  assert.ok(pick > 0 && refuse > pick && changed > refuse && create > changed && save > create, [pick, refuse, changed, create, save].join());
  assert.match(confirm.slice(changed - 200, changed + 300), /409\)/);
  // the quote reads them too, and the page is told the maximum with every refusal
  const quote = sv.slice(sv.indexOf("export async function stockRouteBQuote"), sv.indexOf("export async function stockRouteBConfirm"));
  // u106 speed: the quote starts pickBuyFunding with the other gates at once (allInOrder), then refuses as before
  assert.match(quote, /allInOrder\(\[openForOrders\(c, "buy"\), pickBuyFunding\(fundingIo, net6\)/);
  assert.match(quote, /const \{ pick, limits: fl \} = funded;\n\s+if \("refuse" in pick\) throw bad\(pick\.refuse, 400, \{ maxUsd6: pick\.maxUsd6\.toString\(\) \}\);/);
  // the page sends the path it quoted
  assert.match(src("components/starknet/stocks/TradeBox.tsx"), /const path = quote\?\.q\?\.side === "buy" \? quote\.q\.funding\?\.path : undefined;\n(\s+\/\/[^\n]*\n\s+const offer = [^\n]*\n\s+const useInstant = [^\n]*\n)?\s+const ask = \(\) => stocksConfirm\(\{[^}]*ack, path(, instant: useInstant)? \}\);/);
});

// ───────────────────────────── the ETH leg (server) ─────────────────────────────

/** Owner 2026-12-14: a buy of `gross` sends 2.5% to STARKPad's fee wallet first; grossOf(net) = the buy whose rest is `net`. */
// what the user pays for `net` to go on (any BUY_EXTRA_FEE_BPS, 0 included: then it is `net` itself)
const grossOf = (net) => { const d = 10_000n - BigInt(B.BUY_EXTRA_FEE_BPS); let g = (net * 10_000n) / d - 2n; if (g < net) g = net; for (; ; g++) if (B.buySplit(g).net6 === net) return g; };
const feeCallOf = (net) => B.buyFeeCall(SN_USDC, B.buySplit(grossOf(net)).fee6);
const swapCalls = (o = {}) => {
  const amount6 = o.amount6 ?? 500n * E6, min = o.min ?? 345_678_901_234_567_890n, to = o.to ?? U;
  return [
    { contract_address: SN_USDC, entry_point: "transfer", calldata: [EKUBO_ROUTER, lo(amount6), hi(amount6)] },
    { contract_address: EKUBO_ROUTER, entry_point: "swap", calldata: ["0x1", "0x2"] },
    { contract_address: EKUBO_ROUTER, entry_point: "clear_minimum_to_recipient", calldata: [o.minToken ?? SN_ETH, lo(min), hi(min), to] },
    { contract_address: EKUBO_ROUTER, entry_point: "clear", calldata: [SN_USDC] },
  ];
};
const planIo = (o = {}) => ({
  ...limitsIo([RAW]),
  plan: async (p) => { (o.asks ??= []).push(p); return { route: o.route ?? "ekubo", calls: swapCalls({ amount6: p.amount6, to: p.taker, ...o.calls }), buy: { minimum: String(o.minimum ?? 345_678_901_234_567_890n), expected: String(o.expected ?? 347_000_000_000_000_000n) }, poolFeesPct: 0.05, priceImpactPct: 0.01 }; },
  quoteEth: async (wei) => { (o.quoted ??= []).push(wei); return o.q ?? { receive: 495_000_000n, minReceive: 482_625_000n, feeUsd: 0.45, seconds: 12 }; },
});

test("ETH leg: deposit = the swap's guaranteed ETH on Layerswap's 8-decimal grid; Layerswap quoted on exactly that; Ekubo only", async () => {
  const o = {};
  const io = planIo(o);
  const limits = await SF.readFundingLimits(io);
  const leg = await SF.ethLeg(io, { amount6: 500n * E6, taker: U, quoteOnly: false, limits });
  assert.equal(leg.wei, 345_678_900_000_000_000n, "floored to 1e-8 ETH: the rest of the swap's output stays in the wallet");
  assert.equal(F.weiDec8(leg.wei), "0.34567890");
  assert.equal(F.dec8ToWei("0.3456789"), leg.wei);
  assert.deepEqual(o.quoted, [leg.wei]);
  assert.equal(o.asks[0].amount6, 500n * E6);
  assert.equal(leg.ethExpected - leg.wei, 1_321_100_000_000_000n);
  // AVNU or the StarkPad Router: their calls can't be checked by the browser, so the order isn't made
  await assert.rejects(SF.ethLeg(planIo({ route: "avnu" }), { amount6: 500n * E6, taker: U, quoteOnly: false, limits }), /route this page can't check/);
  // the server's planner call: the site's own planSwap, Ekubo only, no app swap fee (the route charges its own)
  assert.match(src("lib/server/starknet/stockRouteBFunding.ts"), /planSwap\(\{ taker: p\.taker, sell: SN_USDC, buy: SN_ETH, amount: dec, quoteOnly: p\.quoteOnly \}, \{ only: "ekubo", noFee: true \}\)/);
});

test("ETH leg: min-out breach (the swap's minimum is under the deposit) and odd Layerswap room are refused before any order", async () => {
  const limits = await SF.readFundingLimits(limitsIo([RAW]));
  // the planner says 0.3456 ETH minimum but its calls only guarantee 0.3 ETH: the deposit would draw on the wallet's own ETH
  await assert.rejects(SF.ethLeg(planIo({ calls: { min: 300_000_000_000_000_000n } }), { amount6: 500n * E6, taker: U, quoteOnly: false, limits }), /guaranteed ETH is below the deposit/);
  // the swap pays someone else
  await assert.rejects(SF.ethLeg(planIo({ calls: { to: `0x${"9".repeat(60)}` } }), { amount6: 500n * E6, taker: U, quoteOnly: false, limits }), /pays ETH to another account/);
  // Layerswap's min_receive room wider than 3%: the order's minIn would sit too far under the expected arrival
  await assert.rejects(SF.ethLeg(planIo({ q: { receive: 495_000_000n, minReceive: 470_000_000n, feeUsd: 0, seconds: 12 } }), { amount6: 500n * E6, taker: U, quoteOnly: false, limits }), /unusual room/);
  // the deposit outside Layerswap's ETH limits
  const small = await SF.readFundingLimits(limitsIo([{ USDC: RAW.USDC, ETH: { ...RAW.ETH, min_amount: 0.5 } }]));
  await assert.rejects(SF.ethLeg(planIo(), { amount6: 500n * E6, taker: U, quoteOnly: false, limits: small }), /Too small for Layerswap's ETH route/);
  const big = await SF.readFundingLimits(limitsIo([{ USDC: RAW.USDC, ETH: { ...RAW.ETH, max_amount: 0.3 } }]));
  await assert.rejects(SF.ethLeg(planIo(), { amount6: 500n * E6, taker: U, quoteOnly: false, limits: big }), /Too large for Layerswap's ETH route/);
});

test("ETH swap check: one USDC transfer of exactly the order's amount to Ekubo's router, Ekubo calls only, one minimum on ETH to the user", () => {
  const e = { usdc: SN_USDC, amount6: 500n * E6, snUser: U, wei: 345_678_900_000_000_000n };
  assert.equal(F.ethSwapProblem(swapCalls(), e), null);
  assert.equal(F.ethSwapProblem(swapCalls().slice(0, 3), e), null, "without the refund clear");
  const m = (f) => { const c = swapCalls(); f(c); return F.ethSwapProblem(c, e); };
  assert.match(m((c) => { c[0].calldata[1] = lo(500n * E6 + 1n); }), /different amount of USDC/);
  assert.match(m((c) => { c[0].calldata[0] = "0x0777"; }), /isn't Ekubo's router/);
  assert.match(m((c) => { c[0].entry_point = "approve"; }), /doesn't start with a USDC transfer/);
  assert.match(m((c) => { c[1].contract_address = "0x0777"; }), /isn't Ekubo's router/);
  assert.match(m((c) => { c[2].calldata[0] = SN_USDC; }), /minimum isn't on ETH/);
  assert.match(m((c) => { c[3].calldata[0] = SN_ETH; }), /refund clears another token/);
  assert.match(m((c) => { c[1].entry_point = "withdraw"; }), /unexpected call/);
  assert.match(m((c) => { c[3] = { ...c[1] }; }), /one Ekubo swap with one minimum/, "two swaps");
  assert.match(F.ethSwapProblem([...swapCalls(), swapCalls()[3]], e), /wrong number of calls/);
});

// ───────────────────────────── Layerswap swap + deposit on the ETH path ─────────────────────────────

const depAct = (calls, o = {}) => ({ type: "transfer", step: "deposit", call_data: JSON.stringify(calls), ...o });
const ethDep = (wei) => [{ contractAddress: SN_ETH, entrypoint: "transfer", calldata: [SN_DEP, String(wei & (2n ** 128n - 1n)), String(wei >> 128n)] }, { contractAddress: WATCHDOG, entrypoint: "watch", calldata: [h(SEQ)] }];
const ethSwap = (o = {}) => ({ id: "swap-eth-1", source_network: { name: "STARKNET_MAINNET" }, source_token: { symbol: "ETH" }, destination_network: { name: "ROBINHOOD_MAINNET" }, destination_token: { symbol: "USDG" },
  destination_address: o.box, refund_address: U, requested_amount: 0.3456789, metadata: { sequence_number: Number(SEQ) }, ...o });

test("ETH path: Layerswap's swap is ETH -> USDG to the box, refunded to the user; its deposit is pinned like the USDC one", () => {
  const wei = 345_678_900_000_000_000n, box = "0x00000000000000000000000000000000000000aa";
  assert.deepEqual(F.checkEthBuySwap(ethSwap({ box }), { box, snUser: U, wei }), { problems: [], unchecked: [] });
  assert.deepEqual(F.checkEthBuySwap(ethSwap({ box, source_token: { symbol: "USDC" } }), { box, snUser: U, wei }).problems, ["tokens"]);
  assert.deepEqual(F.checkEthBuySwap(ethSwap({ box, requested_amount: 0.34567891 }), { box, snUser: U, wei }).problems, ["amount"]);
  assert.deepEqual(F.checkEthBuySwap(ethSwap({ box, refund_address: "0x999" }), { box, snUser: U, wei }).problems, ["refund address"]);
  const calls = F.ethDepositCalls(depAct(ethDep(wei)), { wei, sequence: SEQ });
  assert.deepEqual(calls[0], { contract_address: h(SN_ETH), entry_point: "transfer", calldata: [h(SN_DEP), h(wei), "0x0"] });
  assert.throws(() => F.ethDepositCalls(depAct(ethDep(wei + 1n)), { wei, sequence: SEQ }), /amount/);
  assert.throws(() => F.ethDepositCalls(depAct(ethDep(wei).map((c, i) => (i === 0 ? { ...c, contractAddress: SN_USDC } : c))), { wei, sequence: SEQ }), /isn't an ETH transfer/);
});

// ───────────────────────────── the browser's check, end to end on a mocked network ─────────────────────────────

const CFG = { route: "0x00000000000000000000000000000000000000fa", buyImpl: "0x00000000000000000000000000000000000000b1", sellImpl: "0x00000000000000000000000000000000000000b2", homeImpl: "0x00000000000000000000000000000000000000b3",
  keeperFee: { buy: 250_000n, sell: 100_000n }, stocks: { NVDA: { token: NVDA, router: "0x00000000000000000000000000000000000000c1", sToken: "0x0abc", name: "NVIDIA", symbol: "NVDA", decimals: 18 } } };
const NOW_S = 1_800_000_000n;
function mockNet(m) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const json = (d) => new Response(JSON.stringify(d), { status: 200, headers: { "content-type": "application/json" } });
    if (u.includes("/api/revoke/rpc")) return json({ result: `0x${"0".repeat(64)}` }); // feeBps() = 0
    if (u.includes("kyberswap")) return json({ data: { routeSummary: { amountOut: String(m.kyberOut) } } });
    if (u.includes("/deposit_actions")) return json({ data: [m.action] });
    if (u.includes("/swaps/")) return json({ data: m.swap });
    if (u.includes("/quote?")) { m.quotes = [...(m.quotes ?? []), new URL(u).searchParams]; return json({ data: { quote: m.quote } }); }
    throw new Error(`unexpected ${u} ${init?.method ?? ""}`);
  };
  return () => { globalThis.fetch = real; };
}
function answerFor(p) {
  const f = B.buyFloors({ lsReceive: p.receive, lsMinReceive: p.minReceive, kyberIn: B.buyAmountIn(p.receive, { keeperFee: 250_000n, feeBps: 0, minIn: 0n }), kyberOut: p.kyberOut, slippageBps: 50, keeperFee: 250_000n, feeBps: 0 });
  const o = { snUser: U, stock: NVDA, minIn: f.minIn, minRate: f.minRate, keeperFee: 250_000n, feeBps: 0, deadline: NOW_S + 1800n, salt: SALT, lane: 0 };
  return { o, box: B.buyBoxOf(CFG, o) };
}

test("browser: an ETH-path order passes only with Layerswap's ETH deposit at the end and the checked Ekubo swap in front", async () => {
  const wei = 345_678_900_000_000_000n;
  const { o, box } = answerFor({ receive: 495_000_000n, minReceive: 482_625_000n, kyberOut: 10n ** 18n });
  const m = { kyberOut: 10n ** 18n, quote: { receive_amount: 495, min_receive_amount: 482.625 }, swap: ethSwap({ box }), action: depAct(ethDep(wei)) };
  const answer = (calls, extra = {}) => ({ hash: B.buyHash(o), side: "buy", ticker: "NVDA", order: B.buyToWire(o), box, homeBox: box, lsSwapId: "swap-eth-1", lsSequence: String(SEQ),
    calls, funding: { path: "eth", wei: String(wei), swapCalls: 4 }, ...extra });
  const dep = F.ethDepositCalls(m.action, { wei, sequence: SEQ });
  const restore = mockNet(m);
  try {
    const args = { config: CFG, ticker: "NVDA", amount6: grossOf(500n * E6), snUser: U, salt: SALT, slippageBps: 50, nowS: NOW_S };
    const fee = feeCallOf(500n * E6);
    const v = await V.verifyBuy({ ...args, answer: answer([...fee, ...swapCalls(), ...dep]) });
    // owner 2026-12-15: the Starknet fee is 0, so there is no fee call (fee.length 0); any fee still comes first
    assert.equal(fee.length, B.BUY_EXTRA_FEE_BPS > 0 ? 1 : 0);
    assert.equal(v.calls.length, fee.length + 6);
    assert.deepEqual(v.calls.slice(0, fee.length), fee, "STARKPad's Starknet fee first, when there is one");
    assert.deepEqual(v.calls.slice(fee.length + 4), dep, "Layerswap's own ETH deposit, as read from Layerswap");
    // a fee the page does not show is refused: a missing one when there is a fee, an added one when there is none
    const wrongFee = fee.length ? [] : B.buyFeeCall(SN_USDC, 12_500_000n);
    await assert.rejects(V.verifyBuy({ ...args, answer: answer([...wrongFee, ...swapCalls(), ...dep]) }), /STARKPad fee isn't the one this page shows|aren't the fee and the deposit|Nothing was signed/);
    assert.ok(v.unchecked.some((x) => /refund on this path is ETH/.test(x)));
    // the browser quoted Layerswap on ETH, for exactly the deposit
    assert.equal(m.quotes.at(-1).get("source_token"), "ETH");
    assert.equal(m.quotes.at(-1).get("amount"), "0.34567890");
    // a swap that guarantees less ETH than the deposit, pays someone else, or spends more USDC: nothing is signed
    await assert.rejects(V.verifyBuy({ ...args, answer: answer([...fee, ...swapCalls({ min: wei - 1n }), ...dep]) }), /guaranteed ETH is below the deposit\. Nothing was signed\./);
    await assert.rejects(V.verifyBuy({ ...args, answer: answer([...fee, ...swapCalls({ to: `0x${"9".repeat(60)}` }), ...dep]) }), /another account/);
    await assert.rejects(V.verifyBuy({ ...args, answer: answer([...fee, ...swapCalls({ amount6: 501n * E6 }), ...dep]) }), /different amount of USDC/);
    // the tail isn't Layerswap's deposit (another amount / an extra call after it)
    await assert.rejects(V.verifyBuy({ ...args, answer: answer([...fee, ...swapCalls(), ...F.ethDepositCalls(depAct(ethDep(wei)), { wei, sequence: SEQ }).map((c, i) => (i === 0 ? { ...c, calldata: [c.calldata[0], h(wei - 1n), "0x0"] } : c))]) }), /don't end with Layerswap's deposit/);
    await assert.rejects(V.verifyBuy({ ...args, answer: answer([...fee, ...swapCalls(), ...dep], { funding: { path: "eth", wei: String(wei), swapCalls: 3 } }) }), /isn't the one it described/);
    // Layerswap's room on the browser's own quote too wide
    m.quote = { receive_amount: 495, min_receive_amount: 470 };
    await assert.rejects(V.verifyBuy({ ...args, answer: answer([...fee, ...swapCalls(), ...dep]) }), /unusual room/);
  } finally { restore(); }
});

test("byte-identical: the USDC path signs exactly Layerswap's USDC deposit, as before (with or without a funding field)", async () => {
  const { o, box } = answerFor({ receive: 49_900_000n, minReceive: 49_650_000n, kyberOut: 10n ** 17n });
  const usdcDep = [{ contractAddress: SN_USDC, entrypoint: "transfer", calldata: [SN_DEP, "50000000", "0"] }, { contractAddress: WATCHDOG, entrypoint: "watch", calldata: ["0x1ce6717"] }];
  const swap = { id: "swap-usdc-1", source_network: { name: "STARKNET_MAINNET" }, source_token: { symbol: "USDC" }, destination_network: { name: "ROBINHOOD_MAINNET" }, destination_token: { symbol: "USDG" },
    destination_address: box, refund_address: U, requested_amount: 50, metadata: { sequence_number: Number(SEQ) } };
  const m = { kyberOut: 10n ** 17n, quote: { receive_amount: 49.9, min_receive_amount: 49.65 }, swap, action: depAct(usdcDep) };
  // pinned literal (Layerswap's measured deposit, tx 0x0351c5f5...2baa): nothing on this path changed
  const PIN = '[{"contract_address":"0x33068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb","entry_point":"transfer","calldata":["0x19252b1deef483477c4d30cfcc3e5ed9c82fafea44669c182a45a01b4fdb97a","0x2faf080","0x0"]},{"contract_address":"0x22993789c33e54e0d296fc266a9c9a2e9dcabe2e48941f5fa1bd5692ac4a8c4","entry_point":"watch","calldata":["0x1ce6717"]}]';
  assert.equal(JSON.stringify(B.buyDepositCalls(m.action, { usdc: SN_USDC, amount6: 50n * E6, sequence: SEQ })), PIN);
  const restore = mockNet(m);
  try {
    const args = { config: CFG, ticker: "NVDA", amount6: grossOf(50n * E6), snUser: U, salt: SALT, slippageBps: 50, nowS: NOW_S };
    const fee = feeCallOf(50n * E6);
    const base = { hash: B.buyHash(o), side: "buy", ticker: "NVDA", order: B.buyToWire(o), box, homeBox: box, lsSwapId: "swap-usdc-1", lsSequence: String(SEQ), calls: [...fee, ...JSON.parse(PIN)] };
    for (const extra of [{}, { funding: { path: "usdc", maxUsd6: "19000000" } }]) {
      const v = await V.verifyBuy({ ...args, answer: { ...base, ...extra } });
      assert.equal(JSON.stringify(v.calls.slice(fee.length)), PIN);
      if (fee.length) assert.deepEqual(v.calls[0], { contract_address: B.buyFeeCall(SN_USDC, 1n)[0].contract_address, entry_point: "transfer", calldata: [B.buyFeeCall(SN_USDC, 1n)[0].calldata[0], "0x" + B.buySplit(args.amount6).fee6.toString(16), "0x0"] });
      else assert.equal(v.calls.length, 2, "no Starknet fee: only Layerswap's deposit and its watch are signed");
      assert.equal(m.quotes.at(-1).get("source_token"), "USDC");
    }
    // a swap smuggled in front of a USDC-path deposit is refused (only an ETH-path answer may carry swap calls)
    await assert.rejects(V.verifyBuy({ ...args, answer: { ...base, calls: [...fee, ...swapCalls({ amount6: 50n * E6 }), ...JSON.parse(PIN)] } }), /aren't the fee and the deposit/);
  } finally { restore(); }
  // the server's USDC swap request and deposit call are the same text as before the ETH path existed
  const sv = src("lib/server/starknet/stockRouteB.ts");
  assert.match(sv, /source_network: LS_NETWORK\.starknet, source_token: "USDC", destination_network: LS_NETWORK\.robinhood, destination_token: "USDG", amount: dec6\(net6\),\n\s+source_address: sn, destination_address: box, refund_address: onChain, reference_id: hash, refuel: false,/);
  // the refund goes to the buyer on a standard buy; only an instant order (USDC path only) names its vault
  assert.match(sv, /const onChain = inst \? snUser32\(inst\.vault\) : sn,/);
  assert.match(sv, /if \(b\.instant === true && \(!instantServerOn\(\) \|\| pick\.path !== "usdc"\)\) throw bad\(/);
  assert.match(sv, /: buyDepositCalls\(dep, \{ usdc: SN_USDC, amount6: net6, sequence: seq \}\)\)\];/);
  assert.match(sv, /return \[\.\.\.fee, \.\.\.buyDepositCalls\(dep, \{ usdc: SN_USDC, amount6: BigInt\(o\.ls\.amount6\), sequence: BigInt\(o\.ls\.seq\) \}\)\];/);
});

// ───────────────────────────── refunds and the page ─────────────────────────────

test("refund in ETH: a Layerswap refund on the ETH path is said to be ETH (step note + order note); the USDC path says nothing new", () => {
  const eth = { ls: { id: "x", amount6: "500000000", src: "ETH", wei: "345678900000000000" } };
  assert.deepEqual(S.ethRefundNote(eth), { note: F.ETH_REFUND_NOTE });
  assert.equal(eth.note, F.ETH_REFUND_NOTE);
  assert.match(F.ETH_REFUND_NOTE, /refund is ETH .* not USDC/);
  const usdc = { ls: { id: "x", amount6: "500000000" } };
  assert.deepEqual(S.ethRefundNote(usdc), {});
  assert.equal(usdc.note, undefined);
  const sv = src("lib/server/starknet/stockRouteB.ts");
  assert.match(sv, /move\(io, o, "ls_refunded", \{ tx: rtx, chain: "starknet", receipt: rtx, \.\.\.ethRefundNote\(o\) \}\);/);
  assert.match(sv, /move\(io, o, "ls_failed", \{ chain: "layerswap", \.\.\.ethRefundNote\(o\) \}\);/);
  // the page shows the ETH refund risk with an ETH-path quote, and the live maximum before anything is typed
  const tb = src("components/starknet/stocks/TradeBox.tsx");
  assert.match(tb, /quote\.q\.funding\?\.path === "eth" && <p className="text-\[11px\] text-warn" data-testid="sn-stocks-b-eth-refund">\{ETH_REFUND_NOTE\}<\/p>/);
  assert.match(tb, /data-testid="sn-stocks-b-max"/);
  assert.match(src("components/starknet/stocks/StocksB.tsx"), /buyMax=\{health\.data\?\.buyMax\}/);
  assert.match(src("app/api/starknet/stock-route-b/route.ts"), /\.\.\.\(await stockRouteBBuyMax\(\)\)/);
});

test("box refund is unchanged on both paths: the box only ever holds USDG (contracts untouched)", () => {
  const box = src("../contracts/src/stockroute/RhBuyBox.sol");
  assert.match(box, /if \(token != USDG && token != o\.stock\) revert BadToken\(\);/, "a wrong token can't be swept: the ETH path must deliver USDG");
  assert.match(box, /id = _bridge\(USDG, usdgRouter, o\.snUser, bal - kf, msg\.value\);/, "refundBuy: S-USDG home, whatever paid for it");
});
