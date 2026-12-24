// INK's bridge, the second look (2026-12-23): one test for everything that was found, named after what a person would have
// seen. No network: answers are the recorded ones (scripts/fixtures/ink-bridge/) or made here.
// Run: node --experimental-strip-types --test scripts/inkpad-second-bridge.test.mjs   (INK_WEB=<web folder> tries it on that code)
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const { WEB, fast, happens, mount, notes, tab, wallet } = await import("./inkpad-second-bridge-world.mjs");
const lib = (p) => import(pathToFileURL(path.join(WEB, p)).href), B = (n) => lib(`lib/inkpad/bridge/${n}.ts`);
const { decodeAbiParameters, decodeFunctionData, encodeAbiParameters, encodeFunctionData, encodeFunctionResult, multicall3Abi, padHex, parseAbi, parseAbiParameters } = createRequire(path.join(WEB, "package.json"))("viem");
const fix = (n) => JSON.parse(readFileSync(path.join(HERE, `fixtures/ink-bridge/${n}.json`), "utf8"));
const C = await B("chains"), T = await B("types"), A = await B("across"), L = await B("lifi"), Y = await B("relay");
const askOf = (x) => ({ ...x.ask, amount: BigInt(x.ask.amount) }), word = (x) => padHex(x, { size: 32 }), of = (id, s) => C.chainOf(id).coins.find((c) => c.symbol === s).address;
const ZERO = `0x${"0".repeat(40)}`, ME = "0xE1264B8009EA92244bCF861ccBdaB28D81DB9369", FRIEND = "0x47e7c9deDB17403F712cb62de71306Fb654154F1", THIEF = "0x7777777777777777777777777777777777777777";
const REC = { across: fix("across"), lifi: fix("lifi"), relay: fix("relay"), solana: fix("solana") };
const ink = C.chainOf(57073), base = C.chainOf(8453);

// ---- the answers of the bridges ----------------------------------------------------------------------------------------------
const CHANGED = parseAbiParameters([
  "SwapAndDepositData d", "struct Fees { uint256 amount; address recipient; }",
  "struct BaseDepositData { address inputToken; bytes32 outputToken; uint256 outputAmount; address depositor; bytes32 recipient; uint256 destinationChainId; bytes32 exclusiveRelayer; uint32 quoteTimestamp; uint32 fillDeadline; uint32 exclusivityParameter; bytes message; }",
  "struct SwapAndDepositData { Fees submissionFees; BaseDepositData depositData; address swapToken; address exchange; uint8 transferType; uint256 swapTokenAmount; uint256 minExpectedInputTokenAmount; bytes routerCalldata; bool enableProportionalAdjustment; address spokePool; uint256 nonce; }",
]);

test("Across: the whole amount handed to a stranger's wallet on the way, 9,997 USDC promised: that answer is not shown", () => {
  const a = { from: 57073, coin: of(57073, "USDC"), to: 8453, get: of(8453, "USDC"), amount: 10_000_000_000n, owner: ME, recipient: ME }, out = 9_997_000_000n;
  const say = (change) => {
    const d = {
      submissionFees: { amount: 0n, recipient: ZERO }, swapToken: a.coin, exchange: THIEF, transferType: 1, swapTokenAmount: a.amount, minExpectedInputTokenAmount: 1n, routerCalldata: "0x", enableProportionalAdjustment: false, spokePool: ink.across.pool, nonce: 0n,
      depositData: { inputToken: ink.wrapped, outputToken: word(a.get), outputAmount: out, depositor: ME, recipient: word(ME), destinationChainId: 8453n, exclusiveRelayer: word("0x0"), quoteTimestamp: 1_797_980_000, fillDeadline: 1_797_990_000, exclusivityParameter: 0, message: "0x" },
    };
    change(d);
    return A.readAcross(a, 200, { expectedOutputAmount: String(out), expectedFillTime: 2, swapTx: { chainId: 57073, to: C.acrossFront(57073)[0], data: `0x110560ad${encodeAbiParameters(CHANGED, [d]).slice(2)}`, gas: "0" }, fees: { total: { amountUsd: "0.30" } } });
  };
  assert.equal(T.isRoute(say(() => {})), false, "one millionth of a cent of ETH goes into the bridge, the rest anywhere");
  assert.equal(T.isRoute(say((d) => { d.minExpectedInputTokenAmount = 10n ** 18n; })), false, "a promise in another coin says nothing about dollars");
  assert.equal(T.isRoute(say((d) => { d.depositData.inputToken = a.coin; d.minExpectedInputTokenAmount = out / 2n; })), false, "half goes in, the whole should arrive");
  assert.equal(T.isRoute(say((d) => { d.depositData.inputToken = a.coin; d.minExpectedInputTokenAmount = out + 1n; })), true, "what goes into the bridge is promised by the contract itself");
  for (const n of ["base-usdc-ink-eth", "base-eth-ink-usdc", "kbtc-eth"]) assert.equal(T.isRoute(A.readAcross(askOf(REC.across[n]), 200, REC.across[n].body)), true, `the recorded ${n} still passes`);
});

const LIST = parseAbiParameters(["Instructions i", "struct Call { address target; bytes callData; uint256 value; }", "struct Instructions { Call[] calls; address fallbackRecipient; }"]);
const HELPER = parseAbi(["function drainLeftoverTokens(address token, address destination)", "struct Replacement { address token; uint256 offset; }", "function makeCallWithBalance(address target, bytes callData, uint256 value, Replacement[] replacement)", "function withdraw(uint256)"]);
const DEPOSIT = parseAbiParameters("bytes32 depositor, bytes32 recipient, bytes32 inputToken, bytes32 outputToken, uint256 inputAmount, uint256 outputAmount, uint256 destinationChainId, bytes32 exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityParameter, bytes message");

test("Across: the money left behind in a shared contract on the other chain, where the next passer-by takes it: that answer is not shown", () => {
  const real = REC.across["base-usdc-ink-eth"], a = askOf(real), helper = ink.across.handler, out = 6_436_848_396_181_545n;
  const hand = (coin, who = a.recipient) => ({ target: helper, value: 0n, callData: encodeFunctionData({ abi: HELPER, functionName: "drainLeftoverTokens", args: [coin, who] }) });
  const unwrap = (wei, places) => ({ target: helper, value: 0n, callData: encodeFunctionData({ abi: HELPER, functionName: "makeCallWithBalance", args: [ink.wrapped, encodeFunctionData({ abi: HELPER, functionName: "withdraw", args: [wei] }), 0n, places] }) });
  const all = [{ token: ink.wrapped, offset: 4n }];
  const say = (calls, get = a.get) => {
    const message = encodeAbiParameters(LIST, [{ calls, fallbackRecipient: ZERO }]), b = { ...a, get };
    const data = `0xad5425c6${encodeAbiParameters(DEPOSIT, [word(a.owner), word(helper), word(a.coin), word(ink.wrapped), a.amount, out, 57073n, word("0x0"), 1_797_980_000, 1_797_990_000, 0, message]).slice(2)}`;
    return T.isRoute(A.readAcross(b, 200, { expectedOutputAmount: String(out), expectedFillTime: 2, swapTx: { chainId: 8453, to: base.across.pool, data, gas: "0" }, fees: { total: { amountUsd: "0.02" } } }));
  };
  assert.equal(say([hand(ZERO)]), false, "ETH is handed over, but nobody unwrapped any");
  assert.equal(say([unwrap(1n, []), hand(ZERO)]), false, "one wei is unwrapped, the rest stays");
  assert.equal(say([unwrap(0n, [{ token: a.coin, offset: 4n }]), hand(ZERO)]), false, "the amount is filled in with another coin's");
  assert.equal(say([unwrap(0n, [{ token: ink.wrapped, offset: 36n }]), hand(ZERO)]), false, "or in the wrong place");
  assert.equal(say([hand(ZERO), unwrap(0n, all)]), false, "handed over before it was unwrapped");
  assert.equal(say([hand(ink.wrapped)]), false, "the wrapped coin where ETH was asked for");
  assert.equal(say([unwrap(0n, all), hand(ZERO)]), true); assert.equal(say([unwrap(0n, all), hand(ZERO), hand(ink.wrapped)]), true);
  assert.equal(say([hand(ink.wrapped)], ink.wrapped), true, "asked for in its token form, it is handed over as it is");
});

const BLOCK = "struct BridgeData { bytes32 transactionId; string bridge; string integrator; address referrer; address sendingAssetId; address receiver; uint256 minAmount; uint256 destinationChainId; bool hasSourceSwaps; bool hasDestinationCall; }";
const STEP = "struct SwapData { address callTo; address approveTo; address sendingAssetId; address receivingAssetId; uint256 fromAmount; bytes callData; bool requiresDeposit; }";
const OVER = "struct AcrossV4Data { bytes32 receiverAddress; bytes32 refundAddress; bytes32 sendingAssetId; bytes32 receivingAssetId; uint256 outputAmount; uint128 outputAmountMultiplier; bytes32 exclusiveRelayer; uint32 quoteTimestamp; uint32 fillDeadline; uint32 exclusivityParameter; bytes message; }";
const LIFI_ACROSS = parseAbiParameters(["BridgeData b, SwapData[] s, AcrossV4Data x", BLOCK, STEP, OVER]);

test("LI.FI: 99.9% to a stranger, the rest at any rate, and LI.FI's friendly words around it: that answer is not shown", () => {
  const say = (n, change) => {
    const r = structuredClone(REC.lifi[n]), t = r.body.transactionRequest, [b, s, x] = decodeAbiParameters(LIFI_ACROSS, `0x${t.data.slice(10)}`), d = { b: { ...b }, s: s.map((y) => ({ ...y })), x: { ...x } };
    change(d); t.data = `0x1794958f${encodeAbiParameters(LIFI_ACROSS, [d.b, d.s, d.x]).slice(2)}`;
    return L.readLifi(askOf(r), 200, r.body);
  };
  const real = say("base-ink-eth", () => {}); assert.ok(T.isRoute(real)); assert.equal(real.least, 9969008070194030n);
  const keep = 10n ** 13n, share = parseAbiParameters(["Fee[] fees", "struct Fee { address recipient; uint256 amount; }"]);
  const rob = (d) => { d.b.minAmount = keep; d.s[0].callData = `0x0e8ae67f${encodeAbiParameters(share, [[{ recipient: THIEF, amount: 10n ** 16n - keep }]]).slice(2)}`; };
  assert.equal(T.isRoute(say("base-ink-eth", (d) => { rob(d); d.x.outputAmountMultiplier = 10n ** 15n; d.x.refundAddress = word(THIEF); })), false);
  assert.equal(T.isRoute(say("base-ink-eth", rob)), false, "a thousandth goes on, the page would say all of it");
  assert.equal(T.isRoute(say("base-ink-eth", (d) => { rob(d); d.x.outputAmountMultiplier = 10n ** 21n; })), false, "a thousandth goes in and a thousand times as much should come out: nobody fills that");
  assert.equal(T.isRoute(say("base-ink-eth", (d) => { d.x.outputAmountMultiplier = 10n ** 17n; })), false, "a tenth of it arrives");
  for (const [what, change] of Object.entries({
    "another receiver behind the first block": (d) => { d.x.receiverAddress = word(THIEF); }, "a refund to a stranger": (d) => { d.x.refundAddress = word(THIEF); }, "a worthless coin": (d) => { d.x.receivingAssetId = word(THIEF); },
    "another coin into the pool": (d) => { d.x.sendingAssetId = word(THIEF); }, "a message": (d) => { d.x.message = "0x1234"; },
  })) assert.equal(T.isRoute(say("usdc-fast", change)), false, what);
  assert.ok(T.isRoute(say("usdc-fast", () => {})));
});

test("LI.FI: a bridge that is told no more than the number of an order kept elsewhere is neither asked for nor taken", () => {
  for (const n of ["ink-base-eth-friend", "ink-kbtc-eth-kbtc"]) assert.equal(T.isRoute(L.readLifi(askOf(REC.lifi[n]), 200, REC.lifi[n].body)), false, n);
  assert.deepEqual(new URL(L.lifiUrl(askOf(REC.lifi["base-ink-eth"]))).searchParams.getAll("allowBridges"), ["across", "polymer", "polymerStandard"]);
  // Circle's own way for USDC says in the transaction what it keeps at most: the page's "at least" is that figure
  const r = L.readLifi(askOf(REC.lifi["base-ink-usdc-friend"]), 200, REC.lifi["base-ink-usdc-friend"].body);
  assert.ok(T.isRoute(r)); assert.equal(r.least, 24_937_500n - 2_494n - 3_275n);
});

const SOLANA = 792703809, SOL = "1".repeat(32), WALLET = "5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9", OTHER = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
/** The site's own server, asked for a Solana transfer. Relay's answer is the recorded one, or what `change` makes of it. */
async function solana(out, change = (q) => q) {
  const S = await lib("lib/server/relay.ts"), real = globalThis.fetch, asked = [];
  globalThis.fetch = async (url, init) => {
    const say = (x) => new Response(JSON.stringify(x), { headers: { "content-type": "application/json" } });
    if (/\/chains/.test(String(url))) return say({ chains: REC.solana.chains });
    if (/\/quote/.test(String(url))) { asked.push(JSON.parse(init.body)); return say(change(structuredClone(out ? REC.solana.out : REC.solana.in))); }
    if (/getLatestBlockhash/.test(String(init?.body))) return say({ result: { value: { blockhash: "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N", lastValidBlockHeight: 100 } } });
    throw new TypeError("nobody was to be asked that");
  };
  const eth = { chainId: 57073, currency: ZERO }, sol = { chainId: SOLANA, currency: SOL };
  try {
    const q = await S.quoteRelayTransfer({ origin: out ? eth : sol, dest: out ? sol : eth, user: out ? ME : WALLET, recipient: out ? WALLET : ME, amount: out ? "10000000000000000" : "100000000", minDeliver: String(1 + (solana.n = (solana.n ?? 0) + 1)) });
    return { q, asked: asked[0] };
  } catch (e) { return { no: e.message, asked: asked[0] }; } finally { globalThis.fetch = real; }
}
/** The same answer with another order in it, and in the deposit the number of that order. */
const swapped = (change) => (q) => {
  const was = q.protocol.v2.orderId.slice(2); change(q.protocol.v2.orderData);
  const now = Y.orderId(q.protocol.v2.orderData).slice(2); q.protocol.v2.orderId = `0x${now}`;
  return JSON.parse(JSON.stringify(q).split(was).join(now));
};

test("Solana, both ways: the right sum and the right address on the card, but the money pays for a stranger's order: nothing is given to the wallet", async () => {
  for (const out of [false, true]) {
    const way = out ? "Ink to Solana" : "Solana to Ink", good = await solana(out);
    assert.ok(good.q?.steps, `${way}, as it came: ${good.no ?? "accepted"}`);
    const stranger = await solana(out, (q) => JSON.parse(JSON.stringify(q).split(q.protocol.v2.orderId.slice(2)).join("ab".repeat(32))));
    assert.match(stranger.no ?? "accepted", /pays for another order/, way);
    const no = async (change, why) => assert.match((await solana(out, swapped(change))).no ?? "accepted", why, way);
    await no((o) => { o.output.payments[0].recipient = out ? OTHER : THIEF; }, /another recipient/);
    await no((o) => { o.output.payments[0].currency = out ? "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" : of(57073, "USDC"); }, /another coin arrives/);
    await no((o) => { o.output.chainId = "polygon"; }, /goes to another chain/);
    await no((o) => { o.output.payments[0].minimumAmount = "1"; }, /least delivery/);
    await no((o) => { o.inputs[0].payment.amount = "1"; }, /another amount/);
    await no((o) => { o.inputs[0].refunds[0].recipient = out ? THIEF : OTHER; }, /refund would go to somebody else/);
    assert.match((await solana(out, (q) => { delete q.protocol; return q; })).no ?? "accepted", /didn't check out/, `${way}: an answer without its order`);
  }
  // A buy paid on another chain is the same kind of deposit: Relay's own contract gets the money and runs the buy.
  const buy = REC.solana.buy.protocol.v2.orderData, w = { from: 8453, to: 57073, amount: 2015449256586862n, owner: ME, recipient: FRIEND, get: ZERO, coin: ZERO, paid: ["0x0729e2a4716d9f7dd17858d5d504426d228697f7"], calls: true };
  assert.equal(Y.orderId(buy), REC.solana.buy.protocol.v2.orderId);
  assert.equal(Y.misfit(buy, w), null);
  assert.equal(Y.misfit(buy, { ...w, calls: false }), "it goes to another chain", "calls nobody asked for");
  assert.equal(Y.misfit({ ...buy, output: { ...buy.output, payments: [{ ...buy.output.payments[0], recipient: THIEF }] } }, w), "another recipient");
});

test("Solana: Relay is asked to stay within one percent, and the least it promises is told instead of the figure it expects", async () => {
  const { q, asked } = await solana(false);
  assert.equal(asked.slippageTolerance, "100");
  assert.deepEqual([q.out.amount, q.minOut], ["3824352954481546", "3747865895391915"]);
});

test("Relay: an order that pays nothing back, or that stays open for ten years at today's price, is not shown", () => {
  const real = REC.relay["base-ink-eth"], a = askOf(real), say = (change) => Y.readRelay(a, 200, swapped(change)(structuredClone({ ...real.body, protocol: { v2: { ...real.body.protocol.v2, orderId: Y.orderId(real.body.protocol.v2.orderData) } } })));
  assert.equal(T.isRoute(say(() => {})), true, "as it came");
  assert.equal(say((o) => { o.inputs[0].refunds = []; }).note, "nothing would come back");
  assert.equal(say((o) => { o.inputs[0].refunds = o.inputs[0].refunds.filter((r) => r.chainId !== "base"); }).note, "nothing would come back");
  assert.equal(say((o) => { o.output.deadline = Math.round(Date.now() / 1000) + 3650 * 86_400; }).note, "it stays open too long");
  assert.equal(T.isRoute(say((o) => { o.output.deadline = Math.round(Date.now() / 1000) + 7 * 86_400; })), true, "seven days is what Relay takes");
});

// ---- a transfer under way ------------------------------------------------------------------------------------------------------
const FOL = await B("follow"), SENT = await B("sent"), SEND = await B("send"), MANY = await B("many"), ST = await B("store"), SH = await B("show"), ERR = await B("errors");
const h = (c) => `0x${String(c).repeat(64).slice(0, 64)}`, MIN = 60_000, DAY = 1_440 * MIN, T0 = 1_798_000_000_000, BH = h("b"), FILL = h("f"), ETH = 10n ** 18n;
const LOG = parseAbiParameters("bytes32, bytes32, uint256, uint256, uint32, uint32, uint32, bytes32, bytes32, bytes");
/** A transfer by Across as the page writes it down. All were quoted within a few minutes: they share their two times. */
const made = (o = {}) => ({
  id: "a", tab: "t", at: "asking", rev: 0, owner: ME, recipient: ME, from: 8453, coin: ZERO, to: 57073, get: ZERO, amount: String(ETH / 100n), out: String(9995n * 10n ** 12n), least: String(9995n * 10n ** 12n),
  by: "across", via: "Across", seconds: 2, target: C.acrossFront(8453)[0], ref: null, mark: "0x6b2b3f176b2b5b37", nonce: 5, block: "1000", before: "0", askedAt: T0, sentAt: null, minedAt: null, endedAt: null,
  hash: null, seen: false, paid: false, fill: null, odd: false, refund: null, absent: false, group: null, row: null, ...o,
});
/** What Across's contract writes on the chain for it. */
const deposited = (s, hash, block, over = {}) => { const c = C.chainOf(s.from); return {
  address: c.across.pool, topics: ["0x32ed1a409ef04c7b0227189c3a103dc5ac10e775a15b785dcc510201f7c25ad3", word(`0x${s.to.toString(16)}`), word("0x7"), word(s.owner)], transactionHash: hash, blockHash: BH, logIndex: 0, block,
  data: encodeAbiParameters(LOG, [word(c.wrapped), word(C.chainOf(s.to).wrapped), BigInt(s.amount), BigInt(s.out), Number(s.mark.slice(0, 10)), Number(`0x${s.mark.slice(10)}`), 0, word(s.recipient), word("0x0"), "0x"]), ...over,
}; };
/** A chain with these logs, one block every two seconds, and Across's own word for what it paid out (here: for all it has). */
const world = (w) => ({
  now: () => w.now, count: async () => w.count ?? 5, height: async () => 1000n + BigInt(Math.floor((w.now - T0) / (w.pace ?? 2000))), balance: async () => null,
  receipt: async (c, x) => { if (c === 57073) return x === FILL ? { ok: true, logs: [{ address: ink.across.pool, topics: [], data: "0x" }], blockHash: BH } : null; const l = (w.logs ?? []).filter((y) => y.transactionHash === x); return l.length ? { ok: true, logs: l, blockHash: BH } : w.receipts?.[x] ?? null; },
  known: async (c, x) => (w.logs ?? []).some((l) => l.transactionHash === x) || (w.known ?? []).includes(x),
  logs: async (c, at, from, to, topics) => { (w.asked ??= []).push({ from, to, topics }); return (w.logs ?? []).filter((l) => l.block >= from && l.block <= to); },
  status: async (s) => ((w.logs ?? []).some((l) => l.transactionHash === s.hash) ? { status: 200, body: { status: "filled", depositTxnRef: s.hash, originChainId: s.from, destinationChainId: s.to, fillTxnRef: FILL, actionsSucceeded: true } } : { status: 404, body: {} }),
});
/** The page left open for `ms`: it looks after its transfers at its own pace, and `at` is told what each says. */
async function wait(book, w, ms, at = () => {}) {
  const eyes = world(w), read = new Map(), end = w.now + ms, due = new Map(), id = () => book.all().map((s) => [s.id, FOL.pace(s, w.now)]);
  for (;;) {
    for (const [k, p] of id()) if (p !== null && !due.has(k)) due.set(k, w.now + p);
    const [k, t] = [...due].sort((x, y) => x[1] - y[1])[0] ?? [];
    if (!k || t > end) break;
    w.now = t; due.delete(k);
    const s = book.all().find((x) => x.id === k); if (!s || FOL.pace(s, w.now) === null) continue;
    for (const e of await FOL.look(s, eyes, book.all(), read)) book.tell(k, e);
    at(book.all().find((x) => x.id === k), w.now - T0);
  }
  w.now = end; return book.all();
}
const NATIVE_ARGS = parseAbiParameters("address spokePool, address depositor, bytes32 recipient, address inputToken, uint256 inputAmount, bytes32 outputToken, uint256 outputAmount, uint256 destinationChainId, bytes32 exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityParameter, bytes message");
/** Across's answer for a chain's own ETH, `keeps` hundredths of a percent for itself. */
const acrossSays = (a, keeps = 5n) => { const out = (a.amount * (10_000n - keeps)) / 10_000n, from = C.chainOf(a.from), to = C.chainOf(a.to); return { expectedOutputAmount: String(out), expectedFillTime: 2, fees: { total: { amountUsd: "0.01" } }, swapTx: { chainId: a.from, to: C.acrossFront(a.from)[0], value: String(a.amount), data: `0x609ea081${encodeAbiParameters(NATIVE_ARGS, [from.across.pool, a.owner, word(a.recipient), from.wrapped, a.amount, word(to.wrapped), out, BigInt(a.to), word("0x0"), 1_798_000_000, 1_798_009_000, 0, "0x"]).slice(2)}` } }; };
const bookOf = (...l) => { const b = new ST.Book(null); for (const s of l) b.add(s); return b; }, said = (s, now) => ((x) => `${x.title}. ${x.line}`)(SH.wordsOf(s, now)), theSame = (s) => ({ from: s.from, coin: s.coin, to: s.to, get: s.get, amount: BigInt(s.amount), owner: s.owner, recipient: s.recipient });

test("Several: a wallet that was never paid does not say \"Arrived\" with its neighbour's transaction, and is still to be paid", async () => {
  const quote = (a) => A.readAcross(a, 200, acrossSays(a));
  const w = { now: T0, count: 5, logs: [] }, book = new ST.Book(null), hash = h("a"); let n = 0, wallet = 0, first;
  const hands = (key) => ({ now: () => n, time: () => w.now, id: () => `t${++n}`, tab: () => "t", key: () => key, fresh: async (a) => quote(a), allowance: async () => 0n, approve: async () => {}, trial: async () => ({ ok: true, gas: 200_000n, block: 1000n, nonce: w.count, before: 0n }), say: () => {},
    isNo: ERR.isNo, notSent: ERR.notSent, keep: (s) => { first ??= s; book.add(s); }, tell: (id, e) => { book.tell(id, e); },
    // the second time the wallet's window is closed on the phone and nothing is sent; meanwhile the first transfer gets its block
    open: async (a, r, gas, opened) => { opened(); if (++wallet === 1) return hash; w.count++; w.logs.push(deposited(first, hash, 1001n)); throw Object.assign(new Error("Request timed out"), { code: -32603 }); } });
  const plan = { group: "g", from: 8453, coin: ZERO, to: 57073, get: ZERO, owner: ME, rows: [{ line: 1, recipient: FRIEND, amount: ETH / 100n }, { line: 2, recipient: THIEF, amount: ETH / 50n }] };
  await new MANY.Runner({ all: () => book.all(), send: (a, shown, p) => SEND.press(a, shown, hands(T.keyOf(a)), p.list) }).run(plan, (x) => { const out = (x * 9995n) / 10000n; return { out, least: out }; });
  await wait(book, w, 5 * MIN);
  const row = (i) => book.all().find((s) => s.row === i);
  assert.deepEqual([row(0).at, row(0).hash], ["arrived", hash]);
  assert.deepEqual([row(1).at, row(1).hash, row(1).absent], ["unknown", null, true]); assert.match(said(row(1), w.now), /^Not sent.*Nothing left your wallet on Base\.$/);
  assert.equal(await (async () => { book.tell(row(1).id, { t: "letGo", now: w.now }); return MANY.left(plan, book.all()).length; })(), 1);
});

test("Four transfers within a minute, the last one's wallet gives no answer: it never takes the number of one of the others", async () => {
  const eth = (x) => ({ amount: String((ETH * x) / 100n), out: String((ETH * x * 9995n) / 1_000_000n), least: String((ETH * x * 9995n) / 1_000_000n) });
  const one = [5n, 4n, 3n].map((x, i) => made({ id: `s${i}`, at: "sent", hash: h(i + 1), sentAt: T0, askedAt: T0 - i, ...eth(x) })), open = made({ id: "open", at: "unknown", ...eth(2n) });
  const w = { now: T0, count: 8, logs: one.map((s, i) => deposited(s, s.hash, 1001n + BigInt(i))) }, book = bookOf(...one, open);
  await wait(book, w, 10 * MIN); const last = () => book.all().find((s) => s.id === "open");
  assert.deepEqual(one.map((s) => book.all().find((x) => x.id === s.id).at), ["arrived", "arrived", "arrived"]);
  assert.deepEqual([last().at, last().hash, last().absent], ["unknown", null, true]);
  // it was confirmed after all, late: now it has its own
  w.logs.push(deposited(open, h("9"), 1000n + BigInt(Math.floor((w.now - T0) / 2000)))); await wait(book, w, 3 * MIN); assert.deepEqual([last().at, last().hash], ["arrived", h("9")]);

  // the very same transfer twice, one after the other: the second one was never confirmed, and does not take the first one's
  const twin = made({ id: "one", at: "crossing", hash: h(1), sentAt: T0, minedAt: T0 }), again = made({ id: "two", at: "unknown" }), v = { now: T0, count: 6, logs: [deposited(twin, h(1), 1000n)] }, two = bookOf(twin, again);
  await wait(two, v, 5 * MIN); assert.deepEqual(((s) => [s.hash, s.absent])(two.all().find((s) => s.id === "two")), [null, true]);
  // nor does one that was cancelled in the wallet, when it is looked for after its replacement
  const off = made({ id: "off", at: "sent", hash: h(5), sentAt: T0, ...eth(2n) }), c = { now: T0, count: 7, logs: [deposited(one[0], h(1), 1001n)] }, three = bookOf(one[0], off);
  await wait(three, c, 40 * MIN); assert.deepEqual(((s) => [s.at, s.hash])(three.all().find((s) => s.id === "off")), ["sent", h(5)], "never said to be free by the page alone");
  assert.equal(three.all().find((s) => s.id === "off").absent, true); assert.match(said(three.all().find((s) => s.id === "off"), c.now), /^Not on Base\. Your ETH is still in your wallet\.$/);
  const says = new FOL.Follower(three, world(c), { later: () => () => {}, visible: () => true }); assert.equal(await says.letGo("off"), true, "cancelled in the wallet: free as soon as the person says so"); assert.equal(three.all().find((s) => s.id === "off").at, "dropped");
  // two in one transaction of a wallet that bundles them: each finds its own
  const pair = [made({ id: "x", at: "unknown", nonce: null, ...eth(2n) }), made({ id: "y", at: "unknown", nonce: null, ...eth(3n) })], b = { now: T0, logs: pair.map((s) => deposited(s, h(6), 1003n)) }, four = bookOf(...pair);
  await wait(four, b, 3 * MIN); assert.deepEqual(four.all().map((s) => [s.at, s.hash]), [["arrived", h(6)], ["arrived", h(6)]]);
});

test("A wallet with several owners, or one that is sped up: the transfer that arrived says so, and the same one may be made again", async () => {
  for (const [who, own] of [["a Safe, whose number is not a transaction's", { nonce: null }], ["a smart account, sped up", { nonce: null }], ["an ordinary wallet, sped up", {}]]) {
    const s = made({ at: "sent", hash: h("d"), sentAt: T0, ...own }), w = { now: T0, count: 6, logs: [deposited(s, h("c"), 1003n)] }, book = bookOf(s); let first = null;
    await wait(book, w, DAY, (x, ms) => { if (x.at === "arrived") first ??= ms; });
    const end = book.all()[0]; assert.deepEqual([end.at, end.hash], ["arrived", h("c")], who); assert.equal(SENT.holding([end], theSame(end)), undefined);
    assert.ok(first <= (own.nonce === null ? 40_000 : 4 * MIN), `${who}: after ${first / 1000} s`);
  }
});

test("A bundling wallet whose transfer failed inside: \"Failed\", not on its way for ever", async () => {
  const s = made({ at: "sent", hash: h("e"), sentAt: T0, nonce: null }), book = bookOf(s), w = { now: T0, receipts: { [h("e")]: { ok: true, logs: [{ address: THIEF, topics: [h(1)], data: "0x" }], blockHash: BH } } };
  await wait(book, w, DAY); const end = book.all()[0];
  assert.equal(end.at, "reverted"); assert.equal(said(end, w.now), "Failed. It failed on Base. Your ETH stayed in your wallet.");
  // the bridge's contract did write something: whatever it is, the money is not called safe
  const some = bookOf(s), v = { now: T0, receipts: { [h("e")]: { ok: true, logs: [{ address: base.across.pool, topics: [h(1)], data: "0x" }], blockHash: BH } } };
  await wait(some, v, DAY); assert.equal(some.all()[0].at, "crossing");
});

test("Ink's own bridge: the address on Ink did not take the money: that is not \"Arrived\"", async () => {
  const o = fix("receipts").own[1], s = made({ by: "own", via: "Ink bridge", from: 1, at: "sent", hash: o.l1.hash, sentAt: T0, target: C.OWN_BRIDGE.door, mark: null }), say = (topic) => ({ ok: true, logs: [{ address: "0x4200000000000000000000000000000000000007", topics: [topic, h(1)], data: "0x" }], blockHash: BH });
  const run = async (topic) => { const e = { ...world({ now: T0 + 2 * MIN }), receipt: async (c, x) => (c === 1 ? o.l1 : x === o.ink ? say(topic) : null) }; let x = s; for (let i = 0; i < 3; i++) for (const ev of await FOL.look(x, e)) x = SENT.next(x, ev); return x; };
  const failed = await run("0x99d0e048484baa1b1540b1367cb128acd7ab2946d1ed91ec10e3c85e4bf51b8f"), good = await run("0x4641df4a962071e12719d8c8c8e5ac7fc4d97b927346a3d7a335b1f7517e133c");
  assert.equal(good.at, "arrived"); assert.notEqual(failed.at, "arrived");
  assert.equal(said(failed, T0 + 2 * MIN), "Stopped. The address on Ink did not take it. Ink's bridge holds it."); assert.equal(failed.fill, o.ink);
});

test("Looking for a transfer again asks for this wallet's own lines only, and does not begin from the start each time", async () => {
  const s = made({ at: "unknown", from: 42161 }), w = { now: T0 + 3 * 60 * MIN, pace: 250, count: 6, logs: [] }, read = new Map(), eyes = world(w); // (Arbitrum: four blocks a second)
  await FOL.look(s, eyes, [s], read); const first = w.asked.length, topics = w.asked[0].topics;
  assert.ok(first <= 6, `${first} questions for three hours of Arbitrum`); assert.equal(topics?.[3], word(ME).toLowerCase(), "only this wallet's deposits");
  w.now += 30_000; w.asked.length = 0; await FOL.look(s, eyes, [s], read); assert.ok(w.asked.length === 1 && w.asked[0].from > 1000n + 9_000n, "the next look goes on where the last one ended");
  // a network whose nodes list 100 blocks at a time: never more than 20 questions in one look, and nothing is said before all is read
  let most; const few = { ...eyes, takes: () => most, logs: async (c, at, from, to) => { w.asked.push(0); if (to - from >= 100n) { most = 100n; return null; } return []; } }, t = { ...s, id: "b" }; w.asked.length = 0; w.now = T0 + 20 * MIN;
  assert.deepEqual(await FOL.look(t, few, [t], read), [{ t: "unsure" }]); assert.ok(w.asked.length <= 20);
  let looks = 1; for (; looks < 9 && (await FOL.look(t, few, [t], read))[0].t !== "absent"; looks++); assert.ok(looks > 1 && looks < 9, `${looks} looks`);
});

test("A transaction that never got to the chain: after ten minutes the page says where the money is, and the person can start over", async () => {
  for (const [from, name, after] of [[8453, "Base", 10], [1, "Ethereum", 30]]) {
    const s = made({ at: "sent", hash: h(1), sentAt: T0, from, target: C.acrossFront(from)[0] }), w = { now: T0, count: 5, logs: [] }, book = bookOf(s), now = () => book.all()[0];
    await wait(book, w, (after - 1) * MIN); assert.equal(said(now(), w.now), `Sending. Waiting for ${name} to confirm`); assert.ok(SENT.holding(book.all(), theSame(s)));
    await wait(book, w, 3 * MIN); assert.equal(said(now(), w.now), `Not on ${name}. Your ETH is still in your wallet.`); assert.ok(SENT.holding(book.all(), theSame(s)), "not free before the person says so");
    const f = new FOL.Follower(book, world(w), { later: () => () => {}, visible: () => true });
    assert.equal(await f.letGo("a"), true); assert.equal(now().at, "dropped"); assert.equal(SENT.holding(book.all(), theSame(s)), undefined);
    // it lands after all, two hours later
    w.logs.push(deposited(s, h(1), 1000n + 3_700n)); await wait(book, w, 3 * 60 * MIN); assert.equal(now().at, "arrived");
  }
  // as long as a node has it, or did not answer, nothing is said
  for (const known of [async () => true, async () => null]) { const s = made({ at: "sent", hash: h(1), sentAt: T0 }); assert.deepEqual((await FOL.look(s, { ...world({ now: T0 + 60 * MIN, count: 5 }), known })).filter((e) => e.t === "absent"), []); }
});

test("Confirmed in the wallet hours after the page was closed: never \"Not sent\" while blocks are still unread, and then it is found", async () => {
  const s = made({ at: "unknown", from: 42161 }), at = 1000n + BigInt(5 * 3600 * 4), w = { now: T0 + 5 * 3600_000 + 5 * MIN, pace: 250, count: 6, logs: [deposited(s, h("a"), at)] }, few = { takes: () => 900n };
  const read = new Map(), eyes = { ...world(w), ...few }; let x = s, looks = 0;
  for (; looks < 12 && !x.hash; looks++) for (const e of await FOL.look(x, eyes, [x], read)) { x = SENT.next(x, e); assert.equal(x.absent, false, "nothing left your wallet, and it did"); }
  assert.deepEqual([x.at, x.hash], ["sent", h("a")]);
});

// ---- what a person types ---------------------------------------------------------------------------------------------------------
test("A list copied from a European sheet into a browser set to English: 12,50 pays twelve and a half, never 1,250", async () => {
  const LI = await B("list"), Y1 = await lib("lib/inkpad/typing.ts"), usdc = { symbol: "USDC", decimals: 6 };
  const read = (t, lang) => { const l = LI.readList(`${FRIEND} ${t}`, usdc, null, Y1.commaOf(lang), () => null); return l.problem ?? Number(l.total) / 1e6; };
  for (const lang of ["en-US", "en-GB", "de-DE"]) {
    for (const [t, want] of [["1,5", 1.5], ["12,50", 12.5], ["250,00", 250], ["1250,5", 1250.5], ["0,250", 0.25], ["1.250,75", 1250.75], ["1,250.75", 1250.75], ["1,250,000", 1_250_000], ["12.5", 12.5]]) assert.equal(read(t, lang), want, `${t} (${lang})`);
    assert.equal(read("1,250", lang), "Line 1: use a dot for the decimals."); for (const t of ["1,250,5", "1,25.50", "1.250.000", "12,5,0"]) assert.equal(read(t, lang), "Line 1: that is not an amount.", `${t} (${lang})`);
    assert.equal(Number(Y1.plainNumber("12,50", Y1.commaOf(lang), true)), 12.5, `pasted into the field (${lang})`);
  }
});

test("Typed on a computer set to English, 1,5 is one and a half in every number field, and 5,000 still five thousand", async () => {
  const { mountTyping } = await lib("lib/inkpad/typing.ts"), was = Object.fromEntries(["window", "document", "HTMLInputElement"].map((k) => [k, globalThis[k]])), on = {};
  class Field { constructor() { this.inputMode = "decimal"; this.type = "text"; this.v = ""; } get value() { return this.v; } set value(x) { this.v = x; } get selectionStart() { return this.v.length; } setSelectionRange() {} }
  Object.assign(globalThis, { HTMLInputElement: Field, window: { matchMedia: () => ({ matches: false }), visualViewport: null, setTimeout, clearTimeout }, document: { documentElement: { style: { setProperty() {}, removeProperty() {} }, removeAttribute() {}, setAttribute() {}, hasAttribute: () => false }, addEventListener: (k, f) => { on[k] = f; }, removeEventListener() {} } });
  const lang = Object.getOwnPropertyDescriptor(globalThis, "navigator"); Object.defineProperty(globalThis, "navigator", { value: { language: "en-US" }, configurable: true });
  try {
    mountTyping();
    const type = (keys) => { const f = new Field(); for (const k of keys) { f.value += k; on.input({ target: f, inputType: "insertText" }); } return f.value; };
    for (const [keys, want] of [["1,5", "1.5"], ["12,50", "12.50"], ["0,5", "0.5"], ["5,000", "5000"], ["1,250,000", "1250000"], ["2.75", "2.75"]]) assert.equal(type(keys), want, keys);
  } finally { Object.defineProperty(globalThis, "navigator", lang); for (const [k, v] of Object.entries(was)) if (v === undefined) delete globalThis[k]; else globalThis[k] = v; }
});

// ---- nodes that say nothing ------------------------------------------------------------------------------------------------------
test("One node of Base says nothing: a transfer to Base is checked in seconds, not in twenty, and the wallet opens", async () => {
  const W = await B("wallet"), S = await B("sign"), real = { fetch: globalThis.fetch, setTimeout: globalThis.setTimeout }, FAST = 10; let silent = 0;
  // (every clock of the readers runs ten times as fast)
  globalThis.setTimeout = (f, ms, ...a) => real.setTimeout(f, (ms ?? 0) / FAST, ...a);
  globalThis.fetch = (u, o) => {
    const host = new URL(String(u?.url ?? u)).host, q = JSON.parse(o.body);
    if (host === "base-rpc.publicnode.com") return silent++, new Promise((_, no) => o.signal?.addEventListener("abort", () => no(new DOMException("aborted", "AbortError"))));
    const say = { eth_getBlockByNumber: { number: "0x64", timestamp: "0x1", hash: h(1), transactions: [] }, eth_getTransactionCount: "0x5", eth_getCode: "0x", eth_estimateGas: "0x5208", eth_getBalance: "0x7" }[q.method];
    return Promise.resolve(new Response(JSON.stringify({ jsonrpc: "2.0", id: q.id, result: say }), { headers: { "content-type": "application/json" } }));
  };
  try {
    const a = { from: 57073, coin: ZERO, to: 8453, get: ZERO, amount: 1n, owner: ME, recipient: ME }, r = { tx: { to: FRIEND, data: "0x", value: 1n }, till: null };
    const at = performance.now(), t = await W.tryOut(a, r), took = (performance.now() - at) * FAST;
    assert.equal(t.ok, true); assert.ok(took < 8_000 && took < S.FRESH_MS, `${Math.round(took / 1000)} s for the check, the price is good for ${S.FRESH_MS / 1000}`);
    if (t.before !== null) assert.equal(t.before, 7n);
    await new Promise((f) => real.setTimeout(f, 200)); const asked = silent; assert.equal((await W.tryOut(a, r)).ok, true); assert.equal(silent, asked, "and the silent one is not asked a second time");
  } finally { Object.assign(globalThis, real); }
});

test("No network of the bridge hangs on a single node", async () => {
  const { wagmiConfig } = await lib("lib/wagmi.ts");
  for (const c of C.CHAINS) {
    const asked = new Set(), real = globalThis.fetch; globalThis.fetch = async (u) => { asked.add(new URL(String(u?.url ?? u)).host); return new Response("{}", { status: 503 }); };
    const st = globalThis.setTimeout; globalThis.setTimeout = (f, ms, ...a) => st(f, Math.min(ms ?? 0, 1), ...a);
    try { await wagmiConfig.getClient({ chainId: c.id }).request({ method: "eth_blockNumber" }).catch(() => {}); } finally { globalThis.fetch = real; globalThis.setTimeout = st; }
    assert.ok(asked.size > 1, `${c.name}: ${[...asked].join()}`);
  }
});

// ---- the page's own parts ------------------------------------------------------------------------------------------------------
const { wagmiConfig } = await lib("lib/wagmi.ts"), E = await B("engine"), W = await B("wallet"), { Many } = await lib("components/inkpad/bridge/Many.tsx"), { Form } = await lib("components/inkpad/bridge/Form.tsx"), { Track } = await lib("components/inkpad/bridge/Track.tsx");
const [W1, W2, W3, W4] = ["0x1111111111111111111111111111111111111111", "0x2222222222222222222222222222222222222222", "0x3333333333333333333333333333333333333333", "0x4444444444444444444444444444444444444444"], INTO = { from: 8453, coin: ZERO, to: 57073, get: ZERO };
/** Made-up nodes, bridges and a wallet around the real page; its clocks go forty times as fast. */
async function onPage(f, o = {}) {
  const p = { windows: [], code: {}, calls: {}, down: () => false, awake: Promise.resolve(), answer: () => h(p.windows.length), keeps: 5n, gas: undefined, across: (a) => { const x = acrossSays(a, p.keeps); return say({ ...x, swapTx: { ...x.swapTx, gas: p.gas } }); }, ...o };
  const called = (to, data) => (data.startsWith("0x82ad56cb") ? encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: decodeFunctionData({ abi: multicall3Abi, data }).args[0].map((x) => ((returnData) => ({ success: returnData !== "0x", returnData }))(called(x.target.toLowerCase(), x.callData))) }) : p.calls[`${to}:${data.slice(0, 10)}`] ?? "0x");
  const say = (x) => new Response(JSON.stringify(x), { headers: { "content-type": "application/json" } }), real = globalThis.fetch, at = (host) => (/ink/.test(host) ? 57073 : /base/.test(host) ? 8453 : 1);
  globalThis.fetch = async (u, i) => {
    const url = new URL(String(u?.url ?? u), "https://inklauncher.fun"), id = at(url.host), g = (k) => url.searchParams.get(k);
    if (url.host === "app.across.to") return p.across({ from: Number(g("originChainId")), coin: g("inputToken"), to: Number(g("destinationChainId")), get: g("outputToken"), amount: BigInt(g("amount")), owner: g("depositor"), recipient: g("recipient") });
    if (!i?.body || /relay|li\.quest|inklauncher/.test(url.host)) return new Response("{}", { status: 429 });
    const q = JSON.parse(i.body), who = String(q.params?.[0]?.to ?? q.params?.[0]).toLowerCase();
    if (p.down(id, q)) return new Response("", { status: 503 });
    const said = p.said?.(id, q) ?? { eth_chainId: `0x${id.toString(16)}`, eth_blockNumber: "0x3e8", eth_getBlockByNumber: { number: "0x3e8", timestamp: "0x1", hash: BH, transactions: [] }, eth_getTransactionCount: "0x5", eth_getBalance: "0x0", eth_estimateGas: "0x30d40", eth_gasPrice: "0x3b9aca00", eth_getLogs: [], eth_getCode: p.code[`${id}:${who}`] ?? "0x", eth_call: q.method === "eth_call" ? called(who, q.params[0].data) : null }[q.method];
    return say({ jsonrpc: "2.0", id: q.id, result: said ?? null });
  };
  const provider = { request: async ({ method, params }) => { await p.awake; if (method === "eth_chainId") return `0x${wallet.chainId.toString(16)}`; if (method === "eth_accounts") return [p.me ?? ME]; if (method !== "eth_sendTransaction") throw new Error(method); p.windows.push(params[0]); return p.answer(); } };
  const connector = { uid: "u1", id: "made.up", name: "Made up", type: "injected", emitter: { on() {}, off() {} }, getProvider: async () => provider, getAccounts: async () => [p.me ?? ME], getChainId: async () => wallet.chainId, connect: async () => ({}) };
  Object.assign(wallet, { address: ME, chainId: o.chainId ?? 8453 }); wagmiConfig.setState((x) => ({ ...x, chainId: wallet.chainId, connections: new Map([["u1", { accounts: [ME], chainId: wallet.chainId, connector }]]), current: "u1", status: "connected" }));
  localStorage.clear(); sessionStorage.clear(); E.book.list = []; E.runner.clear(); E.nowOwner(() => ME); let u;
  try { return await fast(40, () => f(p, (Part, props) => (u = mount(Part, props)))); } finally { u?.close(); E.leaveWallet(); globalThis.fetch = real; }
}
/** The bridge in another tab, or loaded again: a page with an engine of its own. */
const page = (name) => import(`${pathToFileURL(path.join(WEB, "lib/inkpad/bridge/engine.ts")).href}?page=${encodeURIComponent(name)}`);
/** "Several" with this list in its field. */
const several = (show, text, group = "g", more = {}) => { localStorage.setItem("inklauncher:bridge:list:v1", JSON.stringify({ text, group })); return show(Many, { pair: INTO, each: null, owner: ME, walletChain: 8453, held: 10n * ETH, gasHeld: 10n * ETH, gasNow: 10n ** 9n, prices: { ETH: 4000 }, onOut() {}, onOpen() {}, ...more }); };
const can = (u, words) => { const b = u.button(words); return b && !b.props.disabled ? b : null; }, rowsOf = (u) => u.all().filter((n) => n.type === "li").map((n) => u.text(n.kids).trim());

test("Several: the wallet gives no answer: \"Stop waiting\" frees the card at once, and the others can still be paid", () => onPage(async (p, show) => {
  p.answer = () => (p.windows.length === 2 ? new Promise(() => {}) : h(p.windows.length));
  const u = several(show, `${W1} 0.01\n${W2} 0.02\n${W3} 0.03`);
  await u.click(await u.until(() => can(u, "Send to 3 wallets"), "the button to send"));
  await u.click(await u.until(() => can(u, /Stop waiting/), "a way out"));
  assert.equal(u.find((n) => n.type === "textarea").props.disabled, false, "the list can be changed again"); assert.match(u.text(), /Wallet 2: your wallet gave no answer/);
  await u.click(await u.until(() => can(u, "Go on with 1 left"), "the button for the rest")); await u.until(() => E.book.all().length === 3 && !E.runner.get().on, "the third one");
  assert.deepEqual(p.windows.map((x) => Number(x.value) / 1e18), [0.01, 0.02, 0.03]); assert.equal(E.book.all().find((s) => s.recipient === W2).at, "unknown");
}));

test("A list is kept for the next visit, but never one with a private key in it, and one kept before that is dropped", () => onPage(async (p, show) => {
  const key = "7c3a".repeat(16), AT = "inklauncher:bridge:list:v1", kept = () => JSON.stringify([localStorage, sessionStorage].flatMap((s) => [...Array(s.length).keys()].map((i) => [s.key(i), s.getItem(s.key(i))]))), field = (u) => u.find((n) => n.type === "textarea");
  let u = several(show, `${W1} 0.01`); await u.until(() => field(u).props.value === `${W1} 0.01`, "the list of the last visit"); await u.put(field(u), `${W1} 0.01\n${W2} 0.02`); assert.match(kept(), new RegExp(W2)); await u.put(field(u), `${W1},0x${key}`); assert.ok(!kept().includes(key)); assert.equal(JSON.parse(localStorage.getItem(AT)).text, ""); u.close();
  u = several(show, `address,private_key\n${W1},0x${key}`); await u.until(() => !kept().includes(key), "it is taken out of the browser's store"); assert.equal(field(u).props.value, "");
  const { keep } = await lib("components/inkpad/bridge/hooks.tsx"); keep.set("to", W1); assert.equal(keep.get("to"), W1); keep.set("to", `0x${key}`); assert.equal(keep.get("to"), ""); sessionStorage.setItem("inklauncher:bridge:to", key); assert.equal(keep.get("to"), ""); assert.ok(!kept().includes(key));
}));

test("A slow phone wallet: \"Not sent\" is only said so far, and the same transfer is free again when the person says it is declined there", () => onPage(async (p, show) => {
  E.book.add(made({ id: "slow", at: "unknown", askedAt: Date.now() - 20_000, block: "1000" })); let more = 0;
  await E.follower.look("slow"); const it = () => E.book.all().find((s) => s.id === "slow"), u = show(Track, { s: it(), onMore: () => { more++; } });
  assert.match(u.text(), /Not sent so far/); assert.equal(can(u, "Not sent. Start over"), null, "not at once"); assert.ok(SENT.holding(E.book.all(), theSame(it())), "and not beside it either");
  const box = u.find((n) => n.type === "input"); assert.match(u.text(), /I declined it in my wallet/);
  await u.put(box, true); await u.click(can(u, "Not sent. Start over"), 30); await u.until(() => more === 1, "let go"); assert.equal(SENT.holding(E.book.all(), theSame(it())), undefined);
}));

test("Several: a coin's own contract in the list is refused, another contract has to be ticked first", () => onPage(async (p, show) => {
  const usdc = of(57073, "USDC"); p.code[`57073:${usdc.toLowerCase()}`] = "0x6001"; p.calls[`${usdc.toLowerCase()}:0x313ce567`] = word("0x6"); // (it has decimals)
  const u = several(show, `${W1} 0.01\n${usdc} 0.02`);
  await u.until(() => /Line 2: a coin's contract, not a wallet/.test(u.text()), "a word about the coin's contract"); assert.equal(can(u, /Send to/), null);
  p.code[`57073:${W3.toLowerCase()}`] = "0x6001"; await u.put(u.find((n) => n.type === "textarea"), `${W1} 0.01\n${W3} 0.02`);
  await u.until(() => /Line 2: a contract on Ink, not a wallet\. Coins sent there can be lost\./.test(u.text()), "a word about the contract"); await u.until(() => u.button("Tick the box first"), "the tick is asked for");
  await u.put(u.find((n) => n.type === "input"), true); assert.ok(can(u, "Send to 2 wallets"));
}));

test("The wallet sleeps, the person stops waiting and presses again: one request for the money when it wakes up, not two", () => onPage(async (p) => {
  let wake; p.awake = new Promise((r) => { wake = r; });
  const a = { ...INTO, amount: ETH / 10n, owner: ME, recipient: ME }, q = A.readAcross(a, 200, acrossSays(a)), shown = { out: q.out, least: q.least }, go = () => E.send(a, shown, { key: () => T.keyOf(a), say: (s) => { stage = s; } }); let stage;
  const until = async (is) => { for (let n = 0; !is() && n < 400; n++) await new Promise((r) => setTimeout(r, 100)); assert.ok(is()); };
  const one = go(); await until(() => stage === "wallet"); E.leaveWallet(); stage = ""; const two = go(); await until(() => stage === "wallet"); wake();
  assert.deepEqual([(await one).k, (await two).k, p.windows.length], ["held", "sent", 1]);
}));

test("The bridge in two tabs, both pressed within seconds: the second one opens no wallet", () => onPage(async (p) => {
  const a = { ...INTO, amount: ETH / 10n, owner: ME, recipient: ME }, q = A.readAcross(a, 200, acrossSays(a)), other = new ST.Book(localStorage);
  const o = await E.send(a, { out: q.out, least: q.least }, { key: () => T.keyOf(a), say: (s) => { if (s === "check") other.add(SEND.record(a, q, null, { id: "other", tab: "other", now: Date.now() }, null)); } });
  assert.deepEqual([o.k, p.windows.length], ["held", 0]);
}));

test("\"Duplicate tab\" while the wallet is open: the first tab goes on waiting for it; after a real reload it is looked for", () => onPage(async (p) => {
  const held = new Set(); Object.defineProperty(navigator, "locks", { configurable: true, value: { request: async (name, f) => { held.add(name); try { return await f(); } finally { held.delete(name); } }, query: async () => ({ held: [...held].map((name) => ({ name })) }) } });
  p.answer = () => new Promise(() => {}); const a = { ...INTO, amount: ETH / 10n, owner: ME, recipient: ME }, q = A.readAcross(a, 200, acrossSays(a));
  void E.send(a, { out: q.out, least: q.least }, { key: () => T.keyOf(a), say: () => {} }); const it = () => E.book.all()[0], nap = (ms) => new Promise((r) => setTimeout(r, ms));
  for (let n = 0; it()?.at !== "asking" && n < 400; n++) await nap(100);
  const see = async (n) => { sessionStorage.setItem("inklauncher:bridge:tab", it().tab); const X = await page(n), close = X.open(); await nap(8_000); const at = X.book.all()[0].at; close(); return at; };
  assert.equal(await see("the copy"), "asking"); assert.equal(it().at, "asking");
  held.clear(); assert.equal(await see("loaded again"), "unknown"); delete navigator.locks;
}));

test("This week's list pasted over last week's: nobody is left out without a word, and one press makes it a new list", () => onPage(async (p, show) => {
  const ago = Date.now() - 7 * DAY, paid = [W1, W2, W3].map((w, i) => made({ id: `old${i}`, group: "g", row: i, recipient: w, amount: String(ETH / 100n), at: "arrived", hash: h(i + 1), askedAt: ago, sentAt: ago, endedAt: ago + 5_000 }));
  // (and sixty single transfers since then)
  for (const s of [...paid, ...Array.from({ length: 60 }, (_, i) => made({ id: `x${i}`, at: "arrived", hash: h("e"), askedAt: ago + 60_000 + i, endedAt: ago + 61_000 }))]) { localStorage.setItem("inklauncher:bridge:list:v1", JSON.stringify({ text: "", group: "g" })); E.book.add(s); }
  const u = several(show, [W1, W2, W3].map((w) => `${w} 0.01`).join("\n")); await u.settle(30);
  assert.equal(E.book.all().filter((s) => s.group === "g").length, 3, "who was paid is known as long as the list stands there");
  await u.put(u.find((n) => n.type === "textarea"), [W1, W2, W3, W4].map((w) => `${w} 0.025`).join("\n")); await u.settle(900);
  assert.equal(rowsOf(u).filter((r) => /Paid before/.test(r)).length, 3); assert.match(u.text(), /3 of them were paid before/); assert.ok(can(u, "Only the 1 left"));
  await u.click(can(u, "New list with all 4")); await u.until(() => can(u, "Send to 4 wallets"), "all four"); assert.equal(rowsOf(u).filter((r) => /Waiting/.test(r)).length, 4);
}));

test("A contract wallet that is not on Ink: the page says so even when a node failed as it opened, and no wallet opens before that", () => onPage(async (p, show) => {
  p.code[`1:${ME.toLowerCase()}`] = "0x6001"; let well = false; p.down = (id, q) => !well && id === 57073 && q.method === "eth_getCode";
  sessionStorage.setItem("inklauncher:bridge:amount", "1"); const pair = { ...INTO, from: 1 }, a = { ...pair, amount: ETH, owner: ME, recipient: ME }, r = A.readAcross(a, 200, acrossSays(a)), ask = (...x) => W.tryOut(a, { ...r, till: null }, ...x);
  assert.equal((await ask()).ok, false, "nobody knows what stands there: not now");
  const u = show(Form, { pair, setPair() {}, onSent() {}, onSolana() {}, onTouch() {} }); await u.settle(120); well = true;
  await u.until(() => /Your wallet is a contract on Ethereum and is not on Ink/.test(u.text()), "the warning"); await u.until(() => u.button("Tick the box first"), "the tick is asked for");
  assert.deepEqual([(await ask()).why, (await ask(true)).ok], ["nobody", true]); p.code[`57073:${ME.toLowerCase()}`] = "0x6001"; assert.equal((await ask()).ok, true, "it stands there as well");
}, { chainId: 1 }));

const MOVED = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef", moved = (coin, to, units) => ({ address: coin, topics: [MOVED, word(THIEF), word(to)], data: `0x${units.toString(16).padStart(64, "0")}` });
/** What the page makes of one look, with these receipts on these chains and this word of the bridge. */
const after = async (s, status, receipts, more = {}) => (await FOL.look(s, { ...world({ now: T0 + MIN }), balance: async () => null, status: async () => ({ status: 200, body: status }), receipt: async (c, x) => receipts[`${c}:${x}`] ?? null, ...more })).reduce(SENT.next, s);
const card = (s) => { const u = mount(Track, { s, onMore() {} }), all = { text: u.text(), links: u.all().filter((n) => n.type === "a").map((n) => n.props.href) }; u.close(); return all; }, good = (...logs) => ({ ok: true, logs, blockHash: BH });

test("Not filled and paid back: the page names the coin and the chain where the money really is", async () => {
  const usdc = of(8453, "USDC"), s = made({ at: "crossing", coin: usdc, get: ZERO, hash: h(1), sentAt: T0, minedAt: T0, amount: "50000000" }), said = (x) => ({ status: "refunded", depositTxnRef: h(1), originChainId: 8453, destinationChainId: 57073, depositRefundTxnRef: x });
  // Across changes the USDC to ETH before it crosses, in its token form: that is what comes back
  assert.match(card(await after(s, said(h(2)), { [`8453:${h(2)}`]: good(moved(usdc, FRIEND, 7n), moved(base.wrapped, ME, 10n ** 16n)) })).text, /Refunded ?Your money is back on Base, as ETH in its token form\./);
  assert.match(card(await after(s, said(h(2)), { [`8453:${h(2)}`]: good(moved(usdc, ME, 50_000_000n)) })).text, /Your USDC is back on Base\./);
  const wait = await after(s, said(h(2)), {}); assert.equal(wait.at, "refunding", "not before it stands on the chain"); assert.match(card(wait).text, /Coming back/);
  // Relay may pay back on the other chain, to the recipient
  const r = { ...s, by: "relay", via: "Relay", ref: h(7), recipient: FRIEND }, paid = await after(r, { status: "refund", inTxHashes: [h(1)], txHashes: [h(3)] }, { [`57073:${h(3)}`]: good() }), c = card(paid);
  assert.match(c.text, /Paid out to 0x47e7\.\.\.54F1 on Ink, as ETH\./); assert.ok(c.links.some((l) => l.includes("inkonchain") && l.endsWith(h(3)))); assert.ok(!c.links.some((l) => l.includes("basescan") && l.endsWith(h(3))), "no link to a chain that does not know it");
});

test("\"Arrived\" shows what came, not the figure of the quote", async () => {
  const usdc = of(57073, "USDC"), pay = fix("receipts").acrossFill.logs[0], s = made({ at: "crossing", coin: of(8453, "USDC"), get: usdc, amount: "10000000000", out: "10000000000", least: "9900000000", hash: h(1), sentAt: T0, minedAt: T0, recipient: FRIEND });
  const lifi = await after({ ...s, by: "lifi", via: "LI.FI" }, { status: "DONE", substatus: "COMPLETED", sending: { txHash: h(1), chainId: 8453 }, receiving: { txHash: h(2), chainId: 57073, amount: "9905000000", token: { address: usdc } } }, { [`57073:${h(2)}`]: good() });
  assert.equal(lifi.at, "arrived"); assert.match(card(lifi).text, /9,905 USDC ?Ink/);
  // Across, a real payment: it writes down how much it gave
  const w = (i) => pay.data.slice(2 + i * 64, 2 + (i + 1) * 64), eth = { ...s, get: ZERO, from: 1, recipient: `0x${w(9).slice(24)}`, mark: `0x00000000${w(5).slice(-8)}`, out: "1", least: "1" }, filled = { status: "filled", depositTxnRef: h(1), originChainId: 1, destinationChainId: 57073, fillTxnRef: h(2) };
  assert.equal(SH.brings(await after(eth, filled, { [`57073:${h(2)}`]: good(pay) })).text, `${SH.amount(BigInt(`0x${w(3)}`), 18)} ETH`);
  assert.match(card(await after(eth, filled, { [`57073:${h(2)}`]: good(moved(ink.wrapped, eth.recipient, BigInt(`0x${w(3)}`)), pay) })).text, /ETH ?Ink.*On Ink in .*, as ETH in its token form/, "a wallet that is a contract is given that, and the page says so");
  // Relay's payment is the transaction itself; where nothing tells it, only the least is said
  const relay = { ...s, by: "relay", via: "Relay", ref: h(7), get: ZERO, out: String(ETH), least: String(ETH * 98n / 100n) }, done = { status: "success", inTxHashes: [h(1)], txHashes: [h(2)] };
  assert.match(card(await after(relay, done, { [`57073:${h(2)}`]: good() }, { paid: async () => ({ to: FRIEND, value: ETH * 99n / 100n }) })).text, /0\.99 ETH ?Ink/); assert.match(card(await after(relay, done, { [`57073:${h(2)}`]: good() })).text, /0\.98 ETH ?or more, on Ink/);
});

test("The bridge asks half a percent more between the look and the press, many times its fee: that is shown first, not signed", () => onPage(async (p, show) => {
  sessionStorage.setItem("inklauncher:bridge:amount", "1"); const u = show(Form, { pair: INTO, setPair() {}, onSent() {}, onSolana() {}, onTouch() {} });
  await u.until(() => can(u, "Bridge 1 ETH"), "a route"); p.keeps = 45n; // (0.9995 on the page, 0.9955 at the press)
  await u.click(can(u, "Bridge 1 ETH")); await u.until(() => can(u, "Now 0.9955 ETH. Bridge?"), "the new figure"); assert.equal(p.windows.length, 0);
  p.keeps = 46n; await u.click(can(u, "Now 0.9955 ETH. Bridge?")); await u.until(() => p.windows.length === 1, "a cent more is nothing to ask about");
}));

test("What may be missing without a word: cents where only the fee can move, half a percent where a price can", async () => {
  const S = await B("sign"), floor = (from, coin, to, get, amount, out) => { const f = S.shownOf({ from, coin, to, get, amount, owner: ME, recipient: ME }, { out, least: out }); return out - S.floorOf(f.out, f.give); };
  const usdc = of(8453, "USDC"), there = of(57073, "USDC");
  assert.equal(floor(8453, usdc, 57073, there, 10_000_000_000n, 9_997_000_000n), 1_999_400n, "10,000 USDC: two dollars, not fifty");
  assert.equal(floor(8453, usdc, 57073, there, 100_000_000n, 99_980_000n), 50_000n, "100 USDC: five cents"); assert.equal(floor(8453, usdc, 57073, there, 2_000_000n, 1_990_000n), 9_950n, "never more than half a percent");
  assert.equal(floor(57073, ZERO, 1, ZERO, ETH / 10n, 99n * ETH / 1000n), ETH / 4000n, "a dear way out: a quarter of its fee"); assert.equal(floor(8453, usdc, 57073, ZERO, 1_000_000_000n, ETH), ETH / 200n);
});

test("\"Max\": the amount can be sent, also when the route needs far more gas than usual", () => onPage(async (p, show) => {
  p.calls["0xca11bde05977b3631167028862be2a173976ca11:0x4d2301cc"] = word(`0x${ETH.toString(16)}`); p.gas = "900000"; // (one ETH held, gas at 1 gwei)
  const u = show(Form, { pair: INTO, setPair() {}, onSent() {}, onSolana() {}, onTouch() {} }), field = () => u.find((n) => n.type === "input").props.value;
  await u.click(await u.until(() => can(u, "Max"), "the button Max")); const first = field(); await u.until(() => can(u, /^Bridge 0\.99/), "an amount that leaves enough for the gas");
  assert.ok(Number(field()) <= Number(first) && 1 - Number(field()) > 2.3e-3 && 1 - Number(field()) < 3e-3, field()); // (twice the price of 1.2 million)
  // POL and MON are swapped first (real quotes and dry runs of 2026-12-23), Ink's own door on Ethereum asks for 665,482
  for (const [id, held, price, limit] of [[137, 200n, 275_000_000_000n, 843_520n], [143, 1000n, 102_000_000_000n, 1_517_565n], [1, 5n, 500_000_000n, 895_126n]])
    assert.ok(held * ETH - SH.mostOf(held * ETH, price, C.chainOf(id), null) >= (price * limit * 19n) / 10n, `${C.chainOf(id).name}: enough for the wallet's own highest fee`);
}));

// ---- Solana, and the transfers of the site's other ways across --------------------------------------------------------------------
const random = (n) => crypto.getRandomValues(new Uint8Array(n)), number = () => `0x${Buffer.from(random(32)).toString("hex")}`;
const HIS = await lib("lib/client/bridgeHistory.ts"), WATCH = await lib("lib/client/bridgeWatcher.ts");
/** The site's own server and history are the real ones. Relay, LI.FI, Solana and the wallets say what `p` says; `p.later` moves the clock on. */
async function older(f, speed = 40) {
  const S = await lib("lib/server/relay.ts"), PEND = await lib("lib/server/bridgePending.ts"), quote = (await solana(false)).q, real = { fetch: globalThis.fetch, now: Date.now };
  const { getWallets } = await import("@wallet-standard/app"), account = { address: WALLET, publicKey: new Uint8Array(32), chains: ["solana:mainnet"], features: [] };
  const p = { id: number(), relay: { status: "waiting" }, lifi: { status: "NOT_FOUND" }, height: 90, paid: null, silent: [], quote: {}, busy: false, asked: [], later: 0, signed: 0, open: { lifi: { transfers: [] }, relay: { requests: [] } }, down: [] }, pages = [];
  p.show = (C, props = {}) => { const u = mount(C, props); pages.push(u); return u; };
  const off = getWallets().register({ version: "1.0.0", name: "Phantom", icon: "data:,", chains: ["solana:mainnet"], accounts: [account], features: { "solana:signAndSendTransaction": { version: "1.0.0", supportedTransactionVersions: [0], signAndSendTransaction: async () => { p.signed++; return [{ signature: random(64) }]; } } } });
  Date.now = () => real.now() + p.later;
  globalThis.fetch = async (url, init) => {
    const u = String(url), b = init?.body ? JSON.parse(init.body) : {}, say = (x, status = 200) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json" } });
    if (u.includes("/api/relay")) {
      p.asked.push(b.op);
      if (b.op === "status") return say(await (S.relayStatusOf ?? S.relayStatus)(b.requestId, b.sol));
      if (b.op === "transfer") return p.busy ? say({ error: "Too many requests. Try again in a moment." }, 429) : say({ quote: { ...quote, requestId: p.id, ...p.quote } });
    }
    if (u.includes("/api/bridge") && b.action === "balances") return say({ balances: { [SOLANA]: [{ currency: SOL, symbol: "SOL", raw: "5000000000", decimals: 9 }] } });
    if (u.includes("/api/bridge") && b.action === "pending") return p.down.includes("server") ? say({}, 502) : say(await PEND.bridgePending({ wallet: b.wallet }));
    if (u.includes("/api/bridge?")) return say(p.lifi);
    if (u.includes("/analytics/transfers")) return p.down.includes("lifi") ? say({ message: "Too many requests" }, 429) : say(p.open.lifi);
    if (u.includes("/requests/v2")) return p.down.includes("relay") ? say({ message: "Too many requests" }, 429) : say(p.open.relay);
    if (u.includes("/intents/status")) return p.relay ? say(p.relay) : say({ message: "Too many requests" }, 429);
    if (b.method === "eth_getTransactionReceipt") return p.down.includes("node") ? say({}, 503) : say({ jsonrpc: "2.0", id: b.id, result: null });
    if (/solana/.test(u)) return p.silent.some((x) => u.includes(x)) ? say({}, 503) : say({ jsonrpc: "2.0", id: 1, result: b.method === "getBlockHeight" ? p.height : { value: [p.paid] } });
    return say({});
  };
  localStorage.clear(); notes.length = 0; Object.assign(wallet, { address: ME, solana: WALLET });
  try {
    return await fast(speed, async (sleep) => { try { return await f(p); } finally { if (p.signed) { p.relay = { status: "failure" }; p.later += 20_000; await new Promise((r) => sleep(r, 150)); } } }); // (whoever still waits for Relay comes to an end)
  } finally {
    for (const u of pages) u.close(); off(); globalThis.fetch = real.fetch; Date.now = real.now; localStorage.clear(); Object.assign(wallet, { address: null, solana: null });
  }
}
const Sol = (await lib("components/inkpad/bridge/Sol.tsx")).Sol, none = () => {};
/** what the history says of its only transfer after the page has looked at it at these minutes */
async function looked(e, ...minutes) {
  const id = e.id ?? `relay:${e.requestId}`; HIS.recordBridge({ id, engine: "relay", fromChain: "Solana", fromSymbol: "SOL", toChain: "Ink", toSymbol: "ETH", amount: "0.1", status: "pending", tool: "Relay", etaS: 3, srcChainId: SOLANA, dstChainId: 57073, ...e });
  HIS.setBridgeState(id, "confirming", { phase: "source" }); const t = Date.now(), of = () => HIS.loadBridgeHistory().find((x) => x.id === id);
  for (const m of minutes) await WATCH.watchOnce(of(), t + m * 60_000);
  return of();
}

test("Signed for Solana, but never in a block: the page waits for Solana and then says nothing was sent, not that the bridge has the money", () => older(async (p) => {
  const u = p.show(Sol, { out: false, onBack: none, onHistory: none });
  await u.put(u.find((n) => n.type === "input"), "0.1", 60);
  await u.until(() => u.button("Bridge to Ink") && !u.button("Bridge to Ink").props.disabled, "the price is there"); await u.click(u.button("Bridge to Ink"), 60);
  await u.until(() => p.signed === 1, "the wallet signs"); await u.settle(200);
  assert.doesNotMatch(u.text(), /Paid\.|Confirmed\. The bridge|Relay is delivering/); assert.match(u.text(), /Waiting for Solana…/); assert.doesNotMatch(notes.join(" "), /Sent 0\.1/);
  p.later = 200_000; p.height = 5_000;
  await u.until(() => /Not sent\. The payment never got into a block, and your SOL stayed in your wallet\./.test(u.text()), "Solana's last word"); await u.until(() => u.button("Bridge to Ink"), "it can be tried again");
  assert.doesNotMatch(u.text(), /funds are with|is delivering|Waiting for/);
}));

test("Signed for Solana: what the page says follows Solana and Relay, and what nobody knows is not called \"not sent\"", () => older(async (p) => {
  const go = async (say, ...minutes) => { Object.assign(p, { relay: { status: "waiting" }, height: 5_000, paid: null, silent: [] }, say); const e = await looked({ requestId: number(), srcHash: "5".repeat(80) + String(++go.n).padStart(7, "1"), lastValid: 100 }, ...minutes); return [e.state, e.note ?? ""]; };
  go.n = 1;
  assert.deepEqual(await go({}, 0, 1, 2), ["confirming", ""]); assert.deepEqual((await go({}, 4))[0], "failed");
  assert.deepEqual(await go({ height: 100 }, 4), ["confirming", ""], "it could still get in"); assert.deepEqual(await go({ silent: ["publicnode"] }, 4), ["confirming", ""], "one node alone is not enough");
  const [state, note] = await go({ silent: ["solana"] }, 4, 11); assert.equal(state, "stuck"); assert.match(note, /Look at your wallet's activity before you send again/);
  assert.equal((await go({ paid: { confirmationStatus: "finalized", err: null } }, 1))[0], "delivering"); assert.deepEqual(await go({ paid: { confirmationStatus: "finalized", err: { InstructionError: [0, "Custom"] } } }, 1), ["failed", "Solana refused the payment. Your SOL stayed in your wallet."]);
  assert.equal((await go({ relay: { status: "pending" } }, 0))[0], "delivering"); assert.equal((await go({ relay: { status: "success", txHashes: [number()] } }, 0))[0], "done"); assert.deepEqual(await go({ relay: null }, 4), ["confirming", ""], "Relay has not been read");
}));

test("Sped up in the wallet, and the page was loaded again meanwhile: \"Delivered\", not \"dropped, send it again\"", () => older(async (p) => {
  const go = async (say, ...minutes) => { Object.assign(p, { relay: { status: "waiting" }, lifi: { status: "NOT_FOUND" }, down: [] }, say); p.later += 60_000; const e = await looked({ requestId: number(), srcHash: number(), fromChain: "Ethereum", fromSymbol: "ETH", srcChainId: 1, ...say.e }, ...minutes); return [e.state, e.note ?? "", e]; }, lifi = () => ({ id: `lifi:${number()}`, engine: "lifi", tool: "across", requestId: undefined });
  const mined = number(), [state, , e] = await go({ relay: { status: "success", inTxHashes: [mined], txHashes: [number()] } }, 0, 2); assert.equal(state, "done"); assert.equal(e.srcHash, mined, "the link goes to the payment that counted");
  assert.equal((await go({ relay: { status: "pending" } }, 11))[0], "delivering"); assert.equal((await go({ e: lifi(), lifi: { status: "DONE", substatus: "COMPLETED", receiving: { txHash: number() } } }, 11))[0], "done"); assert.equal((await go({ e: lifi(), lifi: { status: "PENDING" } }, 11))[0], "delivering");
  assert.deepEqual((await go({ down: ["node"] }, 11, 12, 13)).slice(0, 2), ["confirming", ""], "ten minutes without an answer of the network prove nothing"); assert.deepEqual((await go({ relay: null }, 11, 12)).slice(0, 2), ["confirming", ""], "nor do ten minutes without the bridge's");
  for (const e of [{}, lifi()]) { const [state, note] = await go({ e }, 11); assert.equal(state, "stuck"); assert.match(note, /the bridge has not seen it.*speed it up or cancel it\. Send again only when it is gone/); }
}));

test("A late transfer names the help of the bridge that carries it", () => older(async (p) => {
  p.relay = { status: "pending" }; const e = await looked({ requestId: number(), srcHash: "5".repeat(87) }, 0, 30); assert.equal(e.state, "stuck"); assert.match(e.note, /with Relay.*support\.relay\.link/); assert.doesNotMatch(e.note, /LI\.FI|li\.fi/);
  const { stuckAdvice } = await lib("lib/bridge/txStatus.ts"); assert.match(stuckAdvice("relaydepository"), /support\.relay\.link/); assert.match(stuckAdvice("across"), /with Across.*help\.li\.fi/);
}));

test("The bridge still owes 0.5 ETH and is only busy: the card stays; another account does not see it", () => older(async (p) => {
  const sent = Math.floor(Date.now() / 1000) - 3600, hash = number();
  p.open.lifi = { transfers: [{ status: "PENDING", tool: "across", sending: { txHash: hash, chainId: 8453, amount: String(ETH / 2n), timestamp: sent, token: { symbol: "ETH", decimals: 18 } }, receiving: { chainId: 57073, token: { symbol: "ETH", decimals: 18 } } }] };
  const u = p.show((await lib("components/inkpad/bridge/OlderOpen.tsx")).OlderOpen, { onHistory: none }), there = () => /Stuck 0\.5 ETH/.test(u.text());
  await u.until(there, "what is open"); const again = () => u.click(u.button("refresh"), 40);
  p.down = ["lifi"]; await again(); assert.ok(there(), "LI.FI is busy"); p.down = ["lifi", "relay"]; await again(); assert.ok(there(), "both are"); p.down = ["server"]; await again(); assert.ok(there(), "the site is");
  wallet.address = FRIEND; await u.show({}); assert.ok(!there(), "another account"); wallet.address = ME; p.down = []; await u.show({}); await u.until(there, "back again");
  p.open.lifi = { transfers: [] }; await again(); assert.ok(!there(), "it has arrived");
}));

test("A pair that only LI.FI carries: the route is still there after hours of looking at it, and the button still works", async () => {
  const R = await B("race"); let now = 0, timers = []; const asked = [], left = () => 70 - asked.filter((t) => now - t < 7_200_000).length;
  const later = (ms, f) => { const t = { at: now + ms, f }; timers.push(t); return () => { timers = timers.filter((x) => x !== t); }; }, beat = () => new Promise((r) => setImmediate(r));
  const run = async (ms) => { const end = now + ms; for (;;) { await beat(); const t = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0]; if (!t) break; timers = timers.filter((x) => x !== t); now = Math.max(now, t.at); t.f(); } now = end; await beat(); };
  const says = { other: false }, bridge = (by) => ({ by, serves: () => true, ask: async (a) => (by === "lifi" || says.other ? { by, via: by, key: T.keyOf(a), out: by === "lifi" ? a.amount : (a.amount * 9n) / 10n, least: a.amount / 2n, seconds: 3, fee: null, tx: {}, spender: null } : { by, why: "none", key: T.keyOf(a) }) });
  const open = () => { timers = []; asked.length = 0; const q = new R.Quotes({ bridges: ["across", "lifi"].map(bridge), worth: { out: () => null, gas: () => null }, now: () => now, later, visible: () => true, lifiLeft: left, lifiAsked: () => asked.push(now) }); q.want({ ...INTO, amount: ETH, owner: ME, recipient: ME }); return q; };
  const q = open(); await run(3_000);
  for (let minute = 1; minute <= 240; minute++) { await run(60_000); assert.equal(q.get().state, "route", `gone after ${minute} minutes`); assert.ok(left() > 0, `no question is left for the press after ${minute} minutes`); }
  // where another bridge has a route as well, a third of the questions is kept for the pairs without one
  says.other = true; const two = open(); await run(3_600_000); assert.equal(left(), 25); assert.equal(two.get().state, "route");
});

test("The Solana card, left open: nothing is asked while nobody looks, and one busy answer does not take the figure away", () => older(async (p) => {
  const u = p.show(Sol, { out: false, onBack: none, onHistory: none }), field = () => u.find((n) => n.type === "input"), asks = () => p.asked.filter((x) => x === "transfer").length, there = () => u.button("Bridge to Ink") && !u.button("Bridge to Ink").props.disabled;
  await u.put(field(), "0.1", 20); await u.until(there, "the figure");
  tab.hidden = true; let n = asks(); await u.settle(300); assert.equal(asks(), n, "asked in a hidden tab (two and a half minutes)");
  tab.hidden = false; p.later += 150_000; happens("visibilitychange"); await u.until(() => asks() === n + 1, "asked once on return"); assert.ok(there());
  p.busy = true; n = asks(); await u.until(() => { assert.ok(there(), `the figure is gone: ${u.text()}`); return asks() >= n + 2; }, "asked again by itself"); assert.doesNotMatch(u.text(), /Too many/);
  p.later += 130_000; await u.until(() => /Too many requests/.test(u.text()), "after two minutes without an answer it is said"); assert.ok(u.button("Relay is busy. Asking again"), "a bridge that is busy is not \"no route\"");
  p.busy = false; await u.until(there, "and it comes back by itself"); p.busy = true; await u.put(field(), "0.2", 20); await u.until(() => /Too many requests/.test(u.text()), "refused at once"); p.busy = false; await u.until(there, "that one too");
  assert.match(u.text(), /at least 0\.00/, "what Relay promises stands beside what it expects");
}, 500));

/** The site's own server as it is, with Relay behind it: `p.tired` "site" = it has no time for the site's address, "all" = for nobody. Its answers are recordings. */
const behind = (p, S) => {
  const inner = globalThis.fetch, say = (x, status = 200) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json" } }); p.told = []; p.tired = ""; p.price = (x) => x;
  globalThis.fetch = async (url, init) => {
    const u = String(url), b = init?.body ? JSON.parse(init.body) : {};
    if (/\/chains$/.test(u)) return say({ chains: REC.solana.chains });
    if (/getLatestBlockhash/.test(String(init?.body))) return say({ result: { value: { blockhash: "EkSnNWid2cvwEVnVx9aBqawnmiCNiDgp3gUdkDPTKN1N", lastValidBlockHeight: 100 } } });
    if (u.includes("/api/relay") && b.op === "transfer") try { return say({ quote: await S.quoteRelayTransfer(b) }); } catch (e) { return say({ error: e.message, requote: !!e.requote, ...(e.ask ? { ask: e.ask } : {}) }, e.status ?? 400); }
    const door = /api\.relay\.link\/(quote|price)/.exec(u)?.[1]; if (!door) return inner(url, init);
    const mine = init.credentials === "omit"; p.told.push(`${mine ? "page" : "site"} ${door}`); if (p.tired === "all" || (p.tired === "site" && !mine)) return say({ message: "Too many requests" }, 429); if (door === "quote") return say(REC.solana.in);
    const x = structuredClone(fix("price")["solana-in"].body), now = REC.solana.in.details; for (const side of ["currencyIn", "currencyOut"]) Object.assign(x.details[side], { amount: now[side].amount, minimumAmount: now[side].minimumAmount, amountUsd: now[side].amountUsd }); x.details.currencyIn.amount = b.amount; return say(p.price(x)); // (the same figure as the quote: the two recordings are of different days)
  };
  return () => { globalThis.fetch = inner; };
};
const solCard = async (p) => { const u = p.show(Sol, { out: false, onBack: none, onHistory: none }); await u.put(u.find((n) => n.type === "input"), "0.1", 20); return u; }, ready = (u) => { const b = u.button("Bridge to Ink"); return b && !b.props.disabled ? b : null; };

test("The Solana card while Relay has no time for the site: the visitor's own browser asks, and the site checks that answer", () => older(async (p) => {
  const S = await lib("lib/server/relay.ts"), off = behind(p, S); try {
    p.later = 60_000; p.tired = "site"; const u = await solCard(p); await u.until(() => ready(u), "a figure"); assert.deepEqual(p.told, ["site price", "page price"]); assert.match(u.text(), /at least 0\.003748/); p.told.length = 0;
    await u.click(ready(u), 60); await u.until(() => p.signed === 1, "the wallet signs"); assert.deepEqual(p.told, ["site quote", "page quote"]);
  } finally { off(); }
}));

test("The Solana card while Relay has no time for anybody: the figure stays, the press waits and says so; a transfer that was changed meanwhile is not sent", () => older(async (p) => {
  const S = await lib("lib/server/relay.ts"), off = behind(p, S); try {
    p.later = 120_000; const u = await solCard(p); await u.until(() => ready(u), "a figure"); p.tired = "all"; await u.click(ready(u), 30); await u.until(() => u.button("Relay is busy. Asking again…"), "it waits"); assert.equal(p.signed, 0);
    await u.put(u.find((n) => n.type === "input"), "0.05", 20); await u.until(() => /The transfer was changed, so nothing was sent\./.test(u.text()), "nothing is sent for the old amount", 8_000); assert.equal(p.signed, 0); assert.doesNotMatch(u.text(), /No route/);
    p.tired = ""; await u.put(u.find((n) => n.type === "input"), "0.1", 20); await u.until(() => ready(u), "a figure again"); p.tired = "all"; await u.click(ready(u), 30); await u.until(() => u.button("Relay is busy. Asking again…"), "it waits"); p.tired = ""; p.later += 30_000; await u.until(() => p.signed === 1, "signed, without another press", 8_000);
  } finally { off(); }
}));

test("The Solana card: a trade that loses a quarter is asked for twice, one that loses more than half is not made", () => older(async (p) => {
  const S = await lib("lib/server/relay.ts"), off = behind(p, S), part = (n) => (x) => { const o = x.details.currencyOut; Object.assign(x.details.currencyIn, { amountUsd: "100" }); Object.assign(o, { amountUsd: String(n) }); return x; }; try {
    p.later = 180_000; p.price = part(75); const u = await solCard(p), note = () => u.find((n) => n.props?.["data-ink-lost"]); await u.until(() => ready(u) && note(), "a figure with a note"); assert.match(u.text(note()), /You send \$100 and get about \$75 worth/);
    await u.click(ready(u), 60); assert.equal(p.told.filter((x) => /quote/.test(x)).length, 0, "the first press only says it"); await u.until(() => u.button("Bridge anyway, lose about 25%"), "the second one");
    p.price = part(40); await u.put(u.find((n) => n.type === "input"), "0.2", 20); const b = await u.until(() => u.button("This transfer is blocked"), "blocked"); assert.ok(b.props.disabled); assert.match(u.text(note()), /blocked: you would send \$100 and get about \$40/); assert.equal(p.signed, 0);
  } finally { off(); }
}));

test("\"clear\" on the older transfers: what has ended goes, what is still under way stays and is followed on", () => older(async (p) => {
  const one = (id, amount, status, more = {}) => HIS.recordBridge({ id, engine: "relay", fromChain: "Solana", fromSymbol: "SOL", toChain: "Ink", toSymbol: "ETH", amount, status, state: status === "done" ? "done" : "delivering", stateAt: Date.now(), srcHash: id, requestId: number(), srcChainId: SOLANA, dstChainId: 57073, ...more });
  one("a", "50", "pending"); one("b", "3", "done"); one("c", "7", "pending", { at: Date.now() - 20 * DAY });
  const u = p.show((await lib("components/BridgeHistory.tsx")).BridgeHistory); await u.settle(20); for (const x of ["50 SOL", "3 SOL", "7 SOL"]) assert.ok(u.text().includes(x), x);
  await u.click(u.button("clear"), 30); assert.match(u.text(), /50 SOL/); assert.doesNotMatch(u.text(), /3 SOL|7 SOL/); assert.equal(HIS.loadBridgeHistory().length, 1);
}));

test("From the press to the wallet's window: what does not hang on the bridge's answer is asked beside it, once", () => onPage(async (p, show) => {
  sessionStorage.setItem("inklauncher:bridge:amount", "0.5"); const u = show(Form, { pair: INTO, setPair() {}, onSent() {}, onSolana() {}, onTouch() {} });
  await u.until(() => can(u, "Bridge 0.5 ETH"), "a route"); await u.settle(60);
  const asked = [], says = p.across; let answer; const held = new Promise((r) => { answer = r; }); p.down = (id, q) => { asked.push(q.method); return false; }; p.across = async (a) => { await held; return says(a); };
  await u.click(can(u, "Bridge 0.5 ETH"), 60); const beside = asked.splice(0);
  for (const m of ["eth_getBlockByNumber", "eth_getTransactionCount", "eth_getCode"]) assert.ok(beside.includes(m), `${m} waits for the bridge; asked so far: ${beside.join(" ")}`);
  assert.equal(p.windows.length, 0); answer(); await u.until(() => p.windows.length === 1, "the wallet"); assert.ok(asked.includes("eth_estimateGas"), "the exact transaction is tried"); assert.ok(!asked.includes("eth_getTransactionCount") && !asked.includes("eth_getCode"), `asked twice: ${asked.join(" ")}`);
  // the same for what the bridge may take of a coin
  const a = { ...INTO, coin: of(8453, "USDC"), get: of(57073, "USDC"), amount: 5_000_000n, owner: ME, recipient: ME }, reads = () => asked.filter((m) => m === "eth_call").length; p.calls[`${a.coin.toLowerCase()}:0xdd62ed3e`] = word("0x7");
  asked.length = 0; W.lookAhead(a, FRIEND); assert.equal(await W.mayTake(a, FRIEND), 7n); const n = reads(); assert.equal(await W.mayTake(a, FRIEND), 7n); assert.equal(reads(), n); assert.equal(await W.mayTake(a, THIEF), 7n); assert.ok(reads() > n, "another spender is asked for itself");
}));

test("The bridge on the page brings 2% less at the press, another one does not: the wallet opens with that one, in the same press", async () => {
  const R = await B("race"), a = { ...INTO, amount: ETH, owner: ME, recipient: ME }, key = T.keyOf(a), brings = { across: 99_900n, relay: 99_000n, lifi: 99_885n }, asked = [];
  const bridge = (by) => ({ by, serves: () => true, ask: async () => { asked.push(by); const out = (ETH * brings[by]) / 100_000n; return { by, via: by, key, out, least: out, seconds: 3, fee: null, gas: null, spender: null, tx: { to: FRIEND, data: "0x", value: ETH }, ref: null, mark: null, till: null }; } });
  const press = async (change) => {
    const q = new R.Quotes({ bridges: ["across", "relay", "lifi"].map(bridge), worth: { out: () => null, gas: () => null }, now: () => performance.now(), later: (ms, f) => { const t = setTimeout(f, ms / 20); return () => clearTimeout(t); }, visible: () => true, lifiLeft: () => 70, lifiAsked() {} }), was = { ...brings };
    q.want(a); await new Promise((r) => setTimeout(r, 120)); assert.equal(q.get().best.by, "across"); const shown = q.get().best; Object.assign(brings, change); asked.length = 0; q.pause(true); const opened = [];
    const end = await SEND.press(a, shown, { now: () => performance.now(), time: () => T0, id: () => "x", tab: () => "t", key: () => key, fresh: (x, skip, good) => q.fresh(x, skip, good), allowance: async () => 0n, approve: async () => {}, trial: async () => ({ ok: true, gas: 1n, block: 1n, nonce: 1, before: 0n }),
      open: async (x, r, gas, on) => { on(); opened.push(r.by); return h(1); }, isNo: () => false, notSent: () => false, keep() {}, tell() {}, say() {} });
    q.stop(); Object.assign(brings, was); return { end: end.k, by: end.route?.by ?? opened[0], asked: [...asked] };
  };
  assert.deepEqual(await press({ across: 97_900n }), { end: "sent", by: "lifi", asked: ["across", "lifi", "relay"] });
  assert.deepEqual(await press({ across: 97_900n, lifi: 98_500n }), { end: "worse", by: "relay", asked: ["across", "lifi", "relay"] }, "nobody keeps the figure: the best of them is the new one");
  assert.deepEqual(await press({}), { end: "sent", by: "across", asked: ["across"] });
});

test("Several: a long sum still to send stays inside its pill, on the smallest phone too", () => {
  const css = readFileSync(path.join(WEB, "app/(inkpad)/ink/ink-bridge.css"), "utf8"), rule = (part) => new RegExp(`\\.ib-many ${part.replace(/[.:-]/g, "\\$&")} \\{([^}]*)\\}`, "g"), all = (part) => [...css.matchAll(rule(part))].map((m) => m[1]);
  const [wide, narrow] = all(".ib-facts"), shares = [...(wide ?? "").matchAll(/minmax\(([^,]+), ([\d.]+)fr\)/g)].map((m) => [m[1], +m[2]]);
  assert.deepEqual(shares, [["0", 1.5], ["max-content", 1], ["max-content", 0.8]], "the sum has the most room, and the dollars are never narrower than they are long");
  assert.match(all(".ib-fact b").join(), /flex-wrap: wrap/, "the coin's name goes under the figure before it leaves the pill");
  assert.match(narrow ?? "", /repeat\(2,/); assert.match(all(".ib-fact:first-child").join(), /grid-column: 1 \/ -1/);
});

test("LI.FI says 1,400 USDC for 100 USDT: that figure is never on the page, and its good answer over the same way is", async () => {
  const R = await B("race"), real = fix("zksync"), shown = async (name) => {
    const x = real[name], a = askOf(x), q = new R.Quotes({ bridges: [{ by: "lifi", serves: () => true, ask: async () => L.readLifi(a, x.status, x.body) }], worth: { out: () => null, gas: () => null }, now: () => performance.now(), later: (ms, f) => { const t = setTimeout(f, ms / 100); return () => clearTimeout(t); }, visible: () => true, lifiLeft: () => 70, lifiAsked() {} });
    q.want(a); await new Promise((r) => setTimeout(r, 60)); const v = q.get(); q.stop(); return v.best && Number(v.best.out) / 1e6;
  };
  assert.equal(await shown("lifi-100-usdt"), null); assert.equal(await shown("lifi-20-usdt"), 19.911878);
});

test("ETH from zkSync goes over Across too: its front contract there has another address", () => {
  const x = fix("zksync")["across-eth"], a = askOf(x), r = A.readAcross(a, x.status, x.body);
  assert.equal(r.why, undefined, r.note); assert.equal(r.out, 9987782362953634n);
  const other = structuredClone(x.body); other.swapTx.to = FRIEND; assert.equal(A.readAcross(a, 200, other).why, "bad");
});

test("The same amount again, while the first one never got out of the wallet: the button leads to that one instead of \"Already on its way\"", () => onPage(async (p, show) => {
  let opened = ""; sessionStorage.setItem("inklauncher:bridge:amount", "0.5"); const first = { from: INTO.from, coin: INTO.coin, to: INTO.to, get: INTO.get, amount: String(ETH / 2n), owner: ME, recipient: ME, askedAt: Date.now() - 1_200_000, absent: true };
  for (const s of [{ id: "a", at: "unknown", hash: null }, { id: "b", at: "sent", hash: h(9), sentAt: Date.now() - 1_190_000 }]) {
    localStorage.clear(); E.book.list = []; E.book.add(made({ ...first, ...s })); const u = show(Form, { pair: INTO, setPair() {}, onSent(id) { opened = id; }, onSolana() {}, onTouch() {} });
    await u.click(await u.until(() => can(u, "See the last one"), "the way to the first one")); assert.equal(opened, s.id); assert.equal(p.windows.length, 0); u.close();
  }
}));

// ---- the third look (2026-12-23) ---------------------------------------------------------------------------------------------------
const nap = (ms) => new Promise((r) => setTimeout(r, ms)), bigOf = (u) => u.find((n) => n.type === "button" && /ib-go/.test(n.props.className ?? "")), goOf = (u) => u.text(bigOf(u)), sayOf = (u) => u.text(u.find((n) => /^ib-say/.test(n.props?.className ?? "")));
const NO = () => Promise.reject(Object.assign(new Error("User rejected the request."), { code: 4001 })), asks = (more = {}) => ({ ...INTO, amount: ETH / 10n, owner: ME, recipient: ME, ...more }), figure = (a) => { const q = A.readAcross(a, 200, acrossSays(a)); return { out: q.out, least: q.least }; };
const form = (show, typed, more = {}) => { sessionStorage.setItem("inklauncher:bridge:amount", typed); return show(Form, { pair: INTO, setPair() {}, onSent() {}, onSolana() {}, onTouch() {}, ...more }); }, until = async (is) => { for (let n = 0; !is() && n < 400; n++) await nap(100); assert.ok(is()); };
/** navigator.locks as a browser has it: one is held until its promise ends, or until its page is gone. */
const locks = () => { const held = new Set(); Object.defineProperty(navigator, "locks", { configurable: true, value: { request: async (name, f) => { held.add(name); try { return await f(); } finally { held.delete(name); } }, query: async () => ({ held: [...held].map((name) => ({ name })) }) } }); return held; };
/** Relay's answer for a chain's own ETH: a recorded one with this ask's figures in it (its number is made again, as Relay makes it). */
const relaySays = (a, keeps) => {
  const x = structuredClone(fix("relay")["base-ink-eth"].body), o = x.protocol.v2.orderData, NAME = Y.RELAY_NAME, out = (a.amount * (10_000n - keeps)) / 10_000n, least = out - out / 500n, till = Math.round(Date.now() / 1000) + 7 * 86_400;
  Object.assign(o.inputs[0].payment, { chainId: NAME[a.from], currency: ZERO, amount: String(a.amount) }); o.inputs[0].refunds = [[a.from, a.owner], [a.to, a.recipient]].map(([c, r], i) => ({ ...o.inputs[0].refunds[i], chainId: NAME[c], recipient: r, currency: ZERO, deadline: till }));
  Object.assign(o.output, { chainId: NAME[a.to], deadline: till }); Object.assign(o.output.payments[0], { recipient: a.recipient, currency: ZERO, minimumAmount: String(least), expectedAmount: String(out) });
  const id = Y.orderId(o), step = x.steps.find((s) => s.kind === "transaction"), d = step.items[0].data; step.requestId = id;
  Object.assign(d, { chainId: a.from, value: String(a.amount), data: `0x49290c1c${encodeAbiParameters(parseAbiParameters("address, bytes32"), [a.owner, id]).slice(2)}` }); x.details.currencyOut.amount = String(out); return x;
};
/** Its price for the same: a recorded one with this ask's figures. */
const priceSays = (a, keeps) => {
  const x = structuredClone(fix("price")["base-ink-eth"].body), d = x.details, out = (a.amount * (10_000n - keeps)) / 10_000n;
  d.recipient = a.recipient; Object.assign(d.currencyIn.currency, { chainId: a.from, address: ZERO }); d.currencyIn.amount = String(a.amount); Object.assign(d.currencyOut.currency, { chainId: a.to, address: ZERO }); Object.assign(d.currencyOut, { amount: String(out), minimumAmount: String(out - out / 500n) }); return x;
};
/** Relay answers too, `p.relay` hundredths of a percent for itself: its price always, a quote only while it is not `p.tired` ("page": this
 *  browser's address has had its share, "all": the site's as well). `p.told` is what it was asked. */
const withRelay = (p) => {
  const inner = globalThis.fetch, say = (x, status = 200) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json" } }); p.told = [];
  globalThis.fetch = async (u, i) => {
    const url = String(u?.url ?? u), door = /api\.relay\.link\/(quote|price)/.exec(url)?.[1] ?? (url.endsWith("/api/ink-bridge") ? "site" : null); if (!door) return inner(u, i);
    const b = JSON.parse(i.body), a = door === "site" ? { ...b, amount: BigInt(b.amount) } : { from: b.originChainId, to: b.destinationChainId, amount: BigInt(b.amount), owner: b.user, recipient: b.recipient }; p.told.push(door);
    if (door === "price") return say(priceSays(a, p.relay)); if (door === "quote") return p.tired ? say({}, 429) : say(relaySays(a, p.relay)); return say(p.tired === "all" ? { status: 429, body: null } : { status: 200, body: relaySays(a, p.relay) });
  };
};

test("Relay paid a refund out on Ink, to the recipient: the list does not pay that wallet again, and says what it got", () => onPage(async (p, show) => {
  const t = Date.now() - 5 * MIN, back = { chain: 57073, coin: ZERO, units: String(ETH / 100n) }, was = { group: "g", row: 0, recipient: W1, by: "relay", via: "Relay", ref: h(7), mark: null, at: "refunded", hash: h(1), askedAt: t, sentAt: t, minedAt: t, endedAt: t + MIN, refund: h(3) };
  const u = several(show, `${W1} 0.01\n${W2} 0.02`); E.book.add(made({ id: "r", ...was, back })); await u.settle(60);
  assert.match(rowsOf(u)[0], /0\.01 to 0\.01 ETH ?Paid out$/);
  await u.click(await u.until(() => can(u, "Go on with 1 left"), "only the other one")); await u.until(() => p.windows.length === 1 && !E.runner.get().on, "the end of the run");
  assert.deepEqual(E.book.all().filter((s) => s.id !== "r").map((s) => s.recipient), [W2]);
  // nobody saw where Relay's went: the recipient may have it. Back with who sent it, or sent to oneself: free to be made again
  for (const [free, o] of [[false, { back: null }], [true, { back: { chain: 8453, coin: ZERO, units: "1" } }], [true, { back: null, by: "across" }], [true, { back, recipient: ME }]]) assert.equal(SENT.free(made({ ...was, ...o })), free, JSON.stringify({ ...o, back: o.back?.chain }));
}));

test("A list paid half way goes on from another account, or from another network: nobody is paid twice, and the page says who was paid", async () => {
  for (const how of ["account", "network"]) await onPage(async (p, show) => {
    p.answer = () => (p.windows.length === 3 ? NO() : h(p.windows.length));
    const u = several(show, `${W1} 0.01\n${W2} 0.02\n${W3} 0.03`); await u.click(await u.until(() => can(u, "Send to 3 wallets"), "the button")); await u.until(() => p.windows.length === 3 && !E.runner.get().on, "two paid, the third refused"); await u.settle(60);
    p.answer = () => h(p.windows.length); const link = (x) => wagmiConfig.setState((s) => ({ ...s, ...(x.chainId ? { chainId: x.chainId } : {}), connections: new Map([...s.connections].map(([k, c]) => [k, { ...c, ...x }])) }));
    if (how === "account") { p.me = wallet.address = FRIEND; E.nowOwner(() => FRIEND); link({ accounts: [FRIEND] }); await u.show({ owner: FRIEND }); } else { wallet.chainId = 1; link({ chainId: 1 }); await u.show({ pair: { ...INTO, from: 1 }, walletChain: 1 }); }
    // (the two may still be on their way at this moment: then they keep that word, and are not paid again either)
    for (const s of E.book.all().filter((x) => x.hash)) E.book.tell(s.id, { t: "mined", hash: s.hash, ok: true, now: Date.now() });
    const third = await u.until(() => can(u, "Only the 1 left"), "only the third one"); assert.match(rowsOf(u)[0], /ETH on \w+ \d+ ?Paid before$/); await u.click(third); await u.until(() => p.windows.length === 4 && !E.runner.get().on, "the end of the run");
    const paid = E.book.all().filter((s) => s.at !== "dropped").map((s) => s.recipient); assert.deepEqual([...paid].sort(), [W1, W2, W3], how);
  });
});

test("\"Paid before\" is said only of money that is gone; one that was not sent, or comes back, has the big button", () => onPage(async (p, show) => {
  const gone = { at: "unknown", absent: true, sentAt: null }, there = (id) => ({ at: "arrived", hash: h(id) }), list = `${W1} 0.01\n${W2} 0.015\n${W3} 0.01`; // (the second line says another amount by now)
  for (const [o, word, button] of [[gone, "Not sent", "See the one not sent"], [{ at: "sent", hash: h(2), absent: true }, "Not sent", "See the one not sent"], [{ at: "refunding", hash: h(2), seen: true }, "Coming back", "See the one coming back"]]) for (const days of [0, 2]) {
    E.book.list = []; localStorage.removeItem("inklauncher:bridge:v1"); const t = Date.now() - 60 * MIN - days * DAY; let opened = "";
    for (const [id, recipient, x] of [["1", W1, there("1")], ["2", W2, { amount: String(ETH / 50n), ...o }], ["3", W3, there("3")]]) E.book.add(made({ id, group: "g", row: id - 1, recipient, askedAt: t, sentAt: t, ...x }));
    const u = several(show, list, "g", { onOpen: (id) => { opened = id; } }), all = days ? "New list with all 3" : "New list"; await u.settle(60);
    assert.deepEqual(rowsOf(u).map((r) => r.match(/(Arrived|Paid before|Not sent|Coming back)$/)?.[0]), days ? ["Paid before", word, "Paid before"] : ["Arrived", word, "Arrived"], `${word}, ${days} days`);
    assert.equal(goOf(u), button); assert.ok(can(u, all), "a new list only as the small button"); await u.click(bigOf(u)); assert.equal(opened, "2");
    if (o === gone) { E.book.tell("2", { t: "letGo", now: Date.now() }); await u.until(() => can(u, days ? "Only the 1 left" : "Go on with 1 left"), "it can be paid once the person let it go"); }
    u.close();
  }
  // the same transfer made by hand before, which never got out of the wallet
  E.book.list = []; localStorage.removeItem("inklauncher:bridge:v1"); let opened = ""; E.book.add(made({ id: "hand", recipient: W1, askedAt: Date.now() - 30 * MIN, ...gone }));
  const u = several(show, `${W1} 0.01\n${W2} 0.02`, "other", { onOpen: (id) => { opened = id; } }); await u.click(await u.until(() => can(u, "See the last one"), "the way to it")); assert.deepEqual([opened, p.windows.length], ["hand", 0]);
}));

test("The wallet never answers and the person leaves the card: that one is looked for, and another amount has its price at once", () => onPage(async (p, show) => {
  locks(); p.answer = () => new Promise(() => {}); const close = E.open(); await nap(3_000); let sent = ""; const more = { onSent: (id) => { sent = id; } };
  let u = form(show, "0.1", more); await u.click(await u.until(() => can(u, "Bridge 0.1 ETH"), "a route")); await u.until(() => E.book.all()[0]?.at === "asking", "the wallet is open");
  u.close(); assert.equal(E.book.all()[0].at, "unknown");
  u = form(show, "0.1", more); await u.until(() => /^(Checking|See) the last one$/.test(goOf(u)), "the same one is held back");
  await u.put(u.find((n) => n.type === "input" && "data-ink-bridge-amount" in n.props), "0.2", 30); await u.until(() => can(u, "Bridge 0.2 ETH"), "a price for another amount");
  close(); delete navigator.locks; assert.equal(sent, "");
}));

test("A tab was closed while its wallet was open: the page looks for that transfer on the chain, in a new tab and in one that was open all the time", () => onPage(async () => {
  const s = made({ id: "x", tab: "the closed tab", at: "asking", askedAt: Date.now() - 60_000 }), put = () => localStorage.setItem("inklauncher:bridge:v1", JSON.stringify([s])), held = locks(), its = "inklauncher:bridge:asking:x";
  const see = async (name, then) => { put(); const X = await page(name), close = X.open(); await nap(4_000); const at = [X.book.all()[0].at]; if (then) { then(); await nap(4_000); at.push(X.book.all()[0].at); } close(); return at.join(" "); };
  held.add(its); assert.equal(await see("beside it", () => { held.clear(); happens("visibilitychange"); }), "asking unknown", "left alone as long as its wallet is open over there");
  assert.equal(await see("after it"), "unknown");
  delete navigator.locks; assert.equal(await see("cannot tell"), "asking", "a browser that cannot tell: not before ten minutes"); s.askedAt -= 600_000; assert.equal(await see("ten minutes later"), "unknown");
}));

test("Several in a row: the count written down is the chain's own; one that hangs behind another is never called unsent for good by the page", () => onPage(async (p) => {
  p.said = (id, q) => (q.method === "eth_getTransactionCount" ? (q.params[1] === "latest" ? "0x5" : "0x7") : undefined); const a = asks();
  assert.equal((await W.tryOut(a, { ...A.readAcross(a, 200, acrossSays(a)), till: null })).nonce, 5, "too low is found out later, too high would say \"nothing was sent\" of one that was");
  // the second of a list stands behind the first; its fee is too low, and no node has it: 35 minutes
  const s = made({ id: "b", group: "g", row: 1, recipient: W2, at: "sent", hash: h(2), nonce: 5, sentAt: T0 }), book = bookOf(s), w = { now: T0, count: 6 }, plan = { group: "g", ...INTO, owner: ME, rows: [{ line: 2, recipient: W2, amount: BigInt(s.amount) }] };
  await wait(book, w, 35 * MIN); const end = book.all()[0]; assert.deepEqual([end.at, end.absent, MANY.left(plan, book.all()).length], ["sent", true, 0]); assert.match(said(end, w.now), /^Not on Base\. Your ETH is still in your wallet\.$/);
}));

test("A wallet that wakes up late: its window does not open for a page that was left, and never at an old price", async () => {
  await onPage(async (p) => {
    let wake, stage = "", on; p.awake = new Promise((r) => { wake = r; }); const a = asks(); on = T.keyOf(a);
    const go = E.send(a, figure(a), { key: () => on, say: (s) => { stage = s; } }); await until(() => stage === "wallet"); on = null; wake(); assert.deepEqual([(await go).k, p.windows.length], ["changed", 0]);
    // nor for an approval
    await assert.rejects(W.approve({ ...a, coin: of(8453, "USDC") }, FRIEND, 1n, () => { throw new Error("left"); })); assert.equal(p.windows.length, 0);
  });
  const a = asks(), key = T.keyOf(a), run = async (sleeps) => {
    let now = 0, got = 0, n = 0; const ages = [], o = await SEND.press(a, figure(a), { now: () => now, time: () => 0, id: () => "x", tab: () => "t", key: () => key, fresh: async () => { got = now; return A.readAcross(a, 200, acrossSays(a)); }, allowance: async () => 0n, approve: async () => {}, trial: async () => ({ ok: true, gas: 1n, block: 1n, nonce: 1, before: 0n }),
      held: () => false, open: async (x, r, gas, opened) => { now += sleeps[n++] ?? sleeps.at(-1); opened(); ages.push(now - got); return h(1); }, isNo: () => false, notSent: () => false, keep() {}, tell() {}, say() {} });
    return { end: o.k, ages, turns: n };
  };
  assert.deepEqual(await run([600_000, 200]), { end: "sent", ages: [200], turns: 2 }, "ten minutes: a new price, without another press");
  const never = await run([600_000]); assert.deepEqual([never.end, never.ages], ["none", []]); assert.ok(never.turns < 6, "and not for ever");
});

test("The same list in two tabs: a wallet the other one has paid, or is paying with another amount, is not asked for here", async () => {
  for (const other of [{ at: "crossing", hash: h(9), rev: 3 }, { at: "asking", amount: String(ETH / 50n) }]) await onPage(async (p) => {
    let wake, stage = ""; p.awake = new Promise((r) => { wake = r; }); const a = asks({ amount: ETH / 100n, recipient: W1 }), go = E.send(a, figure(a), { key: () => T.keyOf(a), say: (s) => { stage = s; }, list: { group: "g", row: 0 } }); await until(() => stage === "wallet");
    const t = Date.now(); localStorage.setItem("inklauncher:bridge:v1", JSON.stringify([made({ id: "two", tab: "two", group: "g", row: 0, recipient: W1, askedAt: t, sentAt: t, minedAt: t, ...other })])); wake(); assert.deepEqual([(await go).k, p.windows.length], ["held", 0], other.at);
  });
  // and the list goes on with the rest instead of standing still
  await onPage(async (p, show) => {
    const u = several(show, `${W1} 0.01\n${W2} 0.02`); await u.until(() => can(u, "Send to 2 wallets"), "the button"); let wake; p.awake = new Promise((r) => { wake = r; });
    await u.click(bigOf(u)); await u.until(() => E.runner.get().stage === "wallet", "the wallet"); const t = Date.now(); localStorage.setItem("inklauncher:bridge:v1", JSON.stringify([made({ id: "two", tab: "two", group: "g", row: 0, recipient: W1, at: "crossing", hash: h(9), askedAt: t, sentAt: t, minedAt: t })]));
    wake(); await u.until(() => p.windows.length === 1 && !E.runner.get().on, "the second one"); assert.deepEqual([Number(p.windows[0].value) / 1e18, E.runner.get().halt], [0.02, null]);
  });
});

test("Both bridges are dearer for a moment at the press: the page goes back to the better one as soon as it is as good as before", () => onPage(async (p, show) => {
  p.relay = 10n; withRelay(p); const u = form(show, "0.5"); await u.until(() => can(u, "Bridge 0.5 ETH") && E.quotes.get().routes.length === 2, "two routes"); assert.equal(E.quotes.get().best.by, "across");
  p.keeps = 150n; p.relay = 100n; await u.click(can(u, "Bridge 0.5 ETH")); await u.until(() => /^Now/.test(goOf(u)), "a new figure"); p.keeps = 5n;
  const real = performance.now.bind(performance); let shift = 0; performance.now = () => real() + shift; try { for (let n = 0; n < 4; n++) { shift += 12_000; await nap(12_500); } await u.settle(60); } finally { performance.now = real; }
  await u.click(await u.until(() => can(u, /^(Now|Bridge)/), "the button")); await u.until(() => p.windows.length === 1, "the wallet"); assert.equal(E.book.all()[0].by, "across");
}));

const noAcross = (p) => { p.across = () => new Response(JSON.stringify({ code: "ROUTE_NOT_FOUND", message: "No route" }), { status: 400, headers: { "content-type": "application/json" } }); };
test("Only Relay carries it and this visitor has asked too often: the page has its figure all the same, and the press goes through the site", () => onPage(async (p, show) => {
  p.relay = 10n; p.tired = "page"; withRelay(p); noAcross(p); const u = form(show, "0.5"); await u.until(() => can(u, "Bridge 0.5 ETH"), "a figure");
  const real = performance.now.bind(performance); let shift = 0; performance.now = () => real() + shift; try { for (let n = 0; n < 4; n++) { shift += 12_000; await nap(12_500); } } finally { performance.now = real; }
  assert.ok(can(u, "Bridge 0.5 ETH")); assert.ok(p.told.length >= 3 && p.told.every((x) => x === "price"), `the scarce question is kept for the press: ${p.told}`);
  p.told.length = 0; await u.click(can(u, "Bridge 0.5 ETH")); await u.until(() => p.windows.length === 1, "the wallet"); assert.deepEqual(p.told, ["quote", "site"]); assert.equal(E.book.all()[0].by, "relay");
}));

test("Only Relay carries it and it has no time for anybody: the press waits, says so and has a way out; once Relay answers the wallet opens", () => onPage(async (p, show) => {
  p.relay = 10n; p.tired = "all"; withRelay(p); noAcross(p); let u = form(show, "0.5"); await u.click(await u.until(() => can(u, "Bridge 0.5 ETH"), "a figure"));
  await u.until(() => goOf(u) === "Waiting for the bridge", "the page says what it waits for"); assert.ok(can(u, "The bridge is busy. Asking again. Stop waiting")); assert.equal(p.windows.length, 0);
  p.tired = ""; await u.until(() => p.windows.length === 1, "the wallet, without another press"); assert.equal(E.book.all().length, 1); assert.doesNotMatch(u.text(), /Asking again/); u.close();
  // the way out: nothing is asked any more, and nothing was sent
  E.book.list = []; localStorage.removeItem("inklauncher:bridge:v1"); p.tired = "all"; u = form(show, "0.4"); await u.click(await u.until(() => can(u, "Bridge 0.4 ETH"), "a figure")); await u.click(await u.until(() => can(u, /Stop waiting/), "the way out"));
  await u.until(() => can(u, "Bridge 0.4 ETH"), "the button is back"); p.told.length = 0; await nap(60_000); assert.ok(p.told.every((x) => x === "price"), `asked on after it was stopped: ${p.told}`); assert.deepEqual([p.windows.length, E.book.all().length], [1, 0]);
  // nobody stops it: it ends by itself, and says who was busy and that nothing left
  await u.click(can(u, "Bridge 0.4 ETH")); await u.until(() => /Relay is busy just now, and no other bridge takes this pair\. Nothing was sent\. Try again in a minute\./.test(u.text()), "the end of it", 8_000); assert.ok(can(u, "Bridge 0.4 ETH")); assert.equal(p.windows.length, 1);
}));

test("A transfer that loses a good part of the money is asked for twice, one that loses half is not made", () => onPage(async (p, show) => {
  p.keeps = 2_200n; const u = form(show, "0.3"), note = () => u.find((n) => n.props?.["data-ink-lost"]), press = await u.until(() => can(u, "Bridge 0.3 ETH"), "a figure");
  assert.equal(note()?.props["data-ink-lost"], "ask"); assert.match(u.text(note()), /You lose about 22% on the way\. A smaller amount, or another coin, can cost less\.|You send \$[\d,.]+ and get about \$[\d,.]+ worth\./);
  await u.click(press); await u.settle(60); assert.equal(p.windows.length, 0, "the first press only says it"); const twice = await u.until(() => can(u, "Bridge anyway, lose about 22%"), "the second one"); await u.click(twice, 60); assert.equal(p.windows.length, 0, "a double click is one press"); await u.settle(750); await u.click(can(u, "Bridge anyway, lose about 22%")); await u.until(() => p.windows.length === 1, "the wallet");
  u.close(); E.book.list = []; localStorage.removeItem("inklauncher:bridge:v1");
  p.keeps = 6_000n; const v = form(show, "0.35"); await v.until(() => goOf(v) === "This transfer is blocked", "it is blocked"); assert.ok(bigOf(v).props.disabled); assert.match(v.text(), /This transfer is blocked: you would/); assert.equal(p.windows.length, 1);
}));

test("A list: the wallet that loses the most is named, and one press more is asked for", () => onPage(async (p, show) => {
  const says = p.across; p.across = (a) => { p.keeps = a.amount === ETH / 50n ? 3_000n : 5n; return says(a); }; const u = several(show, `${W1} 0.01\n${W2} 0.02`), first = await u.until(() => can(u, "Send to 2 wallets"), "the button");
  assert.match(u.text(u.find((n) => n.props?.["data-ink-lost"])), /^ ?Wallet 2: You send \$80\.00 and get about \$56\.00 worth\./); await u.click(first); await u.settle(60); assert.equal(p.windows.length, 0); await u.until(() => can(u, "Send anyway, lose about 30%"), "the second press"); await u.settle(750);
  await u.click(can(u, "Send anyway, lose about 30%")); await u.until(() => p.windows.length === 2 && !E.runner.get().on, "both are sent"); assert.deepEqual(p.windows.map((x) => Number(x.value) / 1e18), [0.01, 0.02]);
}));

test("A list that only Relay carries, and Relay is busy half way: it waits, and nobody is left out or paid twice", () => onPage(async (p, show) => {
  p.relay = 10n; withRelay(p); noAcross(p); const u = several(show, `${W1} 0.01\n${W2} 0.02`); await u.until(() => can(u, "Send to 2 wallets"), "the button"); assert.ok(p.told.every((x) => x === "price"), "the figures of the lines use up nothing");
  p.answer = () => { p.tired = p.windows.length === 1 ? "all" : ""; return h(p.windows.length); }; await u.click(can(u, "Send to 2 wallets")); await u.until(() => /Bridge is busy/.test(rowsOf(u)[1]), "the second line says so"); assert.ok(can(u, "The bridge is busy. Asking again. Stop waiting"));
  p.tired = ""; await u.until(() => p.windows.length === 2 && !E.runner.get().on, "the end of the run"); assert.deepEqual([p.windows.map((x) => Number(x.value) / 1e18), E.runner.get().halt], [[0.01, 0.02], null]);
}));

test("A list: Across is back at the press and dear, Relay still gives what was shown: Relay takes it, in the same press", () => onPage(async (p, show) => {
  p.relay = 10n; withRelay(p); const across = p.across; p.across = () => new Response("{}", { status: 429 }); const u = several(show, `${W1} 1`); await u.until(() => can(u, "Send to 1 wallet"), "the button");
  p.across = across; p.keeps = 150n; await u.click(bigOf(u)); await u.until(() => !E.runner.get().on, "the end of the run"); assert.deepEqual([p.windows.length, E.book.all()[0]?.by], [1, "relay"]);
}));

test("\"Stop waiting\", and then the person does press \"Reject\": nothing is left of it, and the same transfer is free", () => onPage(async (p, show) => {
  let say; p.answer = () => new Promise((_, no) => { say = no; }); const u = form(show, "0.1"); await u.click(await u.until(() => can(u, "Bridge 0.1 ETH"), "a route")); await u.click(await u.until(() => can(u, /Stop waiting/), "the way out"));
  assert.equal(E.book.all()[0].at, "unknown"); say(Object.assign(new Error("User rejected the request."), { code: 4001 })); await until(() => !SENT.holding(E.book.all(), asks()));
}));

test("Ink's own bridge, and the address did not take the money: the row says so, not \"On its way\"", async () => {
  const { chipOf } = await lib("components/inkpad/bridge/Track.tsx"), s = made({ by: "own", from: 1, at: "crossing", hash: h(1), sentAt: T0, minedAt: T0, seen: true, paid: true, odd: true, fill: h(2) });
  assert.equal(chipOf(s), "Stopped"); assert.equal(chipOf({ ...s, odd: false }), "On its way"); assert.equal(chipOf({ ...s, by: "across" }), "On its way");
});

test("\"Not sent. Start over\": let go only after a look that began after the press, and never on a node that is behind the transfer", async () => {
  // a made-up clock: a look that finds the transfer is under way for twelve seconds as the person presses
  const T1 = Date.now() - 5 * MIN; let now = T1 + 5 * MIN; const due = [], later = (ms, f) => { const x = { at: now + ms, f }; due.push(x); return () => { const i = due.indexOf(x); if (i >= 0) due.splice(i, 1); }; };
  const go = async (to) => { for (;;) { for (let i = 0; i < 40; i++) await null; const x = due.filter((d) => d.at <= to).sort((a, b) => a.at - b.at)[0]; if (!x) break; due.splice(due.indexOf(x), 1); now = Math.max(now, x.at); x.f(); } now = to; };
  const s = made({ at: "unknown", absent: true, askedAt: T1 }), book = bookOf(s), w = { now, count: 6, logs: [deposited(s, h(7), 1001n)] }, eyes = { ...world(w), now: () => now, height: async () => 1150n, count: async () => { await new Promise((r) => later(12_000, r)); return 6; } }, f = new FOL.Follower(book, eyes, { later, visible: () => true });
  void f.look("a"); let gone = null; void f.letGo("a").then((x) => { gone = x; }); await go(now + 11_000); assert.equal(gone, null, "the look before is waited for, however long it takes"); await go(now + 15_000); assert.deepEqual([gone, book.all()[0].at === "dropped", book.all()[0].hash], [false, false, h(7)]);
  // the press was at block 1000, this node stands at 990: nothing was read, so nothing is known
  const x = made({ at: "unknown" }), v = { now: T0 + MIN, count: 6, logs: [deposited(x, h(7), 1001n)] }; assert.deepEqual(await FOL.look(x, { ...world(v), height: async () => 990n }, [x]), [{ t: "unsure" }]);
});

test("The network it leaves from does not answer: that is what the page says, not that the bridges did not", () => onPage(async (p, show) => {
  p.down = (id, q) => id === 8453 && q.method === "eth_getCode"; const u = form(show, "0.1"); await u.click(await u.until(() => can(u, "Bridge 0.1 ETH"), "a route")); await u.until(() => /Nothing was sent/.test(u.text()), "an end", 60_000);
  assert.match(sayOf(u), /^ ?Base did not answer\. Nothing was sent\./); assert.equal(p.windows.length, 0);
}));

test("The page is left while a list is being sent, or a list is on its way: no wallet opens later, and the globe does not change the network", () => onPage(async (p, show) => {
  const { InkBridge } = await lib("components/inkpad/InkBridge.tsx"), { Sky } = await lib("components/inkpad/bridge/Sky.tsx"), slow = globalThis.fetch;
  // (the page and its list are put up one beside the other: parts that come later are not drawn in here)
  const whole = mount(InkBridge, {}), u = several(show, `${W1} 0.01\n${W2} 0.02`); await u.until(() => can(u, "Send to 2 wallets"), "the button"); globalThis.fetch = async (x, i) => { if (/across\.to/.test(String(x?.url ?? x))) await nap(1_500); return slow(x, i); }; // (the price takes a second and a half)
  await u.click(bigOf(u)); assert.equal(E.runner.get().on, true); whole.close(); u.close(); await nap(8_000); globalThis.fetch = slow; assert.deepEqual([p.windows.length, E.runner.get().on], [0, false]);
  const sky = (locked) => { const v = mount(Sky, { far: 8453, out: false, locked, onPick() {}, onSolana() {} }), b = v.all().filter((n) => n.type === "button"); v.close(); return [b.length > 10, b.every((n) => n.props.disabled === locked)]; }; assert.deepEqual([sky(true), sky(false)], [[true, true], [true, true]]);
}));
