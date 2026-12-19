// STARKPad stock route B (lib/starknet/stockRouteB.ts, lib/starknet/stockRouteBAbi.ts, lib/server/starknet/stockRouteB*.ts):
// parity with the Solidity contracts (hashes, CREATE2 boxes, struct layouts, the Kyber calldata check), the floors and
// the browser's R4 check, the L5 per-sale cap, the Layerswap checks, the Hyperlane metadata of both self-relays, the
// keeper on a mocked chain (follows the chain, idempotent, never a second nonce), the status timeline (a row only with
// the Starknet success receipt) and the dark flag (404 by default).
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
const A = await import("../lib/starknet/stockRouteBAbi.ts");
const S = await import("../lib/server/starknet/stockRouteB.ts");
const R = await import("../lib/server/starknet/stockRouteBRelay.ts");
const { encodeMessage, messageId, decodeMessage } = await import("../lib/multichain/starknetRelay.ts");
const { STARKNET_WARP } = await import("../lib/multichain/starknet.ts");
const V = await import("viem");
const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
const { encodeAbiParameters, encodeEventTopics, encodePacked, keccak256, decodeAbiParameters, getAddress } = V;
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const SOL = (f) => src(`../contracts/src/stockroute/${f}`);

const U = `0x${"1234".padStart(64, "0")}`;
const SALT = `0x${"abcdef".padStart(64, "0")}`;
const NVDA = "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC";
const VEC_BUY = { snUser: U, stock: NVDA, minIn: 49_750_000n, minRate: 7_462_686_567_164_179_104_477_611_940n, keeperFee: 250_000n, feeBps: 0, deadline: 1_800_001_800n, salt: SALT, lane: 0 };
const VEC_SELL = { snUser: U, token: NVDA, amount: 10n ** 18n, minOut: 99_500_000n, keeperFee: 100_000n, feeBps: 0, deadline: 1_800_001_800n, lsId: `0x${"77".repeat(32)}`,
  lsReceiver: "0x000000000000000000000000000000000000bEEF", lsAmount: 99_000_000n, lsExpiry: 1_800_018_000n, lsAll: false, salt: SALT, lane: 0 };
const BOXES = { route: "0x00000000000000000000000000000000000000fa", buyImpl: "0x00000000000000000000000000000000000000b1", sellImpl: "0x00000000000000000000000000000000000000b2", homeImpl: "0x00000000000000000000000000000000000000b3" };

// ───────────────────────────── parity with the contracts ─────────────────────────────

test("hash vectors: every value cast-computed from Types.sol's structs (lane included); homeSalt is RhStockRoute.t.sol's", () => {
  const t = src("../contracts/test/stockroute/RhStockRoute.t.sol");
  // cast keccak $(cast abi-encode "f((bytes32,address,uint256,uint256,uint256,uint16,uint64,bytes32,uint8))" "(<VEC_BUY>,0)")
  assert.equal(B.buyHash(VEC_BUY), "0xa682b8c61c083f0b64e495ce0ee5f8c4d64f67981580babc8b16707fb3cf8e98");
  // the same order before Types.sol gained `lane` is the hash RhStockRoute.t.sol pinned (0x10404e24...): the field is
  // the only difference, so a lane-less Solidity vector means the Solidity test, not this code, is behind
  if (!t.includes("0xa682b8c61c083f0b64e495ce0ee5f8c4d64f67981580babc8b16707fb3cf8e98")) {
    const pre = keccak256(encodeAbiParameters([{ type: "tuple", components: A.BUY_ORDER_TUPLE[0].components.slice(0, 8) }], [VEC_BUY]));
    assert.equal(pre, "0x10404e24cfa28d26c69289fc000cc90d31d0faad981402315912ff70ffef6a52");
    assert.ok(t.includes(pre), "the Solidity test pins one of the two");
  }
  assert.equal(B.homeSalt(U), "0x5f07add0921845136cf4ac70a92496d01887f780392bf1281253fb31677de603");
  assert.ok(t.includes("0x5f07add0921845136cf4ac70a92496d01887f780392bf1281253fb31677de603"));
  // cast keccak $(cast abi-encode "f((bytes32,address,uint256,uint256,uint256,uint16,uint64,bytes32,address,uint256,uint64,bool,bytes32,uint8))" ...)
  assert.equal(B.sellHash(VEC_SELL), "0x16d1ed46233b11db6538367c34deeffa2260b391149713910337b2e7d50fdd16");
  assert.equal(B.sellHash({ ...VEC_SELL, lsAll: true }), "0xa9bbd025234f453967bafc72cb7bfde3a220f758a7d746dccc9c91c10bb9f1ad");
  // cast keccak $(cast concat-hex 0xff <route> <buyHash> $(cast keccak <EIP-1167 init code of buyImpl>))
  assert.equal(B.buyBoxOf(BOXES, VEC_BUY), "0x4f8b89047A64D56dBaDBE0E418e3357595bbC80B");
  assert.equal(B.sellBoxOf(BOXES, VEC_SELL), B.cloneAddress(BOXES.route, BOXES.sellImpl, B.sellHash(VEC_SELL)));
  assert.equal(B.homeBoxOf(BOXES, U), B.cloneAddress(BOXES.route, BOXES.homeImpl, B.homeSalt(U)));
  assert.notEqual(B.buyBoxOf(BOXES, VEC_BUY), B.buyBoxOf(BOXES, { ...VEC_BUY, minRate: VEC_BUY.minRate - 1n }), "every field is in the address");
  assert.notEqual(B.buyHash(VEC_BUY), B.buyHash({ ...VEC_BUY, lane: 1 }), "the lane is in the hash");
});

test("lanes: only the standard box (lane 0) is built or accepted; the wire format keeps the lane", () => {
  assert.equal(B.LANE_STANDARD, 0);
  assert.match(SOL("lib/Types.sol"), /LANE_STANDARD = 0;/);
  assert.throws(() => B.buyBoxOf(BOXES, { ...VEC_BUY, lane: 1 }), /lane 1 isn't supported/);
  assert.throws(() => B.sellBoxOf(BOXES, { ...VEC_SELL, lane: 2 }), /lane 2 isn't supported/);
  const mine = { minIn: VEC_BUY.minIn, minRate: VEC_BUY.minRate, keeperFeeMax: 250_000n, feeBpsMax: 0, nowS: VEC_BUY.deadline - 1800n };
  assert.deepEqual(B.buyOrderProblems({ ...VEC_BUY, lane: 1 }, mine), ["The order names a box lane this page doesn't know."]);
  const sm = { minOut: VEC_SELL.minOut, lsAmountMax: VEC_SELL.lsAmount, keeperFeeMax: 100_000n, feeBpsMax: 0, nowS: VEC_SELL.deadline - 1800n, amount: VEC_SELL.amount };
  assert.deepEqual(B.sellOrderProblems({ ...VEC_SELL, lane: 3 }, sm), ["The order names a box lane this page doesn't know."]);
  assert.deepEqual(B.buyFromWire(B.buyToWire(VEC_BUY)), VEC_BUY);
  assert.deepEqual(B.sellFromWire(JSON.parse(JSON.stringify(B.sellToWire(VEC_SELL)))), VEC_SELL);
  for (const f of ["buyOrder", "sellOrder"]) assert.ok(src("lib/server/starknet/stockRouteB.ts").match(/lane: LANE_STANDARD/g).length >= 2, f);
});

test("BuyOrder / SellOrder tuples are Types.sol's structs, field for field", () => {
  const types = SOL("lib/Types.sol");
  const fields = (name) => [...types.slice(types.indexOf(`struct ${name} {`)).split("}")[0].matchAll(/^\s+(\w+)\s+(\w+);/gm)].map((m) => `${m[1]} ${m[2]}`);
  const ours = (t) => t[0].components.map((c) => `${c.type} ${c.name}`);
  assert.deepEqual(ours(A.BUY_ORDER_TUPLE), fields("BuyOrder"));
  assert.deepEqual(ours(A.SELL_ORDER_TUPLE), fields("SellOrder"));
  for (const [k, v] of [["SN_DOMAIN", 358974494], ["VENUE_KYBER", 1], ["VENUE_GENERIC", 2], ["KIND_BUY", 1], ["KIND_SELL", 2], ["KIND_HOME", 3], ["ACTION_PAY_TO_EVM", 1], ["ACTION_LAYERSWAP", 2]]) {
    assert.match(types, new RegExp(`${k} = ${v};`), k);
    if (k !== "SN_DOMAIN") assert.equal(B[k], v, k);
  }
  assert.equal(B.SN_DOMAIN, 358974494);
});

test("one ABI module: every keeper/anyone function and box event matches the Solidity source", () => {
  const route = SOL("RhStockRoute.sol"), boxes = SOL("RhBuyBox.sol") + SOL("RhSellBox.sol") + SOL("RhHomeBox.sol") + SOL("RhBoxBase.sol");
  for (const f of A.routeAbi.filter((x) => x.type === "function" && x.stateMutability !== "view" && x.stateMutability !== "pure")) {
    const m = new RegExp(`function ${f.name}\\(([^)]*)\\)`).exec(route);
    assert.ok(m, f.name);
    const names = m[1].split(",").map((p) => p.trim().split(/\s+/).pop());
    assert.deepEqual(f.inputs.map((i) => i.name), names, f.name);
  }
  for (const e of A.boxAbi.filter((x) => x.type === "event")) {
    const sig = `event ${e.name}(${e.inputs.map((i) => `${i.type}${i.indexed ? " indexed" : ""} ${i.name}`).join(", ")});`;
    assert.ok(boxes.includes(sig), sig);
  }
  for (const n of ["available", "bucket", "paused", "pausedUntil"]) assert.ok(SOL("SStockGuardIsm.sol").includes(n), n);
  // the server and relay hold no ABI of their own
  for (const f of ["lib/server/starknet/stockRouteB.ts", "lib/server/starknet/stockRouteBRelay.ts", "lib/starknet/stockRouteB.ts"]) assert.doesNotMatch(src(f), /parseAbi\(/, f);
});

test("route gates: maxLsDeposit (TooBig) and lane 0's fill switch (LaneOff) are read from the route before any order", () => {
  const route = SOL("RhStockRoute.sol"), base = SOL("RhBoxBase.sol");
  assert.match(route, /uint256 public maxLsDeposit;/);
  for (const f of ["laneOn", "buyImplOf", "sellImplOf"]) {
    const ours = A.routeAbi.find((x) => x.name === f);
    assert.ok(ours, f);
    assert.match(route, new RegExp(`function ${f}\\(uint8 \\w+\\) (public|external) view returns \\(${ours.outputs[0].type}`), f);
  }
  assert.ok(base.includes("error TooBig(uint256 amount, uint256 cap);"));
  for (const e of ["NoLane", "LaneOff"]) assert.ok(route.includes(`error ${e}();`), e);
  for (const e of ["TooBig", "NoLane", "LaneOff"]) assert.ok(A.routeErrorsAbi.some((x) => x.name === e), e);
  const sv = src("lib/server/starknet/stockRouteB.ts");
  // buy quote and confirm each have two funding paths (USDC direct, ETH): 6 = 2 sell + 2 x 2 buy
  // u106 speed: each quote reads the gates and the fee in its first parallel step (one for both buy funding paths)
  assert.equal((sv.match(/routeGates\(c\)(, orderFeeBps\(c\))?\]\)/g) ?? []).length, 3, "both confirms, both buy funding paths");
  assert.equal((sv.match(/orderFeeBps\(c\)\]\)/g) ?? []).length, 3, "the chain's fee is read for both confirms, both buy funding paths");
  assert.equal((sv.match(/allInOrder\(\[openForOrders\(c, "buy"\), pickBuyFunding\(fundingIo, net6\), routeGates\(c\), orderFeeBps\(c\)\] as const\)/g) ?? []).length, 1, "the buy quote");
  assert.equal((sv.match(/allInOrder\(\[openForOrders\(c, "sell"\), sellRoom\(c, s\.router, amount\), orderFeeBps\(c\), kyberPreview\(s\.token, USDG, amount\), routeGates\(c\)\] as const\)/g) ?? []).length, 1, "the sell quote");
  assert.equal((sv.match(/overLsCap\(f\.lsAmountMax, gates\.maxLsDeposit\)/g) ?? []).length, 2, "both sell paths");
});

// ───────────────────────────── KyberSwap calldata ─────────────────────────────

const kyberRoute = (o) => {
  const desc = { srcToken: B.USDG, dstToken: NVDA, srcReceivers: ["0x000000000000000000000000000000000000E0E0"], srcAmounts: [o.amount ?? 10n], feeReceivers: [], feeAmounts: [], dstReceiver: BOXES.route, amount: 10n, minReturnAmount: 1n, flags: 512n, permit: "0x", ...o };
  return `${o.sel ?? A.KYBER_SWAP_SELECTOR}${encodeAbiParameters(A.kyberSwapParams, [{ callTarget: "0x000000000000000000000000000000000000E0E0", approveTarget: "0x0000000000000000000000000000000000000000", targetData: "0x", desc, clientData: "0x" }]).slice(2)}`;
};
// abi.encodeWithSelector(KyberCheck.SWAP, _kyberParams(usdg, NVDA, 49_750_000, box)) from forge (RhStockRoute.t.sol helpers)
const SOL_KYBER = "0xe21fd0e90000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000e0e0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000a000000000000000000000000000000000000000000000000000000000000000c0000000000000000000000000000000000000000000000000000000000000030000000000000000000000000000000000000000000000000000000000000000000000000000000000000000005fc5360d0400a0fd4f2af552add042d716f1d168000000000000000000000000d0601ce157db5bdc3162bbac2a2c8af5320d9eec000000000000000000000000000000000000000000000000000000000000016000000000000000000000000000000000000000000000000000000000000001a000000000000000000000000000000000000000000000000000000000000001e00000000000000000000000000000000000000000000000000000000000000200000000000000000000000000a38fd224a4bd7a3c3644fa7af3fdac9592140be60000000000000000000000000000000000000000000000000000000002f71ff00000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000020000000000000000000000000000000000000000000000000000000000000002200000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000e0e000000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000002f71ff00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000";

test("kyberRouteProblem returns KyberCheck.sol's code for every field; Solidity-encoded calldata passes", () => {
  const e = { tokenIn: B.USDG, tokenOut: NVDA, receiver: BOXES.route, amountIn: 10n };
  assert.equal(B.kyberRouteProblem(kyberRoute({}), e), null);
  assert.equal(B.kyberRouteProblem(kyberRoute({ sel: "0xdeadbeef" }), e), 1);
  assert.equal(B.kyberRouteProblem("0xe21f", e), 1);
  assert.equal(B.kyberRouteProblem(`${A.KYBER_SWAP_SELECTOR}00`, e), 1);
  assert.equal(B.kyberRouteProblem(kyberRoute({ srcToken: NVDA }), e), 2);
  assert.equal(B.kyberRouteProblem(kyberRoute({ dstToken: B.USDG }), e), 3);
  assert.equal(B.kyberRouteProblem(kyberRoute({ dstReceiver: "0x000000000000000000000000000000000000dEaD" }), e), 4);
  assert.equal(B.kyberRouteProblem(kyberRoute({ amount: 9n }), e), 5);
  assert.equal(B.kyberRouteProblem(kyberRoute({ feeReceivers: ["0x000000000000000000000000000000000000dEaD"], feeAmounts: [1n] }), e), 6);
  assert.equal(B.kyberRouteProblem(kyberRoute({ permit: "0x01" }), e), 7);
  const box = "0xa38fD224a4Bd7a3c3644fA7Af3fdAc9592140be6";
  assert.equal(B.kyberRouteProblem(SOL_KYBER, { tokenIn: B.USDG, tokenOut: NVDA, receiver: box, amountIn: 49_750_000n }), null);
  assert.equal(B.kyberRouteProblem(SOL_KYBER, { tokenIn: B.USDG, tokenOut: NVDA, receiver: box, amountIn: 49_750_001n }), 5);
  assert.match(SOL("lib/KyberCheck.sol"), /SWAP = 0xe21fd0e9;/);
});

// ───────────────────────────── floors, R4, L5 ─────────────────────────────

test("buyAmountIn: the largest amountIn the box accepts (fees on amountIn, minIn reached), else null", () => {
  assert.equal(B.buyAmountIn(10_000_000n, { keeperFee: 250_000n, feeBps: 0, minIn: 1n }), 9_750_000n);
  for (const feeBps of [0, 1, 7, 30, 100]) for (const bal of [5_000_000n, 5_000_001n, 49_999_999n, 123_456_789n]) {
    const o = { keeperFee: 250_000n, feeBps, minIn: 1n };
    const a = B.buyAmountIn(bal, o);
    const used = (x) => x + (x * BigInt(feeBps)) / 10_000n + o.keeperFee;
    assert.ok(used(a) <= bal && used(a + 1n) > bal, `${feeBps} ${bal}`);
  }
  // a balance at exactly minIn that fees can't consume exactly: the box would revert Short, so nothing is sent
  const tight = { keeperFee: 0n, feeBps: 30, minIn: 1_003n };
  const a = B.buyAmountIn(1_003n, tight);
  assert.ok(a === null || a + (a * 30n) / 10_000n >= 1_003n);
  assert.equal(B.buyAmountIn(100n, { keeperFee: 250_000n, feeBps: 0, minIn: 1n }), null);
  assert.equal(B.buyAmountIn(10n, { keeperFee: 0n, feeBps: 0, minIn: 11n }), null);
});

test("buyFloors / sellFloors: what a floor fill pays, in bigint, and the box's own inequalities hold", () => {
  const f = B.buyFloors({ lsReceive: 49_900_000n, lsMinReceive: 49_650_000n, kyberIn: 49_650_000n, kyberOut: 375n * 10n ** 15n, slippageBps: 50, keeperFee: 250_000n, feeBps: 0 });
  // minIn sits LS_MIN_CUSHION_BPS (0.5%) under Layerswap's quoted minimum (its swap is re-quoted at create)
  assert.equal(B.LS_MIN_CUSHION_BPS, 50);
  assert.equal(f.minIn, (49_650_000n * 9_950n) / 10_000n);
  assert.equal(f.minRate, (375n * 10n ** 15n * 10n ** 18n * 9_950n) / (49_650_000n * 10_000n));
  assert.equal(f.minOut, ((f.minIn - 250_000n) * f.minRate) / 10n ** 18n);
  assert.throws(() => B.buyFloors({ lsReceive: 1n, lsMinReceive: 1n, kyberIn: 0n, kyberOut: 1n, slippageBps: 50, keeperFee: 0n, feeBps: 0 }), /No price/);
  assert.throws(() => B.buyFloors({ lsReceive: 1n, lsMinReceive: 100n, kyberIn: 1n, kyberOut: 1n, slippageBps: 50, keeperFee: 250_000n, feeBps: 0 }), /Too small/);
  // sell: a fill at exactly minOut still pays fee + keeperFee + lsAmount (RhSellBox.sell's Short check), for any inputs
  let seed = 7n;
  const rnd = (m) => (seed = (seed * 6364136223846793005n + 1442695040888963407n) % 2n ** 64n) % m;
  for (let i = 0; i < 500; i++) {
    const p = { kyberOut: 6_000_000n + rnd(10n ** 12n), slippageBps: Number(rnd(301n)), keeperFee: rnd(1_000_000n), feeBps: Number(rnd(101n)) };
    const s = B.sellFloors(p);
    const got = s.minOut;
    assert.ok(got >= (got * BigInt(p.feeBps)) / 10_000n + p.keeperFee + s.lsAmountMax, JSON.stringify(p, (_, v) => String(v)));
  }
});

test("R4: the browser refuses an order whose floors are under its own by more than 10 bps", () => {
  const nowS = 1_800_000_000n;
  const o = { ...VEC_BUY, deadline: nowS + 1800n };
  const mine = { minIn: o.minIn, minRate: o.minRate, keeperFeeMax: 250_000n, feeBpsMax: 0, nowS };
  assert.deepEqual(B.buyOrderProblems(o, mine), []);
  assert.deepEqual(B.buyOrderProblems({ ...o, minRate: (o.minRate * 9_991n) / 10_000n }, mine), [], "within 10 bps");
  assert.deepEqual(B.buyOrderProblems({ ...o, minRate: (o.minRate * 9_989n) / 10_000n }, mine), ["The price floor is lower than the market quote."]);
  assert.equal(B.buyOrderProblems({ ...o, minIn: 1n, keeperFee: 250_001n, feeBps: 1, deadline: nowS + 99_999n }, mine).length, 4);
  const so = { ...VEC_SELL, deadline: nowS + 1800n };
  const sm = { minOut: so.minOut, lsAmountMax: so.lsAmount, keeperFeeMax: 100_000n, feeBpsMax: 0, nowS, amount: so.amount };
  assert.deepEqual(B.sellOrderProblems(so, sm), []);
  assert.ok(B.sellOrderProblems({ ...so, minOut: 1n }, sm).includes("The sale floor is lower than the market quote."));
  assert.ok(B.sellOrderProblems({ ...so, amount: 2n }, sm).includes("The amount isn't what you asked to sell."));
  assert.ok(B.sellOrderProblems({ ...so, lsAmount: so.minOut }, sm).includes("The Layerswap amount is above what a floor fill can pay."));
});

test("L5: a sale above half the route's release bucket is refused; above what's free now it waits for the refill", () => {
  const cap = { capacity: 100n * 10n ** 18n, windowS: 3600n, paused: false };
  assert.deepEqual(B.sellCap({ ...cap, amount: 10n ** 18n, available: 100n * 10n ** 18n }), { waitS: 0, max: 50n * 10n ** 18n });
  assert.match(B.sellCap({ ...cap, amount: 50n * 10n ** 18n + 1n, available: cap.capacity }).refuse, /more than one sale can release/);
  assert.equal(B.sellCap({ ...cap, amount: 10n * 10n ** 18n, available: 0n }).waitS, 360);
  assert.equal(B.sellCap({ ...cap, amount: 10n * 10n ** 18n, available: 5n * 10n ** 18n }).waitS, 180);
  assert.match(B.sellCap({ ...cap, paused: true, amount: 1n, available: cap.capacity }).refuse, /paused/);
  assert.match(B.sellCap({ ...cap, capacity: 0n, amount: 1n, available: 0n }).refuse, /can't be sold back yet/);
});

// ───────────────────────────── Layerswap + Starknet calls ─────────────────────────────

const SN_USDC = "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb";
const buySwap = (o = {}) => ({ id: "s1", source_network: { name: "STARKNET_MAINNET" }, source_token: { symbol: "USDC" }, destination_network: { name: "ROBINHOOD_MAINNET" }, destination_token: { symbol: "USDG" }, destination_address: BOXES.route, refund_address: U, requested_amount: 50, ...o });

test("Layerswap buy swap: destination = the box, refund = the user's Starknet account, amount; unread fields are 'unchecked', not clean", () => {
  const e = { box: BOXES.route, snUser: U, amount6: 50_000_000n };
  assert.deepEqual(B.checkBuySwap(buySwap(), e), { problems: [], unchecked: [] });
  assert.deepEqual(B.checkBuySwap(buySwap({ destination_address: "0x000000000000000000000000000000000000dEaD" }), e).problems, ["destination"]);
  assert.deepEqual(B.checkBuySwap(buySwap({ refund_address: "0x999" }), e).problems, ["refund address"]);
  assert.deepEqual(B.checkBuySwap(buySwap({ requested_amount: "50.000001" }), e).problems, ["amount"]);
  assert.deepEqual(B.checkBuySwap(buySwap({ destination_token: "USDC", source_network: "ARBITRUM_MAINNET" }), e).problems, ["networks", "tokens"]);
  assert.deepEqual(B.checkBuySwap(buySwap({ refund_address: undefined, requested_amount: undefined }), e), { problems: [], unchecked: ["refund address", "amount"] });
});

test("Layerswap ids: the Depository id / watch argument is the swap's sequence_number padded to bytes32 (measured pairs)", () => {
  assert.equal(B.lsId32(30_264_583n), `0x${"1cdcd07".padStart(64, "0")}`);
  assert.equal(B.lsId32(30_272_843n), `0x${"1cded4b".padStart(64, "0")}`);
  assert.equal(B.lsSequence({ metadata: { sequence_number: 30_264_583 } }), 30_264_583n);
  assert.equal(B.lsSequence({ metadata: { sequence_number: "30272843" } }), 30_272_843n);
  for (const bad of [undefined, null, 0, -1, 1.5, "0x1cdcd07", "", "9223372036854775808", 2 ** 60]) assert.equal(B.lsSequence({ metadata: { sequence_number: bad } }), null, String(bad));
  assert.equal(B.lsSequence({}), null);
});

test("Layerswap limits are read per order: over the max or under the min is refused with the number", () => {
  const lim = { min6: 553_300n, max6: 793_000_000n }; // measured 2026-12-09 23:54 UTC (buy)
  assert.equal(B.lsLimitProblem(793_000_000n, lim, "buy"), null);
  assert.equal(B.lsLimitProblem(1_500_000_000n, lim, "buy"), "Too large for one order right now: Layerswap takes at most $793 per buy.");
  assert.equal(B.lsLimitProblem(68_580_000_001n, { min6: 659_965n, max6: 68_580_000_000n }, "sell"), "Too large for one sale right now: Layerswap takes at most $68,580 per sale.");
  assert.equal(B.lsLimitProblem(500_000n, lim, "buy"), "Too small for Layerswap: the minimum is $0.55.");
});

// Layerswap's measured Starknet deposit (tx 0x0351c5f5...2baa, sequence 30,304,023 = 0x1ce6717)
const WATCHDOG = "0x022993789c33e54e0d296fc266a9c9a2e9dcabe2e48941f5fa1bd5692ac4a8c4";
const SN_DEP = "0x019252b1deef483477c4d30cfcc3e5ed9c82fafea44669c182a45a01b4fdb97a";
const SEQ = 0x1ce6717n;
const depAct = (calls, o = {}) => ({ type: "transfer", step: "deposit", call_data: JSON.stringify(calls), ...o });
const goodDep = () => [{ contractAddress: SN_USDC, entrypoint: "transfer", calldata: [SN_DEP, "50000000", "0"] }, { contractAddress: WATCHDOG, entrypoint: "watch", calldata: ["0x1ce6717"] }];

test("Layerswap buy deposit: [USDC.transfer(deposit, amount), watchdog.watch(sequence)] with every field pinned, or refused", () => {
  assert.equal(B.LS_SN_WATCHDOG, WATCHDOG);
  assert.deepEqual(B.LS_SN_DEPOSIT_SEEN, [SN_DEP]);
  const e = { usdc: SN_USDC, amount6: 50_000_000n, sequence: SEQ };
  const calls = B.buyDepositCalls(depAct(goodDep()), e);
  assert.deepEqual(calls[0], { contract_address: `0x${BigInt(SN_USDC).toString(16)}`, entry_point: "transfer", calldata: [`0x${BigInt(SN_DEP).toString(16)}`, "0x2faf080", "0x0"] });
  assert.deepEqual(calls[1], { contract_address: `0x${BigInt(WATCHDOG).toString(16)}`, entry_point: "watch", calldata: ["0x1ce6717"] });
  const mut = (f) => { const c = goodDep(); f(c); return depAct(c); };
  assert.throws(() => B.buyDepositCalls(mut((c) => { c[0].calldata[1] = "50000001"; }), e), /amount/);
  assert.throws(() => B.buyDepositCalls(mut((c) => { c[0].contractAddress = "0x1"; }), e), /USDC transfer/);
  assert.throws(() => B.buyDepositCalls(depAct([goodDep()[0]]), e), /number of calls/);
  // the three checks bridge.ts skips: the recipient, the watchdog address, the watch argument
  assert.throws(() => B.buyDepositCalls(mut((c) => { c[0].calldata[0] = "0xbad"; }), e), /address it didn't name/);
  assert.throws(() => B.buyDepositCalls(mut((c) => { c[1].contractAddress = "0x0123"; }), e), /watchdog/);
  assert.throws(() => B.buyDepositCalls(mut((c) => { c[1].entrypoint = "approve"; }), e), /watchdog/);
  assert.throws(() => B.buyDepositCalls(mut((c) => { c[1].calldata = ["0x1ce6718"]; }), e), /watches another swap/);
});

test("Layerswap buy deposit: a deposit address the action names itself is the one pinned", () => {
  const e = { usdc: SN_USDC, amount6: 50_000_000n, sequence: SEQ };
  const c = goodDep(); c[0].calldata[0] = "0x0777";
  assert.throws(() => B.buyDepositCalls(depAct(c), e), /address it didn't name/, "unnamed and never seen");
  assert.equal(B.buyDepositCalls(depAct(c, { to_address: "0x0777" }), e).length, 2, "a rotated address the action names");
  assert.throws(() => B.buyDepositCalls(depAct(goodDep(), { to_address: "0x0777" }), e), /address it didn't name/, "the action names another address");
  assert.equal(B.buyDepositCalls(depAct(goodDep(), { to_address: SN_USDC }), e).length, 2, "to_address = the token (EVM style): the seen recipient");
});

const DEP = "0xE226E4825CB215aBaFAd98fdd400583eAb6a594f";
const SOLVERS = ["0x2Fc617E933a52713247CE25730f6695920B3befe", "0x08b00cEEE2Fb66029B53D76110B19eeAabfd1e65"];
test("Layerswap sell swap: Depository id = sequence_number, receiver on the on-chain whitelist, args = encoded_args = the order's", () => {
  assert.equal(B.LS_DEPOSITORY_RH, DEP);
  assert.equal(JSON.parse(src("lib/starknet/stockRouteB.json")).lsDepository, DEP, "the shipped config names the verified Depository");
  // selectors measured in the Depository's bytecode
  for (const [fn, sel] of [["depositERC20", "0xf4371f63"], ["getWhitelistedAddresses", "0x6d028027"], ["isWhitelisted", "0x3af32abf"]]) {
    assert.equal(V.toFunctionSelector(A.depositoryAbi.find((x) => x.name === fn)), sel, fn);
  }
  const homeBox = B.homeBoxOf(BOXES, U);
  const order = { ...VEC_SELL, lsId: B.lsId32(SEQ), lsReceiver: SOLVERS[0] };
  const call = V.encodeFunctionData({ abi: A.depositoryAbi, functionName: "depositERC20", args: [order.lsId, B.USDG, order.lsReceiver, order.lsAmount] });
  const action = { to_address: DEP, call_data: call, encoded_args: [order.lsId, B.USDG, order.lsReceiver, String(order.lsAmount)] };
  const swap = { id: "s2", source_network: "ROBINHOOD_MAINNET", source_token: "USDG", destination_network: "STARKNET_MAINNET", destination_token: "USDC", destination_address: U, metadata: { sequence_number: Number(SEQ) } };
  const e = { snUser: U, homeBox, lsDepository: DEP, receivers: SOLVERS, order };
  const ok = B.checkSellSwap(swap, action, e);
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(ok.unchecked, ["refund address"], "the record has no refund address: unchecked, never clean");
  assert.equal(ok.args.amount, order.lsAmount);
  assert.deepEqual(B.checkSellSwap({ ...swap, refund_address: U }, action, e).problems, ["refund address"], "if Layerswap ever shows one, it's checked");
  assert.deepEqual(B.checkSellSwap({ ...swap, metadata: { sequence_number: Number(SEQ) + 1 } }, action, e).problems, ["deposit id"]);
  assert.deepEqual(B.checkSellSwap({ ...swap, metadata: null }, action, e).problems, ["sequence number"]);
  assert.deepEqual(B.checkSellSwap(swap, action, { ...e, receivers: [SOLVERS[1]] }).problems, ["receiver"]);
  assert.deepEqual(B.checkSellSwap(swap, action, { ...e, receivers: undefined }).unchecked, ["refund address", "receiver whitelist"]);
  assert.deepEqual(B.checkSellSwap(swap, { ...action, to_address: "0x0000000000000000000000000000000000000001" }, e).problems, ["depository"]);
  const other = "0x000000000000000000000000000000000000dE90";
  assert.deepEqual(B.checkSellSwap(swap, { ...action, to_address: other }, { ...e, lsDepository: other }).problems, ["depository"], "only Layerswap's own Depository");
  assert.deepEqual(B.checkSellSwap(swap, { ...action, encoded_args: [order.lsId, B.USDG, order.lsReceiver, "1"] }, e).problems, ["deposit call"], "calldata and encoded_args disagree");
  assert.deepEqual(B.checkSellSwap(swap, action, { ...e, order: { ...order, lsAmount: 1n } }).problems, ["deposit arguments"]);
  assert.equal(A.LS_DEPOSIT_SELECTOR, call.slice(0, 10));
  const cfg = { ...JSON.parse(src("lib/starknet/stockRouteB.json")), ...BOXES, ism: CFG.ism, usdg: CFG.usdg, zeroFeeHook: "0x0def", stocks: { NVDA: STOCK } };
  assert.ok("config" in B.parseRouteBConfig(cfg));
  assert.match(B.parseRouteBConfig({ ...cfg, lsDepository: other }).missing.join(), /not Layerswap's Depository/);
});

test("Layerswap from the server: keyless (the browser must read the swap back), limits per order, the refund risk with every answer", () => {
  const sv = src("lib/server/starknet/stockRouteB.ts");
  assert.doesNotMatch(sv, /LAYERSWAP_API_KEY|X-LS-APIKEY/i);
  assert.equal((sv.match(/withinLimits\("(in|out)"/g) ?? []).length, 4, "buy + sell, quote + confirm");
  assert.equal((sv.match(/risks: \[LS_REFUND_RISK\]/g) ?? []).length, 4, "the sell quote, the confirm answer, GET /config and the Layerswap rescue");
  // the buy quote and an ETH-path confirm carry it too, beside the ETH refund note
  assert.equal((sv.match(/risks: leg \? \[LS_REFUND_RISK, ETH_REFUND_NOTE\] : \[LS_REFUND_RISK\]/g) ?? []).length, 1, "the buy quote");
  assert.equal((sv.match(/\{ risks: \[LS_REFUND_RISK, ETH_REFUND_NOTE\], funding:/g) ?? []).length, 1, "an ETH-path confirm answer");
  assert.match(sv, /receivers: dstate\.receivers/);
  assert.match(sv, /if \(dstate\.paused\)/);
  assert.match(sv, /sequence: seq \}/);
  assert.match(B.LS_REFUND_RISK, /^If the transfer is refunded/);
  assert.doesNotMatch(B.LS_REFUND_RISK, /Robinhood|Layerswap/);
  assert.doesNotMatch(B.LS_REFUND_RISK, /UniPad|Launchy/);
});

test("sell calls (DEPLOY §8 item 10, T-S3): transfer_remote(4663, box, amount, 0, hook_metadata Some(empty) = 0,0,0, hook Some(ZeroFeeHook) = 0,hook)", () => {
  const p = { sToken: "0x0abc", box: BOXES.route, amount: 10n ** 18n, zeroFeeHook: "0x0def" };
  const c = B.sellCallsB(p);
  assert.deepEqual(c, [{ contract_address: "0xabc", entry_point: "transfer_remote", calldata: ["0x1237", "0xfa", "0x0", "0xde0b6b3a7640000", "0x0", "0x0", "0x0", "0x0", "0x0", "0x0", "0x0", "0xdef"] }]);
  assert.deepEqual(c[0].calldata.slice(7), ["0x0", "0x0", "0x0", "0x0", "0xdef"], "Some(empty bytes) then Some(hook)");
  // the measured trap (S3.0): hook_metadata None makes the synthetic ignore the hook and want 10.178 STRK
  const trap = [{ ...c[0], calldata: ["0x1237", "0xfa", "0x0", "0xde0b6b3a7640000", "0x0", "0x0", "0x0", "0x1", "0x0", "0xdef"] }];
  assert.match(B.sellCallsProblem(trap, p), /exactly one transfer/);
  // the fork script's working burn uses the same tail: 0, bytesOf("0x") = [0, 0], 0, zeroFeeHook
  const dev = src("../contracts/script/stockroute/sn-devnet-routeb.mjs");
  assert.match(dev, /\["Some\(empty bytes\)", "0x"\]/);
  assert.match(dev, /\.\.\.E\.u256\(0n\), 0, \.\.\.bytesOf\(meta\), 0, zeroFeeHook\]/);
  assert.equal(BigInt(B.SN_DEFAULT_HOOK), BigInt(STARKNET_WARP.mainnet.hook), "the default hook is the mailbox's (10.178 STRK)");
  assert.ok(src("lib/stockDeploy/snPlan.mjs").includes(`defaultHook: "${B.SN_DEFAULT_HOOK}"`), "the plan generator shared by sn-deploy-plan.mjs and the web deploy console");
  assert.throws(() => B.sellCallsB({ ...p, zeroFeeHook: B.SN_DEFAULT_HOOK }), /zero-fee hook/);
  assert.throws(() => B.sellCallsB({ ...p, zeroFeeHook: "0x0" }), /zero-fee hook/);
  assert.equal(B.sellCallsProblem(c, p), null);
  assert.match(B.sellCallsProblem([...c, c[0]], p), /exactly one transfer/);
  assert.throws(() => B.sellCallsB({ ...p, amount: 0n }), /Nothing to sell/);
});

test("rescue body decodes the way RhStockRoute.handle does, and its order is the box's order", () => {
  const body = B.rescueBody({ kind: B.KIND_BUY, order: VEC_BUY, action: B.ACTION_PAY_TO_EVM, payTo: "0x000000000000000000000000000000000000bEEF" });
  const [kind, order, action, payTo] = decodeAbiParameters(A.rescueBodyParams, body);
  assert.equal(kind, 1); assert.equal(action, 1); assert.equal(payTo, "0x000000000000000000000000000000000000bEEF");
  assert.equal(keccak256(order), B.buyHash(VEC_BUY), "keccak256(abi.encode(o)) = the box key");
  const home = decodeAbiParameters(A.rescueBodyParams, B.rescueBody({ kind: B.KIND_HOME, order: U, action: 2, lsId: VEC_SELL.lsId, lsReceiver: VEC_SELL.lsReceiver, lsAmount: 5n }));
  assert.equal(home[1], U); assert.equal(home[6], 5n);
});

// ───────────────────────────── rescue (design §5.7) and GET /config ─────────────────────────────

test("rescue body: the 9 fields RhStockRoute.handle decodes, in its order; the ABI's rescue views match the contract", () => {
  const route = SOL("RhStockRoute.sol");
  const types = /abi\.decode\(body, \(([^)]*)\)\)/.exec(route)[1].split(",").map((x) => x.trim());
  assert.deepEqual(A.rescueBodyParams.map((p) => p.type), types);
  const rs = route.slice(route.indexOf("struct Rescue {")).split("}")[0];
  const fields = [...rs.matchAll(/^\s+(\w+)\s+(\w+);/gm)].map((m) => `${m[1]} ${m[2]}`);
  assert.deepEqual(A.routeAbi.find((x) => x.name === "rescueOf").outputs.map((o) => `${o.type} ${o.name}`), fields);
  assert.match(route, /mapping\(address box => uint64\) public rescueSeq;/);
  assert.match(route, /uint64 public immutable RESCUE_DELAY;/);
  const ev = A.routeAbi.find((x) => x.type === "event" && x.name === "RescueRequested");
  assert.ok(route.includes(`event RescueRequested(${ev.inputs.map((i) => `${i.type}${i.indexed ? " indexed" : ""} ${i.name}`).join(", ")});`));
  const body = B.rescueBody({ kind: B.KIND_SELL, order: VEC_SELL, action: B.ACTION_PAY_TO_EVM, payTo: "0x000000000000000000000000000000000000bEEF", seq: 1_765_000_000_000n });
  const d = decodeAbiParameters(A.rescueBodyParams, body);
  assert.equal(keccak256(d[1]), B.sellHash(VEC_SELL));
  assert.deepEqual([d[0], d[2], d[3], d[6], d[7], d[8]], [2, 1, "0x000000000000000000000000000000000000bEEF", 0n, 0n, 1_765_000_000_000n]);
  assert.equal(decodeAbiParameters(A.rescueBodyParams, B.rescueBody({ kind: B.KIND_BUY, order: VEC_BUY, action: 1, payTo: "0x000000000000000000000000000000000000bEEF" }))[8], 1n, "a first request: seq 1");
});

test("rescue seq: above the box's last, never far ahead (a huge seq would lock the box's later requests out)", () => {
  const now = 1_765_000_000_000;
  // max(rescueSeq(box) + 1, unix ms) (DEPLOY §8 items 2, 11): a newer request outranks an older one in any delivery order
  assert.deepEqual(B.rescueSeqFor(0n, now), { seq: BigInt(now) });
  assert.deepEqual(B.rescueSeqFor(7n, now), { seq: BigInt(now) });
  assert.deepEqual(B.rescueSeqFor(BigInt(now) + 5n, now), { seq: BigInt(now) + 6n }, "a box whose last seq is ahead of this clock");
  assert.ok(B.rescueSeqFor(0n, now + 1).seq > B.rescueSeqFor(0n, now).seq);
  assert.deepEqual(B.rescueSeqFor(7n, now, BigInt(now)), { seq: BigInt(now) });
  assert.match(B.rescueSeqFor(7n, now, 7n).problem, /already used/);
  assert.match(B.rescueSeqFor(0n, now, 2n ** 64n - 1n).problem, /too far ahead/);
});

const SN_MB = "0x05520a179658bd81e19d4e41abce2bc397bab5af302dadea70d8918c3cbdcea8", SN_STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
test("rescue calls: exactly ONE mailbox.dispatch(4663, route, body, fee 0, hook_metadata Some(empty) = 0,0,0, hook Some(ZeroFeeHook) = 0,hook), no approve", () => {
  const route = "0x1111111111111111111111111111111111111111";
  const payTo = "0x000000000000000000000000000000000000bEEF";
  const body = B.rescueBody({ kind: B.KIND_BUY, order: VEC_BUY, action: B.ACTION_PAY_TO_EVM, payTo, seq: 1_765_000_000_000n });
  const calls = B.rescueCalls({ mailbox: SN_MB, route, body, zeroFeeHook: "0x0def" });
  const lo = `0x${(BigInt(route) & ((1n << 128n) - 1n)).toString(16)}`, hi = `0x${(BigInt(route) >> 128n).toString(16)}`;
  assert.deepEqual(calls, [{ contract_address: `0x${BigInt(SN_MB).toString(16)}`, entry_point: "dispatch",
    calldata: ["0x1237", lo, hi, ...B.snBytes(body), "0x0", "0x0", "0x0", "0x0", "0x0", "0x0", "0xdef"] }], "fee u256(0), then Some(empty bytes), then Some(hook)");
  const sale = B.sellCallsB({ sToken: "0x0abc", box: BOXES.route, amount: 1n, zeroFeeHook: "0x0def" })[0];
  assert.deepEqual(calls[0].calldata.slice(-5), sale.calldata.slice(-5), "the same hook tail as a sale");
  for (const h of ["0x0", B.SN_DEFAULT_HOOK, "nope", `0x${(2n ** 251n).toString(16)}`]) assert.throws(() => B.rescueCalls({ mailbox: SN_MB, route, body, zeroFeeHook: h }), /zero-fee hook/, h);
  assert.equal(B.MAX_RESCUE_FEE, undefined, "no fee, no approve: nothing to cap");
  const sv = src("lib/server/starknet/stockRouteB.ts");
  assert.match(sv, /snCall\(mailbox, "quote_dispatch", \[hexFelt\(4663\), \.\.\.u256\(BigInt\(route\)\), \.\.\.snBytes\(body\), "0x0", "0x0", "0x0", "0x0", hexFelt\(BigInt\(zeroFeeHook\)\)\]\)/);
  assert.match(sv, /if \(fee !== 0n\) throw bad\("The zero-fee hook quoted a Hyperlane fee: rescues are off until that's fixed\.", 503\);/);
  assert.match(sv, /calls = rescueCalls\(\{ mailbox: W\.mailbox, route: c\.route, body, zeroFeeHook: c\.zeroFeeHook \}\);/);
});

test("GET /config and GET /rescue: dark like the rest (404 with the flag off or nothing deployed), pay or layerswap, rescue window checked", async () => {
  for (const f of ["app/api/starknet/stock-route-b/config/route.ts", "app/api/starknet/stock-route-b/rescue/[hash]/route.ts"]) {
    const api = src(f);
    const body = api.slice(api.indexOf("export async function GET"));
    assert.match(body.split("\n")[1], /if \(!stockRouteBEnabled\(\) \|\| !stockRouteBConfig\(\)\) return NextResponse\.json\(\{ error: "Not found\." \}, \{ status: 404 \}\);/, f);
  }
  assert.match(src("app/api/starknet/stock-route-b/rescue/[hash]/route.ts"), /params: Promise<\{ hash: string \}>/);
  await assert.rejects(S.stockRouteBConfigView(), (e) => e.status === 404);
  await assert.rejects(S.stockRouteBRescue(`0x${"ab".repeat(32)}`, { action: "pay", payTo: "0x000000000000000000000000000000000000bEEF" }), (e) => e.status === 404);
  process.env.STARKNET_STOCK_ROUTE_B = "1";
  try {
    await assert.rejects(S.stockRouteBRescue(`0x${"ab".repeat(32)}`, { action: "pay", payTo: "0x000000000000000000000000000000000000bEEF" }), (e) => e.status === 404, "flag on, nothing deployed");
  } finally {
    delete process.env.STARKNET_STOCK_ROUTE_B;
  }
  const sv = src("lib/server/starknet/stockRouteB.ts");
  assert.match(sv, /if \(action !== "pay" && action !== "layerswap"\) throw bad/);
  await assert.rejects(S.stockRouteBRescue(`0x${"ab".repeat(32)}`, { action: "layerswap" }), (e) => e.status === 404, "the Layerswap action is dark too");
  assert.match(sv, /const expired = nowS > deadline \|\| \(lsExpiry !== undefined && nowS > lsExpiry\)/, "a sale expires at either expiry, like _rescueTarget");
  assert.match(sv, /const gate = rescueOpen\(\{ side: o\.side, state: o\.state, txs: o\.txs, deadline, lsExpiry, nowS, delayS: BigInt\(delayS\), lane \}\);\n  if \(!gate\.open\) throw bad\(gate\.problem, 409\);/);
  assert.match(sv, /const lane = expired \? null : await routeBLaneStatus\(now\)/, "the lane is read only before the deadline");
  assert.match(sv, /functionName: "rescueSeq", args: \[box\]/);
  assert.match(sv, /functionName: "rescuePending", args: \[box\]/);
  assert.match(sv, /functionName: "RESCUE_DELAY" \}/);
  // the lane's last delivery is shared through KV (the keeper worker and the API are different processes)
  assert.match(sv, /if \(hypDeliveredToStarknet\(o\)\) \{[\s\S]{0,260}kvSave\(LANE_KEY, at, TTL\)/);
  assert.match(sv, /rhToSnLane\(orders, await kvLoad<number \| null>\(LANE_KEY, null\), now\)/);
  assert.match(sv, /snCall\(mailbox, "quote_dispatch"/);
});

// ───────────────────────────── Hyperlane metadata ─────────────────────────────

const keys = Array.from({ length: 4 }, () => privateKeyToAccount(generatePrivateKey()));
const vals = keys.map((k) => k.address).sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
const acct = (a) => keys.find((k) => k.address === a);
const hook32 = `0x${B.RH_MERKLE_HOOK.slice(2).toLowerCase().padStart(64, "0")}`;
const buyMsg = (o = {}) => ({ version: 3, nonce: 13_940, origin: 4663, sender: `0x${"11".repeat(20).padStart(64, "0")}`, destination: B.SN_DOMAIN, recipient: `0x${"0abc".padStart(64, "0")}`,
  body: `0x${"1234".padStart(64, "0")}${(10n ** 18n).toString(16).padStart(64, "0")}`, ...o });
async function sign(k, m, { index = 13_937, root = `0x${"aa".repeat(32)}`, hook = hook32, domain = m.origin } = {}) {
  const id = messageId(m);
  const dh = keccak256(encodePacked(["uint32", "bytes32", "string"], [domain, hook, "HYPERLANE"]));
  const digest = keccak256(encodePacked(["bytes32", "bytes32", "uint32", "bytes32"], [dh, root, index, id]));
  return { value: { checkpoint: { merkle_tree_hook_address: hook, mailbox_domain: domain, root, index }, message_id: id }, serialized_signature: await k.signMessage({ message: { raw: digest } }) };
}

test("message-id metadata: hook | root | index | the first `threshold` signatures in validator order; foreign or short sets give null", async () => {
  const m = buyMsg();
  const set = { validators: vals, threshold: 3 };
  const cps = await Promise.all([vals[3], vals[0], vals[2]].map((v) => sign(acct(v), m)));
  const meta = await B.messageIdMetadata(m, cps, set);
  const sigs = await Promise.all([vals[0], vals[2], vals[3]].map(async (v) => (await sign(acct(v), m)).serialized_signature.slice(2)));
  assert.equal(meta, `0x${hook32.slice(2)}${"aa".repeat(32)}${(13_937).toString(16).padStart(8, "0")}${sigs.join("")}`);
  assert.equal(await B.messageIdMetadata(m, cps.slice(0, 2), set), null, "2 of 4");
  const stranger = privateKeyToAccount(generatePrivateKey());
  assert.equal(await B.messageIdMetadata(m, [...cps.slice(0, 2), await sign(stranger, m)], set), null, "a non-validator doesn't count");
  assert.equal(await B.messageIdMetadata(m, [...cps.slice(0, 2), await sign(acct(vals[1]), buyMsg({ nonce: 1 }))], set), null, "another message's checkpoint doesn't count");
  assert.equal(await B.messageIdMetadata(m, [...cps.slice(0, 2), await sign(acct(vals[1]), m, { root: `0x${"bb".repeat(32)}` })], set), null, "different checkpoints don't mix");
  assert.equal((await B.messageIdMetadata(m, [...cps, await sign(acct(vals[1]), m)], set)).length, 2 + 2 * (32 + 32 + 4 + 3 * 65), "exactly threshold signatures");
});

test("ISM tree metadata: Robinhood's default-ISM shape (aggregation 2/2 [routing -> aggregation 1/1 [message-id, merkle-root], pausable])", async () => {
  const m = buyMsg({ origin: B.SN_DOMAIN, destination: 4663 });
  const set = { validators: vals.slice(0, 3), threshold: 2 };
  const cps = await Promise.all(set.validators.slice(0, 2).map((v) => sign(acct(v), m)));
  const tree = { type: "routing", next: { type: "aggregation", threshold: 2, modules: [
    { type: "routing", next: { type: "aggregation", threshold: 1, modules: [{ type: "messageId", ...set }, { type: "unsupported" }] } },
    { type: "null" },
  ] } };
  const meta = await B.ismMetadata(tree, m, cps);
  const inner = await B.messageIdMetadata(m, cps, set);
  const innerLen = (inner.length - 2) / 2;
  const h = (n) => n.toString(16).padStart(8, "0");
  const agg1 = `${h(16)}${h(16 + innerLen)}${h(0)}${h(0)}${inner.slice(2)}`; // module 2 (merkle root) skipped
  const agg1Len = agg1.length / 2;
  assert.equal(meta, `0x${h(16)}${h(16 + agg1Len)}${h(16 + agg1Len)}${h(16 + agg1Len)}${agg1}`, "pausable: present, empty");
  assert.equal(await B.ismMetadata(tree, m, cps.slice(0, 1)), null, "1 of 2 signatures");
  assert.equal(await B.ismMetadata({ type: "aggregation", threshold: 2, modules: [{ type: "unsupported" }, { type: "null" }] }, m, cps), null);
});

test("Starknet Dispatch events parse back to the message whose id the merkle hook inserted; a mismatch is dropped", () => {
  const m = buyMsg({ origin: B.SN_DOMAIN, destination: 4663, sender: `0x${"0abc".padStart(64, "0")}`, recipient: `0x${"22".repeat(20).padStart(64, "0")}`, body: `0x${"ab".repeat(70)}` });
  const lo = (x) => `0x${(BigInt(x) & (2n ** 128n - 1n)).toString(16)}`, hi = (x) => `0x${(BigInt(x) >> 128n).toString(16)}`;
  const words = []; const b = m.body.slice(2);
  for (let i = 0; i < b.length; i += 32) words.push(`0x${b.slice(i, i + 32).padEnd(32, "0")}`);
  const mailbox = "0x05520a179658bd81e19d4e41abce2bc397bab5af302dadea70d8918c3cbdcea8";
  const dispatch = { from_address: mailbox, keys: [B.SN_SELECTOR.Dispatch, "0xabc", "0x1237", lo(m.recipient), hi(m.recipient)],
    data: ["0x3", `0x${m.nonce.toString(16)}`, `0x${m.origin.toString(16)}`, lo(m.sender), hi(m.sender), "0x1237", lo(m.recipient), hi(m.recipient), `0x${(b.length / 2).toString(16)}`, `0x${words.length.toString(16)}`, ...words] };
  const id = messageId(m);
  const ins = { from_address: "0x1", keys: [B.SN_SELECTOR.InsertedIntoTree], data: [lo(id), hi(id), "0x21f0"] };
  const got = B.snDispatches([dispatch, ins], { mailbox });
  assert.equal(got.length, 1);
  assert.equal(got[0].index, 0x21f0);
  assert.equal(encodeMessage(got[0].msg), encodeMessage(m));
  assert.deepEqual(B.snDispatches([dispatch, { ...ins, data: [lo(id), "0x1", "0x5"] }], { mailbox }), [], "id mismatch");
  assert.deepEqual(B.snDispatches([{ ...dispatch, from_address: "0x2" }, ins], { mailbox }), [], "not the mailbox");
  assert.deepEqual(B.warpBody(buyMsg().body), { recipient: U, amount: 10n ** 18n });
});

// ───────────────────────────── the self-relays (fake buckets and chains) ─────────────────────────────

const STOCK = { token: NVDA, router: "0x1111111111111111111111111111111111111111", sToken: "0x0abc", name: "S-NVIDIA", symbol: "S-NVDA", decimals: 18 };
const CFG = { ...BOXES, ism: "0x00000000000000000000000000000000000015a0", lsDepository: "0xE226E4825CB215aBaFAd98fdd400583eAb6a594f", usdg: { router: "0x2222222222222222222222222222222222222222", sToken: "0x0bbb" },
  zeroFeeHook: "0x0def", snIsmValidators: vals, keeperFee: { buy: 250_000n, sell: 100_000n }, feeBps: 50, venues: { kyber: 1 }, stocks: { NVDA: STOCK } };
const rhLogs = (m, index) => {
  const id = messageId(m);
  const msg = encodeMessage(m);
  return [
    { address: B.RH_MAILBOX, topics: encodeEventTopics({ abi: A.mailboxAbi, eventName: "Dispatch", args: { sender: STOCK.router, destination: B.SN_DOMAIN, recipient: m.recipient } }), data: encodeAbiParameters([{ type: "bytes" }], [msg]), blockNumber: 1n, transactionHash: "0x01", logIndex: 0, transactionIndex: 0, blockHash: "0x02", removed: false },
    { address: B.RH_MERKLE_HOOK, topics: encodeEventTopics({ abi: A.mailboxAbi, eventName: "InsertedIntoTree" }), data: encodeAbiParameters([{ type: "bytes32" }, { type: "uint32" }], [id, index]), blockNumber: 1n, transactionHash: "0x01", logIndex: 1, transactionIndex: 0, blockHash: "0x02", removed: false },
  ];
};
function fakeDeps(o = {}) {
  const w = { t: 0, fetches: [], rounds: 0, processed: [], delivered: new Set(), signers: new Map(), ...o };
  const deps = {
    buckets: { rh: vals.map((a, i) => ({ address: a, bucket: `https://b${i}` })), sn: vals.slice(0, 3).map((a, i) => ({ address: a, bucket: `https://s${i}` })) },
    now: () => w.t,
    sleep: async (ms) => { w.t += ms; w.rounds++; await new Promise((r) => setImmediate(r)); },
    fetchCheckpoint: async (url) => { w.fetches.push([w.rounds, url]); const f = w.signers.get(url.split("/checkpoint_")[0]); return f ? f(w) : null; },
    rhReceiptLogs: async () => w.logs,
    snDelivered: async (id) => w.delivered.has(id),
    snProcess: async (meta, m) => { w.processed.push({ meta, m }); w.delivered.add(messageId(m)); return { tx: "0x5afe", ok: true }; },
    snEvents: async () => w.snEvents ?? null,
    rhDelivered: async (id) => w.delivered.has(id),
    rhIsmTree: async () => w.tree,
    rhRoom: async () => (w.room ? w.room(w) : { available: 10n ** 30n, availableSale: 0n, paused: false }),
    rhExpected: async () => w.expectedUntil ?? 0n,
    rhExpect: async (route, order) => { (w.expects ??= []).push({ route, order }); if (w.expectFails) return { tx: "0xe1", ok: false }; w.expectedUntil = order.deadline < order.lsExpiry ? order.deadline : order.lsExpiry; return { tx: "0xe1", ok: true }; },
    rhProcess: async (meta, message) => { w.processed.push({ meta, message }); w.delivered.add(keccak256(message)); return { tx: "0xbeef", ok: true }; },
  };
  return { w, deps };
}
const settle = async (view) => { for (let i = 0; i < 2_000 && !view.delivered && !(view.error && !view.held); i++) await new Promise((r) => setImmediate(r)); return view; };

test("Robinhood -> Starknet: all 4 buckets polled together each 400 ms; processed at the 3rd signature with the exact metadata", async () => {
  R.resetRelays();
  const m = buyMsg({ sender: `0x${STOCK.router.slice(2).toLowerCase().padStart(64, "0")}`, recipient: `0x${"0abc".padStart(64, "0")}` });
  const { w, deps } = fakeDeps({ logs: rhLogs(m, 13_937) });
  // validators sign after 0, 1, 2 and 5 rounds
  [0, 1, 2, 5].forEach((at, i) => w.signers.set(`https://b${i}`, (x) => (x.rounds >= at ? sign(acct(vals[i]), m) : null)));
  const v = R.relayRhToSn(CFG, "0x01", deps);
  assert.equal(R.relayRhToSn(CFG, "0x01", deps), v, "one run per transaction");
  await settle(v, w);
  assert.equal(v.delivered, true, v.error);
  assert.equal(v.snTx, "0x5afe");
  assert.equal(w.processed.length, 1);
  assert.equal(w.processed[0].meta, await B.messageIdMetadata(m, await Promise.all(vals.slice(0, 3).map((a) => sign(acct(a), m))), { validators: vals, threshold: 3 }));
  const round0 = w.fetches.filter(([r]) => r === 0).map(([, u]) => u.split("/checkpoint_")[0]);
  assert.deepEqual(round0.sort(), ["https://b0", "https://b1", "https://b2", "https://b3"], "every bucket in the first round");
  assert.ok(w.fetches.every(([, u]) => u.endsWith("/checkpoint_13937_with_id.json")));
  assert.ok(w.t <= 3 * R.RELAY_POLL_MS, "no slower than the 3rd signer");
  assert.equal(w.fetches.filter(([, u]) => u.startsWith("https://b0")).length, 1, "a found checkpoint is kept, not re-fetched");
});

test("Robinhood -> Starknet: our send reverting because another relayer delivered first is a delivery, not an error (2026-12-16 live)", async () => {
  R.resetRelays();
  const m = buyMsg({ sender: `0x${STOCK.router.slice(2).toLowerCase().padStart(64, "0")}`, recipient: `0x${"0abc".padStart(64, "0")}` });
  const { w, deps } = fakeDeps({ logs: rhLogs(m, 7) });
  [0, 0, 0].forEach((at, i) => w.signers.set(`https://b${i}`, () => sign(acct(vals[i]), m)));
  // the outside relayer lands in the same block: ours reverts "Mailbox: already delivered"
  const v = await settle(R.relayRhToSn(CFG, "0x0e5c", { ...deps, snProcess: async (meta, msg) => { w.delivered.add(messageId(msg)); return { tx: "0xdead", ok: false }; } }), w);
  assert.equal(v.delivered, true);
  assert.equal(v.error, undefined, "no 'reverted: retrying' line");
  assert.equal(v.snTx, undefined, "our reverted tx is never the order's delivery (the order would refuse it and wait 30 s)");
  // a revert with the message still undelivered is still an error
  R.resetRelays();
  const f2 = fakeDeps({ logs: rhLogs(m, 7) });
  [0, 1, 2].forEach((i) => f2.w.signers.set(`https://b${i}`, () => sign(acct(vals[i]), m)));
  const x = await settle(R.relayRhToSn(CFG, "0x0e5d", { ...f2.deps, snProcess: async () => ({ tx: "0xdead", ok: false }) }), f2.w);
  assert.equal(x.delivered, false);
  assert.match(x.error, /The Starknet delivery reverted: retrying/);
});

test("Robinhood -> Starknet: a message that isn't one of our routes is never paid for", async () => {
  R.resetRelays();
  const m = buyMsg({ sender: `0x${"99".repeat(20).padStart(64, "0")}` });
  const { w, deps } = fakeDeps({ logs: rhLogs(m, 1) });
  const v = await settle(R.relayRhToSn(CFG, "0x02", deps), w);
  assert.equal(v.delivered, false);
  assert.match(v.error, /Not a STARKPad stock route message/);
  assert.equal(w.processed.length, 0);
});

test("Starknet -> Robinhood: the sale's burn only (box + amount + S- sender), held while the bucket has no room, then processed once", async () => {
  R.resetRelays();
  const box = "0x3333333333333333333333333333333333333333";
  const m = { version: 3, nonce: 9, origin: B.SN_DOMAIN, sender: `0x${"0abc".padStart(64, "0")}`, destination: 4663, recipient: `0x${STOCK.router.slice(2).toLowerCase().padStart(64, "0")}`,
    body: `0x${box.slice(2).padStart(64, "0")}${(10n ** 18n).toString(16).padStart(64, "0")}` };
  const lo = (x) => `0x${(BigInt(x) & (2n ** 128n - 1n)).toString(16)}`, hi = (x) => `0x${(BigInt(x) >> 128n).toString(16)}`;
  const b = m.body.slice(2), words = [];
  for (let i = 0; i < b.length; i += 32) words.push(`0x${b.slice(i, i + 32).padEnd(32, "0")}`);
  const id = messageId(m);
  const snEvents = [
    { from_address: "0x05520a179658bd81e19d4e41abce2bc397bab5af302dadea70d8918c3cbdcea8", keys: [B.SN_SELECTOR.Dispatch], data: ["0x3", "0x9", `0x${B.SN_DOMAIN.toString(16)}`, lo(m.sender), hi(m.sender), "0x1237", lo(m.recipient), hi(m.recipient), `0x${(b.length / 2).toString(16)}`, `0x${words.length.toString(16)}`, ...words] },
    { from_address: "0x7", keys: [B.SN_SELECTOR.InsertedIntoTree], data: [lo(id), hi(id), "0x10"] },
  ];
  const set = { validators: vals.slice(0, 3), threshold: 2 };
  const tree = { type: "routing", next: { type: "aggregation", threshold: 2, modules: [{ type: "routing", next: { type: "aggregation", threshold: 1, modules: [{ type: "messageId", ...set }, { type: "unsupported" }] } }, { type: "null" }] } };
  let roomAsks = 0;
  const { w, deps } = fakeDeps({ snEvents, tree, room: () => ({ available: ++roomAsks < 3 ? 0n : 10n ** 18n, availableSale: 10n ** 20n, paused: false }) });
  [0, 0, 9].forEach((at, i) => w.signers.set(`https://s${i}`, (x) => (x.rounds >= at ? sign(acct(vals[i]), m) : null)));
  const wrong = R.relaySnToRh(CFG, "0xa1", { router: STOCK.router, box: "0x4444444444444444444444444444444444444444", amount: 10n ** 18n }, deps);
  await settle(wrong, w);
  assert.match(wrong.error, /isn't this sale's burn/);
  const v = R.relaySnToRh(CFG, "0xa1", { router: STOCK.router, box, amount: 10n ** 18n }, deps);
  for (let i = 0; i < 400 && !v.held; i++) await new Promise((r) => setImmediate(r));
  assert.equal(v.held, true, `held while over the limit: ${JSON.stringify(v)}`);
  await settle(v, w);
  assert.equal(v.delivered, true, v.error);
  assert.equal(v.held, false);
  assert.equal(w.processed.length, 1);
  assert.equal(w.processed[0].message, encodeMessage(m));
  assert.equal(w.processed[0].meta, await B.ismMetadata(tree, m, await Promise.all(vals.slice(0, 2).map((a) => sign(acct(a), m)))));
});

// ───────────────────────────── the keeper (mocked chain) ─────────────────────────────

const T0 = 1_800_000_000_000;
const ROUTE_OK = (amountIn, receiver, tokenIn = B.USDG, tokenOut = NVDA) => `${A.KYBER_SWAP_SELECTOR}${encodeAbiParameters(A.kyberSwapParams, [{ callTarget: "0x000000000000000000000000000000000000E0E0", approveTarget: "0x0000000000000000000000000000000000000000", targetData: "0x",
  desc: { srcToken: tokenIn, dstToken: tokenOut, srcReceivers: [], srcAmounts: [], feeReceivers: [], feeAmounts: [], dstReceiver: receiver, amount: amountIn, minReturnAmount: 1n, flags: 0n, permit: "0x" }, clientData: "0x" }]).slice(2)}`;
function chain(o = {}) {
  const w = { t: T0, head: 5_000n, state: new Map(), bal: new Map(), logs: [], sends: [], receipts: new Map(), kyberCalls: [], relays: [], snRx: new Map(), ls: null,
    rate: 10n ** 10n * 2n, paused: new Set(), rescue: new Map(), rescueRan: [], relayView: { delivered: false, messageIds: [] }, snRelay: { delivered: false, messageIds: [] }, onSend: () => "success", snEv: new Map(), scans: [], ...o };
  const k = (t, a) => `${t.toLowerCase()}:${a.toLowerCase()}`;
  w.setBal = (t, a, v) => w.bal.set(k(t, a), v);
  let n = 0;
  const io = {
    now: () => w.t,
    head: async () => w.head,
    boxState: async (b) => (w.state.has(b.toLowerCase()) ? w.state.get(b.toLowerCase()) : null),
    balance: async (t, a) => w.bal.get(k(t, a)) ?? 0n,
    boxLogs: async (b, from, to) => w.logs.filter((l) => l.box.toLowerCase() === b.toLowerCase() && l.block >= from && l.block <= to),
    hypFee: async () => 1_000n,
    send: async (fn, args, value, nonce) => {
      if (w.sendThrows) { (w.sendAttempts ??= []).push({ fn, nonce }); throw new Error(w.sendThrows); }
      const hash = `0x${(++n).toString(16).padStart(64, "0")}`;
      const s = { fn, args, value, nonce: nonce ?? 100 + n, hash };
      w.sends.push(s);
      const r = w.onSend(s, w);
      w.receipts.set(hash, r);
      return { hash, nonce: s.nonce };
    },
    receipt: async (h) => w.receipts.get(h) ?? null,
    kyber: async (tin, tout, amountIn, box) => { w.kyberCalls.push(amountIn); return { data: ROUTE_OK(amountIn, box, tin, tout), out: tin === B.USDG ? (amountIn * w.rate) : (amountIn * 100n) / 10n ** 12n }; },
    lsSwap: async (id) => { w.lsReads = (w.lsReads ?? 0) + 1; return w.swaps && Object.hasOwn(w.swaps, id) ? w.swaps[id] : w.ls; },
    snReceipt: async (tx) => w.snRx.get(tx) ?? null,
    // a Starknet transaction as the chain has it (w.snEv: its events once it succeeded; w.snRx "reverted" = reverted)
    snTx: async (tx) => { w.snTxReads = (w.snTxReads ?? 0) + 1; if (w.snTxErr) throw new Error(w.snTxErr); return w.snRx.get(tx) === "reverted" ? { status: "reverted" } : w.snRx.get(tx) === "success" ? { status: "success", events: w.snEv.get(tx) ?? [] } : null; },
    snBurnScan: async (e, from) => { w.scans.push(from); return w.scan ? w.scan(e, from) : { tx: null, next: from + 10, done: true }; },
    nonce: async () => w.minedNonce ?? null,
    relayToStarknet: (tx) => { w.relays.push(tx); return w.relayView; },
    relayToRobinhood: (tx, e) => { w.relays.push([tx, e]); return w.snRelay; },
    feeBps: async () => { if (w.feeErr) throw new Error(w.feeErr); return w.fee ?? 0; },
    homeNotice: async (box, token) => w.notices?.get(`${box}:${token}`.toLowerCase()) ?? { since: 0n, amount: 0n },
    lateExit: async (u) => { (w.lateAsks ??= []).push(u); return w.lateOk ?? true; },
    rescuePending: async (b) => { w.pendingReads = (w.pendingReads ?? 0) + 1; if (w.pausedErr) throw new Error(w.pausedErr); return w.paused.has(b.toLowerCase()); },
    rescueOf: async (b) => { if (w.rescueErr) throw new Error(w.rescueErr); return w.rescue.get(b.toLowerCase()) ?? { action: 0, lsExpiry: 0n, notBefore: 0n, vetoed: false }; },
    rescueLogs: async (b, from, to) => w.rescueRan.filter((l) => l.box.toLowerCase() === b.toLowerCase() && l.block >= from && l.block <= to),
    lsRescueSwapId: async (id) => { if (w.lsrErr) throw new Error(w.lsrErr); return w.lsr?.[BigInt(id).toString(16)] ?? null; },
    // stage 0: validator freshness (w.lane: a verdict per lane, or w.laneErr to make the read throw) and the price gate
    laneFresh: async (lane) => { (w.laneReads ??= []).push(lane); if (w.laneErr) throw new Error(w.laneErr); return w.lane?.[lane] ?? { lane, ok: true, signed: 4, of: 4, need: 3, required: 10, count: 11, at: w.t }; },
    priceGate: async (p) => { (w.priceAsks ??= []).push(p); if (w.priceErr) throw new Error(w.priceErr); return w.price ?? { ok: true }; },
  };
  return { w, io };
}
const CFGK = { ...CFG, stocks: { NVDA: STOCK } };
function buyOrder(extra = {}) {
  const ord = { snUser: U, stock: NVDA, minIn: 49_000_000n, minRate: 10n ** 28n, keeperFee: 250_000n, feeBps: 0, deadline: BigInt(T0 / 1000 + 1800), salt: SALT, lane: 0 };
  const box = B.buyBoxOf(CFGK, ord);
  return { hash: B.buyHash(ord), side: "buy", ticker: "NVDA", snUser: U, created: T0, buy: B.buyToWire(ord), box, homeBox: B.homeBoxOf(CFGK, U),
    ls: { id: "ls1", amount6: "50000000", receive6: "49900000", minReceive6: "49000000" }, quote: { expect: "1", min: "1", seconds: 25, costs: {} },
    state: "confirmed", history: [{ state: "confirmed", at: T0 }], receipts: {}, txs: {}, fromBlock: "4000", ...extra };
}
const step = (io, o) => S.stockRouteBStep(io, CFGK, o);

test("buy: the route pre-built for the expected arrival is used on arrival; openAndBuy pays the Hyperlane fee as value", async () => {
  const { w, io } = chain({ ls: { status: "ls_transfer_pending" } });
  const o = buyOrder();
  S.dropRoute(o.hash);
  await step(io, o);
  assert.equal(o.state, "ls_pending");
  assert.equal(await S.prebuildRoute(io, o), true);
  assert.deepEqual(w.kyberCalls, [49_650_000n], "built for Layerswap's expected receive less the keeper fee");
  assert.equal(await S.prebuildRoute(io, o), false, "fresh: not rebuilt within 5 s");
  w.t += S.ROUTE_REFRESH_MS;
  await S.prebuildRoute(io, o);
  assert.equal(w.kyberCalls.length, 2, "refreshed every 5 s while waiting");
  w.setBal(B.USDG, o.box, 49_900_000n);
  await step(io, o);
  assert.equal(w.kyberCalls.length, 2, "the arrival matched: no build on the hot path");
  assert.equal(w.sends.length, 1);
  const s = w.sends[0];
  assert.equal(s.fn, "openAndBuy");
  assert.equal(s.args[2], 49_650_000n);
  assert.equal(s.args[1], 1, "the Kyber venue");
  assert.equal(s.value, (1_000n * 11n) / 10n + 1n);
  assert.equal(o.state, "relaying");
  assert.deepEqual(w.relays, [s.hash], "the relay starts in the same pass");
  assert.equal(B.timeline(o).showRow, false, "no row before Starknet's receipt");
});

test("buy: an arrival other than expected is rebuilt for the real amount; a route under the floor is never sent", async () => {
  const { w, io } = chain();
  const o = buyOrder({ state: "ls_pending" });
  S.dropRoute(o.hash);
  await S.prebuildRoute(io, o);
  w.setBal(B.USDG, o.box, 49_500_000n);
  w.rate = 10n ** 9n; // 10x under the order's minRate
  await step(io, o);
  assert.deepEqual(w.kyberCalls, [49_650_000n, 49_250_000n]);
  assert.equal(w.sends.length, 0);
  assert.equal(o.state, "funded");
  assert.match(o.note, /under your floor/);
  w.rate = 10n ** 10n * 2n;
  await step(io, o);
  assert.equal(w.sends.length, 0, "an under-floor route is kept ROUTE_RETRY_MS before KyberSwap is asked again (audit M2)");
  assert.equal(w.kyberCalls.length, 2);
  w.t += S.ROUTE_RETRY_MS;
  await step(io, o);
  assert.equal(w.sends.length, 1);
  assert.equal(w.sends[0].args[2], 49_250_000n);
});

test("buy: a timed-out send is kept and replaced only with the SAME nonce; never a second action", async () => {
  const { w, io } = chain({ onSend: () => null });
  const o = buyOrder({ state: "ls_pending" });
  S.dropRoute(o.hash);
  w.setBal(B.USDG, o.box, 49_900_000n);
  await step(io, o);
  assert.equal(w.sends.length, 1);
  assert.equal(o.pending.buy.hash, w.sends[0].hash, "saved before the wait");
  w.t += 30_000;
  await step(io, o);
  assert.equal(w.sends.length, 1, "inside the stale window: not resent");
  w.t += S.PENDING_STALE_MS;
  await step(io, o);
  assert.equal(w.sends.length, 2);
  assert.equal(w.sends[1].nonce, w.sends[0].nonce, "replacement at the same nonce");
  // the replacement mines: the box is done, and the chain (not our sends) says so from now on
  w.receipts.set(w.sends[1].hash, "success");
  w.state.set(o.box.toLowerCase(), 1);
  w.setBal(B.USDG, o.box, 0n);
  await step(io, o);
  assert.equal(o.txs.buy, w.sends[1].hash);
  assert.equal(o.state, "relaying");
  assert.equal(w.sends.length, 2);
});

test("buy: a box someone else bought counts (its Bought event); delivered only with the Starknet success receipt", async () => {
  const { w, io } = chain();
  const o = buyOrder({ state: "ls_pending" });
  w.state.set(o.box.toLowerCase(), 1);
  w.logs.push({ box: o.box, name: "Bought", tx: `0x${"b0".repeat(32)}`, block: 4_500n });
  w.relayView = { delivered: true, snTx: "0x5n", messageIds: ["0x01"] };
  await step(io, o);
  assert.equal(w.sends.length, 0);
  assert.equal(o.txs.buy, `0x${"b0".repeat(32)}`);
  assert.equal(o.state, "relaying", "delivered says the relay, but no receipt read yet");
  w.snRx.set("0x5n", "success");
  await step(io, o);
  assert.equal(o.state, "delivered");
  const t = B.timeline(o);
  assert.equal(t.showRow, true);
  assert.equal(t.receipt, "0x5n");
  assert.deepEqual(t.steps.map((x) => x.state), ["confirmed", "bought", "relaying", "delivered"]);
  // a lagging read can't move it back
  w.state.delete(o.box.toLowerCase());
  await S.stockRouteBStep(io, CFGK, o).catch(() => {});
  assert.equal(o.state, "delivered");
});

test("buy: not bought by the deadline -> refundBuy (USDG route fee) -> refunded only once Starknet has it", async () => {
  const { w, io } = chain();
  const o = buyOrder({ state: "funded" });
  w.setBal(B.USDG, o.box, 49_900_000n);
  w.t = (T0 / 1000 + 1800 - Number(S.ACT_MARGIN_S) + 1) * 1000;
  await step(io, o);
  assert.equal(w.sends.length, 0, "too close to the deadline to buy, too early to refund");
  w.t = (T0 / 1000 + 1801) * 1000;
  await step(io, o);
  assert.equal(w.sends[0].fn, "refundBuy");
  assert.equal(o.state, "refunding");
  w.state.set(o.box.toLowerCase(), 2);
  w.setBal(B.USDG, o.box, 0n);
  w.relayView = { delivered: true, messageIds: ["0x0f"] };
  await step(io, o);
  assert.equal(o.state, "refunded");
  assert.equal(B.timeline(o).receipt, "delivered:0x0f", "someone else's delivery: the mailbox's word");
});

const NB = (sec) => BigInt(T0 / 1000 + sec);
const CHECK = () => S.RESCUE_CHECK_MS;
function requestRescue(w, box, notBefore = NB(7200), action = 1) {
  w.paused.add(box.toLowerCase());
  w.rescue.set(box.toLowerCase(), { action, lsExpiry: 0n, notBefore, vetoed: false });
}
const last = (o) => o.history[o.history.length - 1];

test("rescue transition: live -> rescue_requested (value at the box): no send, no Kyber build, the live state kept; other orders only pause", async () => {
  const { w, io } = chain();
  const o = buyOrder({ state: "ls_pending" });
  S.dropRoute(o.hash);
  w.setBal(B.USDG, o.box, 49_900_000n);
  requestRescue(w, o.box);
  await step(io, o);
  assert.equal(o.state, "rescue_requested");
  assert.deepEqual([o.rescue.before, o.rescue.notBefore, o.rescue.action], ["ls_pending", Number(NB(7200)), 1]);
  assert.deepEqual([w.sends.length, w.kyberCalls.length], [0, 0]);
  assert.equal(o.note, S.RESCUE_PAUSE_NOTE);
  const v = S.routeBView(o);
  assert.deepEqual([v.rescuePending, v.rescue.before, v.label, v.final, v.showRow], [true, "ls_pending", "Rescue requested", false, false]);
  assert.equal(await S.prebuildRoute(io, o), false, "the loop's 5 s pre-build skips a frozen box");
  // a sale whose return hasn't left yet is still at the box; once it has, a pending rescue only pauses sweeps
  const c2 = chain();
  const so = sellOrder({ state: "returning" });
  requestRescue(c2.w, so.box);
  await step(c2.io, so);
  assert.equal(so.state, "rescue_requested");
  const c3 = chain();
  const bo = buyOrder({ state: "relaying", txs: { buy: "0x01" } });
  c3.w.state.set(bo.box.toLowerCase(), A.BOX_DONE);
  requestRescue(c3.w, bo.box);
  await step(c3.io, bo);
  assert.equal(bo.state, "relaying", "bought: the stock already left, the rescue can't change where it goes");
});

test("rescue transition: rescue_requested -> back to the live state on a guardian veto; the order then fills", async () => {
  const { w, io } = chain();
  const o = buyOrder({ state: "ls_pending" });
  S.dropRoute(o.hash);
  w.setBal(B.USDG, o.box, 49_900_000n);
  requestRescue(w, o.box);
  await step(io, o);
  assert.equal(o.state, "rescue_requested");
  w.paused.clear();
  w.rescue.get(o.box.toLowerCase()).vetoed = true;
  w.t += CHECK();
  await step(io, o);
  assert.equal(o.state, "ls_pending");
  assert.match(last(o).note, /guardian vetoed/);
  assert.equal(o.rescue, undefined);
  assert.equal(S.routeBView(o).rescuePending, false);
  await step(io, o);
  assert.equal(w.sends.map((x) => x.fn).join(), "openAndBuy");
  assert.equal(o.state, "relaying");
});

test("rescue transition: rescue_requested -> back to the live state when the window lapses unexecuted; the refund then runs", async () => {
  const { w, io } = chain();
  const o = buyOrder({ state: "funded" });
  w.setBal(B.USDG, o.box, 49_900_000n);
  requestRescue(w, o.box);
  await step(io, o);
  assert.equal(o.state, "rescue_requested");
  w.t = (T0 / 1000 + 7200 + 86_400 + 1) * 1000;
  w.paused.clear(); // rescuePending turns false after notBefore + RESCUE_WINDOW
  await step(io, o);
  assert.equal(o.state, "funded");
  assert.match(last(o).note, /window passed without it running/);
  await step(io, o);
  assert.equal(w.sends.map((x) => x.fn).join(), "refundBuy", "past the deadline: the USDG goes home");
});

test("rescue transition: rescue_requested -> rescue_ready (notBefore passed AND the order expired) -> the keeper's executeRescue -> rescued (final, no row)", async () => {
  const { w, io } = chain();
  const o = buyOrder({ state: "funded" });
  w.setBal(B.USDG, o.box, 49_900_000n);
  requestRescue(w, o.box, NB(7200));
  await step(io, o);
  w.t = (T0 / 1000 + 1801) * 1000;
  await step(io, o);
  assert.equal(o.state, "rescue_requested", "expired but before notBefore");
  assert.equal(w.sends.length, 0);
  w.t = (T0 / 1000 + 7200) * 1000;
  await step(io, o);
  assert.equal(o.state, "rescued");
  assert.deepEqual(o.history.slice(-2).map((h) => h.state), ["rescue_ready", "rescued"]);
  const x = w.sends[0];
  assert.deepEqual([w.sends.length, x.fn, x.args[0], x.args[1], x.args[2], x.value], [1, "executeRescue", B.KIND_BUY, B.encodeOrder(B.KIND_BUY, B.buyFromWire(o.buy)), [], 0n]);
  assert.equal(o.txs.rescue, x.hash);
  const v = S.routeBView(o);
  assert.deepEqual([v.final, v.showRow, v.label, v.rescue], [true, false, "Rescued", null]);
  assert.ok(B.FINAL_STATES.has("rescued"));
});

test("rescue transition: rescue_requested -> rescued when anyone else ran executeRescue (the route's RescueExecuted, even for an empty box)", async () => {
  const { w, io } = chain();
  const o = sellOrder({ state: "released", snTx: "0xburn" });
  w.setBal(NVDA, o.box, 10n ** 18n);
  requestRescue(w, o.box);
  await step(io, o);
  assert.equal(o.state, "rescue_requested");
  w.rescueRan.push({ box: o.box, tx: `0x${"ab".repeat(32)}`, block: 4_500n });
  w.t += CHECK();
  await step(io, o);
  assert.equal(o.state, "rescued");
  assert.equal(o.txs.rescue, `0x${"ab".repeat(32)}`);
  assert.equal(w.sends.length, 0);
  assert.match(src("lib/server/starknet/stockRouteB.ts"), /getLogs\(\{ address: c\.route, event: RESCUE_EXECUTED, args: \{ box \}, fromBlock: from, toBlock: to \}\)/);
});

test("rescue transition: rescue_ready -> back to the live state when executeRescue kept failing until the window lapsed (retries spaced out)", async () => {
  const { w, io } = chain({ onSend: (x) => (x.fn === "executeRescue" ? "reverted" : "success") });
  const o = buyOrder({ state: "funded" });
  w.setBal(B.USDG, o.box, 49_900_000n);
  requestRescue(w, o.box, NB(7200));
  await step(io, o);
  w.t = (T0 / 1000 + 7200) * 1000;
  await step(io, o);
  assert.equal(o.state, "rescue_ready");
  assert.equal(w.sends.length, 1);
  w.t += CHECK();
  await step(io, o);
  assert.equal(w.sends.length, 1, "no resend within RESCUE_RETRY_MS");
  w.t += S.RESCUE_RETRY_MS;
  await step(io, o);
  assert.equal(w.sends.length, 2);
  w.t = (T0 / 1000 + 7200 + 86_401) * 1000;
  w.paused.clear();
  await step(io, o);
  assert.equal(o.state, "funded");
  await step(io, o);
  assert.equal(w.sends.at(-1).fn, "refundBuy", "never stuck: the normal flow finishes it");
});

test("rescue transition: a vanished record with no RescueExecuted (an RPC gap) waits RESCUE_GONE_MS, then returns; unreadable reads just retry", async () => {
  const { w, io } = chain();
  const o = buyOrder({ state: "funded" });
  w.setBal(B.USDG, o.box, 49_900_000n);
  requestRescue(w, o.box);
  await step(io, o);
  w.rescueErr = "rpc down";
  w.t += CHECK();
  await step(io, o);
  assert.equal(o.state, "rescue_requested");
  assert.match(o.note, /Can't read the rescue \(rpc down\)/);
  w.rescueErr = undefined;
  w.paused.clear();
  w.rescue.delete(o.box.toLowerCase());
  w.t += CHECK();
  await step(io, o);
  assert.equal(o.state, "rescue_requested");
  assert.equal(o.note, "Reading the rescue's result.");
  w.t += S.RESCUE_GONE_MS;
  await step(io, o);
  assert.equal(o.state, "funded");
  assert.match(last(o).note, /gone with no result/);
  // an unreadable pause before any send: nothing is sent that pass
  const c2 = chain({ pausedErr: "rpc down" });
  const b2 = buyOrder({ state: "funded" });
  c2.w.setBal(B.USDG, b2.box, 49_900_000n);
  await step(c2.io, b2);
  assert.equal(c2.w.sends.length, 0);
  assert.match(b2.note, /Can't read the box's rescue state \(rpc down\)/);
  const sv = src("lib/server/starknet/stockRouteB.ts");
  assert.match(sv, /if \(fn !== "executeRescue" && \(await paused\(io, o, fn === "flushHome" \|\| fn === "noteHome" \? o\.homeBox : o\.box\)\)\) return "paused";/, "flushHome (and its notice) is gated on the HOME box");
});

test("rescue transition: live -> rescued for an execution nobody watched (idle past its end, box open and empty)", async () => {
  const { w, io } = chain({ ls: { status: "completed" } });
  const o = buyOrder({ state: "ls_pending", history: [{ state: "confirmed", at: T0 }, { state: "ls_pending", at: T0 + 60_000 }] });
  w.t = (T0 / 1000 + 1800) * 1000 + S.LATE_RESCUE_IDLE_MS;
  await step(io, o);
  assert.equal(o.state, "ls_pending", "nothing ran yet");
  w.rescueRan.push({ box: o.box, tx: `0x${"cd".repeat(32)}`, block: 5_050n }); // after the first scan's cursor
  w.head = 5_100n;
  w.t += S.LATE_RESCUE_EVERY_MS - 1;
  await step(io, o);
  assert.equal(o.state, "ls_pending", "checked at most every LATE_RESCUE_EVERY_MS");
  w.t += 1;
  await step(io, o);
  assert.equal(o.state, "rescued");
  assert.equal(o.txs.rescue, `0x${"cd".repeat(32)}`);
});

test("lane looks dead: a value sent to Starknet waiting over 15 min with no delivery since; nothing else counts", () => {
  const M = 60_000, t = T0;
  const sent = (side, state, txKey, at, extra = {}) => ({ side, state, history: [{ state: "confirmed", at: t - 10 * M }, { state, at }], txs: txKey ? { [txKey]: "0x01" } : {}, ...extra });
  assert.equal(B.rhToSnLane([], null, t).looksDead, false, "no traffic, no verdict");
  const waiting = [sent("buy", "relaying", "buy", t)];
  assert.equal(B.rhToSnLane(waiting, null, t + 14 * M).looksDead, false, "within normal + margin");
  assert.deepEqual(B.rhToSnLane(waiting, null, t + 16 * M), { looksDead: true, waiting: 1, oldestWaitingMs: 16 * M, lastDeliveredAt: null, deadAfterMs: B.LANE_DEAD_AFTER_MS });
  assert.equal(B.rhToSnLane(waiting, t + M, t + 16 * M).looksDead, false, "a delivery landed after it was sent: validators are signing");
  assert.equal(B.rhToSnLane(waiting, t - M, t + 16 * M).looksDead, true, "an older delivery says nothing");
  assert.equal(B.rhToSnLane([sent("buy", "relaying", null, t)], null, t + 16 * M).looksDead, false, "no recorded Robinhood tx: the value hasn't provably left");
  assert.equal(B.rhToSnLane([sent("sell", "returning", "return", t)], null, t + 16 * M).looksDead, true);
  assert.equal(B.rhToSnLane([sent("sell", "ls_pending", "sell", t)], null, t + 16 * M).looksDead, false, "a sale's USDG goes by Layerswap, not this lane");
  assert.equal(B.rhToSnLane([sent("buy", "refund_relaying", "refund", t)], null, t + 16 * M).waiting, 1);
  assert.equal(B.hypDeliveredToStarknet({ side: "buy", state: "delivered", receipts: { delivered: "0xsn" } }), true);
  assert.equal(B.hypDeliveredToStarknet({ side: "buy", state: "refunded", receipts: {} }), false, "a nothing-left refund had no delivery");
  assert.equal(B.hypDeliveredToStarknet({ side: "sell", state: "delivered", receipts: { delivered: "0xout" } }), false, "Layerswap's output, not Hyperlane");
  assert.equal(B.hypDeliveredToStarknet({ side: "sell", state: "returned", receipts: { returned: "0xsn" } }), true);
});

test("rescue offer: after expiry as before; before it only when the lane looks dead and the value is still on Robinhood; runs after max(expiry, now + delay)", () => {
  const nowS = 1_800_000_000n, delayS = 7200n, dead = { looksDead: true }, alive = { looksDead: false };
  const g = (x) => B.rescueOpen({ side: "buy", state: "funded", deadline: nowS + 600n, nowS, delayS, lane: alive, ...x });
  assert.match(g({}).problem, /after the order's deadline, or earlier if deliveries to Starknet stall/);
  assert.match(g({ lane: null }).problem, /after the order's deadline/, "an unreadable lane is not a dead lane");
  assert.deepEqual(g({ lane: dead }), { open: true, why: "lane_dead", runsAfter: nowS + delayS });
  assert.deepEqual(g({ lane: dead, delayS: 60n }), { open: true, why: "lane_dead", runsAfter: nowS + 601n }, "NotExpired: never before the deadline");
  for (const st of ["bought", "relaying", "delivered", "refunded"]) assert.equal(g({ lane: dead, state: st }).open, false, st);
  assert.deepEqual(g({ nowS: nowS + 601n, state: "relaying" }), { open: true, why: "expired", runsAfter: nowS + 601n + delayS });
  const s = (x) => B.rescueOpen({ side: "sell", state: "released", deadline: nowS + 600n, lsExpiry: nowS + 300n, nowS, delayS, lane: alive, ...x });
  assert.equal(s({}).open, false);
  assert.equal(s({ nowS: nowS + 301n }).why, "expired", "a sale expires at the earlier of deadline and lsExpiry (contract _rescueTarget)");
  assert.equal(s({ lane: dead, state: "held" }).why, "lane_dead");
  assert.equal(s({ lane: dead, state: "returning", txs: { return: "0x01" } }).open, false, "the return already left");
  assert.equal(g({ lane: dead, state: "rescue_requested" }).why, "lane_dead", "a pending request can be replaced (newer seq)");
});

test("rescue vectors (DEPLOY §8 item 2): Starknet's real mailbox emitted exactly the bodies rescueBody builds; snBytes is the encoding it accepted", () => {
  let j;
  try { j = JSON.parse(src("../contracts/test/stockroute/fixtures/sn-rescue-vectors.json")); } catch { return; }
  const SN_DOMAIN = 358974494;
  const m = decodeMessage(j.message);
  assert.equal(keccak256(j.message), j.messageId);
  assert.deepEqual([m.origin, m.destination, m.body, BigInt(m.sender)], [SN_DOMAIN, 4663, j.body, BigInt(j.sender)]);
  const [kind, order, action, payTo, lsId, lsReceiver, lsAmount, lsExpiry, seq] = decodeAbiParameters(A.rescueBodyParams, j.body);
  assert.deepEqual([kind, action, seq], [B.KIND_HOME, B.ACTION_PAY_TO_EVM, 1n]);
  assert.equal(BigInt(decodeAbiParameters([{ type: "bytes32" }], order)[0]), BigInt(j.sender), "a home rescue's order is the sender");
  assert.equal(getAddress(payTo), getAddress(j.payTo));
  assert.equal(B.rescueBody({ kind, order: decodeAbiParameters([{ type: "bytes32" }], order)[0], action, payTo, lsId, lsReceiver, lsAmount, lsExpiry, seq }), j.body, "byte-exact");
  const bm = decodeMessage(j.buyMessage);
  assert.equal(bm.body, j.buyBody);
  assert.equal(BigInt(bm.sender), BigInt(j.sender));
  const d = decodeAbiParameters(A.rescueBodyParams, j.buyBody);
  assert.deepEqual([d[0], d[2], d[6], d[7], d[8]], [B.KIND_BUY, 2, 9_700_000n, 1_800_100_000n, 7n]);
  assert.equal(BigInt(d[4]), 30_264_583n, "lsId = Layerswap's sequence number, left-padded");
  const buy = decodeAbiParameters(A.BUY_ORDER_TUPLE, d[1])[0];
  assert.equal(buy.lane, 0);
  assert.equal(BigInt(buy.snUser), BigInt(j.sender));
  assert.equal(B.rescueBody({ kind: d[0], order: buy, action: d[2], payTo: d[3], lsId: d[4], lsReceiver: d[5], lsAmount: d[6], lsExpiry: d[7], seq: d[8] }), j.buyBody, "byte-exact");
  // Cairo Bytes: [size, words, ...16-byte words], the short last word right-padded (S4.2's 37-byte body)
  assert.equal(j.oddBody, `0x${"ab".repeat(37)}`);
  assert.deepEqual(B.snBytes(j.oddBody), ["0x25", "0x3", `0x${"ab".repeat(16)}`, `0x${"ab".repeat(16)}`, `0x${"ab".repeat(5)}${"0".repeat(22)}`]);
  const words = B.snBytes(j.buyBody);
  assert.deepEqual([words[0], words[1]], ["0x260", "0x26"]);
  const disp = B.rescueCalls({ mailbox: SN_MB, route: BOXES.route, body: j.buyBody, zeroFeeHook: "0x0def" })[0];
  assert.deepEqual(disp.calldata.slice(3, 3 + words.length), words);
});

test("buy: a refund that left nothing to send home (dust under the keeper fee) is final, with no delivery and no row", async () => {
  const { w, io } = chain();
  const o = buyOrder({ state: "refunding", txs: { refund: "0xrf" } });
  w.state.set(o.box.toLowerCase(), 2);
  w.relayView = { delivered: false, messageIds: [], nothing: true, error: "That transaction sent nothing to Starknet." };
  await step(io, o);
  assert.equal(o.state, "refunded");
  assert.equal(B.timeline(o).showRow, false);
  assert.equal(B.timeline(o).final, true);
});

test("buy: Layerswap's own failure and refund (USDC back on Starknet) are followed", async () => {
  const { w, io } = chain({ ls: { status: "failed" } });
  const o = buyOrder({ state: "submitted" });
  await step(io, o);
  assert.equal(o.state, "ls_failed");
  w.ls = { status: "refunded", transactions: [{ type: "refund", transaction_hash: "0xr" }] };
  await step(io, o);
  assert.equal(o.state, "ls_failed", "no receipt yet");
  w.snRx.set("0xr", "success");
  await step(io, o);
  assert.equal(o.state, "ls_refunded");
  assert.equal(B.timeline(o).showRow, false, "a refund by Layerswap is not a trade row");
});

// the ETH funding path (lib/starknet/stockRouteBFunding.ts): same box, same USDG, same fill; the payment is an ETH
// deposit and a Layerswap refund is ETH (said so on the step), never called USDC
const SN_ETH_T = "0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7";
const ETH_LS = { id: "ls1", amount6: "50000000", receive6: "49900000", minReceive6: "49000000", src: "ETH", wei: "34567890000000000" };

test("buy (ETH funding path): the ETH deposit is the payment seen; USDG in the box fills exactly like the USDC path", async () => {
  const { w, io } = chain({ ls: { status: "ls_transfer_pending" } });
  const o = buyOrder({ ls: ETH_LS, hints: [{ tx: "0xpaid", at: T0 }] });
  S.dropRoute(o.hash);
  w.snRx.set("0xpaid", "success");
  // the multicall's USDC transfer to Ekubo is not the payment: the ETH deposit of exactly `wei` from the buyer is
  w.snEv.set("0xpaid", [{ from_address: SN_ETH_T, keys: ["0x99", U, "0x1"], data: [`0x${BigInt(ETH_LS.wei).toString(16)}`, "0x0"] }]);
  await step(io, o);
  assert.equal(o.snTx, "0xpaid");
  w.setBal(B.USDG, o.box, 49_900_000n);
  await step(io, o);
  assert.equal(w.sends.length, 1);
  assert.equal(w.sends[0].fn, "openAndBuy");
  assert.equal(w.sends[0].args[2], 49_650_000n, "buyAmountIn on the real balance, as on the USDC path");
  assert.equal(o.state, "relaying");
  // a USDC-only payment event on an ETH-path order is not taken as the payment
  const c2 = chain();
  const o2 = buyOrder({ ls: ETH_LS, hints: [{ tx: "0xusdc", at: T0 }] });
  c2.w.snRx.set("0xusdc", "success");
  c2.w.snEv.set("0xusdc", [{ from_address: (await import("../lib/starknet/stockRoute.ts")).SN_USDC, keys: ["0x99", U, "0x1"], data: ["0x2faf080", "0x0"] }]);
  await step(c2.io, o2);
  assert.equal(o2.state, "confirmed");
});

test("buy (ETH funding path): Layerswap's failure and refund are followed, and both steps say the refund is ETH, not USDC", async () => {
  const { w, io } = chain({ ls: { status: "failed" } });
  const o = buyOrder({ ls: ETH_LS, state: "submitted" });
  await step(io, o);
  assert.equal(o.state, "ls_failed");
  assert.match(o.history.at(-1).note, /refund is ETH/);
  w.ls = { status: "refunded", transactions: [{ type: "refund", transaction_hash: "0xr" }] };
  w.snRx.set("0xr", "success");
  await step(io, o);
  assert.equal(o.state, "ls_refunded");
  assert.match(o.history.at(-1).note, /not USDC/);
  assert.match(o.note, /refund is ETH/);
  assert.equal(B.timeline(o).showRow, false);
  assert.equal(S.routeBView(o).funding.path, "eth");
  assert.equal(S.routeBView(buyOrder()).funding.path, "usdc");
});

function sellOrder(extra = {}) {
  const ord = { snUser: U, token: NVDA, amount: 10n ** 18n, minOut: 99_000_000n, keeperFee: 100_000n, feeBps: 0, deadline: BigInt(T0 / 1000 + 1800), lsId: VEC_SELL.lsId, lsReceiver: VEC_SELL.lsReceiver, lsAmount: 98_000_000n, lsExpiry: BigInt(T0 / 1000 + 18_000), lsAll: false, salt: SALT, lane: 0 };
  return { hash: B.sellHash(ord), side: "sell", ticker: "NVDA", snUser: U, created: T0, sell: B.sellToWire(ord), box: B.sellBoxOf(CFGK, ord), homeBox: B.homeBoxOf(CFGK, U),
    ls: { id: "ls2", amount6: "98000000" }, quote: { expect: "1", min: "1", seconds: 30, costs: {} }, state: "confirmed", history: [{ state: "confirmed", at: T0 }], receipts: {}, txs: {}, fromBlock: "4000", ...extra };
}

test("sell: burn -> self-relay into Robinhood (held while over the limit) -> openAndSell -> delivered at Layerswap's Starknet receipt", async () => {
  const { w, io } = chain();
  const o = sellOrder({ state: "submitted", snTx: "0xburn" });
  await step(io, o);
  assert.equal(o.state, "submitted", "the burn's receipt isn't in");
  w.snRx.set("0xburn", "success");
  w.snEv.set("0xburn", burnEvents({ box: o.box, amount: 10n ** 18n })); // the receipt holds this sale's own dispatch
  w.snRelay = { delivered: false, held: true, messageIds: [], error: "Waiting for release room (the route's hourly limit)." };
  await step(io, o);
  assert.equal(o.state, "held");
  assert.deepEqual(w.relays.at(-1), ["0xburn", { router: STOCK.router, box: o.box, amount: 10n ** 18n, announce: B.sellFromWire(o.sell) }], "a live sale whose quote meets its floor is announced (expectRelease)");
  w.setBal(NVDA, o.box, 10n ** 18n);
  await step(io, o);
  assert.equal(w.sends[0].fn, "openAndSell");
  assert.equal(w.sends[0].args[1], 1);
  assert.equal(B.kyberRouteProblem(w.sends[0].args[2], { tokenIn: NVDA, tokenOut: B.USDG, receiver: o.box, amountIn: 10n ** 18n }), null);
  assert.equal(o.state, "sold");
  w.state.set(o.box.toLowerCase(), 1);
  w.setBal(NVDA, o.box, 0n);
  w.ls = { status: "completed", transactions: [{ type: "output", transaction_hash: "0xout" }] };
  await step(io, o);
  assert.equal(o.state, "ls_pending", "Layerswap says completed; Starknet hasn't confirmed");
  w.snRx.set("0xout", "success");
  await step(io, o);
  assert.equal(o.state, "delivered");
  assert.equal(B.timeline(o).showRow, true);
});

test("sell: past the deadline (or Layerswap's expiry) the stock goes back as S-; a short balance never does (round 2 M-1)", async () => {
  const { w, io } = chain();
  const o = sellOrder({ state: "released" });
  w.setBal(NVDA, o.box, 10n ** 18n);
  w.t = (T0 / 1000 + 1801) * 1000;
  await step(io, o);
  assert.equal(w.sends[0].fn, "returnSell");
  assert.equal(o.state, "returning");
  w.state.set(o.box.toLowerCase(), 2);
  w.logs.push({ box: o.box, name: "Returned", tx: w.sends[0].hash, block: 4_100n });
  w.relayView = { delivered: true, snTx: "0xret", messageIds: ["0x1"] };
  w.snRx.set("0xret", "success");
  await step(io, o);
  assert.equal(o.state, "returned");
  const { w: w2, io: io2 } = chain();
  const o2 = sellOrder({ state: "burned", snTx: "0xb" });
  w2.setBal(NVDA, o2.box, 10n ** 17n);
  w2.t = (T0 / 1000 + 1801) * 1000;
  await S.stockRouteBStep(io2, CFGK, o2);
  assert.equal(w2.sends.find((x) => x.fn === "returnSell"), undefined, "a release brings the whole amount: less is a donation, never returned");
  assert.equal(B.FINAL_STATES.has(o2.state), false);
});
test("audit round 2 M-1: one wei of stock never finalises a waiting sale as returned; the real release is returned, and one landing after a return is swept home", async () => {
  // the auditor's case: the burn is seen, its release is late (lane held); a stranger sends 1 wei of the stock to the box
  const { w, io } = chain();
  const o = sellOrder({ state: "burned", burnTx: "0xburn", snTx: "0xburn" });
  w.setBal(NVDA, o.box, 1n);
  w.t = (END + 1) * 1000;
  await step(io, o);
  assert.equal(w.sends.length, 0, "no returnSell for the crumb");
  assert.equal(o.state, "burned", "still waiting for its own release");
  // the real release lands: the whole amount (plus the crumb) goes back as S-
  w.setBal(NVDA, o.box, 10n ** 18n + 1n);
  await step(io, o);
  assert.equal(w.sends[0]?.fn, "returnSell");
  assert.equal(o.state, "returning");
  w.state.set(o.box.toLowerCase(), 2);
  w.logs.push({ box: o.box, name: "Returned", tx: w.sends[0].hash, block: 4_100n });
  w.relayView = { delivered: true, snTx: "0xret", messageIds: ["0x1"] };
  w.snRx.set("0xret", "success");
  await step(io, o);
  assert.equal(o.state, "returned");
  // a returned sale (e.g. finalised before this fix) whose release lands afterwards: the stock is swept home as S-
  const { w: w2, io: io2 } = chain();
  const o2 = sellOrder({ state: "returned", burnTx: "0xburn", history: [{ state: "returned", at: T0 }] });
  w2.state.set(o2.box.toLowerCase(), 2);
  w2.setBal(NVDA, o2.box, 10n ** 18n);
  w2.t = T0 + 3_600_000;
  assert.equal(S.watchedAfterEnd(o2, w2.t), true, "watched for 48 h after the return");
  assert.equal(S.watchedAfterEnd(o2, T0 + S.AFTER_END_WATCH_MS + 1), false);
  await step(io2, o2);
  assert.equal(w2.sends[0]?.fn, "sweepSell");
  assert.equal(w2.sends[0].args[1], NVDA, "the order's own token");
  assert.equal(o2.state, "returned", "no new row: the sale stays returned");
  await step(io2, o2);
  assert.equal(w2.sends.length, 1, "swept once");
  assert.ok(w2.relays.includes(w2.sends[0].hash), "the sweep is relayed to Starknet");
});

test("sell: Layerswap fails -> its refund in the user's home box is flushed home as S-USDG", async () => {
  const { w, io } = chain({ ls: { status: "failed" } });
  const o = sellOrder({ state: "sold", txs: { sell: "0xs" } });
  w.state.set(o.box.toLowerCase(), 1);
  await step(io, o);
  assert.equal(o.state, "ls_failed");
  assert.equal(w.sends.length, 0, "nothing at the home box yet");
  w.setBal(B.USDG, o.homeBox, 98_000_000n);
  await step(io, o);
  assert.equal(w.sends[0].fn, "flushHome");
  assert.deepEqual(w.sends[0].args, [U, B.USDG]);
  assert.equal(o.state, "flushing");
  w.relayView = { delivered: true, snTx: "0xfl", messageIds: ["0x2"] };
  w.snRx.set("0xfl", "success");
  await step(io, o);
  assert.equal(o.state, "refunded");
});

test("sell: an S-USDG cash-out needs no swap route", async () => {
  const { w, io } = chain();
  const o = sellOrder({ state: "released" });
  o.sell = { ...o.sell, token: B.USDG, amount: "99000000" };
  w.setBal(B.USDG, o.box, 99_000_000n);
  await step(io, o);
  assert.equal(w.sends[0].fn, "openAndSell");
  assert.equal(w.sends[0].args[2], "0x");
  assert.equal(w.kyberCalls.length, 0);
});

// ───────────────────────────── dark by default ─────────────────────────────

test("dark: flag off by default, the shipped config is the deployed route, the API answers 404 before anything else", () => {
  assert.equal(S.stockRouteBEnabled(), false);
  assert.equal(S.stockRouteBLive(), false, "the server flag is off in this environment: nothing is live");
  const shipped = JSON.parse(src("lib/starknet/stockRouteB.json"));
  // phase A (2026-12-14): the deployed route, read from both chains by the deploy console's web-config export
  const parsed = B.parseRouteBConfig(shipped);
  assert.ok("config" in parsed, JSON.stringify(parsed.missing));
  assert.equal(parsed.config.route, "0xa2E8647205A0A2123B514202F398E88A99E5970a");
  assert.deepEqual(Object.keys(parsed.config.stocks).sort(), ["AAPL", "COIN", "COST", "CRCL", "GOOGL", "META", "MSFT", "MSTR", "MU", "NVDA", "PLTR", "QQQ", "SGOV", "SPY", "TSLA", "TSM"]);
  assert.ok("config" in B.parseRouteBConfig({ ...shipped, ...BOXES, ism: CFG.ism, lsDepository: CFG.lsDepository, usdg: CFG.usdg, zeroFeeHook: "0x0def", stocks: { NVDA: STOCK } }));
  assert.deepEqual(B.parseRouteBConfig({ ...shipped, ...BOXES, ism: CFG.ism, lsDepository: CFG.lsDepository, usdg: CFG.usdg, zeroFeeHook: B.SN_DEFAULT_HOOK, stocks: { NVDA: STOCK } }).missing,
    ["zeroFeeHook (that is Hyperlane's default fee hook)"], "a sale through the default hook would cost 10.178 STRK");
  assert.ok(B.parseRouteBConfig({ ...shipped, ...BOXES, ism: CFG.ism, lsDepository: CFG.lsDepository, usdg: CFG.usdg, zeroFeeHook: null, stocks: { NVDA: STOCK } }).missing.includes("zeroFeeHook"));
  const api = src("app/api/starknet/stock-route-b/route.ts");
  for (const fn of ["GET", "POST"]) {
    const body = api.slice(api.indexOf(`export async function ${fn}`));
    assert.match(body.split("\n")[1], /if \(off\(\)\) return notFound\(\);/, fn);
  }
  assert.match(api, /process\.env|stockRouteBEnabled/);
  assert.doesNotMatch(src("lib/server/starknet/stockRouteB.ts"), /NEXT_PUBLIC/, "nothing public");
});

test("owner rule: no row without a receipt, and none for in-flight states", () => {
  for (const s of ["submitted", "funded", "bought", "relaying", "sold", "ls_pending"]) assert.equal(B.timeline({ state: s, history: [], receipts: { [s]: "0x1" } }).showRow, false, s);
  assert.equal(B.timeline({ state: "delivered", history: [], receipts: {} }).showRow, false);
  assert.equal(B.timeline({ state: "delivered", history: [], receipts: { delivered: "0x1" } }).showRow, true);
  assert.equal(B.stateLabel("held"), "Waiting for release room");
  for (const t of Object.values(B)) if (typeof t === "string") assert.doesNotMatch(t, /UniPad|Launchy/);
});

// ───────────────────────────── the Layerswap rescue (action LAYERSWAP) ─────────────────────────────

const HB = B.homeBoxOf(BOXES, U), BB = "0x00000000000000000000000000000000000000b0";
const holding = (x) => B.lsHolding({ side: "buy", state: "funded", txs: {}, box: BB, homeBox: HB, boxUsdg: 0n, homeUsdg: 0n, dust: 500_000n, swapId: "ls1", swap: { status: "completed" }, ...x });

test("Layerswap holding: USDG on the buy box (value-at-box and rescue states) is the one thing the Layerswap rescue moves", () => {
  for (const state of ["confirmed", "submitted", "ls_pending", "funded", "expired", "rescue_requested", "rescue_ready"]) {
    const h = holding({ state, boxUsdg: 49_900_000n, swap: null });
    assert.deepEqual([h.where, h.box, h.amount6], ["box", BB, 49_900_000n], state);
  }
  assert.match(B.lsHoldingNote(holding({ boxUsdg: 49_900_000n })), /buy box on the stock chain: a Layerswap rescue can send it to your Starknet wallet as USDC/);
  assert.notEqual(holding({ boxUsdg: 400_000n }).where, "box", "dust isn't offered");
  assert.notEqual(holding({ state: "bought", boxUsdg: 49_900_000n }).where, "box", "a done box's late USDG is the keeper's sweep");
  assert.equal(holding({ side: "sell", state: "released", boxUsdg: 49_900_000n }).where, "none", "a sell box holds stock: never a Layerswap rescue");
  const w = B.lsHoldingWire(holding({ boxUsdg: 49_900_000n }));
  assert.deepEqual([w.amount6, w.support, typeof w.note], ["49900000", null, "string"]);
});

test("Layerswap holding: money Layerswap holds (the buy's USDC, a sale's deposit) is no contract's to move: swap id, status and support path, nothing to sign", () => {
  for (const status of ["ls_transfer_pending", "pending_refund", "failed"]) {
    const h = holding({ state: "ls_pending", swap: { status, transactions: [{ type: "input", transaction_hash: "0xin" }] } });
    assert.deepEqual([h.where, h.leg, h.swapId, h.status, h.refundTo, h.tx], ["layerswap", "buy", "ls1", status, "starknet_wallet", "0xin"], status);
    const n = B.lsHoldingNote(h);
    assert.match(n, new RegExp(`^Layerswap holds this money \\(swap ls1, status ${status}\\)\\. No contract can move it: Layerswap either completes the transfer or refunds it to your Starknet wallet\\.`));
    assert.match(n, /contact Layerswap at https:\/\/layerswap\.io\/help with the swap id ls1 and the transaction 0xin\.$/);
  }
  assert.equal(B.LS_SUPPORT_URL, "https://layerswap.io/help", "docs.layerswap.io/resources/support.md: the Help Center, for personal transfers");
  const s = holding({ side: "sell", state: "ls_pending", txs: { sell: "0xsale" }, swap: { status: "ls_transfer_pending" }, swapId: "ls2" });
  assert.deepEqual([s.where, s.leg, s.refundTo, s.tx], ["layerswap", "sell", "home_box", "0xsale"], "no input tx listed yet: the sale's deposit transaction");
  assert.match(B.lsHoldingNote(s), /refunds it to your home box on the stock chain, and STARKPad sends it on to you as S-USDG/);
  assert.equal(B.lsHoldingWire(s).support, B.LS_SUPPORT_URL);
  assert.equal(holding({ state: "ls_pending", swap: { status: "user_transfer_pending" } }).where, "none", "Layerswap hasn't received the USDC: nothing in its hands");
  assert.equal(holding({ side: "sell", state: "burned", swap: null }).where, "none", "not sold: no Layerswap leg, and no Layerswap read needed");
});

test("Layerswap holding: a refund Layerswap already made is detected (buy -> Starknet wallet, sale -> home box) and never rescued twice", () => {
  const b = holding({ state: "ls_failed", swap: { status: "refunded", transactions: [{ type: "refund", transaction_hash: "0xr" }] } });
  assert.deepEqual([b.where, b.leg, b.to, b.tx], ["refunded", "buy", "starknet_wallet", "0xr"]);
  assert.match(B.lsHoldingNote(b), /^Layerswap already refunded swap ls1 to your Starknet wallet \(transaction 0xr\)\. Nothing is left to rescue\.$/);
  const sold = { side: "sell", state: "ls_failed", txs: { sell: "0xs" }, swapId: "ls2", swap: { status: "refunded" } };
  const home = holding({ ...sold, homeUsdg: 98_000_000n });
  assert.deepEqual([home.where, home.box, home.amount6], ["home", HB, 98_000_000n], "still in the home box: the keeper's flushHome sends it on");
  assert.match(B.lsHoldingNote(home), /No rescue is needed\.$/);
  const gone = holding(sold);
  assert.deepEqual([gone.where, gone.to], ["refunded", "home_box"]);
  assert.match(B.lsHoldingNote(gone), /has left the box since\. Nothing is left to rescue\./);
  assert.equal(holding({ side: "sell", state: "delivered", swap: { status: "completed" } }).where, "none");
});

test("Layerswap holding: Layerswap unreachable -> nothing decided, a clear note (the API answers 503 with it)", () => {
  const h = holding({ state: "ls_pending", swap: null });
  assert.deepEqual([h.where, h.leg, h.swapId], ["unknown", "buy", "ls1"]);
  assert.equal(B.lsHoldingNote(h), "Couldn't reach Layerswap to check swap ls1. Nothing was decided or sent: try again shortly.");
  assert.equal(holding({ side: "sell", state: "sold", swap: null, swapId: "ls2" }).where, "unknown");
  assert.equal(holding({ rescue: { swapId: "rs1", swap: null, tx: "0xt" } }).where, "unknown");
  assert.match(S.LS_DOWN_NOTE, /^Couldn't reach Layerswap to set up the rescue swap\. Nothing was created or sent/);
});

test("Layerswap holding: after a Layerswap rescue ran, its own swap decides (pending, no swap on record, refunded to the home box, delivered)", () => {
  const r = (swap, swapId = "rs1", x = {}) => holding({ state: "rescue_ls", rescue: { swapId, swap, tx: "0xdep" }, ...x });
  const p = r({ status: "ls_transfer_pending" });
  assert.deepEqual([p.where, p.leg, p.swapId, p.refundTo, p.tx], ["layerswap", "rescue", "rs1", "home_box", "0xdep"]);
  const n = r(null, null);
  assert.deepEqual([n.where, n.swapId], ["layerswap", null]);
  assert.match(B.lsHoldingNote(n), /STARKPad has no swap id for it\)[\s\S]*with the transaction 0xdep\.$/);
  assert.equal(r({ status: "refunded" }, "rs1", { homeUsdg: 49_000_000n }).where, "home");
  assert.equal(r({ status: "refunded" }).where, "refunded");
  assert.equal(r({ status: "completed" }).where, "none");
  assert.equal(r({ status: "completed" }, "rs1", { boxUsdg: 49_900_000n }).where, "none", "the rescue leg decides, not a late box balance");
});

test("Layerswap rescue swap: every sale check plus the box's whole USDG (never above it), the route cap, and an expiry the rescue can run before", () => {
  const lsId = B.lsId32(SEQ), nowS = 1_800_000_000n, runsAfter = nowS + 7_200n, balance = 49_900_000n;
  const call = V.encodeFunctionData({ abi: A.depositoryAbi, functionName: "depositERC20", args: [lsId, B.USDG, SOLVERS[0], balance] });
  const action = { to_address: DEP, call_data: call, encoded_args: [lsId, B.USDG, SOLVERS[0], String(balance)] };
  const swap = { id: "rs1", source_network: "ROBINHOOD_MAINNET", source_token: "USDG", destination_network: "STARKNET_MAINNET", destination_token: "USDC", destination_address: U,
    metadata: { sequence_number: Number(SEQ) }, created_date: new Date(Number(nowS) * 1000).toISOString() };
  const e = { snUser: U, homeBox: HB, lsDepository: DEP, receivers: SOLVERS, balance, cap: 10_000_000_000n, runsAfter, nowS };
  const ok = B.checkLsRescueSwap(swap, action, e);
  assert.deepEqual([ok.problems, ok.unchecked, ok.args.amount, ok.args.receiver, ok.lsExpiry], [[], ["refund address"], balance, SOLVERS[0], nowS + 18_000n]);
  assert.deepEqual(B.checkLsRescueSwap(swap, action, { ...e, balance: balance - 1n }).problems, ["amount above the box's USDG"]);
  assert.deepEqual(B.checkLsRescueSwap(swap, action, { ...e, balance: balance * 2n }).problems, ["amount"], "far under the box's USDG: Layerswap changed it");
  assert.deepEqual(B.checkLsRescueSwap(swap, action, { ...e, cap: balance - 1n }).problems, ["route cap"], "TooBig on chain");
  assert.deepEqual(B.checkLsRescueSwap(swap, action, { ...e, receivers: [SOLVERS[1]] }).problems, ["receiver"]);
  assert.deepEqual(B.checkLsRescueSwap({ ...swap, destination_address: `0x${"99".padStart(64, "0")}` }, action, e).problems, ["destination"]);
  assert.deepEqual(B.checkLsRescueSwap(swap, { ...action, to_address: "0x0000000000000000000000000000000000000001" }, e).problems, ["depository"]);
  const old = new Date((Number(nowS) - 3 * 3600) * 1000).toISOString();
  assert.deepEqual(B.checkLsRescueSwap({ ...swap, created_date: old }, action, e).problems, ["expiry"], "made 3 h ago: lsExpiry is under runsAfter + 30 min");
  assert.equal(B.checkLsRescueSwap({ ...swap, created_date: undefined }, action, e).lsExpiry, nowS + 18_000n, "no date: made in this request");
  assert.match(B.lsLimitProblem(10n ** 12n, { min6: 1_000_000n, max6: 10n ** 9n }, "rescue"), /^Too large for one Layerswap rescue right now: Layerswap takes at most \$1,000\. Use the pay rescue\.$/);
  assert.match(B.lsLimitProblem(1n, { min6: 1_000_000n, max6: 10n ** 9n }, "rescue"), /Use the pay rescue\.$/);
});

test("GET /rescue?action=layerswap: where the money is comes first (409 / 503 with `holding`, nothing created); the swap is made and checked only for an open rescue", () => {
  const sv = src("lib/server/starknet/stockRouteB.ts");
  const fn = sv.slice(sv.indexOf("export async function stockRouteBRescue"), sv.indexOf("/** POST submitted"));
  const at = (re) => { const m = re.exec(fn); assert.ok(m, String(re)); return m.index; };
  const gate = at(/holding = await lsHoldingOf\(o\);\n    if \(holding\.where !== "box"\) throw bad\(lsHoldingNote\(holding\), holding\.where === "unknown" \? 503 : 409, \{ holding: lsHoldingWire\(holding\) \}\);/);
  const reads = at(/functionName: "rescueSeq"/), open = at(/if \(!gate\.open\) throw bad/), make = at(/ls = await lsRescueSwap\(c, o, holding\.amount6, r\.seq, gate\.runsAfter, nowS\);/);
  const fee = at(/if \(fee !== 0n\) throw bad/), save = at(/await kvSave\(lsrKey\(ls\.lsId\), rec, TTL\);/);
  assert.ok(gate < reads && reads < open && open < make && make < fee && fee < save, "holding -> window -> swap -> zero fee -> record");
  assert.match(fn, /body = rescueBody\(\{ kind, order, action: ACTION_LAYERSWAP, lsId: ls\.lsId, lsReceiver: ls\.receiver, lsAmount: ls\.amount, lsExpiry: ls\.lsExpiry, seq: r\.seq \}\);/);
  assert.match(fn, /sendBy: \(ls\.lsExpiry - BigInt\(delayS\) - 600n\)\.toString\(\)/);
  const mk = sv.slice(sv.indexOf("async function lsRescueSwap"), sv.indexOf("/** GET /rescue/:hash"));
  assert.match(mk, /destination_address: o\.snUser, refund_address: o\.homeBox, use_depository: true/, "to the user's own Starknet wallet; refunds to their home box");
  assert.match(mk, /if \(dstate\.paused\) throw bad/);
  assert.match(mk, /lsLimitProblem\(amount6, lim, "rescue"\)/);
  assert.match(mk, /checkLsRescueSwap\(d\.swap, dep, \{ snUser: o\.snUser, homeBox: o\.homeBox, lsDepository: c\.lsDepository, receivers: dstate\.receivers, balance: amount6, cap, runsAfter, nowS \}\)/);
  assert.match(mk, /if \(\(e as \{ status\?: number \}\)\.status === 503\) throw bad\(LS_DOWN_NOTE, 503\);/, "Layerswap down: nothing created, the plain note");
  assert.doesNotMatch(mk, /LAYERSWAP_API_KEY|X-LS-APIKEY/i, "keyless: the page reads the swap back");
  assert.match(src("app/api/starknet/stock-route-b/rescue/[hash]/route.ts"), /apiFail\("starknet stock route b rescue", e, \(e as \{ data\?: Record<string, unknown> \}\)\?\.data \?\? \{\}\)/);
});

const LSID = B.lsId32(SEQ);
/** A buy box holding USDG with a Layerswap rescue requested; the keeper's executeRescue emits RescuedToLayerswap. */
async function lsRescued(swaps = { rs1: { status: "ls_transfer_pending" } }) {
  const c = chain({ swaps, lsr: { [BigInt(LSID).toString(16)]: "rs1" } });
  const { w, io } = c;
  const o = buyOrder({ state: "funded" });
  w.setBal(B.USDG, o.box, 49_900_000n);
  requestRescue(w, o.box, NB(7200), 2);
  await step(io, o);
  assert.equal(o.state, "rescue_requested");
  w.t = (T0 / 1000 + 7200) * 1000;
  w.onSend = (x, ww) => {
    if (x.fn !== "executeRescue") return "success";
    ww.head += 10n;
    ww.logs.push({ box: o.box, name: "RescuedToLayerswap", tx: x.hash, block: ww.head, lsId: LSID, amount: 49_900_000n });
    ww.setBal(B.USDG, o.box, 0n);
    ww.paused.delete(o.box.toLowerCase());
    ww.rescue.delete(o.box.toLowerCase()); // a Layerswap rescue's record is deleted when it runs
    return "success";
  };
  await step(io, o);
  return { ...c, o };
}
const LSC = () => S.LS_RESCUE_CHECK_MS;

test("Layerswap rescue: rescue_ready -> executeRescue (action 2) -> rescue_ls, not final: the USDG is in the user's Layerswap swap", async () => {
  const { w, o } = await lsRescued();
  assert.equal(o.state, "rescue_ls");
  assert.deepEqual(o.history.slice(-2).map((h) => h.state), ["rescue_ready", "rescue_ls"]);
  const x = w.sends[0];
  assert.deepEqual([w.sends.length, x.fn, x.args[0], x.args[2], x.value], [1, "executeRescue", B.KIND_BUY, [], 0n]);
  assert.deepEqual([o.txs.rescue, o.lsRescue.tx, o.lsRescue.from], [x.hash, x.hash, "5001"], "scanned from just past the rescue scan's cursor");
  const v = S.routeBView(o);
  assert.deepEqual([v.final, v.showRow, v.label, v.lsRescue.tx, v.lsRescue.support], [false, false, "Rescue with Layerswap", x.hash, B.LS_SUPPORT_URL]);
  assert.equal(o.note, S.LS_RESCUE_SENT);
  assert.ok(!B.FINAL_STATES.has("rescue_ls"));
});

test("Layerswap rescue: rescue_ls finds its deposit (RescuedToLayerswap in the rescue's own transaction) and its swap; while Layerswap holds it: swap id + support, no sends", async () => {
  const { w, io, o } = await lsRescued();
  await step(io, o);
  assert.deepEqual([o.lsRescue.lsId, o.lsRescue.amount, o.lsRescue.swapId], [LSID, "49900000", "rs1"]);
  assert.equal(o.state, "rescue_ls");
  assert.match(o.note, /^Layerswap holds this money \(swap rs1, status ls_transfer_pending\)\. No contract can move it[\s\S]*https:\/\/layerswap\.io\/help with the swap id rs1 and the transaction 0x/);
  assert.equal(w.sends.length, 1, "only the executeRescue");
  assert.deepEqual(S.routeBView(o).lsRescue.swapId, "rs1");
  for (const status of ["pending_refund", "failed", "expired"]) {
    w.swaps.rs1 = { status };
    w.t += LSC();
    await step(io, o);
    assert.equal(o.state, "rescue_ls", status);
    assert.match(o.note, new RegExp(`status ${status}`));
  }
});

test("Layerswap rescue: rescue_ls -> rescued once Layerswap completed AND its output has Starknet's success receipt", async () => {
  const { w, io, o } = await lsRescued({ rs1: { status: "completed", transactions: [{ type: "output", transaction_hash: "0xrout" }] } });
  await step(io, o);
  assert.equal(o.state, "rescue_ls");
  assert.match(o.note, /confirming it on Starknet/);
  w.snRx.set("0xrout", "success");
  w.t += LSC();
  await step(io, o);
  assert.equal(o.state, "rescued");
  assert.deepEqual([o.txs.rescueOutput, o.receipts.rescued, last(o).chain], ["0xrout", "0xrout", "starknet"]);
  const v = S.routeBView(o);
  assert.deepEqual([v.final, v.showRow], [true, false]);
});

test("Layerswap rescue: Layerswap refunded (to the home box) -> flushHome -> refunded once the S-USDG has Starknet's receipt; one flush only, no second rescue", async () => {
  const { w, io, o } = await lsRescued({ rs1: { status: "refunded", transactions: [{ type: "refund", transaction_hash: "0xrf" }] } });
  await step(io, o);
  assert.equal(o.state, "rescue_ls");
  assert.equal(o.txs.rescueRefund, "0xrf");
  assert.match(o.note, /waiting for it to reach your home box/);
  w.setBal(B.USDG, o.homeBox, 49_000_000n);
  w.t += LSC();
  await step(io, o);
  const f = w.sends[1];
  assert.deepEqual([w.sends.length, f.fn, f.args, f.value > 0n], [2, "flushHome", [U, B.USDG], true]);
  assert.deepEqual([o.state, o.txs.rescueFlush], ["rescue_ls", f.hash]);
  assert.match(o.note, /sending it to your Starknet wallet as S-USDG/);
  w.t += LSC();
  await step(io, o);
  assert.equal(w.sends.length, 2, "never a second flush");
  assert.ok(w.sends.every((x) => x.fn !== "executeRescue" || x === w.sends[0]), "never a second rescue");
  w.relayView = { delivered: true, snTx: "0xfl", messageIds: ["0x2"] };
  w.snRx.set("0xfl", "success");
  w.t += LSC();
  await step(io, o);
  assert.equal(o.state, "refunded");
  assert.equal(o.receipts.refunded, "0xfl");
  assert.equal(B.timeline(o).showRow, true, "S-USDG landed with its receipt");
  assert.deepEqual(o.history.slice(-2).map((h) => h.state), ["rescue_ls", "refunded"]);
  assert.match(last(o).note, /reached your Starknet wallet as S-USDG/);
});

test("Layerswap rescue: a refund another order's flush already sent on is followed; one that never reaches the home box settles (never stuck)", async () => {
  const a = await lsRescued({ rs1: { status: "refunded" } });
  a.w.logs.push({ box: a.o.homeBox, name: "Flushed", tx: "0xother", block: 5_020n });
  a.w.head = 5_030n;
  a.w.relayView = { delivered: true, snTx: "0xfo", messageIds: ["0x3"] };
  a.w.snRx.set("0xfo", "success");
  await step(a.io, a.o);
  assert.deepEqual([a.o.state, a.o.txs.rescueFlush, a.o.receipts.refunded], ["refunded", "0xother", "0xfo"]);
  assert.equal(a.w.sends.length, 1, "no flush of our own");
  const b = await lsRescued({ rs1: { status: "refunded" } });
  await step(b.io, b.o);
  assert.equal(b.o.state, "rescue_ls");
  b.w.t += S.LS_REFUND_SETTLE_MS;
  await step(b.io, b.o);
  assert.equal(b.o.state, "refunded");
  assert.match(last(b.o).note, /swap rs1 refunded, but nothing is in your home box to send on\. Contact Layerswap at https:\/\/layerswap\.io\/help/);
  assert.equal(B.timeline(b.o).showRow, false, "no receipt, no row");
});

test("Layerswap rescue: a deposit with no swap on record waits with its transaction and support, then ends after LS_RESCUE_UNTRACKED_MS; a KV error retries", async () => {
  const { w, io, o } = await lsRescued();
  w.lsr = {};
  w.lsrErr = "kv down";
  await step(io, o);
  assert.equal(o.lsRescue.swapId, undefined);
  assert.match(o.note, /retrying/);
  w.lsrErr = undefined;
  w.t += LSC();
  await step(io, o);
  assert.equal(o.lsRescue.swapId, null);
  assert.equal(o.state, "rescue_ls");
  assert.match(o.note, /STARKPad has no swap id for it\)[\s\S]*with the transaction 0x/);
  w.t = o.lsRescue.at + S.LS_RESCUE_UNTRACKED_MS;
  await step(io, o);
  assert.equal(o.state, "rescued");
  assert.match(last(o).note, /no Layerswap swap on record for it, so it stopped watching\. Contact Layerswap at https:\/\/layerswap\.io\/help with that transaction\./);
});

test("Layerswap rescue: Layerswap down while it holds the money -> no action, a clear note, read again every LS_RESCUE_CHECK_MS (every LS_RESCUE_SLOW_MS after 6 h)", async () => {
  const { w, io, o } = await lsRescued({ rs1: null });
  await step(io, o);
  assert.equal(o.state, "rescue_ls");
  assert.equal(o.note, "Couldn't reach Layerswap to check swap rs1: retrying.");
  const reads = w.lsReads;
  await step(io, o);
  assert.equal(w.lsReads, reads, "throttled");
  assert.equal(o.note, "Couldn't reach Layerswap to check swap rs1: retrying.", "the note survives a throttled pass");
  w.t += LSC();
  await step(io, o);
  assert.equal(w.lsReads, reads + 1);
  w.t = o.lsRescue.at + S.LS_RESCUE_SLOW_AFTER_MS + 1;
  await step(io, o);
  const slow = w.lsReads;
  w.t += LSC();
  await step(io, o);
  assert.equal(w.lsReads, slow, "slow cadence");
  w.t += S.LS_RESCUE_SLOW_MS;
  await step(io, o);
  assert.equal(w.lsReads, slow + 1);
  assert.equal(w.sends.length, 1);
});

test("Layerswap rescue: run by someone else (RescueExecuted action 2) -> rescue_ls from that block; one that can't run until lsExpiry -> back to the live state", async () => {
  const { w, io } = chain({ swaps: { rs1: { status: "ls_transfer_pending" } }, lsr: { [BigInt(LSID).toString(16)]: "rs1" } });
  const o = buyOrder({ state: "funded" });
  w.setBal(B.USDG, o.box, 49_900_000n);
  requestRescue(w, o.box, NB(7200), 2);
  await step(io, o);
  w.head = 5_100n;
  w.rescueRan.push({ box: o.box, tx: `0x${"ef".repeat(32)}`, block: 5_050n, action: 2 });
  w.logs.push({ box: o.box, name: "RescuedToLayerswap", tx: `0x${"ef".repeat(32)}`, block: 5_050n, lsId: LSID, amount: 49_900_000n });
  w.t += CHECK();
  await step(io, o);
  assert.deepEqual([o.state, o.lsRescue.from, w.sends.length], ["rescue_ls", "5050", 0]);
  await step(io, o);
  assert.equal(o.lsRescue.swapId, "rs1");
  // the box no longer holds the USDG the request named: executeRescue reverts until lsExpiry, then the order carries on
  const c2 = chain({ onSend: (x) => (x.fn === "executeRescue" ? "reverted" : "success") });
  const o2 = buyOrder({ state: "funded" });
  c2.w.setBal(B.USDG, o2.box, 49_900_000n);
  requestRescue(c2.w, o2.box, NB(7200), 2);
  await step(c2.io, o2);
  c2.w.t = (T0 / 1000 + 7200) * 1000;
  await step(c2.io, o2);
  assert.equal(o2.state, "rescue_ready");
  c2.w.t = (T0 / 1000 + 18_001) * 1000;
  c2.w.paused.clear(); // past lsExpiry: rescuePending() is false
  await step(c2.io, o2);
  assert.equal(o2.state, "funded");
  assert.match(last(o2).note, /window passed without it running/);
  assert.equal(o2.lsRescue, undefined);
});

test("Layerswap rescue: the leg is followed by the keeper loop at Layerswap's pace; it is one state on the timeline", () => {
  const sv = src("lib/server/starknet/stockRouteB.ts");
  assert.match(sv, /const LS_WAIT = new Set<RouteBState>\(\[[^\]]*"rescue_ls"\]\)/);
  assert.match(sv, /if \(o\.lsRescue && LEG_STATES\.has\(o\.state\)\) \{ await stepLsRescue\(io, c, o\); return o; \}/);
  assert.match(sv, /lsRescueSwapId: async \(lsId\) => \(await kvLoad<LsRescueOffer \| null>\(lsrKey\(lsId\), null\)\)\?\.swapId \?\? null/);
  assert.equal(B.stateLabel("rescue_ls"), "Rescue with Layerswap");
  // the lane's clock starts when a value leaves Robinhood; rescue_ls starts at the deposit, hours before any refund flush
  assert.equal(B.rhToSnLane([{ side: "buy", state: "rescue_ls", history: [{ state: "rescue_ls", at: T0 }], txs: { rescueFlush: "0xf" } }], null, T0 + 16 * 60_000).waiting, 0);
});

// ───────────────────────────── audit fixes (docs/audit/STOCKS_AUDIT_WEB.md) ─────────────────────────────

const L = await import("../lib/server/starknet/stockRouteBLease.ts");
const pad32 = (x) => `0x${BigInt(x).toString(16).padStart(64, "0")}`;
/** A sale's burn as Starknet's mailbox emits it: Dispatch (the Warp message into `box`) + the merkle hook's insert. */
function burnEvents({ sToken = STOCK.sToken, router = STOCK.router, box, amount, index = 77 }) {
  const m = { version: 3, nonce: 5, origin: B.SN_DOMAIN, destination: 4663, sender: pad32(sToken), recipient: pad32(router), body: `0x${box.slice(2).toLowerCase().padStart(64, "0")}${amount.toString(16).padStart(64, "0")}` };
  const lo = (x) => `0x${(BigInt(x) & (2n ** 128n - 1n)).toString(16)}`, hi = (x) => `0x${(BigInt(x) >> 128n).toString(16)}`;
  const words = [], b = m.body.slice(2);
  for (let i = 0; i < b.length; i += 32) words.push(`0x${b.slice(i, i + 32).padEnd(32, "0")}`);
  const id = messageId(m);
  return [
    { from_address: STARKNET_WARP.mainnet.mailbox, keys: [B.SN_SELECTOR.Dispatch], data: ["0x3", `0x${m.nonce.toString(16)}`, `0x${m.origin.toString(16)}`, lo(m.sender), hi(m.sender), "0x1237", lo(m.recipient), hi(m.recipient), `0x${(b.length / 2).toString(16)}`, `0x${words.length.toString(16)}`, ...words] },
    { from_address: "0x1", keys: [B.SN_SELECTOR.InsertedIntoTree], data: [lo(id), hi(id), `0x${index.toString(16)}`] },
  ];
}
/** The store the keeper pass uses, in memory; `owner` = one process (two owners over one `shared` = two processes). */
function memStore(shared = { orders: new Map(), hints: new Map(), leases: L.memoryLeaseStore(), saves: 0 }, owner = "p1") {
  const copy = (o) => (o ? structuredClone(o) : null);
  return {
    shared,
    load: async (h) => copy(shared.orders.get(h.toLowerCase())),
    fresh: async (h) => copy(shared.orders.get(h.toLowerCase())),
    save: async (o) => { shared.saves++; shared.orders.set(o.hash.toLowerCase(), copy(o)); },
    hints: async (h) => [...(shared.hints.get(h.toLowerCase()) ?? [])],
    addHint: async (h, tx, now) => { shared.hints.set(h.toLowerCase(), S.mergeHints(shared.hints.get(h.toLowerCase()) ?? [], tx, now)); },
    dropHints: async (h, txs) => { shared.hints.set(h.toLowerCase(), (shared.hints.get(h.toLowerCase()) ?? []).filter((x) => !txs.includes(x.tx))); },
    lease: { store: shared.leases, owner },
  };
}
const put = (store, o) => store.shared.orders.set(o.hash.toLowerCase(), structuredClone(o));
const got = (store, o) => store.shared.orders.get(o.hash.toLowerCase());
const END = T0 / 1000 + 1800;

test("audit H1: a hint never decides a sale: a reverted or foreign transaction is dropped (not final), the real burn is taken whenever it is named", async () => {
  const { w, io } = chain();
  // what an outsider's POST submitted leaves behind: a candidate, here any reverted Starknet transaction
  const o = sellOrder({ hints: [{ tx: "0xdead", at: T0 }] });
  w.snRx.set("0xdead", "reverted");
  await step(io, o);
  assert.equal(o.state, "confirmed", "not abandoned: the order's state didn't move");
  assert.equal(B.FINAL_STATES.has(o.state), false);
  assert.equal(o.hints, undefined, "the reverted candidate is dropped");
  assert.equal(o.snTx, undefined);
  assert.equal(w.relays.length, 0);
  // someone else's successful transaction (another sale's burn: another box) is not this sale's either
  o.hints = [{ tx: "0xf00", at: T0 }];
  w.snRx.set("0xf00", "success");
  w.snEv.set("0xf00", burnEvents({ box: "0x00000000000000000000000000000000000000aa", amount: 10n ** 18n }));
  await step(io, o);
  assert.equal(o.state, "confirmed");
  assert.equal(o.hints, undefined);
  // the owner's own hint arrives LATER (it used to be ignored: first writer won) and is the burn
  o.hints = S.mergeHints([{ tx: "0xdead", at: T0 }], "0xbeef", T0 + 1);
  assert.deepEqual(o.hints.map((h) => h.tx), ["0xbeef", "0xdead"], "newest first, the earlier one kept, nothing overwritten");
  w.snRx.set("0xbeef", "success");
  w.snEv.set("0xbeef", burnEvents({ box: o.box, amount: 10n ** 18n }));
  await step(io, o);
  assert.equal(o.state, "burned");
  assert.equal(o.burnTx, "0xbeef");
  assert.deepEqual(w.relays.at(-1), ["0xbeef", { router: STOCK.router, box: o.box, amount: 10n ** 18n, announce: B.sellFromWire(o.sell) }], "the relay starts from the verified burn");
  // an order row written by the old code (snTx = whatever was hinted first) is checked the same way
  const { w: w2, io: io2 } = chain();
  const old = sellOrder({ state: "submitted", snTx: "0xdead" });
  w2.snRx.set("0xdead", "reverted");
  await step(io2, old);
  assert.equal(old.state, "submitted");
  assert.equal(old.snTx, undefined);
  // the wrong amount, the wrong S- token or the wrong router is not the burn
  const e = { mailbox: STARKNET_WARP.mainnet.mailbox, sToken: STOCK.sToken, router: STOCK.router, box: o.box, amount: 10n ** 18n };
  assert.ok(B.snBurnOf(burnEvents({ box: o.box, amount: 10n ** 18n }), e));
  assert.equal(B.snBurnOf(burnEvents({ box: o.box, amount: 10n ** 18n - 1n }), e), null);
  assert.equal(B.snBurnOf(burnEvents({ box: o.box, amount: 10n ** 18n, sToken: "0x0bbb" }), e), null);
  assert.equal(B.snBurnOf(burnEvents({ box: o.box, amount: 10n ** 18n, router: CFG.usdg.router }), e), null);
  assert.equal(B.snBurnOf(burnEvents({ box: o.box, amount: 10n ** 18n }).slice(0, 1), e), null, "no merkle insert: not relayable, not taken");
});

test("audit H1: the burn is found on Starknet with no hint at all; a hash Starknet never shows lapses; abandoned only after the deadline with Starknet searched past it", async () => {
  const { w, io } = chain();
  const o = sellOrder({ snFromBlock: 900, hints: [{ tx: "0x1", at: T0 }] }); // a hash that doesn't exist
  await step(io, o);
  assert.deepEqual(w.scans, [900], "the search starts at the confirm block");
  assert.equal(o.burnScanned, 910);
  assert.equal(o.state, "confirmed");
  await step(io, o);
  assert.equal(w.scans.length, 1, "at most one search per BURN_SCAN_MS");
  // the user's burn lands: no hint names it, the search finds it, its receipt is checked
  w.t += S.BURN_SCAN_MS;
  w.scan = (e, from) => (assert.equal(e.box, o.box), assert.equal(from, 910), { tx: "0xreal", next: 921, done: false });
  w.snRx.set("0xreal", "success");
  w.snEv.set("0xreal", burnEvents({ box: o.box, amount: 10n ** 18n }));
  await step(io, o);
  assert.equal(o.state, "burned");
  assert.equal(o.burnTx, "0xreal");
  assert.equal(w.relays.length, 1);
  // a find whose receipt can't be read yet is not taken and the cursor stays (searched again)
  const c2 = chain(); const o2 = sellOrder({ snFromBlock: 900 });
  c2.w.scan = () => ({ tx: "0xlater", next: 921, done: false });
  await step(c2.io, o2);
  assert.equal(o2.state, "confirmed");
  assert.equal(o2.burnScanned, undefined);
  // never signed: 50 passes over 50 minutes; the bogus hint lapses, and only then (deadline + grace, searched) it ends
  const c3 = chain(); const o3 = sellOrder({ snFromBlock: 900, hints: [{ tx: "0x1", at: T0 }] });
  let endedAt = null;
  for (let i = 0; i < 50 && endedAt === null; i++) { c3.w.t += 60_000; await step(c3.io, o3); if (o3.state === "abandoned") endedAt = c3.w.t; }
  assert.equal(o3.state, "abandoned");
  assert.ok(endedAt / 1000 > END + Number(S.UNSIGNED_GRACE_S), "not before the deadline plus the grace");
  assert.match(o3.history.at(-1).note, /No burn for this sale was found on Starknet/);
  assert.equal(c3.w.sends.length, 0);
  // the search unavailable (Starknet unreadable) = nothing decided: the order is not ended on a guess
  const c4 = chain({ scan: () => { throw new Error("rpc down"); } }); const o4 = sellOrder({ snFromBlock: 900 });
  for (let i = 0; i < 50; i++) { c4.w.t += 60_000; await step(c4.io, o4); }
  assert.equal(o4.state, "confirmed");
});

test("audit H1: a buy shows \"Sent from your wallet\" only for a checked payment; hints are capped, newest first, and the listing hides unsigned orders", async () => {
  const { w, io } = chain();
  const o = buyOrder({ hints: [{ tx: "0xdead", at: T0 }] });
  w.snRx.set("0xdead", "success"); // somebody's successful transaction, not this account paying this order
  w.snEv.set("0xdead", [{ from_address: "0x53c91253bc9682c04929ca02ed00b3e423f6710d2ee7e0d5ebb06f3ecf368a8", keys: ["0x99", "0x777", "0x1"], data: ["0x2faf080", "0x0"] }]);
  await step(io, o);
  assert.equal(o.state, "confirmed");
  assert.equal(o.hints, undefined);
  const usdc = (await import("../lib/starknet/stockRoute.ts")).SN_USDC;
  o.hints = [{ tx: "0xpaid", at: T0 }];
  w.snRx.set("0xpaid", "success");
  w.snEv.set("0xpaid", [{ from_address: usdc, keys: ["0x99", U, "0x1"], data: ["0x2faf080", "0x0"] }]); // 50 USDC from the buyer
  await step(io, o);
  assert.equal(o.state, "submitted");
  assert.equal(o.snTx, "0xpaid");
  let hints = [];
  for (let i = 0; i < 9; i++) hints = S.mergeHints(hints, `0x${i + 1}`, T0 + i);
  assert.equal(hints.length, S.HINTS_MAX);
  assert.equal(hints[0].tx, "0x9", "the newest is kept: a later hint is never ignored");
  assert.equal(S.mergeHints(hints, "0x09", T0 + 99).length, S.HINTS_MAX, "the same transaction twice is one candidate");
  const sv = src("lib/server/starknet/stockRouteB.ts");
  assert.match(sv, /filter\(\(x\): x is RouteBOrder => !!x && x\.state !== "confirmed"\)\.map\(routeBView\)/, "GET ?user= never lists an order (or its hash) before it is signed");
  assert.doesNotMatch(sv, /o\.snTx \?\?= tx/, "no first-writer-wins");
  assert.doesNotMatch(sv, /Your Starknet transaction reverted: nothing moved/, "a reverted hash is never final");
});

test("audit H2: a hint that arrives while a keeper pass runs is kept (its own key and row) and used by the next pass", async () => {
  const { w, io } = chain();
  const store = memStore();
  const o = sellOrder({ snFromBlock: 900 });
  put(store, o);
  // a pass is in flight (held inside its first chain read)
  let release;
  const gate = new Promise((r) => { release = r; });
  const slow = { ...io, boxState: async (b) => { await gate; return io.boxState(b); } };
  const tick = S.runRouteBTick(CFGK, o.hash, slow, store);
  await new Promise((r) => setImmediate(r));
  // the page's POST submitted lands now
  w.snRx.set("0xburn", "success");
  w.snEv.set("0xburn", burnEvents({ box: o.box, amount: 10n ** 18n }));
  await S.recordRouteBHint(o.hash, "0xburn", store, w.t);
  release();
  await tick;
  assert.deepEqual((await store.hints(o.hash)).map((h) => h.tx), ["0xburn"], "not swallowed by the running pass, not overwritten by its save");
  assert.equal(got(store, o).state, "confirmed");
  w.t += S.TICK_MIN_MS;
  const view = await S.runRouteBTick(CFGK, o.hash, io, store);
  assert.equal(view.state, "burned");
  assert.equal(got(store, o).burnTx, "0xburn");
  assert.deepEqual(await store.hints(o.hash), [], "taken into the order, then forgotten");
  await assert.rejects(S.recordRouteBHint(`0x${"ee".repeat(32)}`, "0x1", store), (e) => e.status === 404);
  const sv = src("lib/server/starknet/stockRouteB.ts");
  assert.match(sv, /once\(`snb:sub:\$\{h\.toLowerCase\(\)\}:\$\{BigInt\(tx\)\.toString\(16\)\}`/, "the hint's single-flight key is not the pass's");
  assert.match(sv, /once\(`snb:\$\{h\.toLowerCase\(\)\}`, \(\) => runRouteBTick\(/);
  // a sale that had ended unsigned is taken up again when its late burn is named
  const late = sellOrder({ state: "abandoned", snFromBlock: 900 });
  late.hash = `0x${"cd".repeat(32)}`;
  put(store, late);
  w.snRx.set("0xlate", "success");
  w.snEv.set("0xlate", burnEvents({ box: late.box, amount: 10n ** 18n }));
  await S.recordRouteBHint(late.hash, "0xlate", store, w.t);
  w.t += S.TICK_MIN_MS;
  assert.equal((await S.runRouteBTick(CFGK, late.hash, io, store)).state, "burned");
});

test("audit M1: unsigned orders are capped per caller and in total, and a full cap refuses the new order instead of evicting one", () => {
  const until = T0 + 2_700_000;
  let list = [];
  for (let i = 0; i < S.UNSIGNED_PER_CALLER; i++) {
    const r = S.reserveUnsigned(list, { id: `a:${i}`, by: "ip1", until }, T0);
    assert.equal(r.problem, undefined);
    list = r.next;
  }
  const over = S.reserveUnsigned(list, { id: "a:x", by: "ip1", until }, T0);
  assert.equal(over.problem, "caller");
  assert.deepEqual(over.next, list, "nothing evicted");
  assert.equal(S.reserveUnsigned(list, { id: "a:0", by: "ip1", until }, T0).problem, undefined, "the same order again is not a second slot");
  assert.equal(S.reserveUnsigned(list, { id: "b:0", by: "ip2", until }, T0).problem, undefined, "another caller is not blocked by the first");
  // junk from many callers fills the total: the next order is refused, every earlier one stays
  let all = [];
  for (let i = 0; i < S.UNSIGNED_MAX; i++) all = S.reserveUnsigned(all, { id: `j:${i}`, by: `ip${i}`, until }, T0).next;
  const full = S.reserveUnsigned(all, { id: "real", by: "me", until }, T0);
  assert.equal(full.problem, "full");
  assert.equal(full.next.length, S.UNSIGNED_MAX);
  assert.ok(full.next.some((x) => x.id === "j:0"), "the oldest is still there");
  assert.equal(S.reserveUnsigned(all, { id: "real", by: "me", until: until + 1 }, until).problem, undefined, "lapsed slots free themselves");
  // order creation: the wallet must hold what the order spends and the caps must have room BEFORE a Layerswap swap exists
  const sv = src("lib/server/starknet/stockRouteB.ts");
  const confirm = sv.slice(sv.indexOf("export async function stockRouteBConfirm"), sv.indexOf("async function callsOf"));
  const proof = confirm.indexOf("await Promise.all([walletHolds(sn, b.side === \"buy\" ? SN_USDC : s.sToken, spend"), slot = confirm.indexOf("await reserve({ id: rid, by,"), swap = confirm.indexOf('lsFetch<LsCreated>("/swaps"');
  assert.ok(proof > 0 && slot > proof && swap > slot, "proof of balance, then the slot, then the swap");
  assert.match(confirm, /underCaps\(sn\)\]\)/);
  assert.match(confirm, /await unreserve\(rid\)\.catch/, "a confirm that failed gives its slot back");
  assert.match(sv, /if \(\(await pendingRouteBOrders\(\)\)\.length >= PENDING_MAX\) throw bad/);
  assert.match(sv, /if \(open >= ACCOUNT_OPEN_MAX\) throw bad/);
  assert.doesNotMatch(sv, /\.slice\(0, 1_000\)/, "the unfinished list is never cut (junk pushed real orders out)");
  assert.match(sv, /await indexSet\(ukey\(o\.snUser\), o\.hash, o\.state !== "abandoned", 100\);/, "an order that ended unsigned leaves the account's list");
  assert.match(sv, /kvMutate<string\[\], void>\(key, \(\) => \[\]/, "index rows change with compare-and-set (L3)");
});

test("audit M1 + M6: an unsigned buy ends after its deadline; a dust donation never makes the keeper pay for a refund", async () => {
  // F4: 1 unit of USDG donated to a confirmed buy box
  const { w, io } = chain({ ls: { status: "user_transfer_pending" } });
  const o = buyOrder();
  w.setBal(B.USDG, o.box, 1n);
  await step(io, o);
  w.t = (END + 1) * 1000;
  await step(io, o);
  assert.equal(w.sends.length, 0, "no refundBuy for dust");
  assert.equal(o.note, S.DUST_NOTE_UNDER_FEE, "at or under the keeper fee the contract refuses a refund (Nothing): only a rescue moves it");
  assert.equal(o.state, "funded", "not ended yet: inside the grace");
  w.t = (END + Number(S.UNSIGNED_GRACE_S) + 1) * 1000;
  const o1 = buyOrder();
  await step(io, o1);
  assert.equal(o1.state, "abandoned", "nobody paid: the unsigned order ends (it used to wait ~6 h for Layerswap)");
  assert.equal(o1.history.at(-1).note, S.DUST_NOTE_UNDER_FEE);
  assert.equal(w.sends.length, 0);
  // at the threshold: keeper fee + $0.50 is not refunded, one unit more is
  assert.equal(S.refundWorthIt(250_000n + 500_000n, 250_000n), false);
  assert.equal(S.refundWorthIt(250_000n + 500_001n, 250_000n), true);
  const c2 = chain({ ls: { status: "completed" } }); const o2 = buyOrder({ state: "funded" });
  c2.w.setBal(B.USDG, o2.box, 750_001n);
  c2.w.t = (END + 1) * 1000;
  await step(c2.io, o2);
  assert.equal(c2.w.sends[0]?.fn, "refundBuy", "a real balance still goes home");
  // an unsigned buy with nothing at its box
  const c3 = chain({ ls: { status: "user_transfer_pending" } }); const o3 = buyOrder();
  c3.w.t = (END + 1) * 1000;
  await step(c3.io, o3);
  assert.equal(o3.state, "confirmed");
  c3.w.t = (END + Number(S.UNSIGNED_GRACE_S) + 1) * 1000;
  await step(c3.io, o3);
  assert.equal(o3.state, "abandoned");
  // Layerswap unreadable = nothing decided
  const c4 = chain({ ls: null }); const o4 = buyOrder();
  c4.w.t = (END + 3_600) * 1000;
  await step(c4.io, o4);
  assert.equal(o4.state, "confirmed");
  // a crumb of the stock donated to a sell box is not a short release
  const c5 = chain(); const o5 = sellOrder();
  c5.w.setBal(NVDA, o5.box, 1n);
  c5.w.t = (END + 1) * 1000;
  await step(c5.io, o5);
  assert.equal(c5.w.sends.length, 0);
});

test("audit M2: one pass per order per second; an under-floor order asks KyberSwap again only every ROUTE_RETRY_MS; a 429 pauses every KyberSwap call with a growing delay", async () => {
  // per order: two passes inside one second are one pass
  const { w, io } = chain({ ls: { status: "user_transfer_pending" } });
  const store = memStore();
  const o = buyOrder();
  put(store, o);
  await S.runRouteBTick(CFGK, o.hash, io, store);
  const reads = w.lsReads;
  await S.runRouteBTick(CFGK, o.hash, io, store);
  w.t += S.TICK_MIN_MS - 1;
  await S.runRouteBTick(CFGK, o.hash, io, store);
  assert.equal(w.lsReads, reads, "no chain or Layerswap read inside the interval");
  assert.equal(store.shared.saves, 1);
  w.t += 1;
  await S.runRouteBTick(CFGK, o.hash, io, store);
  assert.equal(store.shared.saves, 2);
  // F5: 240 passes in 60 s over a funded order priced under its floor
  const c2 = chain(); const o2 = buyOrder({ state: "ls_pending" });
  S.dropRoute(o2.hash);
  c2.w.setBal(B.USDG, o2.box, 49_900_000n);
  c2.w.rate = 10n ** 9n;
  for (let i = 0; i < 240; i++) { c2.w.t += 250; await step(c2.io, o2); }
  assert.ok(c2.w.kyberCalls.length <= 60_000 / S.ROUTE_RETRY_MS + 1, `${c2.w.kyberCalls.length} builds (240 before)`);
  assert.ok(c2.w.kyberCalls.length >= 15, "still retried until the deadline");
  assert.equal(c2.w.sends.length, 0);
  assert.match(o2.note, /under your floor/);
  // KyberSwap's 429: 2 s, doubling to 8 s (was 60 s: the measured 83 s wait), reset by an answered call; no pre-build while paused
  assert.equal(S.KYBER_BACKOFF_MAX_MS, 8_000);
  assert.equal(S.kyberAnswered(200, 1_000), 0);
  assert.equal(S.kyberAnswered(429, 1_000), S.KYBER_BACKOFF_MIN_MS);
  assert.equal(S.kyberPausedMs(1_500), S.KYBER_BACKOFF_MIN_MS - 500);
  assert.equal(S.kyberAnswered(429, 4_000), 2 * S.KYBER_BACKOFF_MIN_MS);
  let ms = 0;
  for (let i = 0; i < 12; i++) ms = S.kyberAnswered(429, 10_000);
  assert.equal(ms, S.KYBER_BACKOFF_MAX_MS);
  const c3 = chain(); const o3 = buyOrder({ state: "ls_pending" });
  S.dropRoute(o3.hash);
  c3.w.t = 10_000 + 1_000;
  assert.equal(await S.prebuildRoute(c3.io, o3), false, "paused: KyberSwap is not asked");
  assert.equal(c3.w.kyberCalls.length, 0);
  assert.equal(S.kyberAnswered(200, 80_000), 0);
  assert.equal(S.kyberPausedMs(80_000), 0);
  assert.equal(await S.prebuildRoute(c3.io, o3), true);
  const sv = src("lib/server/starknet/stockRouteB.ts");
  // 2026-12-14: a short pause is waited out (up to KYBER_WAIT_MAX_MS) and a 429 retried once; longer ones still refuse
  assert.equal(S.KYBER_WAIT_MAX_MS, 4_000);
  assert.match(sv, /if \(paused > KYBER_WAIT_MAX_MS\) throw bad\(KYBER_SLOW, 503\);\n\s+if \(paused > 0\) await nap\(paused\);/);
  assert.match(sv, /if \(!retried && wait <= KYBER_WAIT_MAX_MS\) \{ await nap\(wait\); return kyberJson\(url, init, true\); \}\n\s+throw bad\(KYBER_SLOW, 503\);/);
  // price-only routes are shared for 8 s; a built trade (box set) never is
  assert.equal(S.KYBER_ROUTE_TTL_MS, 8_000);
  assert.match(sv, /if \(box\) return kyberRouteLive\(tokenIn, tokenOut, amountIn, box\);/);
  // per caller: requests start keeper passes from a budget of their own
  const api = src("app/api/starknet/stock-route-b/route.ts");
  assert.match(api, /const mayTick = \(req: Request\) => rateLimit\(`sn:srb:tick:\$\{callerIp\(req\)\}`, TICKS_PER_MIN, 60_000\);/);
  assert.equal((api.match(/stockRouteBTick\(/g) ?? []).length, (api.match(/mayTick\(req\)\)/g) ?? []).length, "every pass a request starts is budgeted");
});

test("audit M4: a dropped send whose nonce was reused is not retried at the dead nonce: the action is sent afresh, or settled from its receipt", async () => {
  // F6: tx A at nonce N never mines; another order's send uses N; the chain's mined nonce is now past it
  const { w, io } = chain({ onSend: () => null });
  const o = buyOrder({ state: "ls_pending" });
  S.dropRoute(o.hash);
  w.setBal(B.USDG, o.box, 49_900_000n);
  await step(io, o);
  const N = o.pending.buy.nonce;
  w.minedNonce = N + 1;
  w.t += S.PENDING_STALE_MS + 1;
  await step(io, o);
  assert.equal(w.sends.length, 2);
  assert.notEqual(w.sends[1].nonce, N, "a fresh nonce, not the dead one");
  assert.equal(o.pending.buy.hash, w.sends[1].hash);
  // the same, when the node only says so in the send's error (the mined nonce unreadable)
  const c2 = chain({ onSend: () => null }); const o2 = buyOrder({ state: "funded" });
  c2.w.setBal(B.USDG, o2.box, 49_900_000n);
  c2.w.t = (END + 1) * 1000;
  await step(c2.io, o2); // refundBuy at nonce N, dropped
  const N2 = o2.pending.refund.nonce;
  c2.w.sendThrows = "nonce too low: next nonce 141, tx nonce 101";
  c2.w.t += S.PENDING_STALE_MS + 1;
  await step(c2.io, o2);
  assert.deepEqual(c2.w.sendAttempts, [{ fn: "refundBuy", nonce: N2 }]);
  assert.equal(o2.pending.refund, undefined, "the dead record is cleared");
  c2.w.sendThrows = null;
  for (let i = 0; i < 3; i++) { c2.w.t += 1_000; await step(c2.io, o2); }
  assert.equal(c2.w.sends.length, 2, "sent once more, afresh (F6b: it used to retry the dead nonce forever)");
  assert.notEqual(c2.w.sends[1].nonce, N2);
  // our own send DID mine at that nonce: settled from its receipt, never sent twice
  const c3 = chain({ onSend: () => null }); const o3 = buyOrder({ state: "ls_pending" });
  S.dropRoute(o3.hash);
  c3.w.setBal(B.USDG, o3.box, 49_900_000n);
  await step(c3.io, o3);
  c3.w.minedNonce = o3.pending.buy.nonce + 1;
  c3.w.t += S.PENDING_STALE_MS + 1;
  const fresh = c3.io.receipt;
  let asked = 0; // the receipt shows up between the pass's settle and the nonce check
  c3.io.receipt = async (h) => (++asked >= 2 ? "success" : fresh(h));
  await step(c3.io, o3);
  assert.equal(c3.w.sends.length, 1);
  assert.equal(o3.txs.buy, c3.w.sends[0].hash);
  // still in the pool ("replacement underpriced"): waits, keeps its record
  const c4 = chain({ onSend: () => null }); const o4 = buyOrder({ state: "ls_pending" });
  S.dropRoute(o4.hash);
  c4.w.setBal(B.USDG, o4.box, 49_900_000n);
  await step(c4.io, o4);
  c4.w.sendThrows = "replacement transaction underpriced";
  c4.w.t += S.PENDING_STALE_MS + 1;
  await step(c4.io, o4);
  assert.equal(o4.pending.buy.nonce, c4.w.sends[0].nonce);
  assert.equal(o4.pending.buy.at, c4.w.t);
});

test("audit M5: two processes with one key never step one order at once: a lease in the shared store, with expiry", async () => {
  // the lease itself
  const st = L.memoryLeaseStore();
  let now = 1_000;
  const a = { store: st, owner: "A", now: () => now }, b = { store: st, owner: "B", now: () => now };
  assert.equal(await L.takeLease("x", 15_000, a), true);
  assert.equal(await L.takeLease("x", 15_000, b), false, "held by the other process");
  assert.equal(await L.takeLease("x", 15_000, a), true, "the holder renews");
  await L.dropLease("x", b);
  assert.equal(await L.takeLease("x", 15_000, b), false, "only the holder releases");
  now += 15_001;
  assert.equal(await L.takeLease("x", 15_000, b), true, "a dead holder's lease runs out");
  await L.dropLease("x", b);
  assert.equal(await L.takeLease("x", 15_000, a), true);
  await assert.rejects(L.takeLease("y", 1, { store: { mutate: async () => { throw new Error("store down"); } } }), /store down/, "no store answer = no lease");
  // two processes (their own single-flight maps: here two direct passes), one order, one funded box
  const { w, io } = chain();
  const shared = memStore().shared;
  const p1 = memStore(shared, "p1"), p2 = memStore(shared, "p2");
  const o = buyOrder({ state: "ls_pending" });
  S.dropRoute(o.hash);
  put(p1, o);
  w.setBal(B.USDG, o.box, 49_900_000n);
  const [v1, v2] = await Promise.all([S.runRouteBTick(CFGK, o.hash, io, p1), S.runRouteBTick(CFGK, o.hash, io, p2)]);
  assert.equal(w.sends.length, 1, "one openAndBuy, not two at two nonces");
  assert.deepEqual([v1.state, v2.state].sort(), ["ls_pending", "relaying"]);
  // the second process reads the order afresh once it holds the lease: it sees the first one's pending send
  const c2 = chain({ onSend: () => null });
  const sh2 = memStore().shared;
  const q1 = memStore(sh2, "p1"), q2 = memStore(sh2, "p2");
  const o2 = buyOrder({ state: "ls_pending" });
  S.dropRoute(o2.hash);
  put(q1, o2);
  c2.w.setBal(B.USDG, o2.box, 49_900_000n);
  const stale = { ...q2, load: async () => structuredClone(o2) }; // p2's read cache: the order before p1's send
  await S.runRouteBTick(CFGK, o2.hash, c2.io, q1);
  c2.w.t += S.TICK_MIN_MS;
  await S.runRouteBTick(CFGK, o2.hash, c2.io, stale);
  assert.equal(c2.w.sends.length, 1, "no second send beside the pending one");
  const sv = src("lib/server/starknet/stockRouteB.ts"), rl = src("lib/server/starknet/stockRouteBRelay.ts");
  assert.match(sv, /fresh: \(h\) => kvMutate<RouteBOrder \| null, RouteBOrder \| null>\(okey\(h\), \(\) => null, \(cur\) => \(\{ result: cur \}\)\)/, "read past the 3 s cache");
  assert.match(rl, /if \(!\(await waitLease\(SEND_LEASE, SEND_LEASE_MS, SEND_LEASE_WAIT_MS\)\)\) throw/, "one sender per keeper key across processes");
  assert.match(rl, /claim: \(id\) => takeLease\(`relay:\$\{id\.toLowerCase\(\)\}`, RELAY_CLAIM_MS\)/);
});

test("audit M5: a delivery another process holds is not sent a second time", async () => {
  R.resetRelays();
  const m = buyMsg({ sender: `0x${STOCK.router.slice(2).toLowerCase().padStart(64, "0")}`, recipient: `0x${"0abc".padStart(64, "0")}` });
  const { w, deps } = fakeDeps({ logs: rhLogs(m, 13_937) });
  vals.forEach((a, i) => w.signers.set(`https://b${i}`, () => sign(acct(a), m)));
  let mine = false;
  const view = R.relayRhToSn(CFG, "0x01", { ...deps, claim: async () => mine });
  for (let i = 0; i < 200 && !view.error; i++) await new Promise((r) => setImmediate(r));
  assert.equal(w.processed.length, 0);
  assert.match(view.error, /Another STARKPad process is delivering this/);
  mine = true;
  R.resetRelays();
  const v2 = await settle(R.relayRhToSn(CFG, "0x01", { ...deps, claim: async () => mine }));
  assert.equal(v2.delivered, true);
  assert.equal(w.processed.length, 1);
});

test("audit L1, L6, L10: sweeps are relayed; an abnormal Hyperlane fee is not paid; a delisted or closed stock strands nothing", async () => {
  // F7: a late $3 at a box that already bought
  const { w, io } = chain();
  const o = buyOrder({ state: "relaying", txs: { buy: `0x${"aa".repeat(32)}` } });
  w.state.set(o.box.toLowerCase(), 1);
  w.setBal(B.USDG, o.box, 3_000_000n);
  await step(io, o);
  assert.equal(w.sends[0].fn, "sweepBuy");
  assert.ok(w.relays.includes(o.txs.sweep), "the sweep's Hyperlane message is delivered too");
  // value cap
  const c2 = chain(); const o2 = buyOrder({ state: "ls_pending" });
  S.dropRoute(o2.hash);
  c2.w.setBal(B.USDG, o2.box, 49_900_000n);
  c2.io.hypFee = async () => S.HYP_VALUE_MAX;
  await S.stockRouteBStep(c2.io, CFGK, o2).catch((e) => { o2.note = e.message; });
  assert.equal(c2.w.sends.length, 0);
  assert.match(o2.note, /delivery fee is far above normal/);
  c2.io.hypFee = async () => 77_085_994_655_143n; // measured
  await step(c2.io, o2);
  assert.equal(c2.w.sends.length, 1);
  // a stock removed from the config: a readable note instead of a crash, and the refund still runs
  const c3 = chain(); const o3 = buyOrder({ state: "funded" });
  c3.w.setBal(B.USDG, o3.box, 49_900_000n);
  S.dropRoute(o3.hash);
  const gone = { ...CFGK, stocks: {} };
  await S.stockRouteBStep(c3.io, gone, o3);
  assert.match(o3.note, /no longer listed on STARKPad/);
  c3.w.t = (END + 1) * 1000;
  await S.stockRouteBStep(c3.io, gone, o3);
  assert.equal(c3.w.sends[0]?.fn, "refundBuy");
  const o4 = sellOrder();
  await S.stockRouteBStep(chain().io, gone, o4);
  assert.match(o4.note, /no longer listed on STARKPad/);
  // closed: kept in the config (its orders finish), refused for new orders
  const shipped = JSON.parse(src("lib/starknet/stockRouteB.json"));
  const parsed = B.parseRouteBConfig({ ...shipped, ...BOXES, ism: CFG.ism, lsDepository: CFG.lsDepository, usdg: CFG.usdg, zeroFeeHook: "0x0def", stocks: { NVDA: { ...STOCK, closed: true } } });
  assert.equal(parsed.config.stocks.NVDA.closed, true);
  assert.match(src("lib/server/starknet/stockRouteB.ts"), /if \(s\.closed\) throw bad\("That stock is closed for new orders on STARKPad\.", 409\);/);
});

test("audit L2, L5, L7, L8, I5, I6: buy ceiling, STARKPad's own KyberSwap id, 400s for bad input, the sale's Layerswap terms, ids and slippage parsed strictly", () => {
  const sv = src("lib/server/starknet/stockRouteB.ts");
  assert.equal(B.MAX_BUY_USD6, 1_000_000_000_000_000n); // owner 2026-12-15: no STARKPad ceiling in practice (was $5,000)
  assert.equal((sv.match(/> MAX_BUY_USD6\) throw bad\(BUY_TOO_BIG\)/g) ?? []).length, 2, "quote and confirm");
  assert.match(src("lib/client/stocksVerify.ts"), /p\.amount6 > MAX_BUY_USD6/, "and the browser");
  assert.equal(S.KYBER_CLIENT_ID, "starkpad");
  for (const f of ["lib/server/starknet/stockRouteB.ts", "lib/server/starknet/stockRouteBRelay.ts", "lib/server/starknet/stockRouteBLease.ts", "app/api/starknet/stock-route-b/route.ts"]) assert.doesNotMatch(src(f), /unipad/i, f);
  assert.equal((sv.match(/"x-client-id": KYBER_CLIENT_ID/g) ?? []).length, 2);
  assert.match(sv, /const sn = sn32\(b\.snUser\);/);
  assert.match(sv, /kvLoad<string\[\]>\(ukey\(sn32\(sn\)\), \[\]\)/);
  assert.doesNotMatch(sv, /\$\{\(e as Error\)\.message\} Nothing was sent/);
  assert.match(sv, /\/swaps\/\$\{encodeURIComponent\(o\.ls\.id\)\}\/deposit_actions/);
  assert.match(sv, /LS_SWAP_ID\.test\(id\) \? \(await lsFetch<\{ swap: LsSwapView \}>\(`\/swaps\/\$\{encodeURIComponent\(id\)\}`\)\)\.swap : null/);
  assert.match(sv, /typeof v === "string" && \/\^\\d\{1,4\}\$\/\.test\(v\) \? Number\(v\) : NaN/);
  // repro2: lsAll = true and lsExpiry = 1 used to pass the browser's check
  const mine = { minOut: VEC_SELL.minOut, lsAmountMax: VEC_SELL.lsAmount, keeperFeeMax: 100_000n, feeBpsMax: 0, nowS: VEC_SELL.deadline - 1800n, amount: VEC_SELL.amount };
  assert.deepEqual(B.sellOrderProblems(VEC_SELL, mine), []);
  assert.deepEqual(B.sellOrderProblems({ ...VEC_SELL, lsAll: true }, mine), ["The order lets the box pay Layerswap its whole balance."]);
  assert.deepEqual(B.sellOrderProblems({ ...VEC_SELL, lsExpiry: 1n }, mine), ["The Layerswap expiry isn't about 5 hours from now."]);
  assert.deepEqual(B.sellOrderProblems({ ...VEC_SELL, lsExpiry: VEC_SELL.lsExpiry + 3_600n }, mine), ["The Layerswap expiry isn't about 5 hours from now."]);
});

test("audit M3: the floor that gets signed is compared with the minimum on screen", () => {
  // repro F3: the price moves 2% between the preview and the click
  const q = { lsReceive: 49_900_000n, lsMinReceive: 49_000_000n, kyberIn: 49_650_000n, slippageBps: 50, keeperFee: 250_000n, feeBps: 0 };
  const shown = B.buyFloors({ ...q, kyberOut: 49_650_000n * 10n ** 10n });
  const now = B.buyFloors({ ...q, kyberOut: (49_650_000n * 10n ** 10n * 98n) / 100n });
  const order = { snUser: U, stock: NVDA, minIn: now.minIn, minRate: now.minRate, keeperFee: 250_000n, feeBps: 0, deadline: 1_800_001_800n, salt: SALT, lane: 0 };
  assert.deepEqual(B.buyOrderProblems(order, { minIn: now.minIn, minRate: now.minRate, keeperFeeMax: 250_000n, feeBpsMax: 0, nowS: 1_800_000_000n }), [], "the browser's own re-quote agrees with the server's");
  assert.equal(B.buyMinOut(order), now.minOut, "the signed floor, from the order itself");
  assert.equal(B.floorDropped(shown.minOut, B.buyMinOut(order)), true, "2% under what the page showed: ask again");
  assert.equal(B.floorDropped(shown.minOut, shown.minOut), false);
  assert.equal(B.floorDropped(shown.minOut, shown.minOut - shown.minOut / 2_000n), false, "inside 10 bps");
  assert.equal(B.floorDropped(shown.minOut, shown.minOut * 2n), false, "better than shown");
  assert.equal(B.floorDropped(shown.minOut, null), true, "unknown is not fine");
  assert.equal(B.floorDropped(null, 1n), true, "round 2 L-12: a preview with no minimum counts as moved (the signed one is shown first)");
  assert.equal(B.buyMinOut({ ...order, minIn: 100n }), null);
});

// ───────────────────────────── stage 0: the keeper holds (Starknet audit H1, web audit M7) ─────────────────────────────

const STALE = (lane = "rhsn") => ({ lane, ok: false, signed: 2, of: 4, need: 3, required: 10, count: 11, at: T0, reason: "stale" });
test("stage 0 (H1): with fewer than 3 of 4 validators fresh the keeper never sends openAndBuy; it sends once they are back", async () => {
  const { w, io } = chain();
  const o = buyOrder({ state: "ls_pending" });
  S.dropRoute(o.hash);
  w.setBal(B.USDG, o.box, 49_900_000n);
  w.lane = { rhsn: STALE() };
  for (let i = 0; i < 3; i++) { await step(io, o); w.t += 2_000; }
  assert.equal(w.sends.length, 0, "never sent while held");
  assert.equal(o.state, "funded", "the USDG stays in the box, where a rescue reaches it");
  assert.match(o.note, /^Held: only 2 of 4 to-Starknet validators have signed/);
  assert.match(o.note, /a rescue stays open to you/);
  assert.ok(w.laneReads.includes("rhsn"));
  w.lane = null;
  w.t += 2_000;
  await step(io, o);
  assert.deepEqual(w.sends.map((s) => s.fn), ["openAndBuy"]);
});
test("stage 0 (H1): a freshness read that fails is a hold (fail closed), for the refund and the return too", async () => {
  const a = chain({ laneErr: "bucket unreachable" });
  const o = buyOrder({ state: "funded" });
  a.w.setBal(B.USDG, o.box, 49_900_000n);
  a.w.t = (T0 / 1000 + 1801) * 1000;
  await step(a.io, o);
  assert.equal(a.w.sends.length, 0, "refundBuy dispatches a message too: held");
  assert.match(o.note, /^Held: STARKPad couldn't read the to-Starknet validators/);
  a.w.laneErr = null;
  a.w.t += 2_000;
  await step(a.io, o);
  assert.deepEqual(a.w.sends.map((s) => s.fn), ["refundBuy"]);

  const b = chain({ lane: { rhsn: STALE() } });
  const s = sellOrder({ state: "released" });
  b.w.setBal(NVDA, s.box, 10n ** 18n);
  b.w.t = (T0 / 1000 + 1801) * 1000;
  await step(b.io, s);
  assert.equal(b.w.sends.length, 0, "returnSell: held");
  assert.match(s.note, /^Held:/);
});
test("stage 0 (H1): every dispatching action is in the held set; a sale is sent with no value while the lane is held, so its box dispatches nothing", async () => {
  assert.deepEqual([...S.DISPATCHES].sort(), ["flushHome", "openAndBuy", "refundBuy", "returnSell", "sweepBuy", "sweepSell"]);
  // the contract behaviour this leans on: RhSellBox bridges a surplus only when value was sent
  assert.match(SOL("RhSellBox.sol"), /msg\.value != 0/);
  const sv = src("lib/server/starknet/stockRouteB.ts");
  const fire = sv.slice(sv.indexOf("async function fire("), sv.indexOf("async function feeOf") > 0 ? sv.indexOf("async function feeOf") : undefined);
  assert.ok(fire.indexOf("if (DISPATCHES.has(fn))") < fire.indexOf("sent = await io.send(fn, args, value, nonce);"), "the hold is checked before any send");
  const { w, io } = chain({ lane: { rhsn: STALE() } });
  const o = sellOrder({ state: "released" });
  w.setBal(NVDA, o.box, 10n ** 18n);
  await step(io, o);
  assert.equal(w.sends[0].fn, "openAndSell");
  assert.equal(w.sends[0].value, 0n, "no Hyperlane fee attached: no surplus message is dispatched");
  const ok = chain();
  const o2 = sellOrder({ state: "released" });
  ok.w.setBal(NVDA, o2.box, 10n ** 18n);
  await step(ok.io, o2);
  assert.ok(ok.w.sends[0].value > 0n, "fresh lane: the fee is attached as before");
});
test("stage 0 (M7): a price outside the band, an unreadable feed or a closed market stops the buy and the sale before any send", async () => {
  const { w, io } = chain({ price: { ok: false, note: "The pool's price ($250.00) is more than 2% away from the market price ($200.00): STARKPad doesn't trade at it." } });
  const o = buyOrder({ state: "ls_pending" });
  S.dropRoute(o.hash);
  w.setBal(B.USDG, o.box, 49_900_000n);
  await step(io, o);
  assert.equal(w.sends.length, 0);
  assert.match(o.note, /more than 2% away from the market price.*waits until its deadline, then refunds/);
  assert.deepEqual({ ticker: w.priceAsks[0].ticker, token: w.priceAsks[0].token, usdg: w.priceAsks[0].usdg, tokens: w.priceAsks[0].tokens }, { ticker: "NVDA", token: NVDA, usdg: 49_650_000n, tokens: 49_650_000n * w.rate }, "asked with the route's own amounts");
  w.price = null; w.priceErr = "feed down";
  w.t += S.ROUTE_RETRY_MS;
  await step(io, o);
  assert.equal(w.sends.length, 0, "an unreadable price is a refusal");
  w.priceErr = null;
  w.t += S.ROUTE_RETRY_MS;
  await step(io, o);
  assert.deepEqual(w.sends.map((s) => s.fn), ["openAndBuy"]);

  const b = chain({ price: { ok: false, note: "The US stock market is closed." } });
  const s = sellOrder({ state: "released" });
  b.w.setBal(NVDA, s.box, 10n ** 18n);
  await step(b.io, s);
  assert.equal(b.w.sends.length, 0);
  assert.match(s.note, /market is closed.*the stock goes back to you/);
  assert.deepEqual({ usdg: b.w.priceAsks[0].usdg, tokens: b.w.priceAsks[0].tokens }, { usdg: 100_000_000n, tokens: 10n ** 18n });
});
test("stage 0: the keeper's kill switch stops every send, and the live io is wired to the real gates", async () => {
  const { w, io } = chain();
  const o = buyOrder({ state: "ls_pending" });
  S.dropRoute(o.hash);
  w.setBal(B.USDG, o.box, 49_900_000n);
  S.setRouteBHalt(() => "stopped by hand");
  try {
    await step(io, o);
    assert.equal(w.sends.length, 0);
    assert.match(o.note, /keeper is stopped for a safety check/);
  } finally { S.setRouteBHalt(null); }
  w.t += 2_000;
  await step(io, o);
  assert.equal(w.sends.length, 1);
  const sv = src("lib/server/starknet/stockRouteB.ts");
  // round 2 M-4: the options (past the cache, our previous message) reach the reader; the outstanding index is stored
  assert.match(sv, /laneFresh: \(lane, o\) => laneReader\(c\)\.read\(lane, o\),\n\s+outstanding: \{ get: \(\) => kvLoad<number \| null>\("snb:lane:rhsn:out", null\), set: \(i\) => kvSave\("snb:lane:rhsn:out", i, 86_400\) \},\n\s+priceGate: async \(p\) => priceGate\(\{ \.\.\.p, poolRef: await offHoursPoolRef\(p\.ticker\) \}\),/);
  // quote and confirm: held orders, stale lanes and the price band are checked before a swap or an order is made
  const quote = sv.slice(sv.indexOf("export async function stockRouteBQuote"), sv.indexOf("export async function stockRouteBConfirm"));
  // u106: the quote's gate runs first in allInOrder, whose failures are reported in the listed order (gate first)
  assert.equal((quote.match(/allInOrder\(\[openForOrders\(c, "(buy|sell)"\)/g) ?? []).length, 2);
  assert.equal((quote.match(/await priceOk\(s, /g) ?? []).length, 2);
  const confirm = sv.slice(sv.indexOf("export async function stockRouteBConfirm"), sv.indexOf("export async function stockRouteBConfigView") > 0 ? sv.indexOf("export async function stockRouteBConfigView") : undefined);
  assert.ok(confirm.indexOf("await openForOrders(c, b.side);") > 0 && confirm.indexOf("await openForOrders(c, b.side);") < confirm.indexOf('lsFetch<LsCreated>("/swaps"'), "checked before a Layerswap swap is made");
  assert.equal((confirm.match(/await priceOk\(s, /g) ?? []).length, 2);
});
test("audit L4: the Layerswap rescue is a POST; a GET never creates a swap; one swap per box is reused while it fits", () => {
  const api = src("app/api/starknet/stock-route-b/rescue/[hash]/route.ts");
  assert.match(api, /if \(q\.action === "layerswap"\) return NextResponse\.json\(\{ error: "Send the Layerswap rescue as a POST\." \}, \{ status: 405,/);
  assert.match(api, /export async function POST\(req: Request, \{ params \}: \{ params: Promise<\{ hash: string \}> \}\)/);
  const post = api.slice(api.indexOf("export async function POST"));
  assert.match(post.split("\n")[1], /if \(!stockRouteBEnabled\(\) \|\| !stockRouteBConfig\(\)\) return NextResponse\.json\(\{ error: "Not found\." \}, \{ status: 404 \}\);/, "dark like the rest");
  assert.match(post, /rateLimit\(`sn:srb:rescue:ls:\$\{callerIp\(req\)\}`, 10, 60_000\)/);
  const sv = src("lib/server/starknet/stockRouteB.ts");
  const fn = sv.slice(sv.indexOf("async function lsRescueSwap"), sv.indexOf("interface LsRescueKept"));
  const reuse = fn.indexOf("const prev = await kvLoad<LsRescueKept | null>(lsrBoxKey(o.box), null);");
  assert.ok(reuse > 0 && reuse < fn.indexOf('lsFetch<LsCreated>("/swaps"'), "the kept swap is tried before a new one is made");
  assert.match(fn, /amount <= amount6 && amount \* 10_000n >= amount6 \* 9_990n && amount <= cap && exp >= runsAfter \+ BigInt\(LS_RESCUE_MARGIN_S\)/, "reused only under checkLsRescueSwap's own amount and expiry rules");
  assert.match(src("lib/client/stocksApi.ts"), /call<unknown>\(stocksRescueLayerswapUrl\(hash\), \{ method: "POST"/);
});

// ───────────────────────────── audit 2026-12-11: the contracts' follow-up, mirrored ─────────────────────────────

/** Types.sol's struct fields, read from the Solidity source: [{ type, name }]. */
function solStruct(name) {
  const body = new RegExp(`struct ${name} \\{([\\s\\S]*?)\\n\\}`).exec(SOL("lib/Types.sol"))[1];
  return body.split("\n").map((l) => /^\s*(\w+) (\w+);/.exec(l)).filter(Boolean).map((m) => ({ type: m[1], name: m[2] }));
}
const solHash = (name, o) => { const f = solStruct(name); return keccak256(encodeAbiParameters([{ type: "tuple", components: f }], [o])); };

test("fee: the order hash with feeBps 50 is keccak256(abi.encode(order)) over Types.sol's own struct, for both sides", () => {
  assert.deepEqual(solStruct("BuyOrder").map((f) => f.name), ["snUser", "stock", "minIn", "minRate", "keeperFee", "feeBps", "deadline", "salt", "lane"]);
  assert.deepEqual(solStruct("BuyOrder").map((f) => f.type), A.BUY_ORDER_TUPLE[0].components.map((c) => c.type), "the ABI tuple is the Solidity struct");
  assert.deepEqual(solStruct("SellOrder").map((f) => `${f.type} ${f.name}`), A.SELL_ORDER_TUPLE[0].components.map((c) => `${c.type} ${c.name}`));
  const b50 = { ...VEC_BUY, feeBps: 50 }, s50 = { ...VEC_SELL, feeBps: 50 };
  // the feeBps-0 vectors still hold (the structs did not change), and the hand-built hash agrees with them
  assert.equal(solHash("BuyOrder", VEC_BUY), "0xa682b8c61c083f0b64e495ce0ee5f8c4d64f67981580babc8b16707fb3cf8e98");
  assert.equal(solHash("SellOrder", VEC_SELL), "0x16d1ed46233b11db6538367c34deeffa2260b391149713910337b2e7d50fdd16");
  assert.equal(B.buyHash(b50), solHash("BuyOrder", b50));
  assert.equal(B.buyHash(b50), "0xc268a1589c1b2fe8d70ccc0b233caebbd6d39c1452c5c0e9e049217b7bef06a6");
  assert.equal(B.sellHash(s50), solHash("SellOrder", s50));
  assert.equal(B.sellHash(s50), "0x9b6e4401c9ac59949d96972a2936c96890e74d33c7478ae5f601f39265bf81a8");
  assert.notEqual(B.buyHash(b50), B.buyHash(VEC_BUY), "the fee is in the hash, and so in the box address");
  assert.notEqual(B.buyBoxOf(BOXES, b50), B.buyBoxOf(BOXES, VEC_BUY));
  // the box hashes the order the same way
  assert.match(SOL("RhStockRoute.sol") + SOL("RhBoxBase.sol") + SOL("RhBuyBox.sol"), /keccak256\(abi\.encode\(o\)\)/);
});

test("fee: the charged rate is min(order, the route's fee now); an order under the current fee is never filled; the dollars come from the order", () => {
  assert.match(SOL("RhBoxBase.sol") + SOL("RhBuyBox.sol") + SOL("RhSellBox.sol"), /function _feeBps\(uint16 signed\)/);
  assert.match(SOL("RhStockRoute.sol"), /uint16 public feeBps;/);
  assert.match(SOL("RhStockRoute.sol"), /event FeeSet\(uint16 feeBps\);/);
  assert.equal(B.DEFAULT_FEE_BPS, 50);
  assert.equal(B.MAX_FEE_BPS, 100);
  const kit = src("../contracts/script/StockRouteBDeploy.s.sol");
  assert.match(kit, /uint16 constant MAX_FEE_BPS = 100;/);
  assert.match(kit, /uint16 constant FEE_BPS_DEFAULT = 50;/);
  assert.match(SOL("RhStockRoute.sol"), /if \(bps > MAX_FEE_BPS\) revert BadConfig\(\);/);
  assert.equal(B.chargedFeeBps(50, 30), 30);
  assert.equal(B.chargedFeeBps(30, 50), 30);
  assert.equal(B.feeUnderpaid(30, 50), true);
  assert.equal(B.feeUnderpaid(50, 50), false);
  assert.equal(B.feeUnderpaid(50, 0), false, "a fee lowered after signing still fills (at the lower rate)");
  // buy: 0.5% of what the box swaps out of its guaranteed arrival (minIn), sale: 0.5% of the floor proceeds
  const kin = B.buyAmountIn(49_750_000n, { keeperFee: 250_000n, feeBps: 50, minIn: 49_750_000n });
  assert.equal(kin, 49_253_732n);
  assert.equal(kin + (kin * 50n) / 10_000n + 250_000n, 49_750_000n, "RhBuyBox: amountIn + fee + keeperFee uses the whole guaranteed arrival");
  assert.equal(B.orderFeeUsdg("buy", { feeBps: 50, keeperFee: 250_000n, minIn: 49_750_000n }), (kin * 50n) / 10_000n);
  assert.equal(B.orderFeeUsdg("sell", { feeBps: 50, keeperFee: 100_000n, minOut: 99_500_000n }), 497_500n);
  assert.equal(B.orderFeeUsdg("sell", { feeBps: 0, keeperFee: 100_000n, minOut: 99_500_000n }), 0n);
  assert.equal(B.orderFeeUsdg("buy", { feeBps: 50, keeperFee: 250_000n, minIn: 100n }), null, "an order that can't fill has no fee to show");
  // every floor is net of the fee: a 0.5% fee lowers what a buy swaps and what a sale sends on
  const q = { lsReceive: 49_900_000n, lsMinReceive: 49_650_000n, kyberOut: 375n * 10n ** 15n, slippageBps: 50, keeperFee: 250_000n };
  const k0 = B.buyAmountIn(q.lsReceive, { keeperFee: 250_000n, feeBps: 0, minIn: 0n }), k50 = B.buyAmountIn(q.lsReceive, { keeperFee: 250_000n, feeBps: 50, minIn: 0n });
  assert.ok(k50 < k0);
  const f0 = B.buyFloors({ ...q, kyberIn: k0, feeBps: 0 }), f50 = B.buyFloors({ ...q, kyberIn: k0, feeBps: 50 });
  assert.ok(f50.minOut < f0.minOut && f50.expectOut < f0.expectOut, "the buy's floor and expected amount are after the fee");
  const s0 = B.sellFloors({ kyberOut: 100_000_000n, slippageBps: 50, keeperFee: 100_000n, feeBps: 0 }), s50 = B.sellFloors({ kyberOut: 100_000_000n, slippageBps: 50, keeperFee: 100_000n, feeBps: 50 });
  assert.equal(s0.minOut, s50.minOut);
  assert.equal(s0.lsAmountMax - s50.lsAmountMax, (s50.minOut * 50n) / 10_000n, "what Layerswap is sent is the floor less the fee");
  assert.equal(B.sellPays(s50.minOut, { keeperFee: 100_000n, lsAmount: s50.lsAmountMax }, 50), true);
  assert.equal(B.sellPays(s50.minOut, { keeperFee: 100_000n, lsAmount: s50.lsAmountMax + 1n }, 50), false, "RhSellBox Short");
  // the browser refuses an order that signs more than the fee it read from the chain
  const mine = { minIn: VEC_BUY.minIn, minRate: VEC_BUY.minRate, keeperFeeMax: 250_000n, feeBpsMax: 50, nowS: VEC_BUY.deadline - 1800n };
  assert.deepEqual(B.buyOrderProblems({ ...VEC_BUY, feeBps: 50 }, mine), []);
  assert.deepEqual(B.buyOrderProblems({ ...VEC_BUY, feeBps: 51 }, mine), ["The platform fee is higher than shown."]);
});

test("fee: the server reads feeBps() from the route (cached 5 s), writes it into every order, and never guesses it", async () => {
  S.resetRouteFeeCache();
  const c = { route: BOXES.route };
  let reads = 0;
  const read = async () => { reads++; return 50; };
  assert.equal(await S.readRouteFeeBps(c, read, 1_000), 50);
  assert.equal(await S.readRouteFeeBps(c, read, 1_000 + S.FEE_CACHE_MS - 1), 50);
  assert.equal(reads, 1, "one read answers 5 s of quotes");
  assert.equal(await S.readRouteFeeBps(c, async () => 30n, 1_000 + S.FEE_CACHE_MS), 30, "then the chain is asked again (an owner change shows within 5 s)");
  assert.equal(await S.readRouteFeeBps({ route: BOXES.buyImpl }, async () => 0, 1_000), 0, "another route is never answered from the cache");
  S.resetRouteFeeCache();
  await assert.rejects(S.readRouteFeeBps(c, async () => 101, 1), /out of range/);
  await assert.rejects(S.readRouteFeeBps(c, async () => { throw new Error("rpc"); }, 1), /rpc/);
  S.resetRouteFeeCache();
  const sv = src("lib/server/starknet/stockRouteB.ts");
  // no order field and no floor comes from the bundled number any more
  assert.equal((sv.match(/feeBps: c\.feeBps/g) ?? []).length, 0, "the bundled fee is only the config view's fallback");
  assert.match(sv, /feeBps: fee \?\? c\.feeBps, feeFromChain: fee !== null/);
  // STARKStock instant buy: the on-chain user is the buyer unless an instant order names its vault (onChain = sn otherwise)
  assert.match(sv, /const B: BuyOrder = \{ snUser: onChain, stock: s\.token, minIn: f\.minIn, minRate: f\.minRate, keeperFee: c\.keeperFee\.buy, feeBps, deadline/);
  assert.match(sv, /const onChain = inst \? snUser32\(inst\.vault\) : sn, slB = inst \? MF_INSTANT\.backingSlippageBps : sl;/);
  assert.match(sv, /minOut: f\.minOut, keeperFee: c\.keeperFee\.sell, feeBps, deadline/);
  assert.match(sv, /costs: \{ layerswapUsd: q\.feeUsd, keeperUsdg: c\.keeperFee\.buy\.toString\(\), feeBps: B\.feeBps, \.\.\.feeCost\("buy", B\), extraFee6: extra6\.toString\(\), \.\.\.ethCosts\(leg\) \}/, "the saved fee line is the order's own");
  assert.match(sv, /feeBps: S\.feeBps, \.\.\.feeCost\("sell", S\)/);
  assert.match(sv, /const orderFeeBps = \(c: RouteBConfig\) => readRouteFeeBps\(c\)\.catch\(\(\) => \{ throw bad\("Couldn't read the stock route: try again shortly\.", 503\); \}\);/);
  // the browser reads the fee itself
  const v = src("lib/client/stocksVerify.ts");
  assert.equal((v.match(/routeFeeBps\(c\)/g) ?? []).length, 2);
  assert.doesNotMatch(v, /c\.feeBps/);
  // config: 50 when absent, the chain's number from the go-live helper
  const full = { ...BOXES, ism: CFG.ism, lsDepository: CFG.lsDepository, usdg: CFG.usdg, zeroFeeHook: "0x0def", keeperFee: { buy: "250000", sell: "100000" }, venues: { kyber: 1 }, stocks: { NVDA: STOCK } };
  assert.equal(B.parseRouteBConfig(full).config.feeBps, 50);
  assert.equal(B.parseRouteBConfig({ ...full, feeBps: 0 }).config.feeBps, 0);
  assert.deepEqual(B.parseRouteBConfig({ ...full, feeBps: 101 }).missing, ["feeBps"]);
  const bundled = JSON.parse(src("lib/starknet/stockRouteB.json"));
  assert.equal(bundled.feeBps, 50);
  assert.deepEqual(bundled.venues, { kyber: 1 });
  assert.equal(bundled.route, "0xa2E8647205A0A2123B514202F398E88A99E5970a", "the deployed route; the flags keep it off");
});

test("fee: the keeper swaps the whole balance at min(order, current), and refuses to fill an order that signed less than the current fee", async () => {
  // order signed 50, the route now charges 30: the box charges 30, so the keeper sizes the swap at 30
  const a = chain({ ls: { status: "completed" }, fee: 30 });
  const o = buyOrder({ state: "funded" });
  const ord = { ...B.buyFromWire(o.buy), feeBps: 50 };
  Object.assign(o, { buy: B.buyToWire(ord), hash: B.buyHash(ord), box: B.buyBoxOf(CFGK, ord) });
  a.w.setBal(B.USDG, o.box, 49_900_000n);
  await step(a.io, o);
  assert.equal(a.w.sends[0]?.fn, "openAndBuy", o.note);
  const at30 = B.buyAmountIn(49_900_000n, { ...ord, feeBps: 30 }), at50 = B.buyAmountIn(49_900_000n, ord);
  assert.equal(a.w.sends[0].args[2], at30, "amountIn at the rate the box will charge");
  assert.ok(at30 > at50);
  assert.ok(at30 + (at30 * 30n) / 10_000n + ord.keeperFee <= 49_900_000n, "RhBuyBox: used <= balance");
  // the route's fee was raised to 60 after the order signed 50: never filled, nothing sent, and the note says why
  const b = chain({ ls: { status: "completed" }, fee: 60 });
  const o2 = structuredClone({ ...o, state: "funded", txs: {}, receipts: {}, pending: undefined, note: undefined, history: [{ state: "confirmed", at: T0 }] });
  b.w.setBal(B.USDG, o2.box, 49_900_000n);
  await step(b.io, o2);
  assert.equal(b.w.sends.length, 0);
  assert.match(o2.note, /signed a lower STARKPad fee than the current one, so it isn't filled\. Your dollars are refunded after its deadline\./);
  // ...and it is refunded after the deadline like any unfilled buy
  b.w.t = (END + 1) * 1000;
  await step(b.io, o2);
  assert.equal(b.w.sends[0]?.fn, "refundBuy");
  // an unreadable fee fills nothing
  const c = chain({ ls: { status: "completed" }, feeErr: "rpc down" });
  const o3 = buyOrder({ state: "funded" });
  c.w.setBal(B.USDG, o3.box, 49_900_000n);
  await step(c.io, o3);
  assert.equal(c.w.sends.length, 0);
  assert.match(o3.note, /Couldn't read the route's fee/);
  // a sale: the same gate, and the proceeds must cover fee + keeper fee + Layerswap's amount at the charged rate
  const d = chain({ fee: 60 });
  const s1 = sellOrder({ state: "released" });
  d.w.setBal(NVDA, s1.box, 10n ** 18n);
  await step(d.io, s1);
  assert.equal(d.w.sends.length, 0);
  assert.match(s1.note, /isn't filled\. Your stock goes back to you after its deadline\./);
  const e = chain({ fee: 100 });
  const so = { ...B.sellFromWire(sellOrder().sell), feeBps: 100, lsAmount: 99_800_000n };
  const s2 = sellOrder({ state: "released", sell: B.sellToWire(so), hash: B.sellHash(so), box: B.sellBoxOf(CFGK, so) });
  e.w.setBal(NVDA, s2.box, 10n ** 18n);
  await step(e.io, s2);
  assert.equal(e.w.sends.length, 0, "100 USDG of proceeds can't pay 1% + the keeper fee + 99.8 to Layerswap: not sent (it would revert Short)");
  assert.match(s2.note, /doesn't cover the fees/);
});

test("sales: bucket() is only the public part; round 2 H-1: the cap reads the PUBLIC part only (bucket capacity, available); a release is announced first", async () => {
  const g = SOL("SStockGuardIsm.sol");
  for (const f of ["function available(address router)", "function availableSale(address router)", "function capacityOf(address router)", "mapping(address router => uint16) public saleShareBps", "mapping(bytes32 => uint64) public expectedAt"]) assert.ok(g.includes(f), f);
  // the contracts' round 2 H-1 fix (ROUND2_WEB_FOLLOWUPS section 1): expectedUntil became expectedAt, plus the heartbeat
  for (const n of ["available", "availableSale", "bucket", "saleBucket", "capacityOf", "saleShareBps", "expectedAt", "lastExpect", "reserveOpen", "KEEPERLESS", "paused", "pausedUntil"]) assert.ok(A.guardIsmAbi.some((x) => x.name === n), n);
  assert.match(g, /keccak256\(abi\.encode\(router, recipient, amount\)\)|keccak256\(abi\.encode\(router, bytes32\(uint256\(uint160\(recipient\)\)\), amount\)\)/);
  const box = "0x3333333333333333333333333333333333333333";
  assert.equal(B.releaseKey(STOCK.router, box, 10n ** 18n), keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }, { type: "uint256" }], [STOCK.router, `0x${box.slice(2).padStart(64, "0")}`, 10n ** 18n])));
  const sv = src("lib/server/starknet/stockRouteB.ts");
  const room = sv.slice(sv.indexOf("async function sellRoom("), sv.indexOf("async function sellRoom(") + 1_400);
  for (const f of ["bucket", "available", "paused"]) assert.match(room, new RegExp(`functionName: "${f}"`), f);
  // audit round 2 H-1: a release larger than the public capacity is stuck for ever once its order ended (the reserve
  // needs a live announcement): sales are sized against the public part only
  assert.match(room, /sellCap\(\{ amount, capacity: b\[0\], available, windowS: b\[2\], paused \}\)/);
  assert.doesNotMatch(room, /availableSale|capacityOf/, "the reserve never sizes a sale");
  // the auditor's case: 100 shares an hour, 80% reserve: 20 public + 80 reserve. A 50-share sale used to be accepted
  // (half the WHOLE); now one sale may take at most half the public part (10), and 50 is refused
  const P = 20n * 10n ** 18n;
  assert.ok(B.sellCap({ amount: 50n * 10n ** 18n, capacity: P, available: P, windowS: 3600n, paused: false }).refuse, "the auditor's 50-share sale is refused");
  assert.deepEqual(B.sellCap({ amount: 10n * 10n ** 18n, capacity: P, available: P, windowS: 3600n, paused: false }), { waitS: 0, max: 10n * 10n ** 18n });
  // room: the reserve counts only for an announced sale
  const lv = { available: 5n, availableSale: 100n, paused: false };
  assert.deepEqual(R.releaseRoom(lv, 50n, true), { ok: true });
  assert.deepEqual(R.releaseRoom(lv, 50n, false), { ok: false, note: R.ROOM_WAIT_NOTE });
  assert.deepEqual(R.releaseRoom(lv, 106n, true), { ok: false, note: R.ROOM_WAIT_NOTE });
  assert.deepEqual(R.releaseRoom({ ...lv, paused: true }, 1n, true), { ok: false, note: R.ROOM_PAUSED_NOTE });
  // RhStockRoute.expectRelease exists, keeper-only, with the SellOrder
  assert.match(SOL("RhStockRoute.sol"), /function expectRelease\(SellOrder calldata o\) external/);
  assert.ok(A.routeAbi.some((x) => x.name === "expectRelease" && x.inputs[0].type === "tuple"));
  const rl = src("lib/server/starknet/stockRouteBRelay.ts");
  assert.match(rl, /functionName: "expectRelease", args: \[order\]/);
  assert.ok(rl.indexOf("deps.rhExpect(c.route, a)") < rl.indexOf("deps.rhProcess("), "announced before the delivery");
});

/** A sale's burn on Starknet as the relay reads it, plus its fake deps: the public part is empty, the reserve is not. */
async function saleRelay(o = {}) {
  R.resetRelays();
  const box = "0x3333333333333333333333333333333333333333";
  const m = { version: 3, nonce: 9, origin: B.SN_DOMAIN, sender: `0x${"0abc".padStart(64, "0")}`, destination: 4663, recipient: `0x${STOCK.router.slice(2).toLowerCase().padStart(64, "0")}`,
    body: `0x${box.slice(2).padStart(64, "0")}${(10n ** 18n).toString(16).padStart(64, "0")}` };
  const lo = (x) => `0x${(BigInt(x) & (2n ** 128n - 1n)).toString(16)}`, hi = (x) => `0x${(BigInt(x) >> 128n).toString(16)}`;
  const b = m.body.slice(2), words = [];
  for (let i = 0; i < b.length; i += 32) words.push(`0x${b.slice(i, i + 32).padEnd(32, "0")}`);
  const id = messageId(m);
  const snEvents = [
    { from_address: "0x05520a179658bd81e19d4e41abce2bc397bab5af302dadea70d8918c3cbdcea8", keys: [B.SN_SELECTOR.Dispatch], data: ["0x3", "0x9", `0x${B.SN_DOMAIN.toString(16)}`, lo(m.sender), hi(m.sender), "0x1237", lo(m.recipient), hi(m.recipient), `0x${(b.length / 2).toString(16)}`, `0x${words.length.toString(16)}`, ...words] },
    { from_address: "0x7", keys: [B.SN_SELECTOR.InsertedIntoTree], data: [lo(id), hi(id), "0x10"] },
  ];
  const tree = { type: "messageId", validators: vals.slice(0, 3), threshold: 2 };
  const { w, deps } = fakeDeps({ t: T0, snEvents, tree, room: () => ({ available: 0n, availableSale: 10n ** 20n, paused: false }), ...o });
  [0, 0, 0].forEach((_, i) => w.signers.set(`https://s${i}`, () => sign(acct(vals[i]), m)));
  return { w, deps, box, expect: { router: STOCK.router, box, amount: 10n ** 18n } };
}
const SALE = () => ({ ...VEC_SELL, deadline: BigInt(T0 / 1000 + 1800), lsExpiry: BigInt(T0 / 1000 + 18_000) });

test("sales: the keeper calls expectRelease before it relays a live sale's release, so the release may use the reserve", async () => {
  const order = SALE();
  const a = await saleRelay();
  const v = R.relaySnToRh(CFG, "0xa1", { ...a.expect, announce: order }, a.deps);
  await settle(v, a.w);
  assert.equal(v.delivered, true, v.error);
  assert.deepEqual(a.w.expects, [{ route: CFG.route, order }], "one expectRelease, with the order itself, on the route");
  assert.equal(a.w.processed.length, 1);
  // already announced (a restart, or another pass): not announced twice
  const b = await saleRelay({ expectedUntil: order.deadline });
  const v2 = R.relaySnToRh(CFG, "0xa2", { ...b.expect, announce: order }, b.deps);
  await settle(v2, b.w);
  assert.equal(v2.delivered, true, v2.error);
  assert.equal(b.w.expects, undefined);
});

test("sales: a release with no live order (or a failed announcement) may use only the public part: it waits, and nothing is processed", async () => {
  const a = await saleRelay();
  const v = R.relaySnToRh(CFG, "0xb1", a.expect, a.deps);
  for (let i = 0; i < 400 && !v.held; i++) await new Promise((r) => setImmediate(r));
  assert.equal(v.held, true);
  assert.equal(v.error, R.ROOM_WAIT_NOTE);
  assert.equal(a.w.expects, undefined, "never announced without the order");
  assert.equal(a.w.processed.length, 0);
  // an order past its end is not announced either (expectRelease would revert TooLate)
  const late = { ...SALE(), deadline: BigInt(T0 / 1000 + 5) }; // inside ANNOUNCE_MARGIN_S of its end
  const b = await saleRelay();
  const v2 = R.relaySnToRh(CFG, "0xb2", { ...b.expect, announce: late }, b.deps);
  for (let i = 0; i < 400 && !v2.held; i++) await new Promise((r) => setImmediate(r));
  assert.equal(v2.held, true);
  assert.equal(b.w.expects, undefined);
  assert.equal(b.w.processed.length, 0);
  // the keeper offers the order on a later pass (its quote reached the floor): the relay for that burn (the running
  // one, or its restart) announces and delivers
  const again = R.relaySnToRh(CFG, "0xb1", { ...a.expect, announce: SALE() }, a.deps);
  await settle(again, a.w);
  assert.equal(again.delivered, true, again.error);
  assert.equal(a.w.expects.length, 1);
  assert.equal(a.w.processed.length, 1);
  // the announcement reverted: public room only, so it waits
  const c = await saleRelay({ expectFails: true });
  const v3 = R.relaySnToRh(CFG, "0xb3", { ...c.expect, announce: SALE() }, c.deps);
  for (let i = 0; i < 400 && !v3.held; i++) await new Promise((r) => setImmediate(r));
  assert.equal(v3.held, true);
  assert.ok(c.w.expects.length >= 1);
  assert.equal(c.w.processed.length, 0);
  R.resetRelays();
});

test("sales: the keeper announces only a sale that can still sell at its floor; a late burn is released only inside the account's daily allowance", async () => {
  // under the floor right now: relayed, not announced
  const a = chain();
  const o = sellOrder({ state: "submitted", snTx: "0xburn" });
  const ord = { ...B.sellFromWire(o.sell), minOut: 101_000_000n };
  Object.assign(o, { sell: B.sellToWire(ord), hash: B.sellHash(ord), box: B.sellBoxOf(CFGK, ord) });
  a.w.snRx.set("0xburn", "success");
  a.w.snEv.set("0xburn", burnEvents({ box: o.box, amount: 10n ** 18n }));
  await step(a.io, o);
  assert.deepEqual(a.w.relays.at(-1), ["0xburn", { router: STOCK.router, box: o.box, amount: 10n ** 18n, announce: B.sellFromWire(o.sell), lateOnly: true }], "no live announcement for a sale under its floor (only the stuck-release case, round 2 H-1)");
  // burned after the deadline: the release (and the return) cost the keeper, so the allowance is asked
  const b = chain({ lateOk: false });
  const o2 = sellOrder({ state: "submitted", snTx: "0xburn" });
  b.w.snRx.set("0xburn", "success");
  b.w.snEv.set("0xburn", burnEvents({ box: o2.box, amount: 10n ** 18n }));
  b.w.t = (END + 1) * 1000;
  await step(b.io, o2);
  assert.equal(b.w.relays.length, 0, "over the allowance: the keeper doesn't pay to release a sale that can no longer be sold");
  assert.equal(o2.note, S.LATE_EXIT_NOTE);
  assert.deepEqual(b.w.lateAsks, [U]);
  b.w.lateOk = true;
  await step(b.io, o2);
  assert.deepEqual(b.w.relays.at(-1), ["0xburn", { router: STOCK.router, box: o2.box, amount: 10n ** 18n, announce: B.sellFromWire(o2.sell), lateOnly: true }], "inside it: released, never announced as a live sale");
  assert.equal(o2.lateFree, true);
  await step(b.io, o2);
  assert.equal(b.w.lateAsks.length, 2, "counted once per order");
  // the allowance itself
  assert.equal(S.LATE_FREE_PER_DAY, 3);
  let row = [];
  for (let i = 0; i < 3; i++) { const r = S.takeLateExit(row, 1_000 + i); assert.equal(r.ok, true); row = r.next; }
  assert.deepEqual(S.takeLateExit(row, 2_000), { next: row, ok: false });
  assert.equal(S.takeLateExit(row, 1_000 + S.LATE_WINDOW_MS).ok, true, "a day later the oldest has left the window");
  // a returnSell past the deadline is inside the same allowance
  const c = chain({ lateOk: false });
  const o3 = sellOrder({ state: "released" });
  c.w.setBal(NVDA, o3.box, 10n ** 18n);
  c.w.t = (END + 1) * 1000;
  await step(c.io, o3);
  assert.equal(c.w.sends.length, 0);
  assert.equal(o3.state, "returning");
  assert.equal(o3.note, S.LATE_EXIT_NOTE);
});

test("exits: keeper-only for EXIT_GRACE, then anyone; the notes and the page say so; a rescue's delay depends on where it pays", () => {
  const route = SOL("RhStockRoute.sol");
  for (const f of ["uint64 public immutable RESCUE_DELAY;", "uint64 public immutable RESCUE_DELAY_EVM;", "uint64 public immutable EXIT_GRACE;", "error GraceKeeperOnly(uint256 openAt);", "error NoticePending();",
    "function noteHome(bytes32 snUser, address token) external", "function keepers() external view returns (address[] memory)", "uint256 public routeCount;",
    "event HomeNoticed(address indexed box, bytes32 indexed snUser, address indexed token, uint256 amount, uint64 openAt);"]) assert.ok(route.includes(f), f);
  assert.match(route, /action == ACTION_PAY_TO_EVM \? RESCUE_DELAY_EVM : RESCUE_DELAY/);
  for (const n of ["expectRelease", "noteHome", "keepers", "routeCount", "homeNotice", "feeBps", "EXIT_GRACE", "RESCUE_DELAY", "RESCUE_DELAY_EVM", "owner", "pendingOwner", "guardian"]) assert.ok(A.routeAbi.some((x) => x.type === "function" && x.name === n), n);
  for (const n of ["FeeSet", "HomeNoticed"]) assert.ok(A.routeAbi.some((x) => x.type === "event" && x.name === n), n);
  assert.match(route, /mapping\(address box => mapping\(address token => HomeNotice\)\) public homeNotice;/);
  assert.deepEqual(A.routeAbi.find((x) => x.name === "homeNotice").outputs.map((o) => `${o.type} ${o.name}`), ["uint64 since", "uint192 amount"]);
  assert.match(route, /struct HomeNotice \{\s*uint64 since;[^}]*uint192 amount;/);
  // the rescue delay by action
  const t = { rescueDelay: 7_200n, rescueDelayEvm: 43_200n };
  assert.equal(S.rescueDelayFor("pay", t), 43_200n);
  assert.equal(S.rescueDelayFor("layerswap", t), 7_200n);
  const sv = src("lib/server/starknet/stockRouteB.ts");
  assert.match(sv, /const delayS = rescueDelayFor\(action, times\);/);
  for (const f of ["EXIT_GRACE", "RESCUE_DELAY", "RESCUE_DELAY_EVM"]) assert.match(sv, new RegExp(`functionName: "${f}" \\}`), f);
  assert.match(sv, /functionName: "rescueOf", args: \[box\] \}\),\n  \]\)\.catch/, "the rescue answer reads the request on the box");
  assert.match(sv, /pendingNotBefore: onBox\[7\]\.toString\(\)/, "rescueOf(box).notBefore, never now + 2 h");
  assert.equal(B.EXIT_GRACE_S, 86_400);
  // the notes
  assert.equal(S.dustNote(250_000n, 250_000n), S.DUST_NOTE_UNDER_FEE);
  assert.equal(S.dustNote(250_001n, 250_000n), S.DUST_NOTE_REFUNDABLE);
  assert.match(S.DUST_NOTE_REFUNDABLE, /From 24 hours after the deadline anyone can call refundBuy/);
  assert.match(S.DUST_NOTE_UNDER_FEE, /The contract refuses a refund that small: only your own rescue can move it\./);
  assert.doesNotMatch(sv, /Anyone can still call refundBuy/);
  // the page
  const tl = src("components/starknet/stocks/timeline.ts"), st = src("components/starknet/stocks/StatusTimeline.tsx"), rs = src("components/starknet/stocks/rescue.ts");
  for (const f of [tl, st, rs]) assert.doesNotMatch(f, /2-hour safety delay"?[.;]|after a 2-hour safety delay \{|Anyone can start this refund\. |anyone can send it on, and/);
  assert.match(tl, /12 hours when it pays an EVM address, 2 hours through Layerswap/);
  assert.match(tl, /If it doesn't within 24 hours of the deadline, anyone can start it\./);
  assert.match(tl, /If it hasn't after 24 hours on public notice, anyone can\./);
  assert.match(st, /after \{delayWords\(how, ans && ans\.action === how \? ans\.delayS : null\)\} \{HOW_WORDS\[how\]\}/);
  assert.match(st, /ans\.pending && ans\.pendingNotBefore !== null/);
});

test("exits: every revert of the route and its boxes has plain words; the new errors are in the ABI", () => {
  const sol = SOL("RhStockRoute.sol") + SOL("RhBuyBox.sol") + SOL("RhSellBox.sol") + SOL("RhHomeBox.sol") + SOL("RhBoxBase.sol") + SOL("lib/KyberCheck.sol");
  const names = A.routeErrorsAbi.filter((x) => x.type === "error").map((x) => x.name);
  for (const n of ["GraceKeeperOnly", "NoticePending", "Nothing"]) assert.ok(names.includes(n), n);
  for (const e of A.routeErrorsAbi.filter((x) => x.type === "error")) {
    const sig = `error ${e.name}(${e.inputs.map((i) => `${i.type}${i.name ? ` ${i.name}` : ""}`).join(", ")});`;
    assert.ok(sol.includes(sig), `${sig} is declared in Solidity`);
    const words = B.routeErrorWords(e.name, e.inputs.map(() => 1n));
    assert.notEqual(words, B.routeErrorWords("NotAnError"), `${e.name} has its own words`);
    assert.doesNotMatch(words, /undefined|NaN|UniPad|Launchy/);
  }
  assert.equal(B.routeErrorWords("NotAnError"), "The contract refused the transaction.");
  assert.match(B.routeErrorWords("GraceKeeperOnly", [1_800_088_200n]), /^Only STARKPad's keeper can do this until 2027-01-16 08:30 UTC .*after that anyone can\.$/);
  assert.match(B.routeErrorWords("GraceKeeperOnly", ["x"]), /until - /);
  assert.match(B.routeErrorWords("Nothing"), /no more than the keeper fee/);
  assert.match(B.routeErrorWords("NoticePending"), /already has a public notice/);
  // a revert the keeper meets is decoded from its data, wherever viem put it
  const enc = (name, args) => V.encodeErrorResult({ abi: A.routeErrorsAbi, errorName: name, args });
  assert.equal(S.routeRevertWords({ cause: { data: enc("Nothing", []) } }), B.routeErrorWords("Nothing"));
  assert.equal(S.routeRevertWords({ cause: { cause: { raw: enc("GraceKeeperOnly", [1_800_088_200n]) } } }), B.routeErrorWords("GraceKeeperOnly", [1_800_088_200n]));
  assert.equal(S.routeRevertWords({ data: { data: enc("NoticePending", []) } }), B.routeErrorWords("NoticePending"));
  assert.equal(S.routeRevertWords(new Error("timeout")), null);
  assert.equal(S.routeRevertWords({ data: "0xdeadbeef" }), null, "an unknown selector is not guessed");
});

test("dust and sweeps: no refund or USDG sweep the contract would refuse (Nothing); a USDG sweep costs one keeper fee, so the keeper sweeps only what is worth it", async () => {
  const buy = SOL("RhBuyBox.sol"), sell = SOL("RhSellBox.sol");
  assert.match(buy, /if \(bal <= kf\) revert Nothing\(\);/);
  assert.match(sell, /if \(bal <= kf\) revert Nothing\(\);|revert Nothing\(\)/);
  assert.equal(S.exitRuns(250_000n, 250_000n), false);
  assert.equal(S.exitRuns(250_001n, 250_000n), true);
  assert.equal(S.sweepWorthIt(749_999n, 250_000n), false);
  assert.equal(S.sweepWorthIt(750_000n, 250_000n), true);
  assert.equal(S.sweepWorthIt(500_000n, 600_000n), false, "never a sweep at or under its own keeper fee, whatever the minimum");
  // a signed buy whose box holds exactly the keeper fee after the deadline: no refundBuy (it would revert Nothing)
  const a = chain({ ls: { status: "completed" } });
  const o = buyOrder({ state: "funded" });
  a.w.setBal(B.USDG, o.box, 250_000n);
  a.w.t = (END + 1) * 1000;
  await step(a.io, o);
  assert.equal(a.w.sends.length, 0);
  // a filled buy with 0.60 USDG left: a sweep would pay 0.25 of it to the keeper and bridge 0.35: not worth it
  const b = chain();
  const o2 = buyOrder({ state: "delivered" });
  b.w.state.set(o2.box.toLowerCase(), 1);
  b.w.setBal(B.USDG, o2.box, 600_000n);
  await step(b.io, o2);
  assert.equal(b.w.sends.filter((s) => s.fn === "sweepBuy").length, 0);
  const sv = src("lib/server/starknet/stockRouteB.ts");
  assert.equal((sv.match(/sweepWorthIt\(await io\.balance\(USDG, box\), [BS]\.keeperFee\)/g) ?? []).length, 2, "both USDG sweeps");
  assert.match(sv, /if \(!exitRuns\(bal, B\.keeperFee\)\) \{ o\.note = dustNote\(bal, B\.keeperFee\); return; \}\n    const r = await fire/, "the refund is gated just before it is sent");
  assert.match(sv, /const amountIn = buyAmountIn\(bal, \{ \.\.\.B, feeBps: chargedFeeBps\(B\.feeBps, cur\) \}\);/, "the whole box balance is swapped");
});

test("home boxes: the keeper flushes at any time; when a flush is held back it puts the balance on public notice once (noteHome)", async () => {
  const route = SOL("RhStockRoute.sol");
  assert.match(route, /function flushHome\(bytes32 snUser, address token\) external payable/);
  assert.equal(S.DISPATCHES.has("noteHome"), false, "a notice dispatches nothing, so the lane hold doesn't stop it");
  assert.equal(S.DISPATCHES.has("flushHome"), true);
  const stale = { lane: "rhsn", ok: false, signed: 2, of: 4, need: 3, required: 10, count: 11, at: T0 };
  const mk = () => { const o = sellOrder({ state: "home_refunded" }); return o; };
  const a = chain({ lane: { rhsn: stale } });
  const o = mk();
  a.w.setBal(B.USDG, o.homeBox, 98_000_000n);
  a.w.state.set(o.box.toLowerCase(), 1);
  a.w.ls = { status: "refunded" };
  await step(a.io, o);
  const fns = a.w.sends.map((s) => s.fn);
  assert.ok(!fns.includes("flushHome"), `the flush is held: ${fns}`);
  assert.deepEqual(fns, ["noteHome"], `one notice, so the 24-hour clock for anyone else is running (state ${o.state}, note ${o.note})`);
  assert.deepEqual(a.w.sends[0].args, [U, B.USDG]);
  assert.equal(a.w.sends[0].value, 0n);
  assert.match(o.note, /validator|deliver|Starknet/i, "the page keeps the hold's own note");
  a.w.t += 2_000;
  await step(a.io, o);
  assert.equal(a.w.sends.filter((s) => s.fn === "noteHome").length, 1, "never a second notice (it would revert NoticePending)");
  // already on notice (by anyone): nothing is sent
  const b = chain({ lane: { rhsn: stale } });
  const o2 = mk();
  b.w.setBal(B.USDG, o2.homeBox, 98_000_000n);
  b.w.state.set(o2.box.toLowerCase(), 1);
  b.w.ls = { status: "refunded" };
  b.w.notices = new Map([[`${o2.homeBox}:${B.USDG}`.toLowerCase(), { since: 1_799_999_000n, amount: 98_000_000n }]]);
  await step(b.io, o2);
  assert.equal(b.w.sends.length, 0);
  const sv = src("lib/server/starknet/stockRouteB.ts");
  assert.equal((sv.match(/await flushHome\(io, c, o, "(flush|rescueFlush)"\)/g) ?? []).length, 2, "both flushes go through the notice fallback");
});

test("venues: KyberSwap only; a config naming any other venue is refused, and no other venue id is ever sent", () => {
  const full = { ...BOXES, ism: CFG.ism, lsDepository: CFG.lsDepository, usdg: CFG.usdg, zeroFeeHook: "0x0def", keeperFee: { buy: "250000", sell: "100000" }, feeBps: 50, stocks: { NVDA: STOCK } };
  assert.deepEqual(B.parseRouteBConfig({ ...full, venues: { kyber: 1 } }).config.venues, { kyber: 1 });
  assert.deepEqual(B.parseRouteBConfig({ ...full, venues: { kyber: 1, generic: null } }).config.venues, { kyber: 1 }, "an old file's null entry is dropped");
  assert.deepEqual(B.parseRouteBConfig({ ...full, venues: { kyber: 1, generic: 2 } }).missing, ["venues.generic (KyberSwap is the only venue)"]);
  assert.deepEqual(B.parseRouteBConfig({ ...full, venues: { kyber: 1, lifi: 3 } }).missing, ["venues.lifi (KyberSwap is the only venue)"]);
  for (const f of ["lib/server/starknet/stockRouteB.ts", "lib/server/starknet/stockRouteBRelay.ts", "lib/server/starknet/stockRouteBWorker.ts", "lib/client/stocksVerify.ts", "lib/client/stocksApi.ts", "components/starknet/stocks/quoteLines.ts", "components/starknet/stocks/TradeBox.tsx"]) {
    assert.doesNotMatch(src(f), /li\.?fi|VENUE_GENERIC|venues\.generic|jumper/i, f);
  }
  const sv = src("lib/server/starknet/stockRouteB.ts");
  assert.match(sv, /"openAndBuy", \[B, c\.venues\.kyber,/, "openAndBuy");
  // audit round 3 R3-2: the sale's venue comes from sellPlan (shared with the relay's sellOrRevert), always Kyber
  assert.match(sv, /"openAndSell", \[S, plan\.venueId, plan\.data\]/, "openAndSell");
  assert.match(sv, /return \{ ok: true, venueId: c\.venues\.kyber, data,/, "sellPlan: Kyber only");
  assert.equal((sv.match(/c\.venues\.\w+/g) ?? []).every((m) => m === "c.venues.kyber"), true);
});

test("go-live helper: web-config writes the route's own feeBps() and KyberSwap as the only venue (selftest, no network)", async () => {
  const { execFileSync } = await import("node:child_process");
  const out = execFileSync(process.execPath, [new URL("../../contracts/script/stockroute/routeb-go.mjs", import.meta.url).pathname, "web-config", "--selftest"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const cfg = JSON.parse(out);
  assert.equal(cfg.feeBps, 50);
  assert.deepEqual(cfg.venues, { kyber: 1 });
  assert.ok(cfg.stocks.SPY && !cfg.stocks.TSLA);
  const go = src("../contracts/script/stockroute/routeb-go.mjs");
  assert.match(go, /"function feeBps\(\) view returns \(uint16\)"/);
  assert.match(go, /feeBps: \(\) => read\("feeBps"\)/);
  assert.match(src("lib/stockDeploy/rhRoute.mjs"), /outside 0\.\.100/, "buildConfig, shared by routeb-go.mjs and the web deploy console");
});

// ───────────────────────────── audit round 2 (2026-12-11) web fixes ─────────────────────────────

/** A buy like buyOrder() but its own salt, deadline and account (so its box and hash are its own). */
function buyN(i, { deadline = T0 / 1000 + 1800, snUser = U, ...extra } = {}) {
  const ord = { snUser, stock: NVDA, minIn: 49_000_000n, minRate: 10n ** 28n, keeperFee: 250_000n, feeBps: 0, deadline: BigInt(deadline), salt: `0x${(0x5000 + i).toString(16).padStart(64, "0")}`, lane: 0 };
  return { hash: B.buyHash(ord), side: "buy", ticker: "NVDA", snUser, created: T0 + i, buy: B.buyToWire(ord), box: B.buyBoxOf(CFGK, ord), homeBox: B.homeBoxOf(CFGK, snUser),
    ls: { id: `lsj${i}`, amount6: "50000000" }, quote: { expect: "1", min: "1", seconds: 25, costs: {} }, state: "confirmed", history: [{ state: "confirmed", at: T0 }], receipts: {}, txs: {}, fromBlock: "4000", ...extra };
}
const acctN = (i) => `0x${(0x7700 + i).toString(16).padStart(64, "0")}`;

test("audit round 2 H-2 (starve.mjs): twelve dust-funded buys made after a paid one can't starve it: queued, scheduled oldest-first, dust last, then abandoned", async () => {
  const store = memStore();
  const { w, io: fast } = chain({ ls: { status: "user_transfer_pending" } });
  // every chain read takes real time, as in the auditor's sim (40 ms there; 3 ms here)
  const io = { ...fast, balance: async (t, a) => { await new Promise((r) => setTimeout(r, 3)); return fast.balance(t, a); } };
  // the victim: a paid buy, past its deadline (needs the keeper's refundBuy)
  const victim = buyN(1, { state: "funded", snTx: "0xpaid" });
  w.setBal(B.USDG, victim.box, 49_900_000n);
  put(store, victim);
  // the attacker: 12 buys made AFTER it, on 12 throwaway accounts, each "funded" with 1 micro-USDG
  const junk = [];
  for (let i = 0; i < 12; i++) { const j = buyN(100 + i, { deadline: T0 / 1000 + 3600, snUser: acctN(i), state: "funded" }); w.setBal(B.USDG, j.box, 1n); put(store, j); junk.push(j); }
  w.t = (T0 / 1000 + 1801) * 1000;
  const all = () => [...store.shared.orders.values()].map((o) => structuredClone(o));
  // round 1: everything is due; the oldest end (the victim) is first, and no pass is dropped over TICKS_MAX
  const s1 = S.routeBSchedule(all(), w.t);
  assert.equal(s1[0], victim.hash, "oldest end first");
  assert.equal(s1.length, 13);
  await Promise.all(s1.map((h) => S.runRouteBTick(CFGK, h, io, store)));
  assert.deepEqual(w.sends.map((x) => x.fn), ["refundBuy"], "the victim's refund went out on the first round");
  assert.equal(got(store, victim).state, "refunding");
  for (const j of junk) assert.equal(got(store, j).boxBal, "1", "every junk order was stepped too: queued, not dropped");
  assert.deepEqual(S.routeBQueueDepth(), { running: 0, waiting: 0 });
  // the junk is now known dust: stepped at most once a minute and after every real order
  for (const j of junk) assert.equal(S.scheduleClass(got(store, j)), 2);
  w.t += 2_000;
  assert.deepEqual(S.routeBSchedule(all(), w.t).filter((h) => h !== victim.hash), [], "dust is not due again for LOW_TICK_MS");
  w.t += S.LOW_TICK_MS;
  const s3 = S.routeBSchedule(all(), w.t);
  assert.equal(s3[0], victim.hash, "a real order still comes first");
  // past each junk order's deadline plus the grace it ends (whatever its state), so it can't stay pending for ever
  w.t = (T0 / 1000 + 3600 + Number(S.UNSIGNED_GRACE_S) + 1) * 1000;
  await Promise.all(junk.map((j) => S.runRouteBTick(CFGK, j.hash, io, store)));
  for (const j of junk) assert.equal(got(store, j).state, "abandoned");
  assert.equal(w.sends.length, 1, "the keeper paid for nothing of the junk");
});

test("audit round 2 H-2: the scheduler is per-account round-robin within a class; unsigned orders wait behind real ones; a Layerswap wait is read every LS_TICK_MS", () => {
  const now = T0 + 60_000;
  const a1 = buyN(1, { snUser: acctN(1), state: "funded", snTx: "0x1", deadline: T0 / 1000 + 100 });
  const a2 = buyN(2, { snUser: acctN(1), state: "funded", snTx: "0x2", deadline: T0 / 1000 + 200 });
  const a3 = buyN(3, { snUser: acctN(1), state: "funded", snTx: "0x3", deadline: T0 / 1000 + 300 });
  const b1 = buyN(4, { snUser: acctN(2), state: "funded", snTx: "0x4", deadline: T0 / 1000 + 900 });
  const un = buyN(5, { snUser: acctN(3), deadline: T0 / 1000 + 10 }); // unsigned (confirmed), oldest end of all
  assert.deepEqual(S.routeBSchedule([un, a3, a2, a1, b1], now), [a1.hash, b1.hash, a2.hash, a3.hash, un.hash]);
  const lsWait = buyN(6, { state: "ls_pending", snTx: "0x6", tickedAt: now - 1_000 });
  assert.deepEqual(S.routeBSchedule([lsWait], now), []);
  assert.deepEqual(S.routeBSchedule([lsWait], now + S.LS_TICK_MS), [lsWait.hash]);
  assert.deepEqual(S.routeBSchedule([buyN(7, { state: "delivered" })], now), [], "finished orders are not stepped");
});

test("audit round 2 H-2: passes over TICKS_MAX wait their turn (first come, first served) instead of being dropped", async () => {
  const store = memStore();
  const { w, io: fast } = chain({ ls: { status: "user_transfer_pending" } });
  let peak = 0, live = 0;
  const io = { ...fast, balance: async (t, a) => { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 5)); live--; return fast.balance(t, a); } };
  const os = Array.from({ length: 20 }, (_, i) => buyN(200 + i, { state: "funded", snTx: `0x${i + 1}` }));
  for (const o of os) put(store, o);
  w.t = T0 + 10_000;
  await Promise.all([...os.map((o) => S.runRouteBTick(CFGK, o.hash, io, store)), ...os.map((o) => S.runRouteBTick(CFGK, o.hash, io, store))]);
  for (const o of os) assert.equal(got(store, o).tickedAt, w.t, "every order was stepped");
  assert.ok(peak <= S.TICKS_MAX, `at most ${S.TICKS_MAX} at a time (${peak})`);
  assert.deepEqual(S.routeBQueueDepth(), { running: 0, waiting: 0 });
  assert.match(src("lib/server/starknet/stockRouteB.ts"), /for \(const h of routeBSchedule\(all, Date\.now\(\)\)\) void stockRouteBTick\(h, io\)/, "the keeper loop steps in schedule order");
});

test("audit round 2 M-5: an abandoned buy is watched for 48 h; USDG that lands later is refunded", async () => {
  const { w, io } = chain({ ls: { status: "expired" } });
  const o = buyN(300, { state: "abandoned", history: [{ state: "confirmed", at: T0 }, { state: "abandoned", at: T0 + 2_000_000 }] });
  w.t = T0 + 2_000_000 + 3_600_000;
  assert.equal(S.watchedAfterEnd(o, w.t), true);
  await step(io, o);
  assert.equal(o.state, "abandoned", "nothing there: still abandoned");
  w.setBal(B.USDG, o.box, 49_000_000n);
  await step(io, o);
  assert.equal(w.sends[0]?.fn, "refundBuy");
  assert.equal(o.state, "refunding");
});

test("audit round 2 M-5: only orders proven to be the account's own count against its cap; a proven account is never refused by the shared unsigned ceiling", () => {
  const victim = acctN(9);
  // a stranger confirms 5 buys and 5 sales in the victim's name and donates 1 unit to each box ("engaged")
  const junk = Array.from({ length: 10 }, (_, i) => buyN(400 + i, { snUser: victim, state: "funded", engaged: true }));
  assert.equal(S.accountOpenCount(junk), 0, "none is the victim's own: the victim's account stays open");
  assert.equal(S.accountOpenCount([...junk, buyN(500, { snUser: victim, state: "funded", snTx: "0xreal" })]), 1);
  // owner 2026-12-14 "parallel rather than queue": 20 orders on their way per account (was 5), 10 unsigned per caller
  assert.equal(S.ACCOUNT_OPEN_MAX, 20);
  assert.equal(S.UNSIGNED_PER_CALLER, 10);
  assert.equal(S.ownerProven({ burnTx: "0xb" }), true);
  assert.equal(S.ownerProven({}), false);
  // the 300 unsigned orders of a flood: a new caller is refused, a proven account is not
  const full = Array.from({ length: S.UNSIGNED_MAX }, (_, i) => ({ id: `j${i}`, by: `b${i % 100}`, until: T0 + 1e9 }));
  assert.equal(S.reserveUnsigned(full, { id: "x", by: "new", until: T0 + 1e9 }, T0).problem, "full");
  assert.equal(S.reserveUnsigned(full, { id: "x", by: "new", until: T0 + 1e9 }, T0, { proven: true }).problem, undefined);
  // engaged-by-donation no longer frees the caller's unsigned slot: only proof, or the end
  const sv = src("lib/server/starknet/stockRouteB.ts");
  assert.match(sv, /const free = !o\.engaged && \(fin \|\| ownerProven\(o\)\);/);
  assert.match(sv, /const open = accountOpenCount\(await Promise\.all\(ids\.map\(loadRouteBOrder\)\)\);/, "L-9: the whole list, not the newest 30");
});

test("audit round 2 H-1 / ROUND2_WEB_FOLLOWUPS item 1: announcements don't expire; a stuck release over the public capacity is announced late; one that fits is not (M-6)", () => {
  const until = 1_000n, amount = 50n;
  const P = (o) => R.announcePlan({ mark: 0n, nowS: 500n, until, amount, publicCapacity: 20n, ...o });
  assert.deepEqual(P({ mark: 1n, nowS: 99_999n }), { announced: true, canAnnounce: false }, "any mark counts, whenever the release lands");
  assert.deepEqual(P({}), { announced: false, canAnnounce: true }, "live with time left");
  assert.equal(P({ nowS: until - R.ANNOUNCE_LIVE_LEFT_S + 1n }).canAnnounce, false, "M-6: not with under 120 s left");
  assert.equal(R.ANNOUNCE_LIVE_LEFT_S, 120n);
  assert.equal(P({ nowS: 2_000n }).canAnnounce, true, "past the end, over the public capacity: announced (stuck release)");
  assert.equal(P({ nowS: 2_000n, amount: 20n }).canAnnounce, false, "past the end and it fits the public part: never (M-6)");
  assert.equal(P({ lateOnly: true }).canAnnounce, false, "not offered as a live sale: only the stuck case");
  assert.equal(P({ lateOnly: true, nowS: 2_000n }).canAnnounce, true);
  assert.equal(P({ until: null }).canAnnounce, false, "no order, no announcement");
  assert.equal(P({ nowS: 2_000n, publicCapacity: undefined }).canAnnounce, false, "public capacity unread: not judged stuck");
});

test("audit round 2 H-1: a release larger than the public capacity, past its end, is announced late and delivered (the auditor's variant a)", async () => {
  const order = { ...SALE(), deadline: BigInt(T0 / 1000 - 60) }; // ended a minute ago, never announced
  // the release is 1 share; the public part holds 0.4 a window (full), the reserve 1.6: it can never pass on public room
  const a = await saleRelay({ room: () => ({ available: 4n * 10n ** 17n, availableSale: 16n * 10n ** 17n, paused: false, capacity: 4n * 10n ** 17n }) });
  const v = R.relaySnToRh(CFG, "0xc1", { ...a.expect, announce: order, lateOnly: true }, a.deps);
  await settle(v, a.w);
  assert.equal(v.delivered, true, v.error);
  assert.equal(a.w.expects.length, 1, "announced after its deadline (the contract no longer reverts TooLate)");
  // the same late release when it fits the public part: delivered on public room, never announced
  const b = await saleRelay({ room: () => ({ available: 10n ** 19n, availableSale: 80n * 10n ** 18n, paused: false, capacity: 10n ** 19n }) });
  const v2 = R.relaySnToRh(CFG, "0xc2", { ...b.expect, announce: order, lateOnly: true }, b.deps);
  await settle(v2, b.w);
  assert.equal(v2.delivered, true, v2.error);
  assert.equal(b.w.expects, undefined);
  R.resetRelays();
});

test("audit round 2 M-6: live announcements are metered per account; over the meter the sale goes lateOnly", async () => {
  const a = chain();
  a.io.announceMeter = async () => false;
  const o = sellOrder({ state: "submitted", snTx: "0xburn" });
  a.w.snRx.set("0xburn", "success");
  a.w.snEv.set("0xburn", burnEvents({ box: o.box, amount: 10n ** 18n }));
  await step(a.io, o);
  assert.equal(a.w.relays.at(-1)[1].lateOnly, true);
  const b = chain();
  let asks = 0;
  b.io.announceMeter = async () => { asks++; return true; };
  const o2 = sellOrder({ state: "submitted", snTx: "0xburn" });
  b.w.snRx.set("0xburn", "success");
  b.w.snEv.set("0xburn", burnEvents({ box: o2.box, amount: 10n ** 18n }));
  await step(b.io, o2);
  assert.equal(b.w.relays.at(-1)[1].lateOnly, undefined, "inside the meter: offered as a live sale");
  await step(b.io, o2);
  assert.equal(asks, 1, "counted once per order");
  assert.equal(S.ANNOUNCE_PER_DAY, 6);
  let row = [];
  for (let i = 0; i < 6; i++) { const r = S.takeLateExit(row, 1_000 + i, 6); assert.equal(r.ok, true); row = r.next; }
  assert.equal(S.takeLateExit(row, 2_000, 6).ok, false);
});

test("audit round 2 M-7: unset role = web: nothing sends; the keeper role sends only with every kill switch off; L-14 gas caps", async () => {
  const G = await import("../lib/server/starknet/stockRouteBGuard.ts");
  const keep = { role: process.env.STOCK_ROUTE_B_ROLE, kill: process.env.STOCK_ROUTE_B_KEEPER_KILL, file: process.env.STOCK_ROUTE_B_KILL_FILE };
  try {
    delete process.env.STOCK_ROUTE_B_ROLE;
    assert.equal(G.routeBRole(), "web");
    assert.match(await G.sendRefused(), /not the keeper/);
    await assert.rejects(R.rhKeeperWrite({ address: CFG.route, abi: A.routeAbi, functionName: "refundBuy", args: [] }), /Nothing is sent: this process is not the keeper/);
    process.env.STOCK_ROUTE_B_ROLE = "keeper";
    process.env.STOCK_ROUTE_B_KEEPER_KILL = "1";
    assert.match(await G.sendRefused(), /kill switch is on \(STOCK_ROUTE_B_KEEPER_KILL is set\)/);
    delete process.env.STOCK_ROUTE_B_KEEPER_KILL;
    process.env.STOCK_ROUTE_B_KILL_FILE = new URL(import.meta.url).pathname; // a file that exists
    assert.match(await G.sendRefused(), /the kill file exists/);
    await assert.rejects(R.rhKeeperWrite({ address: CFG.route, abi: A.routeAbi, functionName: "refundBuy", args: [] }), /Nothing is sent: the keeper's kill switch is on/);
  } finally {
    for (const [k, v] of [["STOCK_ROUTE_B_ROLE", keep.role], ["STOCK_ROUTE_B_KEEPER_KILL", keep.kill], ["STOCK_ROUTE_B_KILL_FILE", keep.file]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
  const rl = src("lib/server/starknet/stockRouteBRelay.ts");
  assert.ok(rl.indexOf("const no = await sendRefused();") < rl.indexOf("const k = keeperKey();"), "checked before the key is even read");
  assert.match(rl, /snProcess: \(meta, m\) => \{\n\s+const go = async \(\) => \{\n\s+\/\/ audit round 2 M-7[^\n]*\n\s+const no = await sendRefused\(\);/, "the Starknet relayer too");
  assert.equal(R.RH_GAS_MAX, 15_000_000n);
  assert.match(rl, /if \(est > RH_GAS_MAX\) throw/);
  assert.match(rl, /if \(maxFee !== null && maxFee > rhMaxFeeWei\(\)\) throw/);
});

test("ROUND2_WEB_FOLLOWUPS item 2: the keeper announces a dead 1-unit order when no announcement for 6 days, so the reserve stays keeper-gated", () => {
  assert.equal(S.HEARTBEAT_AFTER_S, 6 * 86_400);
  assert.equal(S.heartbeatDue(1_000n, 1_000 + 6 * 86_400), false);
  assert.equal(S.heartbeatDue(1_000n, 1_001 + 6 * 86_400), true);
  assert.equal(S.heartbeatDue(null, 9e9), false, "unread: nothing sent");
  const o = S.heartbeatOrder(CFGK, 1_800_000_000);
  assert.deepEqual([o.amount, o.deadline, o.token, BigInt(o.snUser)], [1n, 1_800_000_000n, NVDA, 0n], "one unit, already ended, no account");
  assert.match(src("lib/server/starknet/stockRouteB.ts"), /functionName: "expectRelease", args: \[heartbeatOrder\(c, nowS\)\]/);
});

test("audit round 2 M-8: the order is saved right after the send, before the receipt wait; a replaced or dead-nonce hash is kept and settled; a lost sweep is found by its Swept event", async () => {
  // a crash during the receipt wait: the store already holds the hash
  const store = memStore();
  const { w, io: base } = chain();
  const o = buyN(600, { state: "bought", txs: { buy: "0xb" } });
  w.state.set(o.box.toLowerCase(), 1);
  w.logs.push({ box: o.box, name: "Bought", tx: "0xb", block: 4_100n });
  w.setBal(B.USDG, o.box, 5_000_000n); // a sweep is worth it
  put(store, o);
  let savedAtWait = null;
  const io = { ...base, receipt: async (h, ms) => { if (ms > 0) { savedAtWait = structuredClone(got(store, o)); throw new Error("process stopped"); } return base.receipt(h, ms); } };
  await S.runRouteBTick(CFGK, o.hash, io, store);
  assert.equal(w.sends[0]?.fn, "sweepBuy");
  assert.equal(savedAtWait?.pending?.sweep?.hash, w.sends[0].hash, "the hash was in the store before the wait");
  // the dead-nonce branch keeps the hash; it turns out to be the mined one
  const { w: w2, io: io2 } = chain();
  const o2 = buyN(601, { state: "expired", pending: { refund: { hash: "0xold", nonce: 7, at: T0 - 600_000, fn: "refundBuy" } } });
  w2.setBal(B.USDG, o2.box, 49_000_000n);
  w2.t = (T0 / 1000 + 1801) * 1000;
  w2.sendThrows = "nonce too low";
  await step(io2, o2);
  assert.equal(o2.dropped?.[0]?.hash, "0xold");
  w2.receipts.set("0xold", "success");
  await step(io2, o2);
  assert.equal(o2.txs.refund, "0xold", "the dropped hash was the mined one");
  // every hash lost: the box's Swept event names the transaction
  const { w: w3, io: io3 } = chain();
  const o3 = buyN(602, { state: "bought", txs: { buy: "0xb" }, dropped: [{ key: "sweep", hash: "0xgone", fn: "sweepBuy", at: T0 }] });
  w3.state.set(o3.box.toLowerCase(), 1);
  w3.logs.push({ box: o3.box, name: "Bought", tx: "0xb", block: 4_100n }, { box: o3.box, name: "Swept", tx: "0xswept", block: 4_200n });
  await step(io3, o3);
  assert.equal(o3.txs.sweep, "0xswept");
  assert.ok(w3.relays.includes("0xswept"), "and it is relayed to Starknet");
  assert.match(src("lib/server/starknet/stockRouteB.ts"), /await drainRouteBPasses\(\); \/\/ audit round 2 M-8/);
});

test("audit round 2 M-9: after a fee raise, orders made before it (or inside the quote cache) fill at their own signed fee; only one made after is refused", async () => {
  const RAISE = T0 + 60_000;
  assert.equal(S.feeRefused(50, 100, RAISE - 1, RAISE), false, "made before the raise");
  assert.equal(S.feeRefused(50, 100, RAISE + S.FEE_CACHE_MS, RAISE), false, "inside the 5 s quote cache");
  assert.equal(S.feeRefused(50, 100, RAISE + S.FEE_CACHE_MS + 1, RAISE), true, "made after: refused");
  assert.equal(S.feeRefused(50, 100, RAISE, null), true, "raise time unknown: the old rule");
  assert.equal(S.feeRefused(100, 50, RAISE + 1e9, RAISE), false, "a cut never refuses");
  // the auditor's case: setFeeBps(50 -> 100) while a buy signed at 50 is funded: it is bought at 50 (the box charges min)
  const a = chain({ ls: { status: "completed" }, fee: 100 });
  a.io.feeSince = async (bps) => (bps === 100 ? RAISE : null);
  const o = buyOrder({ state: "funded", created: RAISE - 30_000 });
  const ord = { ...B.buyFromWire(o.buy), feeBps: 50 };
  Object.assign(o, { buy: B.buyToWire(ord), hash: B.buyHash(ord), box: B.buyBoxOf(CFGK, ord) });
  a.w.setBal(B.USDG, o.box, 49_900_000n);
  a.w.t = RAISE + 60_000;
  await step(a.io, o);
  assert.equal(a.w.sends[0]?.fn, "openAndBuy", o.note);
  assert.equal(a.w.sends[0].args[2], B.buyAmountIn(49_900_000n, ord), "sized at its own 50 bps");
});

test("audit round 2 M-11: a sale's confirm answers 503 when the Starknet block number can't be read (no unsearchable sale is made)", () => {
  const sv = src("lib/server/starknet/stockRouteB.ts");
  const i = sv.indexOf("if (b.side !== \"buy\" && snFromBlock === undefined) throw bad(\"Couldn't read Starknet right now: try again shortly.\", 503);");
  assert.ok(i > 0);
  assert.ok(i < sv.indexOf("if (b.side === \"buy\") {", i), "before either side builds an order");
  assert.ok(i > sv.indexOf("const [fromBlock, snFromBlock] = await Promise.all(["), "after the read");
});

test("audit round 2 L-11: a stock delisted after a sale was made: its burn is still relayed and its stock returned after the deadline, never sold", async () => {
  const CFG_OFF = { ...CFGK, stocks: {} };
  const a = chain();
  const o = sellOrder({ state: "submitted", snTx: "0xburn", stockRef: STOCK });
  a.w.snRx.set("0xburn", "success");
  a.w.snEv.set("0xburn", burnEvents({ box: o.box, amount: 10n ** 18n }));
  await S.stockRouteBStep(a.io, CFG_OFF, o);
  assert.equal(a.w.relays.at(-1)?.[0], "0xburn", "the burn is relayed");
  assert.equal(a.w.relays.at(-1)[1].lateOnly, true, "never offered as a live sale");
  a.w.setBal(NVDA, o.box, 10n ** 18n);
  await S.stockRouteBStep(a.io, CFG_OFF, o);
  assert.equal(a.w.sends.length, 0, "not sold");
  assert.match(o.note, /no longer listed/);
  a.w.t = (END + 1) * 1000;
  await S.stockRouteBStep(a.io, CFG_OFF, o);
  assert.equal(a.w.sends[0]?.fn, "returnSell");
  assert.match(src("lib/server/starknet/stockRouteB.ts"), /fromBlock, snFromBlock, by, stockRef: c\.stocks\[s\.ticker\] \};/);
});

test("audit round 2 L-10: buyFloors never throws for an ordinary amount (99 of 20,000 used to); the floors' refusals are a 400, not a 500", () => {
  let fixed = 0;
  for (let m = 49_000_000n; m < 49_020_000n; m++) {
    const f = B.buyFloors({ lsReceive: m + 100_000n, lsMinReceive: m, kyberIn: 10n ** 6n, kyberOut: 10n ** 16n, slippageBps: 100, keeperFee: 250_000n, feeBps: 50 });
    const c = (m * 9_950n) / 10_000n; // the cushioned minimum
    assert.ok(f.minIn <= c && c - f.minIn < 10n, `minIn ${f.minIn} for ${m}`);
    assert.notEqual(B.buyAmountIn(f.minIn, { keeperFee: 250_000n, feeBps: 50, minIn: f.minIn }), null, "the order can fill at its own minimum");
    if (f.minIn !== c) fixed++;
  }
  assert.ok(fixed > 50 && fixed < 200, `the rounding gaps (${fixed}) are filled, not refused`);
  const sv = src("lib/server/starknet/stockRouteB.ts");
  assert.equal((sv.match(/const f = floors\(\(\) => (buy|sell)Floors\(/g) ?? []).length, 4, "quote and confirm, both sides");
  assert.match(sv, /function floors<T>\(f: \(\) => T\): T \{\n\s+try \{ return f\(\); \} catch \(e\) \{ throw bad\(plain\(e, "This amount can't be quoted right now: try another\."\), 400\); \}/);
});

test("audit round 2 M-4 (in fire): dispatching sends go one at a time, read past the cache, and a second waits for the first's signatures", async () => {
  const { w, io } = chain();
  let signedUpTo = 10, count = 11;
  const asks = [];
  io.laneFresh = async (lane, o = {}) => { asks.push(o); const req = Math.max(count - 3, o.atLeast ?? -1); return { lane, ok: req <= signedUpTo && req <= count - 1, signed: 4, of: 4, need: 3, required: req, count, at: w.t }; };
  io.send = ((send) => async (...a) => { const r = await send(...a); count++; return r; })(io.send);
  const a = buyN(700, { state: "expired" }), b = buyN(701, { state: "expired" });
  for (const o of [a, b]) w.setBal(B.USDG, o.box, 49_000_000n);
  w.t = (T0 / 1000 + 1801) * 1000;
  await Promise.all([step(io, a), step(io, b)]);
  assert.equal(w.sends.length, 1, "one refund went; the other waits for its signatures");
  assert.ok(asks.every((x) => x.fresh === true), "every dispatching send read the lane past the cache");
  const held = [a, b].find((o) => !o.txs.refund);
  assert.match(held.note, /Held/);
  signedUpTo = 11; // the first message (index 11) is signed
  await step(io, held);
  assert.equal(w.sends.length, 2);
});

test("audit round 2, Starknet M4: the self-relay tool builds the exact delivery from public data, holds no key and sends nothing", async () => {
  const SR = await import("./stock-route-b-self-relay.mjs");
  const RS = await import("../lib/multichain/starknetRelay.ts");
  const tick = () => new Promise((r) => setImmediate(r));
  // Robinhood -> Starknet: a buy's stock
  const m = buyMsg({ sender: `0x${STOCK.router.slice(2).toLowerCase().padStart(64, "0")}`, recipient: `0x${"0abc".padStart(64, "0")}` });
  const a = fakeDeps({ logs: rhLogs(m, 77) });
  [0, 0, 0, 0].forEach((at, i) => a.w.signers.set(`https://b${i}`, () => sign(acct(vals[i]), m)));
  let claimed = 0;
  const r1 = await SR.selfRelay(R, CFG, { kind: "rh-to-sn", tx: "0x77" }, { ...a.deps, claim: async () => { claimed++; return true; } }, { tick, tickMs: 0 });
  assert.equal(a.w.processed.length, 0, "nothing was sent");
  assert.equal(claimed, 0, "no STARKPad store lease");
  assert.equal(r1.calls.length, 1);
  const meta = await B.messageIdMetadata(m, await Promise.all(vals.slice(0, 3).map((x) => sign(acct(x), m))), { validators: vals, threshold: 3 });
  assert.equal(r1.calls[0].chain, "starknet");
  assert.equal(r1.calls[0].entrypoint, "process");
  assert.equal(r1.calls[0].messageId, messageId(m));
  assert.deepEqual(r1.calls[0].calldata, RS.processCalldata(meta, m), "exactly Mailbox.process(metadata, message)");
  // unsigned: nothing to send, after the wait
  const b = fakeDeps({ logs: rhLogs(m, 78) });
  const r2 = await SR.selfRelay(R, CFG, { kind: "rh-to-sn", tx: "0x78" }, b.deps, { tick, tickMs: 0, waitMs: 50 });
  assert.equal(r2.calls.length, 0);
  // the script itself: no key, no send, no STARKPad URL
  const tool = readFileSync(new URL("./stock-route-b-self-relay.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(tool, /PRIVATE_KEY|privateKeyToAccount|_KEY_MAINNET|starkpad\.fun|\/api\//);
  assert.match(readFileSync(new URL("../lib/server/starknet/stockRouteBRelay.ts", import.meta.url), "utf8"), /rhExpect: async \(\) => \(\{ tx: "0x" as Hex, ok: false \}\),\n  \};\n  delete d\.claim;/);
});

test("ROUND2_WEB_FOLLOWUPS: a USDG notice under SWEEP_MIN is never sent (the fixed contract reverts it under SURPLUS_MIN)", async () => {
  const stale = { lane: "rhsn", ok: false, signed: 2, of: 4, need: 3, required: 10, count: 11, at: T0 };
  const a = chain({ lane: { rhsn: stale } });
  const o = sellOrder({ state: "home_refunded" });
  a.w.setBal(B.USDG, o.homeBox, 400_000n); // 0.40 USDG: under SWEEP_MIN (0.50)
  a.w.state.set(o.box.toLowerCase(), 1);
  a.w.ls = { status: "refunded" };
  await step(a.io, o);
  assert.ok(!a.w.sends.some((s) => s.fn === "noteHome"), `no dust notice: ${a.w.sends.map((s) => s.fn)}`);
});

// ───────────────────────────── audit round 3 (docs/audit/STOCKS_AUDIT_ROUND3.md) ─────────────────────────────

const spin = async (f, n = 600) => { for (let i = 0; i < n && !f(); i++) await new Promise((r) => setImmediate(r)); };

test("audit round 3 R3-1: an announcement at or before the guard's expectFloor is void; the ABI has the new guard functions and event", () => {
  assert.equal(R.expectedMark(100n, 0n), 100n, "nothing voided");
  assert.equal(R.expectedMark(100n, 100n), 0n, "same second as the void: void");
  assert.equal(R.expectedMark(101n, 100n), 101n, "announced again after the void");
  assert.equal(R.expectedMark(0n, 0n), 0n);
  for (const n of ["expectFloor", "isExpected", "voidExpected", "ExpectedVoided"]) assert.ok(A.guardIsmAbi.some((x) => x.name === n), n);
  const g = SOL("SStockGuardIsm.sol");
  assert.match(g, /uint64 public expectFloor;/);
  assert.match(g, /function voidExpected\(\) external \{\n\s+if \(msg\.sender != owner && msg\.sender != guardian\) revert Unauthorized\(\);/);
  assert.match(g, /if \(at <= expectFloor\) at = 0;/);
  assert.match(g, /event ExpectedVoided\(uint64 floor\);/);
  // the live read compares with the floor (the relay decides "already announced" on this)
  const rl = src("lib/server/starknet/stockRouteBRelay.ts");
  assert.match(rl, /functionName: "expectFloor"[\s\S]{0,80}\]\);\n\s+return expectedMark\(BigInt\(at\), BigInt\(floor\)\);/);
});

test("audit round 3 R3-2 (the auditor's sequence, two-send path): a pending rescue of the box stops the announcement AND the delivery; once it is gone the sale is announced and delivered", async () => {
  const order = SALE();
  const a = await saleRelay();
  a.w.rescue = true;
  a.deps.rhRescuePending = async (route, box) => { (a.w.rpReads ??= []).push([route, box]); return a.w.rescue; };
  const v = R.relaySnToRh(CFG, "0xd1", { ...a.expect, announce: order }, a.deps);
  await spin(() => v.held && v.error === R.RESCUE_HOLD_NOTE);
  assert.equal(v.error, R.RESCUE_HOLD_NOTE);
  assert.equal(a.w.expects, undefined, "never announced while the user's rescue is pending");
  assert.equal(a.w.processed.length, 0, "never delivered either: the reserve can't pay for a sale that would revert RescuePending");
  assert.deepEqual(a.w.rpReads[0], [CFG.route, a.box]);
  // unreadable = wait too
  a.deps.rhRescuePending = async () => { throw new Error("rpc"); };
  await spin(() => /rescue state/.test(v.error ?? ""));
  assert.match(v.error, /Couldn't read the box's rescue state/);
  assert.equal(a.w.processed.length, 0);
  a.deps.rhRescuePending = async () => false;
  await settle(v, a.w);
  assert.equal(v.delivered, true, v.error);
  assert.equal(a.w.expects.length, 1);
  R.resetRelays();
});

test("audit round 3 R3-2: with a keeper relay a live sale goes as ONE sellOrRevert; a rescue that lands between the check and the send reverts the whole thing and the reserve is untouched", async () => {
  const RELAY = "0x00000000000000000000000000000000000000ee", OP = "0x00000000000000000000000000000000000000ef";
  const C = { ...CFG, keeperRelay: RELAY, keeperRelayOperator: OP };
  const plan = { venueId: 1, data: "0xfeed", value: 7n };
  const order = SALE();
  const a = await saleRelay();
  a.w.reserve = 10n ** 20n;
  a.deps.rhRescuePending = async () => false; // the keeper's read, just before the send
  a.deps.rhSellOrRevert = async (relay, meta, message, o, venueId, data, value) => {
    (a.w.sor ??= []).push({ relay, o, venueId, data, value });
    // the auditor's step 2 lands in the same block, before the keeper's transaction: openAndSell reverts
    // RescuePending, and sellOrRevert undoes the announcement and the release with it
    if (a.w.rescueInBlock) return { tx: "0x0bad", ok: false };
    a.w.reserve -= 10n ** 18n; a.w.delivered.add(keccak256(message));
    return { tx: "0x50d", ok: true };
  };
  a.w.rescueInBlock = true;
  const v = R.relaySnToRh(C, "0xd2", { ...a.expect, announce: order, sell: plan }, a.deps);
  await spin(() => (a.w.sor?.length ?? 0) >= 2);
  assert.ok(a.w.sor.length >= 2, "retried, never split");
  assert.deepEqual(a.w.sor[0], { relay: RELAY, o: order, venueId: 1, data: "0xfeed", value: 7n });
  assert.equal(a.w.reserve, 10n ** 20n, "the reserve paid nothing");
  assert.equal(a.w.expects, undefined, "no separate announcement");
  assert.equal(a.w.processed.length, 0, "no separate delivery");
  assert.notEqual(v.delivered, true);
  // the rescue was vetoed or executed: the next try sells, delivery and sale in one transaction
  a.w.rescueInBlock = false;
  await spin(() => v.delivered);
  assert.equal(v.delivered, true, v.error);
  assert.equal(v.sold, true);
  assert.equal(a.w.reserve, 10n ** 20n - 10n ** 18n);
  assert.equal(a.w.expects, undefined);
  assert.equal(a.w.processed.length, 0);
  // a relay in the config but no checked plan this pass: a live sale is held, never announced in a separate send
  const b = await saleRelay();
  b.deps.rhRescuePending = async () => false;
  b.deps.rhSellOrRevert = async () => { throw new Error("must not be called"); };
  const v2 = R.relaySnToRh(C, "0xd3", { ...b.expect, announce: order }, b.deps);
  await spin(() => v2.held);
  assert.equal(v2.held, true);
  assert.equal(b.w.expects, undefined);
  assert.equal(b.w.processed.length, 0);
  // the config: relay and operator are nullable, both or neither
  const full = { ...BOXES, ism: CFG.ism, lsDepository: CFG.lsDepository, usdg: CFG.usdg, zeroFeeHook: "0x0def", keeperFee: { buy: "250000", sell: "100000" }, feeBps: 50, venues: { kyber: 1 }, stocks: { NVDA: STOCK } };
  assert.deepEqual([B.parseRouteBConfig(full).config.keeperRelay, B.parseRouteBConfig({ ...full, keeperRelay: null, keeperRelayOperator: null }).config.keeperRelayOperator], [null, null]);
  assert.equal(B.parseRouteBConfig({ ...full, keeperRelay: RELAY, keeperRelayOperator: OP }).config.keeperRelay, V.getAddress(RELAY));
  assert.deepEqual(B.parseRouteBConfig({ ...full, keeperRelay: RELAY }).missing, ["keeperRelay / keeperRelayOperator (both or neither)"]);
  assert.deepEqual(B.parseRouteBConfig({ ...full, keeperRelay: "0x12", keeperRelayOperator: OP }).missing, ["keeperRelay / keeperRelayOperator (addresses)"]);
  const j = JSON.parse(src("lib/starknet/stockRouteB.json"));
  // the deployed relay and its one operator (the keeper key's address), both read from the chain
  assert.deepEqual([j.keeperRelay, j.keeperRelayOperator], ["0x3D84b3585756F287AD545b4D1DC7105E23314Aa2", "0x801811317ab1D41AAB0B10a96F1B4157a378977F"]);
  assert.ok(A.keeperRelayAbi.some((x) => x.name === "sellOrRevert"));
  R.resetRelays();
});

test("audit round 3 R3-2: live announcements are metered per router too (at most 2 x its sale reserve per hour)", () => {
  const cap = 80n;
  let st = [];
  const take = (amt, t) => { const r = S.takeRouterAnnounce(st, t, amt, cap); st = r.next; return r.ok; };
  assert.equal(take(80n, 0), true);
  assert.equal(take(80n, 1_000), true);
  assert.equal(take(1n, 2_000), false, "2 x 80 used in this hour");
  assert.equal(take(80n, 3_600_001), true, "the first one left the window");
  assert.equal(S.takeRouterAnnounce([], 0, 10n ** 30n, 0n).ok, true, "no reserve: nothing to protect");
  const sv = src("lib/server/starknet/stockRouteB.ts");
  assert.match(sv, /liveSale = liveSale && \(await announceMetered\(io, o\)\) && \(await announceRouterMetered\(io, o, stock\.router, S\.amount\)\);/);
  assert.match(sv, /let liveSale = live && !!listed && !\(await rescueBlocks\(io, o, box\)\) && \(await announceable\(io, o, S\)\);/, "a pending rescue: no live announcement");
});

test("audit round 3 R3-3: paid passes take a freed slot before any waiting unsigned or dust pass; classes 1 and 2 run one at a time each", async () => {
  assert.deepEqual([...S.CLASS_SLOTS], [S.TICKS_MAX, 1, 1]);
  assert.equal(S.LOW_CLASS_LS_MS, 3_000);
  const store = memStore();
  const { w, io: fast } = chain({ ls: { status: "user_transfer_pending" } });
  const live = [0, 0, 0], peak = [0, 0, 0];
  const firstAt = new Map();
  let clock = 0;
  const io = { ...fast, lsSwap: async (id) => { await new Promise((r) => setTimeout(r, 2)); return fast.lsSwap(id); },
    balance: async (t, a) => { firstAt.set(a, firstAt.get(a) ?? clock++); return fast.balance(t, a); } };
  // 30 unsigned "confirmed" buys (class 1), then one paid buy (class 0)
  const junk = Array.from({ length: 30 }, (_, i) => buyN(600 + i, { snUser: acctN(700 + i), state: "confirmed" }));
  const paid = buyN(660, { state: "funded", snTx: "0x77" });
  for (const o of [...junk, paid]) put(store, o);
  assert.equal(S.scheduleClass(junk[0]), 1);
  assert.equal(S.scheduleClass(paid), 0);
  w.t = T0 + 10_000;
  const runs = junk.map((o) => S.runRouteBTick(CFGK, o.hash, io, store));
  await new Promise((r) => setImmediate(r));
  const q = S.routeBQueueByClass();
  assert.ok(q.running[1] <= 1, `one unsigned pass at a time (${q.running[1]})`);
  assert.ok(q.waiting[1] >= 25, "the rest wait in their own queue");
  const pr = S.runRouteBTick(CFGK, paid.hash, io, store);
  await pr;
  assert.equal(got(store, paid).tickedAt, w.t, "the paid order was stepped");
  const doneJunk = junk.filter((o) => got(store, o).tickedAt === w.t).length;
  assert.ok(doneJunk <= 3, `the paid pass did not wait behind the unsigned queue (${doneJunk} unsigned passes ran first)`);
  await Promise.all(runs);
  assert.deepEqual(S.routeBQueueDepth(), { running: 0, waiting: 0 });
  void live; void peak;
});

// ───────────────────────────── speed pass (docs/STOCK_ROUTE_B_SPEED.md S4, S5) ─────────────────────────────

test("speed S4: Robinhood -> Starknet: the delivered check and the bucket reads go out together (one round trip per poll)", async () => {
  R.resetRelays();
  const m = buyMsg({ sender: `0x${STOCK.router.slice(2).toLowerCase().padStart(64, "0")}`, recipient: `0x${"0abc".padStart(64, "0")}` });
  const { w, deps } = fakeDeps({ logs: rhLogs(m, 13_937) });
  [0, 0, 0, 0].forEach((_, i) => w.signers.set(`https://b${i}`, () => sign(acct(vals[i]), m)));
  const ev = [];
  let warmed = 0;
  const slow = { ...deps, warm: () => { warmed++; },
    snDelivered: async (id) => { ev.push("delivered?"); await new Promise((r) => setTimeout(r, 5)); ev.push("delivered:answer"); return w.delivered.has(id); },
    fetchCheckpoint: async (url) => { ev.push("bucket"); return deps.fetchCheckpoint(url); } };
  const v = await settle(R.relayRhToSn(CFG, "0x0c", slow), w);
  assert.equal(v.delivered, true, v.error);
  assert.ok(ev.indexOf("bucket") < ev.indexOf("delivered:answer"), `buckets read while the delivered check is out: ${ev.join(",")}`);
  assert.equal(w.rounds, 0, "signed at once: delivered with no poll wait");
  assert.equal(warmed, 1, "the Starknet tip is warmed once, while signatures are awaited");
});

test("speed S5: a sale's release reads room, announcement and rescue state at once, then decides exactly as before", async () => {
  const order = SALE();
  const a = await saleRelay();
  const ev = [];
  const late = (name, v) => async () => { ev.push(`${name}?`); await new Promise((r) => setTimeout(r, 5)); ev.push(`${name}!`); return typeof v === "function" ? v() : v; };
  const deps = { ...a.deps, rhRoom: late("room", () => a.deps.rhRoom()), rhExpected: late("mark", () => a.deps.rhExpected()), rhRescuePending: late("rescue", false) };
  const v = R.relaySnToRh(CFG, "0xa5", { ...a.expect, announce: order }, deps);
  await settle(v, a.w);
  assert.equal(v.delivered, true, v.error);
  const first = ev.findIndex((x) => x.endsWith("!"));
  assert.deepEqual(ev.slice(0, first).sort(), ["mark?", "rescue?", "room?"], `all three out before any answer: ${ev.join(",")}`);
  // a pending rescue still holds the release (read in this same pass)
  const b = await saleRelay();
  const held = R.relaySnToRh(CFG, "0xa6", { ...b.expect, announce: SALE() }, { ...b.deps, rhRescuePending: async () => true });
  for (let i = 0; i < 400 && !held.held; i++) await new Promise((r) => setImmediate(r));
  assert.equal(held.held, true);
  assert.equal(held.error, R.RESCUE_HOLD_NOTE);
  assert.equal(b.w.processed.length, 0);
});

test("Layerswap's live deposit (2026-12-14) writes the deposit wallet as a DECIMAL felt: it is still the wallet it named, and nothing else passes", () => {
  const usdc = "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb", wd = "0x022993789c33e54e0d296fc266a9c9a2e9dcabe2e48941f5fa1bd5692ac4a8c4";
  const dep = (to, named = "0x019252b1deef483477c4d30cfcc3e5ed9c82fafea44669c182a45a01b4fdb97a") => ({ type: "transfer", step: "deposit", to_address: named,
    call_data: JSON.stringify([{ contractAddress: usdc, entrypoint: "transfer", calldata: [to, "5000000", "0"] }, { contractAddress: wd, entrypoint: "watch", calldata: ["31245552"] }]) });
  const live = dep("710843258629671088991136840342586245070522210378167334926343399070771296634");
  const calls = B.buyDepositCalls(live, { usdc, amount6: 5_000_000n, sequence: 31245552n });
  assert.equal(calls[0].calldata[0], "0x19252b1deef483477c4d30cfcc3e5ed9c82fafea44669c182a45a01b4fdb97a");
  assert.throws(() => B.buyDepositCalls(dep("710843258629671088991136840342586245070522210378167334926343399070771296635"), { usdc, amount6: 5_000_000n, sequence: 31245552n }), /didn't name/);
  assert.throws(() => B.buyDepositCalls(dep("1e5"), { usdc, amount6: 5_000_000n, sequence: 31245552n }), /didn't name/);
});

test("speed: an unsigned quote is never pre-built (it spent KyberSwap's budget); a signed one is", async () => {
  const { w, io } = chain();
  const o = buyOrder({ state: "confirmed" });
  S.dropRoute(o.hash);
  delete o.snTx; o.hints = [];
  assert.equal(await S.prebuildRoute(io, o), false);
  assert.equal(w.kyberCalls.length, 0, "KyberSwap is not asked for an order nobody signed");
  o.hints = [{ tx: "0x1", at: 1 }];
  assert.equal(await S.prebuildRoute(io, o), false, "a hint is unauthenticated: it turns nothing on (audit 2026-12-14)");
  o.snTx = "0x1";
  assert.equal(await S.prebuildRoute(io, o), true, "its Starknet tx was seen: the route is ready on arrival");
  const sv2 = src("lib/server/starknet/stockRouteB.ts");
  assert.match(sv2, /void prebuildRoute\(io, o\)\.catch\(\(\) => \{\}\)\.finally\(\(\) => prebuilding\.delete\(o\.hash\)\);/, "the loop never waits on a pre-build");
  assert.equal((sv2.match(/await kyberRouteLive\([^)]*null\); \/\/ confirm: the live price/g) ?? []).length, 2, "confirm never prices from the 8 s cache");
  assert.match(sv2, /if \(Date\.now\(\) < plainPause\.until\) return null;/, "the plain way has its own 429 pause");
  for (const f of ["app/api/starknet/stock-balances/route.ts", "app/api/starknet/stock-history/route.ts"]) assert.match(src(f), /if \(!stockRouteBEnabled\(\) \|\| !stockRouteBConfig\(\)\) return NextResponse\.json\(\{ error: "Not found\." \}, \{ status: 404 \}\);/);
  assert.match(src("lib/server/starknet/stockRouteB.ts"), /waits in \$\{o\.state\}: \$\{o\.note\}/, "the keeper log names the wait");
});

test("speed: pre-builds share a budget (4 per 10 s across all orders), so fills always find KyberSwap free", async () => {
  const { w, io } = chain();
  w.t += 60_000;
  let built = 0;
  for (let i = 0; i < 7; i++) { const o = buyOrder({ state: "ls_pending" }); o.hash = `0x${String(i + 1).padStart(64, "0")}`; S.dropRoute(o.hash); if (await S.prebuildRoute(io, o)) built++; }
  assert.equal(built, S.PREBUILDS_PER_10S);
  w.t += 10_000;
  const o = buyOrder({ state: "ls_pending" }); o.hash = `0x${"9".repeat(64)}`; S.dropRoute(o.hash);
  assert.equal(await S.prebuildRoute(io, o), true, "the window moved on");
  const R = src("lib/server/starknet/stockRouteBRelay.ts");
  assert.match(R, /export const READ_RETRY_MS = 1_000;/);
  assert.match(src("lib/server/stockQuotes.ts"), /export const FRESH_QUOTE_TIMEOUT_MS = 3_000;/);
});

test("audit: a sale's shown USDC minimum is checked in the browser against Layerswap's own quote", () => {
  const v = src("lib/client/stocksVerify.ts");
  assert.match(v, /const payout = lsQuote\("out", o\.lsAmount\)\.catch\(\(\) => null\);/);
  assert.match(v, /shown \* 10_000n > pay\.minReceive \* BigInt\(10_000 \+ SELL_MIN_OVER_BPS\)\) fail\(/);
  assert.match(v, /the minimum shown \(Layerswap's quote was unreadable\)/, "an unreadable quote is reported, never treated as checked");
});

test("speed: the stock chain is read at full pace only while an order is open; failed reads back off", () => {
  assert.equal(S.headGapMs(1, 3), 250);
  assert.equal(S.headGapMs(0, 3), S.HEAD_WATCH_MS);
  assert.equal(S.headGapMs(0, 0), S.HEAD_IDLE_MS);
  assert.deepEqual([1, 2, 3, 4, 5, 9].map(S.pollBackoffMs), [500, 1000, 2000, 4000, 8000, 8000]);
  const v = src("lib/server/starknet/stockRouteB.ts");
  assert.match(v, /if \(e !== IDLE\) \{ fails\+\+; headAt = Date\.now\(\) \+ pollBackoffMs\(fails\); \}/);
});

test("a preview may reuse the pair's last price for 45 s within 5% of the amount; never older, never further", () => {
  const last = { at: 1_000_000, amountIn: 10_000_000n, out: 40_000n };
  assert.equal(S.KYBER_PREVIEW_STALE_MS, 45_000);
  assert.equal(S.previewFromLast(last, 10_000_000n, 1_010_000), 40_000n);
  assert.equal(S.previewFromLast(last, 10_400_000n, 1_010_000), 41_600n);
  assert.equal(S.previewFromLast(last, 9_500_000n, 1_045_000), 38_000n);
  assert.equal(S.previewFromLast(last, 10_600_000n, 1_010_000), null);
  assert.equal(S.previewFromLast(last, 10_000_000n, 1_045_001), null);
  assert.equal(S.previewFromLast(last, 10_000_000n, 999_999), null);
  assert.equal(S.previewFromLast(undefined, 10_000_000n, 1_010_000), null);
  assert.equal(S.previewFromLast(last, 0n, 1_010_000), null);
});
