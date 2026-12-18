// The Starknet bundle desk's signing guard (pass 2, 2026-12-11): every call list a bundle wallet signs passes the sign
// policy in its explicit bundle context, the desk's own spend / token / minimum checks, one run per wallet, and a sweep
// only to the connected wallet. Built with the app's real call builders (lib/starknet/curvePad.ts, ekubo.ts); a
// tampered server answer must be refused, an honest one must pass. Also pinned: the sign policy's default (non-bundle)
// behaviour is unchanged, and the door-call counts the plan quotes. Throwaway addresses; no network.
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

const P = await import("../lib/starknet/signPolicy.ts");
const G = await import("../lib/starknet/bundleGuard.ts");
const R = await import("../lib/starknet/bundleReads.ts");
const BB = await import("../lib/starknet/bundleBook.ts");
const CP = await import("../lib/starknet/curvePad.ts");
const EK = await import("../lib/starknet/ekubo.ts");
const C = await import("../lib/starknet/constants.ts");
const V2M = await import("../lib/starknet/v2.ts");
const AV = await import("../lib/starknet/avnu.ts");

const STRK = C.STRK.address;
const PAD = CP.CURVE.pad;
const SELF = "0x035f0be25541a471ff10cbbfbc1a2e1ee7b52ba9e81cd01b60a54ec5c73aab6c";
const OWNER = "0x0511aa00000000000000000000000000000000000000000000000000000000aa";
const TOKEN = "0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd";
const USDC = "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb";
const EVIL = "0x0666";
const FEE = V2M.V2.platformRecipient;
const REF = "0x0777";
const E18 = 10n ** 18n;
const h = (n) => "0x" + BigInt(n).toString(16);
const u = (n) => [h(BigInt(n) & ((1n << 128n) - 1n)), h(BigInt(n) >> 128n)];
const call = (contract_address, entry_point, calldata) => ({ contract_address, entry_point, calldata });
const contracts = { [EK.EKUBO?.router ?? C.EKUBO.router]: "ekuboRouter", [AV.AVNU_EXCHANGE]: "avnu", [PAD]: "curvePad",
  // never allowed for a bundle wallet even when the caller passes them: bundlePolicy keeps swap venues and pads only
  [V2M.V2.vault]: "vault" };
const feeTransfer = (amt, to = FEE) => call(STRK, "transfer", [to, ...u(amt)]);
const deskFees = (referrer) => (f) => {
  // the adapter's own builder (feeCalls): 80% platform, 20% a referrer when there is one
  const ref = referrer ? f / 5n : 0n;
  return [...(f - ref > 0n ? [feeTransfer(f - ref)] : []), ...(ref > 0n ? [feeTransfer(ref, referrer)] : [])];
};
const FEE_BPS = 300; // the desk's bundle fee (lib/arcWalletBundle.ts BUNDLE_FEE_BPS_PER_TRANCHE)

// an honest curve buy: 100 STRK size, 3% desk fee, 97 STRK into the pad, 1,000,000 tokens quoted, 3% slippage
const SIZE = 100n * E18, BUYFEE = (SIZE * 300n) / 10_000n, IN = SIZE - BUYFEE, OUT = 1_000_000_000_000n;
const minOf = (out, slip = 300) => (out * BigInt(10_000 - slip)) / 10_000n;
const curveBuy = (o = {}) => [CP.approveCall(o.quote ?? STRK, o.spender ?? PAD, o.approve ?? IN), CP.buyExactInCall(o.pad ?? PAD, TOKEN, o.quoteIn ?? IN, o.min ?? minOf(OUT), o.to ?? SELF)];
const buyLeg = (calls, o = {}) => G.checkTradeLeg({ side: "buy", self: SELF, token: TOKEN, strk: STRK, curveQuote: CP.CURVE.quote, calls, sellRaw: IN, expected: o.expected ?? OUT, slipBps: 300, buyFee: BUYFEE, feeBps: FEE_BPS, feeCalls: deskFees(o.referrer ?? null), contracts, feeRecipients: [FEE, ...(o.referrer ? [o.referrer] : [])], feeCapBps: o.cap ?? FEE_BPS });
const js = (x) => JSON.stringify(x, (_, v) => (typeof v === "bigint" ? String(v) : v));
const refused = (r, re, label) => { assert.equal(r.ok, false, `${label}: must be refused`); assert.match(r.why, re, label); assert.match(r.why, /Nothing was sent/, `${label}: says nothing was sent`); };

// ── 1(a) the sign policy's bundle context: additive, default unchanged ──────────────────────────────────────────────
test("sign policy: the default 2% rule is byte-for-byte the same; feeCapBps is opt-in and sums every fee transfer", () => {
  const base = { self: SELF, feeRecipients: [FEE], contracts: { [PAD]: "curvePad" } };
  const calls = (fee) => [CP.approveCall(STRK, PAD, IN), CP.buyExactInCall(PAD, TOKEN, IN, 1n, SELF), feeTransfer(fee)];
  // default (every non-bundle caller): at most 2% of the spend per transfer, exactly as before
  assert.equal(P.reviewCalls(calls((IN * 2n) / 100n), base).auto, true);
  const r3 = P.reviewCalls(calls(BUYFEE), base);
  assert.equal(r3.auto, false, "the desk's 3% is NOT allowed to non-bundle callers");
  assert.equal(r3.reviews.at(-1).why, "STARKPad fee above 2% of this transaction", "the default wording is unchanged");
  // bundle context: 3% of the gross (spend + the fees) passes; one wei over refuses
  assert.equal(P.reviewCalls(calls(BUYFEE), { ...base, feeCapBps: 300 }).auto, true);
  assert.equal(P.reviewCalls(calls(BUYFEE + (BUYFEE * 4n) / 100n), { ...base, feeCapBps: 300 }).auto, false);
  // stricter than the default where it matters: two 2% transfers pass the per-transfer default, but sum to 4% > 3%
  const two = [...calls((IN * 2n) / 100n), feeTransfer((IN * 2n) / 100n)];
  assert.equal(P.reviewCalls(two, base).auto, true, "the default rule (unchanged) checks each transfer alone");
  assert.equal(P.reviewCalls(two, { ...base, feeCapBps: 300 }).auto, false, "the bundle rule sums them");
  // malformed caps refuse every fee transfer
  for (const bad of [-1, 10_001, 2.5, Number.NaN]) assert.equal(P.reviewCalls(calls(1n), { ...base, feeCapBps: bad }).auto, false, String(bad));
  // the edit is additive: the policy's other wording and the stocks / Layerswap lanes are untouched
  const src = read("lib/starknet/signPolicy.ts");
  assert.match(src, /return s > 0n && amt \* 100n <= s \* MAX_FEE_PCT \? r\(true, "", amounts\) : r\(false, "STARKPad fee above 2% of this transaction", amounts\);/);
  assert.match(src, /const fastLabel = stockFastExpected\(p\.self, calls\);/);
});

// ── 1(a) honest legs pass ─────────────────────────────────────────────────────────────────────────────────────────
test("guard: an honest curve buy passes (fee to STARKPad, with and without a referrer), its minimum is the calldata's", () => {
  const ok = buyLeg(curveBuy());
  assert.equal(ok.ok, true, js(ok));
  assert.equal(ok.minOut, minOf(OUT));
  assert.equal(ok.fee, BUYFEE);
  assert.equal(buyLeg(curveBuy(), { referrer: REF }).ok, true, "80/20 split with the referrer: the sum is still the fee");
  assert.equal(CP.CURVE.quote.toLowerCase().replace(/^0x0*/, ""), STRK.toLowerCase().replace(/^0x0*/, ""), "the curve pays in STRK");
});

test("guard: an honest curve sell passes; its fee is 3% of the minimum the calldata guarantees", () => {
  const amt = 500_000_000_000n, net = 50n * E18, min = minOf(net);
  const calls = [CP.approveCall(TOKEN, PAD, amt), CP.sellCall(PAD, TOKEN, amt, min)];
  const r = G.checkTradeLeg({ side: "sell", self: SELF, token: TOKEN, strk: STRK, curveQuote: CP.CURVE.quote, calls, sellRaw: amt, expected: net, slipBps: 300, buyFee: 0n, feeBps: FEE_BPS, feeCalls: deskFees(null), contracts, feeRecipients: [FEE], feeCapBps: FEE_BPS });
  assert.equal(r.ok, true, js(r));
  assert.equal(r.fee, (min * 300n) / 10_000n);
  // selling more than the wallet was asked to: refused
  refused(G.checkTradeLeg({ side: "sell", self: SELF, token: TOKEN, strk: STRK, curveQuote: CP.CURVE.quote, calls, sellRaw: amt - 1n, expected: net, slipBps: 300, buyFee: 0n, feeBps: FEE_BPS, feeCalls: deskFees(null), contracts, feeRecipients: [FEE], feeCapBps: FEE_BPS }), /spends more/, "oversell");
});

test("guard: an honest Ekubo swap buy with STARKPad's 1% app fee passes under bundle fee + app fee, not under the bundle fee alone", () => {
  const key = { token0: STRK, token1: TOKEN, fee: 0n, tickSpacing: 1, extension: "0x0" };
  const app = IN / 100n, ek = IN - app, out = 3_000_000n;
  const calls = [feeTransfer(app), ...EK.swapCalls({ key, tokenIn: STRK, tokenOut: TOKEN, amountIn: ek, minOut: minOf(out), recipient: SELF })];
  assert.equal(buyLeg(calls, { expected: out, cap: FEE_BPS + C.SN_SWAP_FEE_BPS }).ok, true);
  refused(buyLeg(calls, { expected: out, cap: FEE_BPS }), /fees above the bundle fee/, "no room for the app fee on a curve-only cap");
  // a server that doubles its app fee: refused even with the swap allowance
  const greedy = [feeTransfer(app * 3n), ...EK.swapCalls({ key, tokenIn: STRK, tokenOut: TOKEN, amountIn: IN - app * 3n, minOut: minOf(out), recipient: SELF })];
  refused(buyLeg(greedy, { expected: out, cap: FEE_BPS + C.SN_SWAP_FEE_BPS }), /fees above the bundle fee/, "fee above the stated one");
});

// ── 1(b) a malicious or compromised API response ────────────────────────────────────────────────────────────────────
test("guard: tampered plans are refused per wallet, each with a plain reason (wrong recipient, token, amount, extra calls, spender, fee, minimum)", () => {
  refused(buyLeg(curveBuy({ to: EVIL })), /no minimum|isn't yours/, "wrong recipient (its minimum is not paid to this wallet)");
  refused(buyLeg([CP.approveCall(USDC, PAD, IN), CP.buyExactInCall(PAD, TOKEN, IN, minOf(OUT), SELF)]), /token other than STRK/, "wrong token");
  refused(buyLeg(curveBuy({ approve: IN * 10n, quoteIn: IN * 10n })), /spends more/, "inflated amount");
  refused(buyLeg([...curveBuy(), call(STRK, "transfer", [EVIL, ...u(1n)])]), /spends more/, "extra call on top of the spend");
  refused(buyLeg([...curveBuy({ approve: IN - 1n, quoteIn: IN - 1n }), call(STRK, "transfer", [EVIL, ...u(1n)])]), /isn't yours/, "extra call hidden inside the spend (the sign policy)");
  refused(buyLeg([CP.approveCall(STRK, EVIL, IN), CP.buyExactInCall(PAD, TOKEN, IN, minOf(OUT), SELF)]), /doesn't know|Approval/, "approve to an unknown spender");
  refused(buyLeg([...curveBuy(), feeTransfer(IN / 50n)]), /spends more/, "a server-added fee on top of the spend");
  refused(buyLeg([feeTransfer(IN / 50n), ...curveBuy({ approve: IN - IN / 50n, quoteIn: IN - IN / 50n })]), /fees above the bundle fee/, "a server-added fee inside the spend of a curve trade (the sign policy's bundle cap)");
  refused(buyLeg(curveBuy({ min: minOf(OUT, 1500) })), /below your slippage/, "minimum below the user's slippage");
  refused(buyLeg(curveBuy({ min: 0n })), /no minimum/, "no minimum");
  refused(buyLeg(curveBuy(), { expected: OUT * 2n }), /below your slippage/, "a minimum that is honest to the server's quote but not to the chain's");
  refused(buyLeg([...curveBuy(), call(TOKEN, "transfer_from", [EVIL, SELF, ...u(1n)])]), /calls transfer_from on a token/, "transfer_from");
  refused(buyLeg([...curveBuy(), call(V2M.V2.vault, "withdraw", ["0x1"])]), /doesn't know/, "a known STARKPad contract outside the bundle's map");
  refused(buyLeg([...curveBuy(), call(TOKEN, "approve", [PAD, ...u(1n)])]), /sends away the token this trade receives/, "approve of the received token");
  refused(buyLeg([]), /no calls/, "empty plan");
  refused(buyLeg(curveBuy({ pad: EVIL, spender: EVIL })), /doesn't know|isn't yours|minimum/, "a pad that isn't STARKPad's");
});

test("guard: AVNU sells pass only paying this wallet, with the integrator fee to STARKPad", () => {
  const amt = 10n ** 9n, min = 5n * E18;
  const avnu = (benef, feeTo = FEE, bps = 100n) => call(AV.AVNU_EXCHANGE, "multi_route_swap", [TOKEN, ...u(amt), STRK, ...u(min * 2n), ...u(min), benef, h(bps), feeTo, "0x0"]);
  const leg = (calls) => G.checkTradeLeg({ side: "sell", self: SELF, token: TOKEN, strk: STRK, curveQuote: STRK, calls, sellRaw: amt, expected: (min * 10_000n) / 9_700n, slipBps: 300, buyFee: 0n, feeBps: FEE_BPS, feeCalls: deskFees(null), contracts, feeRecipients: [FEE], feeCapBps: FEE_BPS + 100 });
  assert.equal(leg([CP.approveCall(TOKEN, AV.AVNU_EXCHANGE, amt), avnu(SELF)]).ok, true);
  refused(leg([CP.approveCall(TOKEN, AV.AVNU_EXCHANGE, amt), avnu(EVIL)]), /minimum|isn't yours/, "beneficiary elsewhere");
  refused(leg([CP.approveCall(TOKEN, AV.AVNU_EXCHANGE, amt), avnu(SELF, EVIL)]), /wallet that isn't STARKPad's/, "integrator fee elsewhere");
});

// ── sweep / collect destination, desk-wallet funding ──────────────────────────────────────────────────────────────
test("sweep: only to the connected wallet; only transfers; desk-wallet funding only to own wallets + the 0.5% fee", () => {
  assert.equal(G.sweepDestinationOk(OWNER, OWNER), true);
  assert.equal(G.sweepDestinationOk("0x" + BigInt(OWNER).toString(16), OWNER), true, "the same felt, any padding");
  assert.equal(G.sweepDestinationOk(EVIL, OWNER), false);
  assert.equal(G.sweepDestinationOk(OWNER, null), false, "nothing connected");
  assert.equal(G.sweepDestinationOk("0x0", "0x0"), false);
  const t = (to, amt = 5n * E18, tok = STRK) => call(tok, "transfer", [to, ...u(amt)]);
  assert.equal(G.checkOwnTransfers({ self: SELF, calls: [t(OWNER), t(OWNER, 9n, TOKEN)], own: [OWNER] }).ok, true);
  assert.equal(G.checkOwnTransfers({ self: SELF, calls: [t(OWNER), t(EVIL)], own: [OWNER] }).ok, false, "a second payee");
  assert.equal(G.checkOwnTransfers({ self: SELF, calls: [CP.approveCall(STRK, OWNER, 1n)], own: [OWNER] }).ok, false, "approvals are not transfers");
  const W1 = "0x0aa1", W2 = "0x0aa2", legs = 10n * E18, fee = (legs * 2n * 50n) / 10_000n;
  const fund = (f, to2 = W2) => [t(W1, legs), t(to2, legs), feeTransfer(f)];
  assert.equal(G.checkOwnTransfers({ self: SELF, calls: fund(fee), own: [W1, W2], feeRecipients: [FEE], feeCapBps: 50 }).ok, true);
  assert.equal(G.checkOwnTransfers({ self: SELF, calls: fund(fee * 2n), own: [W1, W2], feeRecipients: [FEE], feeCapBps: 50 }).ok, false, "fee above 0.5%");
  assert.equal(G.checkOwnTransfers({ self: SELF, calls: fund(fee, EVIL), own: [W1, W2], feeRecipients: [FEE], feeCapBps: 50 }).ok, false, "a wallet that isn't the user's");
});

// ── no double send, expiry, outliers ────────────────────────────────────────────────────────────────────────────────
test("one run per wallet: a second claim (double click, a row during a bulk run, a duplicate leg) is refused until release", () => {
  const busy = new Set();
  const a = G.claimWallets(busy, [SELF, OWNER, SELF]);
  assert.equal(a.claimed.length, 2);
  assert.deepEqual(a.refused, [SELF], "the duplicate in the same run");
  const b = G.claimWallets(busy, ["0x" + BigInt(SELF).toString(16)]);
  assert.deepEqual(b.claimed, [], "same wallet, other spelling: still busy");
  G.releaseWallets(busy, a.claimed);
  assert.equal(G.claimWallets(busy, [SELF]).claimed.length, 1, "free again after the run");
});

test("the review expires a minute after the quotes were taken; a single lowballed quote is an outlier", () => {
  assert.equal(G.planStale(1_000, 61_000), false);
  assert.equal(G.planStale(1_000, 61_001), true);
  assert.equal(G.planStale(Number.NaN, 0), true, "unknown age is stale");
  const legs = [100, 100, 100, 100].map((x) => ({ amountIn: 10n * E18, out: BigInt(x) * 10n ** 6n }));
  legs.push({ amountIn: 10n * E18, out: 50n * 10n ** 6n });
  assert.deepEqual(G.rateOutliers(legs), [4]);
  assert.deepEqual(G.rateOutliers([{ amountIn: 1n, out: 0n }]), [0], "no quote");
  assert.equal(G.floorOf(10_000n, 300), 9_650n, "slippage + 0.5% tolerance");
  assert.equal(G.floorOf(1n, 300), 1n, "never 0 for a quote above 0");
});

test("nonce cache: the next nonce is the used one + 1, set only after inclusion", () => {
  const m = new Map();
  G.nextNonce(m, SELF, 7n);
  assert.equal(m.get("0x" + BigInt(SELF).toString(16)), 8n);
  const A = read("lib/client/bundle/starknetAdapter.ts");
  assert.equal((A.match(/if \(l\.ok \|\| l\.included\) nextNonce\(nonces, /g) ?? []).length, 4, "trade, sweep, claim and collect-claimed (2026-12-12 fees & rewards), after the receipt");
  assert.match(A, /return \{ ok: false, included: rc\.state === "reverted",/, "a timeout is not an inclusion");
});

// ── the pad's own quote through the aggregate ─────────────────────────────────────────────────────────────────────
test("chain quotes: aggregate calldata and decoding for quote_buy_exact_in / quote_sell", () => {
  const cd = R.aggregateViewsCalldata([{ to: PAD, selector: "0x1", calldata: [TOKEN, 5n, 0n, SELF] }, { to: PAD, selector: "0x2", calldata: [TOKEN, 7n, 0n] }]);
  assert.deepEqual(cd.slice(0, 5), ["0x2", h(PAD), "0x1", "0x4", h(TOKEN)]);
  assert.equal(cd.length, 1 + (3 + 4) + (3 + 3));
  const buy = ["0x5", "0x0", ...Array(10).fill("0x0")], sell = ["0x0", "0x0", "0x9", "0x0", "0x1", "0x0", "0x1", "0x0", "0x7", "0x0"];
  const rows = R.decodeAggregateRows(["0x99", "0x2", h(buy.length), ...buy, h(sell.length), ...sell], 2);
  assert.equal(G.decodeCurveQuote("buy", rows[0]), 5n, "tokens out");
  assert.equal(G.decodeCurveQuote("sell", rows[1]), 7n, "net STRK out");
  assert.throws(() => R.decodeAggregateRows(["0x99", "0x3"], 2));
  assert.throws(() => R.aggregateViewsCalldata(Array(51).fill({ to: PAD, selector: "0x1", calldata: [] })));
});

// ── wiring in the adapter ───────────────────────────────────────────────────────────────────────────────────────────
test("adapter: the guard runs before any nonce, estimate or send; sweep checks its destination first; locks release in finally", () => {
  const A = read("lib/client/bundle/starknetAdapter.ts");
  const t0 = A.indexOf("  async trade(p) {"), t1 = A.indexOf("  async fund(p) {");
  const T = A.slice(t0, t1);
  const guard = T.indexOf("const g = checkTradeLeg({"), nonce = T.indexOf("await nonceFor(x.l.wallet)"), est = T.indexOf("await estimateMany(items)"), send = T.indexOf("await r.acct.execute(");
  assert.ok(guard > 0 && guard < nonce && nonce < est && est < send, "guard -> nonce -> estimate -> send");
  assert.match(T, /if \(!g\.ok\) throw new Error\(g\.why\);/);
  assert.match(T, /const lock = claimWallets\(running, p\.legs\.map\(\(l\) => l\.wallet\.address\)\);/);
  assert.match(T, /\} finally \{\n\s+releaseWallets\(running, lock\.claimed\);/);
  // the floor comes from the pad's own chain quote on curve tokens, never only the server's number
  assert.match(T, /const got = await curveQuotes\(/);
  assert.match(T, /for \(const j of rateOutliers\(/);
  const S = A.slice(A.indexOf("  async sweep(p) {"));
  assert.ok(S.indexOf("sweepDestinationOk(to, currentStarknetConnection()?.address)") < S.indexOf("balancesMany("), "destination before any read");
  assert.ok(S.indexOf("checkOwnTransfers({ self: x.w.address, calls, own: [to] })") < S.indexOf("await x.acct.execute("), "guard before send");
  // the desk-wallet fund source signs only after the same guard
  const F = A.slice(A.indexOf("export async function fundAsset"), A.indexOf("/** The referrer to pay"));
  assert.ok(F.indexOf("checkOwnTransfers({ self: p.source.wallet.address") < F.indexOf("await acct.execute(sc"));
  // the bundle wallets' contract map comes from the app's constants, never a server answer
  const M = A.slice(A.indexOf("function bundleContracts()"), A.indexOf("/** STARKPad's fee wallets"));
  assert.doesNotMatch(M, /fetch\(|plan\./);
});

// ── key handling: verified claims ──────────────────────────────────────────────────────────────────────────────────
test("keys: never logged, never in a request body, never in the book; the book stores addresses, hashes and amounts only", () => {
  const A = read("lib/client/bundle/starknetAdapter.ts"), D = read("components/bundle/StarknetDesk.tsx");
  for (const [n, s] of [["adapter", A], ["desk", D]]) assert.doesNotMatch(s, /console\.(log|info|debug|warn|error)\(/, `${n}: no console output`);
  // the plan batch carries the taker ADDRESS only; secrets go to starknet.js's local signer and nowhere else
  assert.doesNotMatch(A, /JSON\.stringify\([^)]*secret/);
  assert.equal((A.match(/\.secret\b/g) ?? []).length, (A.match(/signer: w\.secret|getStarkKey\(w\.secret\)|filter\(\(w\) => !!w\.secret\)|\}\)\(w\.secret\)| : w\.secret;/g) ?? []).length, "every .secret use is the local signer (or its hash-recording subclass: the HASH it signs is read, never the key), its public key, or a has-key filter");
  const text = BB.serializeBook({ book: BB.applyLanded(new Map(), SELF, "buy", 5n, 6n), pending: [{ address: SELF, hash: "0xabc", side: "buy", at: Date.now(), spent: 5n, fee: 1n, tokens: 6n }] });
  assert.deepEqual(Object.keys(JSON.parse(text)).sort(), ["pending", "rows", "v"]);
  assert.deepEqual(Object.keys(JSON.parse(text).pending[0]).sort(), ["a", "d", "f", "h", "o", "s", "t"]);
  assert.doesNotMatch(text, /secret|key/i);
});

// ── speed: door calls before / after, from the code paths ───────────────────────────────────────────────────────────
test("door calls per action (N = 100): pass 1 -> pass 2, from the code paths", () => {
  // pass 1 (fresh tab, deployed wallets): aggregate + per wallet class hash, nonce, estimate, send (+ refresh)
  assert.deepEqual(G.doorCalls("buy", 100, { pass: 1 }), { calls: 404, sequential: 152 });
  assert.deepEqual(G.doorCalls("sweep", 100, { pass: 1 }), { calls: 504, sequential: 186 });
  // pass 2: nonce read doubles as the deploy check, bulk estimates (25 per call), curve chain quotes (50 per call)
  assert.deepEqual(G.doorCalls("buy", 100, { curve: true }), { calls: 213, sequential: 90 });
  assert.deepEqual(G.doorCalls("buy", 100, { curve: true, cachedNonces: true }), { calls: 113, sequential: 56 });
  assert.deepEqual(G.doorCalls("sell", 100, { cachedNonces: true }), { calls: 108, sequential: 54 });
  assert.deepEqual(G.doorCalls("sweep", 100), { calls: 208, sequential: 88 });
  // the planning part alone (what stands between the click and the review), cached nonces: 1 + 1 + 0 + 2 round trips
  const A = read("lib/client/bundle/starknetAdapter.ts");
  assert.match(A, /const EST_CHUNK = 25;/);
  assert.match(A, /if \(!fresh && c !== undefined && deployed\.has\(w\.address\)\) return \{ nonce: c, deployFee: 0n \};/);
});
