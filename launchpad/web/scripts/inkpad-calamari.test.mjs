// Trades on Calamari, a second house on Ink with Uniswap v4's program and contracts of its own (lib/inkpad/swap/houses.ts): the
// bytes of a buy and of each form of a sale, the question that plays them, the test trade before a box opens, which pools make a
// way, and whole presses of the site's own trade code in the made-up world of inkpad-launchfix-world.mjs: no network, no key,
// nothing signed. On a fork of Ink the same ways are traded by ci/inkpad-swap-fork.mjs.
// INK_WEB names another copy of the web folder, to see a test fail on the code from before.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import * as V from "viem";
import * as World from "./inkpad-launchfix-world.mjs";
export * from "./inkpad-launchfix-world.mjs";
export { default } from "./inkpad-launchfix-world.mjs";

const { app, calm, E, end, leaveAll, makeInk, ME, PERMIT2, PROXY, Revert, ROUTER: UNI, wallet, WEB, WETH } = World;
// (the world's loader once more, with this file as the world: a trade asks the wallet's own app which account it has open)
register(new URL("./inkpad-launchfix-hook.mjs?calamari", import.meta.url), { data: { web: WEB, world: import.meta.url, plain: { "server-only": "export {}" }, stubs: ["wagmi", "wagmi/actions", "@/lib/wagmi"] } });
export const getAccount = () => ({ ...World.getAccount(), connector: { id: "wallet", uid: "w1", name: "Wallet", getProvider: async () => ({ request: async ({ method }) => (method === "eth_chainId" ? V.toHex(wallet.chainId) : [wallet.me]) }) } });

const H = await app("lib/inkpad/swap/houses.ts"), R = await app("lib/inkpad/swap/route.ts"), S = await app("lib/inkpad/swap/sim.ts"), T = await app("lib/inkpad/swap/tried.ts"), W = await app("lib/inkpad/swap/ways.ts");
const M = await app("lib/inkpad/market.ts"), C_ = await app("lib/inkpad/swap/rows.ts"), O = await app("lib/inkpad/oneStep.ts");
// (written out here once more, as docs.calamari.trade/contracts/addresses has them: a slip in the file must not pass)
const CAL = { router: "0x88B60D8d91457C297D50f3739481Db10c9097e5C", manager: "0x6E4723A612831AfB9f5B2a5aE22723c37aAB9560", view: "0x9Bf3f07e41e05D658248467760C745E278EF6211" };
const SITE = V.getAddress("0xa6274c9b22c127143b201294eddc51c344444444"), FEE = { bps: 30, recipient: SITE }, FEE_ROUTER = "0x260c299FB916F7A68cBD82ff0F1b9aCE02828f7F";
const IINK = "0x9e46c3be1376edf31ddc2a4141b264731c2f6683", SENTRY = "0x33fff28d963ecd1af7bfcffd271b688a137d46b8", GM = "0x1d6a5f9e7f00f89b764262a776fcf27159a6a0cc";
const low = (a) => String(a).toLowerCase(), hop = (currency0, currency1, fee, tickSpacing, hooks) => ({ v: 4, key: { currency0, currency1, fee, tickSpacing, hooks } });
// three pools as they are on Ink: IINK's and SENTRY's against ETH, GM's against SENTRY
const iink = hop(R.ETH, IINK, 0, 60, "0x09d861da2b4ae48910c1934b2d722428118965cc"), sentry = hop(R.ETH, SENTRY, 8_388_608, 60, "0xadcfc6781133860f0b0aca42dd120e5f2c44e5cc"), gm = hop(GM, SENTRY, 3000, 60, "0xaf724693a3dfdce18987c4f4cd0cf13ea1186540");
const way = (token, hops, form = {}) => ({ via: "uni", token, hops, house: "calamari", after: true, ...form }), one = way(IINK, [iink]), two = way(GM, [sentry, gm]);
/** The three forms of a sale, as they are tried one after another. */
const FORMS = [{}, { permit2: true }, { after: false, taxed: true, permit2: true }];
const order = (o) => ({ amount: E, minOut: 5n, fee: FEE, deadline: 1_900_000_000n, who: ME, ...o });

const open = (types, d) => V.decodeAbiParameters(types.map((type) => ({ type })), d), AU = ["address", "uint256"], AAU = ["address", "address", "uint256"], AUB = ["address", "uint256", "bool"];
const CALLER = "0x0000000000000000000000000000000000000001", ITSELF = "0x0000000000000000000000000000000000000002", HELD = 1n << 255n, same = (a, b) => BigInt(a) === BigInt(b), list = (h) => h.slice(2).match(/../g) ?? [];
const KEY = "(address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) poolKey, bool zeroForOne, uint128 amountIn, uint128 amountOutMinimum";
/** A swap as the newer router reads it: one word more, before the pool's own data. */
const NEWER = V.parseAbiParameters(`(${KEY}, uint256 minHopPriceX36, bytes hookData)`), OLDER = V.parseAbiParameters(`(${KEY}, bytes hookData)`);
/** What a router is told to do; `gives`: what the one-approval contract is told besides (the router, the token, how many). */
const parts = (call) => {
  const { args } = V.decodeFunctionData({ abi: same(call.to, PROXY) ? O.SWAP_PROXY_ABI : O.UNI_ROUTER_ABI, data: call.data }), [codes, inputs, deadline] = args.slice(-3);
  return { codes: list(codes), inputs, deadline, gives: args.slice(0, -3) };
};
const inside = (input) => { const [codes, inputs] = open(["bytes", "bytes[]"], input); return { codes: list(codes), inputs, swaps: list(codes).flatMap((c, i) => (c === "06" ? V.decodeAbiParameters(NEWER, inputs[i]) : [])) }; };
const plainly = (s) => [low(s.poolKey.currency0), low(s.poolKey.currency1), s.zeroForOne, s.amountIn, s.amountOutMinimum, s.minHopPriceX36, s.hookData];

afterEach(async () => { wallet.says = null; await calm(); leaveAll(); });
after(end);

// ── The house ───────────────────────────────────────────────────────────────────────────────────────────────────────
test("Calamari's contracts are the ones it states itself; a house nobody here knows is refused, and never taken for Uniswap", () => {
  const { name, newer, ...at } = H.HOUSES.calamari;
  assert.deepEqual(at, CAL); assert.equal(name, "Calamari"); assert.equal(newer, true);
  assert.equal(H.doorsOf().router, UNI); assert.equal(H.doorsOf().newer, false); assert.equal(H.doorsOf().manager, S.POOL_MANAGER); assert.equal(H.doorsOf("calamari").router, CAL.router);
  for (const no of ["uniswap", "constructor", "toString", CAL.router]) { assert.throws(() => H.doorsOf(no), /does not know that exchange/, no); assert.throws(() => R.callOf({ ...one, house: no }, order({ side: "buy" })), /does not know that exchange/); }
  assert.equal(H.houseAt(CAL.manager), "calamari"); assert.equal(H.houseAt(low(CAL.manager)), "calamari"); for (const no of [S.POOL_MANAGER, R.ETH, CAL.router]) assert.equal(H.houseAt(no), undefined);
  assert.equal(R.routerOf(one), CAL.router); assert.equal(R.routerOf({ via: "uni", token: IINK, hops: [iink] }), UNI);
  // the router that Calamari has taken out of use is nowhere in the engine
  for (const f of ["houses", "route", "sim", "ways", "client"]) assert.doesNotMatch(readFileSync(path.join(WEB, `lib/inkpad/swap/${f}.ts`), "utf8"), /0x85A10a93/i, f);
  // and the page that lists the contracts names the one that is used
  assert.match(readFileSync(path.join(WEB, "app/(inkpad)/ink/docs/page.tsx"), "utf8"), /HOUSES\.calamari\.router/);
});

// ── The bytes ───────────────────────────────────────────────────────────────────────────────────────────────────────
test("a buy: ETH in, the site's fee off it in ETH, one swap with the floor on it, and the tokens go to the buyer", () => {
  const c = R.callOf(one, order({ side: "buy", holdAtLeast: 77n })), p = parts(c), i = inside(p.inputs[1]);
  assert.equal(c.to, CAL.router); assert.equal(c.value, E); assert.equal(p.deadline, 1_900_000_000n); assert.deepEqual(p.codes, ["06", "10", "0e"]);
  assert.deepEqual(open(AAU, p.inputs[0]), [R.ETH, SITE, 30n]); assert.deepEqual(open(AAU, p.inputs[2]).map(String).map(low), [ME, IINK, "77"].map(low), "what the wallet holds afterwards is looked at as well");
  assert.deepEqual(i.codes, ["0b", "06", "0e"]); assert.deepEqual(open(AUB, i.inputs[0]), [R.ETH, HELD, false]);
  assert.deepEqual(plainly(i.swaps[0]), [R.ETH, IINK, true, 0n, 5n, 0n, "0x"]); assert.deepEqual(open(AAU, i.inputs[2]).map(String).map(low), [IINK, CALLER, "0"]);
  assert.deepEqual(parts(R.callOf(one, order({ side: "buy", fee: { ...FEE, bps: 0 } }))).codes, ["10"], "no fee: its step is left out");
});

test("a sale swaps first and pays the pool afterwards what it took: through the one-approval contract, and through Permit2", () => {
  // one allowance: the contract hands the tokens to Calamari's router, and the seller is named in every payment
  const c = R.callOf(one, order({ side: "sell" })), p = parts(c), i = inside(p.inputs[0]);
  assert.equal(c.to, PROXY); assert.equal(c.value, 0n); assert.deepEqual(p.gives.map(String).map(low), [CAL.router, IINK, String(E)].map(low)); assert.deepEqual(p.codes, ["10", "06", "04", "04"]);
  assert.deepEqual(i.codes, ["06", "0b", "0e"], "swap, pay, take"); assert.deepEqual(plainly(i.swaps[0]), [R.ETH, IINK, false, E, 0n, 0n, "0x"]);
  assert.deepEqual(open(AUB, i.inputs[1]).map(String).map(low), [IINK, "0", "false"], "what is open, out of the router"); assert.deepEqual(open(AAU, i.inputs[2]), [R.ETH, ITSELF, 0n]);
  assert.deepEqual(open(AAU, p.inputs[1]), [R.ETH, SITE, 30n]); assert.deepEqual(open(AAU, p.inputs[2]).map(String).map(low), [R.ETH, ME, "5"], "all the ETH to the seller, the floor on it");
  assert.deepEqual(open(AAU, p.inputs[3]).map(String).map(low), [IINK, ME, "0"], "and the tokens that the pool did not take");
  // Permit2: the router takes them out of the wallet itself, so nothing can be left in it
  const c2 = R.callOf({ ...one, permit2: true }, order({ side: "sell" })), p2 = parts(c2), i2 = inside(p2.inputs[0]);
  assert.equal(c2.to, CAL.router); assert.deepEqual(p2.codes, ["10", "06", "04"]); assert.deepEqual(i2.codes, ["06", "0b", "0e"]);
  assert.deepEqual(open(AUB, i2.inputs[1]).map(String).map(low), [IINK, "0", "true"]); assert.deepEqual(open(AAU, p2.inputs[2]), [R.ETH, CALLER, 5n]);
  // (a page that does not know whether a token arrives short says "taxed" of every way: that must not turn the order round)
  for (const form of [{}, { permit2: true }]) assert.equal(R.callOf({ ...one, ...form, taxed: true }, order({ side: "sell" })).data, R.callOf({ ...one, ...form }, order({ side: "sell" })).data);
  // the last form, for a token that arrives short: paid first, and what arrived is what is swapped
  const i3 = inside(parts(R.callOf({ ...one, ...FORMS[2] }, order({ side: "sell" }))).inputs[0]);
  assert.deepEqual(i3.codes, ["0b", "06", "0e"]); assert.deepEqual(open(AUB, i3.inputs[0]).map(String).map(low), [IINK, String(E), "true"]); assert.equal(i3.swaps[0].amountIn, 0n);
});

test("a token paired with another token: both pools in one command, there and back, the floor on the last one only", () => {
  const b = inside(parts(R.callOf(two, order({ side: "buy" }))).inputs[1]), s = parts(R.callOf(two, order({ side: "sell" }))), i = inside(s.inputs[0]);
  assert.deepEqual(b.codes, ["0b", "06", "06", "0e"]); assert.deepEqual(b.swaps.map(plainly), [[R.ETH, SENTRY, true, 0n, 0n, 0n, "0x"], [GM, SENTRY, false, 0n, 5n, 0n, "0x"]]); assert.deepEqual(open(AAU, b.inputs[3]).map(String).map(low), [GM, CALLER, "0"]);
  assert.deepEqual(i.codes, ["06", "06", "0b", "0e"], "both swaps, then the payment"); assert.deepEqual(i.swaps.map(plainly), [[GM, SENTRY, true, E, 0n, 0n, "0x"], [R.ETH, SENTRY, false, 0n, 0n, 0n, "0x"]]);
  assert.deepEqual(open(AUB, i.inputs[2]).map(String).map(low), [GM, "0", "false"]); assert.deepEqual(open(AAU, i.inputs[3]), [R.ETH, ITSELF, 0n]); assert.deepEqual(open(AAU, s.inputs[3]).map(String).map(low), [GM, ME, "0"]);
});

test("each router gets its own form of a swap, and no trade mixes the two", () => {
  for (const [token, hops] of [[IINK, [iink]], [GM, [sentry, gm]]]) for (const side of ["buy", "sell"]) {
    const plain = R.callOf({ via: "uni", token, hops }, order({ side })), p = parts(plain), input = p.inputs[p.codes.indexOf("10")], [acts, bytes] = open(["bytes", "bytes[]"], input);
    assert.ok(same(plain.to, UNI) || same(p.gives[0], UNI), "a way that names no house is Uniswap's");
    list(acts).forEach((a, i) => { if (a === "06") assert.equal(bytes[i], V.encodeAbiParameters(OLDER, V.decodeAbiParameters(OLDER, bytes[i])), "in the form it always had"); });
  }
  const v3 = (coin) => ({ v: 3, pool: UNI, a: R.WETH, b: coin, fee: 500 });
  for (const side of ["buy", "sell"]) for (const [token, hops] of [[IINK, [v3(IINK)]], [GM, [v3(SENTRY), gm]]]) { assert.ok(R.callOf({ via: "uni", token, hops }, order({ side }))); assert.throws(() => R.callOf(way(token, hops), order({ side })), /That exchange has no such pool/, "Calamari's router trades in no v3 pool"); }
});

test("in every form: nobody is handed wrapped ETH, every fee is ETH, the wallet is the one that is paid, and nothing stays in the router", () => {
  const wrapped = way(IINK, [hop(R.WETH, IINK, 3000, 60, R.ETH)]); let seen = 0; // (a pool that is held in ETH's token form)
  for (const w of [one, two, wrapped]) for (const [side, form] of [["buy", {}], ...FORMS.map((f) => ["sell", f])]) {
    const c = R.callOf({ ...w, ...form }, order({ side })), p = parts(c), proxied = same(c.to, PROXY), me = proxied ? ME : CALLER, out = [];
    assert.ok(same(proxied ? p.gives[0] : c.to, CAL.router)); assert.equal(proxied, side === "sell" && !form.permit2);
    p.codes.forEach((code, i) => {
      const d = p.inputs[i];
      if (code === "06") { const [t, to, bps] = open(AAU, d); assert.ok(same(t, R.ETH) && same(to, SITE) && bps === 30n); }
      else if (code === "0b" || code === "0c") { const [to] = open(AU, d); assert.ok(same(to, ITSELF), "wrapped and unwrapped inside the router only"); }
      else if (code === "04") { const [t, to, least] = open(AAU, d); assert.ok(same(to, me)); assert.ok(!same(t, R.WETH)); out.push([low(t), least]); }
      else { assert.equal(code, "10"); const v = inside(d); v.codes.forEach((a, k) => { if (a === "0e") { const [t, to] = open(AAU, v.inputs[k]); assert.ok(same(to, side === "buy" ? CALLER : ITSELF)); if (side === "buy") assert.ok(same(t, w.token)); } }); for (const s of v.swaps) assert.equal(s.minHopPriceX36, 0n); }
    });
    if (side === "sell") { assert.deepEqual(out[0], [low(R.ETH), 5n]); assert.deepEqual(out.slice(1), proxied ? [[low(w.token), 0n]] : []); }
    seen++;
  }
  assert.equal(seen, 12);
});

test("two houses can hold a pool of the very same make: their names differ, a sale's forms share one", () => {
  const uni = { via: "uni", token: IINK, hops: [iink] };
  assert.notEqual(R.routeId(one), R.routeId(uni)); assert.match(R.routeId(one), /^calamari:v4:/); assert.match(R.routeId(uni), /^v4:/);
  for (const f of FORMS) assert.equal(R.routeId({ ...one, ...f }), R.routeId(one));
  // the pool's number is worked out from its make alone, so it is the same at both: which of them a way leads to takes the house as well
  const id = S.poolOf(one), at = (r, p) => S.inPool(r, p); assert.equal(S.poolOf(uni), id);
  assert.ok(at(one, { pool: id, at: CAL.manager })); assert.ok(at(one, { pool: id.toUpperCase().replace("0X", "0x"), at: low(CAL.manager) })); assert.ok(!at(uni, { pool: id, at: CAL.manager }), "Uniswap's pool taken for Calamari's");
  assert.ok(at(uni, { pool: id, at: S.POOL_MANAGER })); assert.ok(!at(one, { pool: id, at: S.POOL_MANAGER })); assert.ok(at(one, { pool: id }), "where it stands is not known"); assert.ok(!at(two, { pool: id, at: CAL.manager }));
});

test("what has to be allowed: the one-approval contract as for every other token, and Permit2 is told of Calamari's router", () => {
  const none = { token: 0n, router: 0n, until: 0, weth: 0n }, args = (p) => V.decodeFunctionData({ abi: V.parseAbi(["function approve(address,uint256)", "function approve(address,address,uint160,uint48)"]), data: p.data }).args;
  assert.deepEqual(R.preludes(one, "buy", E, none, 1_800_000_000), []);
  const [a, ...more] = R.preludes(one, "sell", E, none, 1_800_000_000); assert.equal(more.length, 0); assert.ok(same(a.to, IINK)); assert.deepEqual(args(a), [PROXY, V.maxUint256]);
  const [x, y] = R.preludes({ ...one, permit2: true }, "sell", E, none, 1_800_000_000); assert.deepEqual(args(x), [PERMIT2, V.maxUint256]); assert.ok(same(y.to, PERMIT2)); assert.deepEqual(args(y).slice(0, 2).map(low), [IINK, CAL.router].map(low));
});

// ── Which pools make a way ──────────────────────────────────────────────────────────────────────────────────────────
const PM = low(S.POOL_MANAGER), USDC = low(W.USDC), dec = (c) => (c === USDC ? 6 : 18), books = new Map(), state = (p) => books.get(p);
/** A pool in which one x costs `price` y, with `depth` whole y standing in it. */
const pool = (x, y, price, depth, o = {}) => {
  const [a, b] = [x, y].map(low).sort(), root = Math.sqrt((a === low(x) ? price : 1 / price) * 10 ** (dec(b) - dec(a))), raw = depth * 10 ** dec(low(y)), p = { kind: "v4", maker: low(CAL.manager), a, b, fee: 3000, spacing: 60, hooks: R.ETH, ...o };
  books.set(p, { root, liquidity: low(y) === b ? raw / root : raw * root });
  return p;
};
const hub = pool(WETH, USDC, 2000, 1_000_000, { maker: PM, hooks: "0xe449e013004db4a5681e9622ca10c5ba0ea610cc", fee: 8_388_608, spacing: 1 });

test("a pool on Calamari makes a way of its own; one on a copy that has no router here makes none", () => {
  const p = pool(IINK, R.ETH, 1e-6, 50, { fee: 0, hooks: iink.key.hooks }), use = M.usable(p);
  assert.deepEqual(use, { ...iink, house: "calamari" }); assert.equal(M.usable({ ...p, maker: PM }).house, undefined); assert.equal(M.usable({ ...p, maker: `0x${"99".repeat(20)}` }), null);
  assert.deepEqual(W.wayThrough(IINK, use), one); assert.deepEqual(W.wayThrough(IINK, { ...use, house: undefined }), { via: "uni", token: IINK, hops: [iink] });
  const all = [hub, p], ways = M.waysTo(IINK, all, state, M.worthOf(all, state, dec), dec);
  assert.deepEqual(ways.map((x) => x.way), [one]); assert.equal(ways[0].pool, p);
});

test("a deep pool there and a thin one at Uniswap's: both are offered, the deep one first", () => {
  const deep = pool(IINK, R.ETH, 1e-6, 50, { fee: 0, hooks: iink.key.hooks }), thin = pool(IINK, USDC, 0.002, 90, { maker: PM, fee: 850_000 }), all = [hub, thin, deep];
  const ways = M.waysTo(IINK, all, state, M.worthOf(all, state, dec), dec);
  assert.deepEqual(ways.map((x) => x.pool), [deep, thin]); assert.equal(ways[0].way.house, "calamari"); assert.equal(ways[1].way.house, undefined); assert.equal(ways[1].way.hops.length, 2, "through USDC, all of it at Uniswap's");
});

test("a way never goes through two houses: ETH to SENTRY to GM is one when both pools are Calamari's, and none when they are not", () => {
  const lead = (maker) => pool(SENTRY, R.ETH, 1e-5, 60, { maker, fee: 8_388_608, hooks: sentry.key.hooks }), last = (maker) => pool(GM, SENTRY, 3, 1e6, { maker, hooks: gm.key.hooks }), CM = low(CAL.manager);
  const ways = (a, b) => { const all = [hub, lead(a), last(b)]; return M.waysTo(GM, all, state, M.worthOf(all, state, dec), dec).map((x) => x.way); };
  assert.deepEqual(ways(CM, CM), [two]); assert.deepEqual(ways(PM, CM), []); assert.deepEqual(ways(CM, PM), []);
  assert.deepEqual(ways(PM, PM), [{ via: "uni", token: GM, hops: [sentry, gm] }], "as it always was at Uniswap's");
  // the site's own ways to USDC and the other coins are Uniswap's: a pool against USDC at Calamari's has none
  const usd = pool(GM, USDC, 0.06, 9000); assert.equal(W.wayThrough(GM, M.usable(usd)), null);
  const all = [hub, usd]; assert.deepEqual(M.waysTo(GM, all, state, M.worthOf(all, state, dec), dec), []);
  for (const w of [...ways(CM, CM), ...ways(PM, PM)]) for (const h of w.hops) assert.deepEqual(Object.keys(h).sort(), ["key", "v"], "what travels to the page is clean");
});

// ── The question, and the words ─────────────────────────────────────────────────────────────────────────────────────
test("the question that plays a trade asks Calamari for the price, borrows from Calamari's pools, and looks at Permit2's word to its router", () => {
  const q = S.ask({ route: two, side: "sell", amount: E, who: ME, fee: FEE, lend: true }), calls = q.params[0].blockStateCalls[0].calls;
  assert.ok(same(calls[0].from, CAL.manager) && same(calls[0].to, GM), "lent by the contract that holds the pool's tokens");
  const views = calls.filter((c) => c.data.startsWith("0xc815641c")); assert.equal(views.length, 4, "two pools, before and after"); assert.ok(views.every((c) => same(c.to, CAL.view)));
  const word = calls.find((c) => c.data.startsWith("0x927da105")); assert.ok(same(word.to, PERMIT2) && low(word.data).endsWith(low(CAL.router).slice(2)));
  const buy = S.ask({ route: { via: "uni", token: IINK, hops: [iink] }, side: "buy", amount: E, who: ME, fee: FEE }).params[0].blockStateCalls[0].calls;
  assert.ok(buy.filter((c) => c.data.startsWith("0xc815641c")).every((c) => same(c.to, "0x76Fd297e2D437cd7f76d50F01AfE6160f86e9990")), "Uniswap's pools are asked about where they always were");
});

test("a pool that will not take a trade as a whole says so in words of its own: told as a pool without enough in it", () => {
  const wrap = (x) => V.encodeErrorResult({ abi: V.parseAbi(["error WrappedError(address,bytes4,bytes,bytes)"]), args: [sentry.key.hooks, "0x575e24b4", x, "0xa9e35b2f"] });
  // (as SENTRY's and QUOTRON's programs say it, and as TSUNAMI's does: from their verified sources)
  for (const [name, args, code] of [["PartialFill", [], "0xd964f528"], ["EPartialFillNotSupported", [100n, 60n], "0xd672043c"]]) {
    const r = S.refusal(wrap(V.encodeErrorResult({ abi: V.parseAbi([`error ${name}(${args.map(() => "uint256").join(",")})`]), errorName: name, args }))); assert.equal(r.why, "empty", name); assert.equal(r.code, code); assert.match(r.message, /does not hold enough for this amount/);
  }
});

test("the trades of a pool on Calamari are read where Calamari writes them down", () => {
  const m = C_.marketOf(one, 18, dec); assert.equal(m.at, low(CAL.manager)); assert.equal(m.id, C_.poolId(iink.key)); assert.equal(m.hook, iink.key.hooks); assert.equal(m.first, false);
  assert.equal(C_.marketOf({ via: "uni", token: IINK, hops: [iink] }, 18, dec).at, PM);
  assert.deepEqual(C_.askFor([m], IINK), [{ address: low(CAL.manager), topics: [C_.TOPIC.v4, [m.id]] }]);
});

// ── The test trade ──────────────────────────────────────────────────────────────────────────────────────────────────
test("the test trade: one form after another until a sale goes through, and no more questions than it takes", async () => {
  // plays the node: `sales`: what each form of the sale brings (wei). One that is not named is turned back
  const run = async (route, sales, short = false) => {
    const form = (c) => { const p = parts(c); return `${p.codes[0] !== "10" ? "v3" : list(open(["bytes", "bytes[]"], p.inputs[0])[0])[0] === "06" ? "swap first" : "pay first"}${same(c.to, PROXY) ? "" : ", Permit2"}`; }, tried = []; let asked = 0;
    const node = async (_m, [q]) => {
      asked++; let eth = 5n * E, nowhere = 0n;
      return q.blockStateCalls.map((b) => ({ calls: b.calls.map((c) => {
        const f = c.data.slice(0, 10), word = (n) => ({ status: "0x1", returnData: V.toHex(n, { size: 32 }) });
        if (f === "0x4d2301cc") return word(eth);
        if (f === "0x70a08231") return word(c.from ? 0n : low(c.data).endsWith("1ab0b1") ? nowhere : 1000n);
        if (f === "0xa9059cbb") { nowhere += BigInt(`0x${c.data.slice(-64)}`) - (short ? 1n : 0n); return word(1n); }
        if (c.value || ![CAL.router, UNI, PROXY].some((r) => same(c.to, r))) return word(1n);
        tried.push(form(c)); const paid = sales[form(c)];
        if (!paid) return { status: "0x0", returnData: "0x90bfb865" };
        eth += paid; return word(1n);
      }) }));
    };
    const t = await T.tryOut(node, route, E / 100n, FEE); return { ...t, tried, asked };
  };
  const good = (E / 100n) * 9n / 10n, SWAP1 = "swap first", SWAP2 = "swap first, Permit2", PAY1 = "pay first", PAY2 = "pay first, Permit2", all = { [SWAP1]: good, [SWAP2]: good, [PAY1]: good, [PAY2]: good };
  const first = await run(one, all); assert.deepEqual([first.tried, first.asked], [[SWAP1], 2]); assert.equal(first.route, one, "the way as it came: swap first, pay afterwards");
  const second = await run(one, { [SWAP2]: good, [PAY2]: good }); assert.deepEqual([second.tried, second.asked], [[SWAP1, SWAP2], 3]); assert.deepEqual(second.route, { ...one, permit2: true });
  const third = await run(one, { [PAY2]: good }); assert.deepEqual([third.tried, third.asked], [[SWAP1, SWAP2, PAY2], 4]); assert.deepEqual(third.route, { ...one, ...FORMS[2] });
  const never = await run(one, {}); assert.deepEqual([never.back, never.no, never.asked], [null, "refused", 4]); assert.deepEqual(T.worthUsing([never]), []);
  // a way of Uniswap's is played in the forms it always was, with as many questions, wherever one of them sells (`taxed`: as the page marks it)
  const uni = { via: "uni", token: IINK, hops: [iink], taxed: true }, a = await run(uni, all), b = await run(uni, { [PAY2]: good, [SWAP1]: good }), c = await run(uni, { [PAY1]: good, [PAY2]: (good * 11n) / 10n, [SWAP1]: 2n * good }, true);
  assert.deepEqual([a.tried, a.asked], [[PAY1], 2]); assert.equal(a.route, uni); assert.deepEqual([b.tried, b.asked], [[PAY1, PAY2], 3]); assert.deepEqual(b.route, { ...uni, permit2: true });
  assert.deepEqual([c.tried, c.asked], [[PAY1, PAY2], 3], "one that arrives short is not asked about a third time"); assert.deepEqual(c.route, { ...uni, permit2: true });
  // and once more where both are refused: EQUI, INKCHAN, INKCOME and GRDG, on Uniswap, sell in no other form (2026-12-24)
  const d = await run(uni, { [SWAP1]: good, [SWAP2]: good }); assert.deepEqual([d.tried, d.asked], [[PAY1, PAY2, SWAP1], 4]); assert.deepEqual(d.route, { ...uni, after: true }); assert.equal(d.no, "");
  const v3 = await run({ ...uni, hops: [{ v: 3, pool: UNI, a: R.WETH, b: IINK, fee: 500 }] }, {}); assert.deepEqual([v3.tried, v3.asked], [["v3", "v3, Permit2"], 3], "a v3 pool takes its money in one order only");
});

// ── Whole presses ───────────────────────────────────────────────────────────────────────────────────────────────────
const EXECUTE = V.parseAbi(["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"]);
/** Ink with Calamari on it. Its router does what its verified source says. A token is let into the manager only once the swap it pays
 *  for has been done, as 9 of the 12 want it (`C.strict`). `C.takes`: the most tokens that a pool takes of one sale. Each pool pays
 *  along x * y = k, less 3%. */
async function withCalamari() {
  const C = await makeInk(), get = (m, ...k) => m.get(k.map(low).join(":")) ?? 0n, pools = new Map([[C_.poolId(iink.key), [1_000n * E, 10n ** 9n * E]], [C_.poolId(sentry.key), [1_000n * E, 10n ** 9n * E]], [C_.poolId(gm.key), [10n ** 9n * E, 10n ** 9n * E]]]);
  C.strict = true; C.takes = null; C.says = new Map(); // (a pool's number: tokens for one ETH, a price that it states and does not trade at, whatever is traded)
  for (const [t, symbol] of [[IINK, "IINK"], [SENTRY, "SENTRY"], [GM, "GM"]]) { C.token(t, { symbol }); C.setTok(CAL.manager, 10n ** 9n * E, t); }
  C.setEth(CAL.manager, 5_000n * E); C.setEth(ME, 40n * E); C.setEth(SITE, 0n);
  const stands = (x, id) => x.S.own.get(`calamari:${id}`) ?? pools.get(id);
  C.put(CAL.manager, [], {}); C.put(FEE_ROUTER, V.parseAbi(["function appFeeBps() view returns (uint16)", "function feeRecipient() view returns (address)"]), { appFeeBps: () => 30, feeRecipient: () => SITE });
  C.put(CAL.view, V.parseAbi(["function getSlot0(bytes32) view returns (uint160,int24,uint24,uint24)", "function getLiquidity(bytes32) view returns (uint128)"]), { getSlot0: ([id], x) => { const [a, b] = stands(x, id); return [BigInt(Math.round(Math.sqrt(C.says.get(id) ?? Number(b) / Number(a)) * 2 ** 48)) << 48n, 0, 0, 0]; }, getLiquidity: () => 10n ** 24n });
  C.put(CAL.router, EXECUTE, { execute: ([codes, inputs, deadline], x) => {
    const it = CAL.router, due = new Map(), nil = (t) => same(t, R.ETH), whom = (a) => (same(a, CALLER) ? x.from : same(a, ITSELF) ? it : a), holds = (t, a = it) => (nil(t) ? get(x.S.eth, a) : get(x.S.bal, t, a)), owe = (t, n) => due.set(low(t), (due.get(low(t)) ?? 0n) + n);
    const give = (t, from, to, n) => { if (n <= 0n || same(from, to)) return; if (!nil(t)) return C.move(x, t, from, to, n); if (holds(t, from) < n) throw new Revert(); x.S.eth.set(low(from), holds(t, from) - n); x.S.eth.set(low(to), holds(t, to) + n); };
    x.use(60_000n); if (deadline < BigInt(Math.floor(Date.now() / 1000))) throw new Revert("execution reverted", "0x5bf6f916");
    list(codes).forEach((code, i) => {
      if (code === "06") { const [t, to, bps] = open(AAU, inputs[i]); return give(t, it, whom(to), (holds(t) * bps) / 10_000n); }
      if (code === "04") { const [t, to, least] = open(AAU, inputs[i]); if (holds(t) < least) throw new Revert("execution reverted", nil(t) ? "0x6a12f104" : "0x675cae38"); return give(t, it, whom(to), holds(t)); }
      if (code === "0e") { const [a, t, least] = open(AAU, inputs[i]); if (holds(t, a) < least) throw new Revert("execution reverted", "0xa3281672"); return; }
      if (code !== "10") throw new Revert();
      const [acts, bytes] = open(["bytes", "bytes[]"], inputs[i]); let swapped = false;
      list(acts).forEach((act, k) => {
        if (act === "06") {
          const [s] = V.decodeAbiParameters(NEWER, bytes[k]), id = C_.poolId(s.poolKey), [a, b] = stands(x, id), [from, to] = s.zeroForOne ? [s.poolKey.currency0, s.poolKey.currency1] : [s.poolKey.currency1, s.poolKey.currency0];
          assert.deepEqual([s.minHopPriceX36, s.hookData], [0n, "0x"], "a swap in the older form would be read wrongly here");
          const asked = s.amountIn || due.get(low(from)) || 0n, n = !nil(from) && C.takes !== null && asked > C.takes ? C.takes : asked, net = (n * 97n) / 100n, [near, far] = s.zeroForOne ? [a, b] : [b, a], out = (far * net) / (near + net);
          x.use(100_000n); if (out < s.amountOutMinimum) throw new Revert("execution reverted", `0x8b063d73${"0".repeat(128)}`);
          const left = s.zeroForOne ? [a + net, b - out] : [a - out, b + net]; x.S.own.set(`calamari:${id}`, left); owe(from, -n); owe(to, out); swapped = true;
          x.event(CAL.manager, [C_.TOPIC.v4, id, V.pad(it)], V.encodeAbiParameters(["int128", "int128", "uint160", "uint128", "int24", "uint24"].map((type) => ({ type })), [s.zeroForOne ? -n : out, s.zeroForOne ? out : -n, BigInt(Math.round(Math.sqrt(Number(left[1]) / Number(left[0])) * 2 ** 48)) << 48n, 10n ** 24n, 0, 0]));
        } else if (act === "0b") {
          const [t, said, mine] = open(AUB, bytes[k]), n = said === HELD ? holds(t) : said || -(due.get(low(t)) ?? 0n);
          if (!nil(t) && C.strict && !swapped) throw new Revert("execution reverted: TRANSFER_FAILED");
          if (mine) { const [may] = x.S.own.get(["permit", x.from, t, it].map(low).join(":")) ?? [0n]; if (may < n || get(x.S.allow, t, x.from, PERMIT2) < n) throw new Revert("execution reverted: TRANSFER_FROM_FAILED"); }
          give(t, mine ? x.from : it, CAL.manager, n); owe(t, n);
        } else if (act === "0e") { const [t, to] = open(AAU, bytes[k]), n = due.get(low(t)) ?? 0n; give(t, CAL.manager, whom(to), n); owe(t, -n); } else throw new Revert();
      });
      if ([...due.values()].some((n) => n !== 0n)) throw new Revert("execution reverted", "0x5212cba1");
    });
  } });
  C.inRouter = () => [C.eth(CAL.router), ...[IINK, SENTRY, GM, WETH].map((t) => C.tok(CAL.router, t))];
  return C;
}
const EMPTY = [0n, 0n, 0n, 0n, 0n], press = async (side, amount, routes, o = {}) => (await app("lib/inkpad/swap/client.ts")).trade({ side, amount, routes, slippageBps: () => 100, ...o });
const quoted = async (side, amount, routes, o = {}) => (await app("lib/inkpad/swap/client.ts")).quoteOf(routes, { side, amount, who: ME, ...o });

for (const [name, w] of [["straight", one], ["through SENTRY", two]]) test(`a buy and two sales ${name}: one confirmation each and one allowance before the first sale, plain ETH both ways, the site's fee in ETH`, async () => {
  const C = await withCalamari(), t = w.token, q = await quoted("buy", E, [w]);
  assert.ok(q.out > 0n && q.impactBps !== null && q.used === E); const had = C.eth(ME);
  const b = await press("buy", E, [w]); await calm();
  assert.deepEqual(wallet.asked.map((a) => [a.to, a.value]), [[CAL.router, E]]); assert.equal(C.tok(ME, t), b.tokens); assert.equal(b.tokens, q.out, "what was played is what came"); assert.equal(b.eth, E);
  assert.equal(C.eth(SITE), (E * 30n) / 10_000n); assert.ok(had - C.eth(ME) - E < E / 1000n, "nothing but the network's fee on top"); assert.deepEqual(C.inRouter(), EMPTY);
  // the trade as the page writes it into its list, out of the receipt: the wallet's own, and not the router's
  const [row, ...more] = C_.rowsIn({ hash: b.hash, from: ME, time: b.time, logs: b.receipt.logs }, t, [C_.marketOf(w, 18, dec)]); assert.equal(more.length, 0); assert.equal(row.side, "buy"); assert.equal(row.trader, low(ME)); assert.ok(Math.abs(row.tokenAmount / (Number(b.tokens) / 1e18) - 1) < 1e-9);
  wallet.asked.length = 0; const half = b.tokens / 2n, fee = C.eth(SITE), before = C.eth(ME), s = await press("sell", half, [w]); await calm();
  assert.deepEqual(wallet.asked.map((a) => low(a.to)), [low(t), low(PROXY)], "allowed once, then sold"); assert.equal(C.tok(ME, t), b.tokens - half); assert.ok(C.allow(ME, PROXY, t) > 10n ** 60n);
  const cut = C.eth(SITE) - fee; assert.ok(s.eth > 0n); assert.equal(cut, ((s.eth + cut) * 30n) / 10_000n, "0.3% of what the pool paid"); assert.ok(before + s.eth - C.eth(ME) < E / 1000n); assert.equal(C.weth(ME), 0n); assert.equal(C.weth(SITE), 0n); assert.deepEqual(C.inRouter(), EMPTY);
  wallet.asked.length = 0; await press("sell", C.tok(ME, t), [w]); await calm(); assert.deepEqual(wallet.asked.map((a) => a.to), [PROXY], "every later sale is one confirmation"); assert.equal(C.tok(ME, t), 0n); assert.deepEqual(C.inRouter(), EMPTY);
});

test("a price that moves past the slippage: the trade is turned back as a whole, both ways", async () => {
  const C = await withCalamari(), first = await press("buy", E, [one]); await press("sell", first.tokens / 10n, [one]); await calm();
  // (somebody else is quicker: the pool holds a tenth less of what is about to be paid out)
  const worse = (i) => { const id = C_.poolId(iink.key), now = [...C.state().own.get(`calamari:${id}`)]; now[i] = (now[i] * 9n) / 10n; C.state().own.set(`calamari:${id}`, now); };
  for (const [side, amount, i] of [["buy", E, 1], ["sell", first.tokens / 2n, 0]]) {
    const held = C.tok(ME, IINK), eth = C.eth(ME); wallet.says = (q, send) => { worse(i); return send(); };
    await assert.rejects(press(side, amount, [one]), /The price moved past your slippage limit/, side); await calm();
    assert.equal(C.tok(ME, IINK), held); assert.ok(eth - C.eth(ME) < E / 1000n, "only the network's fee is gone"); assert.deepEqual(C.inRouter(), EMPTY); wallet.says = null;
  }
});

test("a pool that takes only a part of a sale: it is no sale before the wallet opens, and what is left over when it lands comes back to the seller", async () => {
  const C = await withCalamari(), { tokens } = await press("buy", E, [one]); await calm();
  C.takes = tokens / 3n; await assert.rejects(press("sell", tokens, [one]), /does not hold enough for this amount/); assert.equal(wallet.asked.length, 1, "the wallet was asked for the buy only");
  // a hair less while it lands (within the slippage): nothing of it may stay in the router, for anybody could take it
  C.takes = null; wallet.says = (q, send) => { if (same(q.to, PROXY)) C.takes = (tokens * 995n) / 1000n; return send(); };
  const s = await press("sell", tokens, [one]); await calm();
  assert.equal(C.tok(ME, IINK), tokens - (tokens * 995n) / 1000n); assert.equal(s.tokens - C.tok(ME, IINK), (tokens * 995n) / 1000n); assert.deepEqual(C.inRouter(), EMPTY);
});

test("a wallet that allowed Uniswap's router in Permit2 has not allowed Calamari's: it is asked for the one allowance, and for no second one", async () => {
  const C = await withCalamari(), { tokens } = await press("buy", E, [one]); await calm(); C.setAllow(ME, PERMIT2, V.maxUint256, IINK);
  const permit = (router) => C.state().own.set(["permit", ME, IINK, router].map(low).join(":"), [O.ALLOW_MAX, Math.floor(Date.now() / 1000) + 9_000_000]);
  permit(UNI); assert.equal((await quoted("sell", tokens / 4n, [one])).permit2, false);
  wallet.asked.length = 0; await press("sell", tokens / 4n, [one]); await calm(); assert.deepEqual(wallet.asked.map((a) => low(a.to)), [low(IINK), low(PROXY)]);
  // one that has allowed Calamari's there, and not the short way, sells without being asked for anything more
  C.setAllow(ME, PROXY, 0n, IINK); permit(CAL.router); wallet.asked.length = 0;
  await press("sell", tokens / 4n, [one]); await calm(); assert.deepEqual(wallet.asked.map((a) => a.to), [CAL.router]); assert.deepEqual(C.inRouter(), EMPTY);
});

test("a pool that states another price than it trades at does not decide what a trade costs: the token's own pool does, where it brings nearly as much", async () => {
  const C = await withCalamari(), side = hop(R.ETH, IINK, 8_388_608, 60, "0x50ec7cfc00000000000000000000000000001234"), id = C_.poolId(side.key), own = { ...one, main: true }, odd = way(IINK, [side]);
  // `more`: so many times the tokens (for a sale: the ETH) of the token's own pool, which gives a million for an ETH. `says`: how many millions this one states
  C.setEth(ME, 1_000n * E);
  const stand = (more, says, sale = false) => { C.state().own.set(`calamari:${id}`, sale ? [BigInt(Math.round(1e6 * more)) * E / 1000n, 10n ** 9n * E] : [1_000n * E, BigInt(Math.round(1e9 * more)) * E]); C.says.set(id, says * 1e6); };
  const best = async (side_, amount, ways = [own, odd]) => { const q = await quoted(side_, amount, ways); return { odd: R.routeId(q.route) === R.routeId(odd), lost: 1 - (1 - q.impactBps / 10_000) * (1 - q.feesBps / 10_000), q }; };
  // $THINK, 2026-12-25: 0.07% more tokens than its own pool, and by the price it states 69% would be gone. The box blocked a buy that lost 1.6%
  stand(1.0007, 3.2); let b = await best("buy", E); assert.equal(b.odd, false); assert.ok(b.lost < 0.04, `${b.lost}`);
  assert.equal((await best("buy", E, [odd, own])).odd, false, "in whatever order they come");
  // $IMG, the same day: the other way round, a price that hides what the trade costs
  stand(1.0007, 0.82); assert.ok((await best("buy", 200n * E, [odd])).lost < 0.02); b = await best("buy", 200n * E); assert.equal(b.odd, false); assert.ok(b.lost > 0.18, `${b.lost}`);
  stand(1.0007, 0.3, true); assert.ok((await best("sell", 1_000_000n * E, [odd])).lost > 0.6); b = await best("sell", 1_000_000n * E); assert.equal(b.odd, false, "a sale as well"); assert.ok(b.lost < 0.04, `${b.lost}`);
  // a pool that brings clearly more is taken all the same, and one that says what it does as soon as it brings a hair more
  stand(1.05, 3.2); assert.equal((await best("buy", E)).odd, true); stand(1.0007, 1); assert.equal((await best("buy", E)).odd, true); stand(0.9, 3.2); assert.equal((await best("buy", E)).odd, false);
  // nobody knows which pool is the token's own, or that one does not answer: the best answer, as ever
  stand(1.0007, 3.2); assert.equal((await best("buy", E, [one, odd])).odd, true); assert.equal((await best("buy", E, [{ ...own, hops: [hop(R.ETH, IINK, 500, 10, "0x00000000000000000000000000000000000000aa")] }, odd])).odd, true);
  // the page says which one it is, as far as it knows: by its number, and by whose pools they are
  const trials = [odd, one].map((route) => ({ route, buys: true, back: 0.95, no: "" })), main = { pool: C_.poolId(iink.key), at: CAL.manager };
  assert.deepEqual(T.worthUsing(trials, main), [odd, own]); assert.deepEqual(T.worthUsing(trials), [odd, one]); assert.deepEqual(T.worthUsing(trials, null), [odd, one]); assert.deepEqual(T.worthUsing(trials, { ...main, pool: `0x${"7".repeat(64)}` }), [odd, one]);
  // a whole press goes the same way as the figure
  wallet.asked.length = 0; await press("buy", E, [own, odd]); await calm(); assert.equal(wallet.asked.length, 1); assert.equal(low(inside(parts(wallet.asked[0]).inputs[1]).swaps[0].poolKey.hooks), low(iink.key.hooks));
});

test("the page's test trade plays a way there and back before the box opens, and the better of two ways is taken", async () => {
  const C = await withCalamari(), { testWays } = await app("lib/inkpad/swap/client.ts"), [t] = await testWays([{ ...one, taxed: true }], E / 100n);
  assert.equal(t.buys, true); assert.ok(t.back > 0.9 && t.back < 0.95, `${t.back}: 3% on each way and 0.3% of the site`); assert.equal(t.route.house, "calamari"); assert.equal(t.route.permit2, undefined);
  assert.equal(wallet.asked.length, 0, "nothing is sent for it"); assert.deepEqual(T.worthUsing([t]), [t.route]);
  // a token that would be let in before the swap as well gets on with the same form
  C.strict = false; assert.ok((await testWays([one], E / 100n))[0].back > 0.9);
  // a figure for somebody who holds none of it, or has not connected a wallet
  for (const who of [ME, undefined]) { const q = await quoted("sell", 1_000n * E, [one], { who }); assert.equal(q.lent, true); assert.ok(q.out > 0n); }
});
