// What went wrong for a person who trades on INK Launcher, found in the second look of 2026-12-23, and must not come back. The real
// trade box, its engine and the payment from another chain run in the made-up world of inkpad-launchfix-world.mjs: no network, no
// key, nothing signed. This file adds what a trade needs to it: Uniswap's router, its two ways to a seller's tokens (the contract
// that takes them with one allowance, and Permit2), two kinds of pool, a curve, Relay.
// INK_WEB names another copy of the web folder, to see a test fail on the code from before a fix.
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import * as Loader from "node:module";
import { after, afterEach, test } from "node:test";
import * as V from "viem";
import * as World from "./inkpad-launchfix-world.mjs";
export * from "./inkpad-launchfix-world.mjs";
export { default } from "./inkpad-launchfix-world.mjs";

const { app, all, calm, draw, E, end, HOOK, leave, leaveAll, makeInk, ME, MC3, PAD, pause, refused, Revert, say, skip, store, text, TOKEN, USDC, until, VENUE, wagmiConfig, wallet, WEB, WETH } = World;
// (the same loader once more, with this file as the world: it brings a few stand-ins of its own, below)
Loader.register(new URL("./inkpad-launchfix-hook.mjs?trade", import.meta.url), { data: { web: WEB, world: import.meta.url, plain: { "server-only": "export {}", "next/link": 'export default "a"', "next/image": 'export default "img"', "next/dynamic": `export { late as default } from ${JSON.stringify(new URL("./inkpad-launchfix-world.mjs", import.meta.url).href)};` }, stubs: [
  "react", "react/jsx-runtime", "next/navigation", "wagmi", "wagmi/actions", "@/lib/wagmi", "@/components/Toast", "@/components/ChainProvider", "@/components/ConnectWallet", "@/components/wallet/WalletButton",
  "@/lib/client/wallets/hub", "@/lib/client/wallets/adapters", "@/lib/client/referral", "@/lib/client/visibleInterval", "@/lib/inkpad/logoFile", "@/components/inkpad/InkToken",
] } });

/** The part of the app that comes by itself, after the box (lib/client/sendCode.ts): how often it was asked for, and `cut`: it does not come. */
const later = { asked: 0, cut: false };
Loader.registerHooks?.({ resolve: (spec, ctx, next) => { if (/\/sendCode$/.test(spec)) { later.asked++; if (later.cut) throw new Error("Loading chunk 812 failed."); } return next(spec, ctx); } });

const low = (a) => String(a).toLowerCase(), key = (...a) => a.map(low).join(":"), hx = (n) => V.toHex(BigInt(n));
/** What the wallet's app does about the page's own small questions; `mute`: which of them it leaves without an answer. */
const connector = { id: "wallet", uid: "w1", name: "Wallet", getProvider: async () => ({ request: ({ method }) => (wallet.mute?.(method) ? new Promise(() => {}) : Promise.resolve(method === "eth_chainId" ? hx(wallet.chainId) : [wallet.me])) }) };
export const getAccount = () => ({ ...World.getAccount(), connector }), useAccount = () => ({ ...World.useAccount(), connector });
export const multicall = async (c, p) => { const said = await World.readContracts(c, p); if (p.allowFailure !== false) return said; const bad = said.find((r) => r.status !== "success"); if (bad) throw bad.error; return said.map((r) => r.result); };
/** Every pop-up: { kind, text }. */
const popups = [], pop = (t) => { popups.push(t); };
export const useToast = () => pop, reportTrade = async () => {}, ConnectWallet = () => null, WalletButton = () => null, disconnectAll = () => {}, disconnectNet = () => {}, getGroups = () => [], getGroupsServer = () => [], subscribeDetected = () => () => {}, subscribeHub = () => () => {}, getHub = () => wallet.hub ?? { conns: {} }, getHubServer = () => ({ conns: {} }), openWalletSheet = () => {}, closeWalletSheet = () => {};
Object.assign(globalThis.window, { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval, innerHeight: 900 });
const session = new Map();
globalThis.sessionStorage = { getItem: (k) => session.get(k) ?? null, setItem: (k, v) => { session.set(k, String(v)); }, removeItem: (k) => { session.delete(k); } };
/** Whether the box is on the screen. */
let inView = true;
globalThis.document.getElementById = (id) => (id === "trade-panel" ? { getBoundingClientRect: () => (inView ? { height: 500, top: 100, bottom: 600 } : { height: 500, top: -900, bottom: -400 }) } : null);

// ── What a trade needs on Ink ───────────────────────────────────────────────────────────────────────────────────────
const UNI = "0x112908daC86e20e7241B0927479Ea3Bf935d1fa0", P2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3", PROXY = "0x0000000085E102724e78eCd2F45DC9cA239Affad", VIEW = "0x76Fd297e2D437cd7f76d50F01AfE6160f86e9990", MANAGER = "0x360E68faCcca8cA495c1B759Fd9EEe466db9FB32";
const FEE_ROUTER = "0x260c299FB916F7A68cBD82ff0F1b9aCE02828f7F", SITE = V.getAddress("0xa6274c9b22c127143b201294eddc51c344444444"), V3POOL = V.getAddress("0x00000000000000000000000000000000000003b0"), ZERO = V.zeroAddress;
const OTHER = V.getAddress("0x99c7a1c652ee73379b0292318603de5636187744");
const abi = (...lines) => V.parseAbi(lines), WITHDRAWN = "0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65";
const open = (types, d) => V.decodeAbiParameters(types.map((type) => ({ type })), d);
const UNI_CALL = "function execute(bytes commands,bytes[] inputs,uint256 deadline) payable", PROXY_CALL = "function execute(address router,address token,uint256 amount,bytes commands,bytes[] inputs,uint256 deadline)";
const SWAP = [{ type: "tuple", components: [{ type: "tuple", components: [{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }] }, { type: "bool" }, { type: "uint128" }, { type: "uint128" }, { type: "bytes" }] }];
const keyOf = (t) => (BigInt(t) < BigInt(WETH) ? { currency0: t, currency1: WETH, fee: 0, tickSpacing: 60, hooks: HOOK } : { currency0: WETH, currency1: t, fee: 0, tickSpacing: 60, hooks: HOOK });
const poolWay = (t = TOKEN) => [{ via: "uni", token: t, hops: [{ v: 4, key: keyOf(t) }] }], curveWay = (t = TOKEN) => [{ via: "curve", token: t, pad: PAD, router: FEE_ROUTER }];
const oldPoolWay = (t = TOKEN) => [{ via: "uni", token: t, hops: [{ v: 3, pool: V3POOL, a: t, b: WETH, fee: 10_000 }] }];

/** Ink with everything a trade touches. A pool pays along x * y = k, less 4% in fees; `C.deep`: the ETH in it. A v3 pool takes no more
 *  than `C.room` ETH and leaves the rest where it is; `C.walked`: a trade left the range where its money lies, and its price stands so
 *  many times higher. `C.ends`: the ETH a curve still takes, the rest comes back. `C.line`: what is wrong with a node's line. `C.large`: how a
 *  token treats the sale of more than `over` of it: it keeps `cut` thousandths, or refuses it (`no`). `C.whole`: how often a buy and its sale
 *  some blocks later were played in one question. */
async function makeTrading(o = {}) {
  const C = await makeInk(o), get = (m, k) => m.get(k) ?? 0n;
  C.deep = 1_000_000n * E; C.room = null; C.line = null; C.cut = 40n; C.walked = null; C.ends = null; C.large = null; C.whole = 0;
  const pool = (S, t) => S.own.get(`pool:${low(t)}`) ?? { eth: C.deep, tok: C.deep * C.price };
  const put = (x, t, p) => x.S.own.set(`pool:${low(t)}`, p), left = (S) => (C.room === null ? null : C.room - (S.own.get("taken") ?? 0n)), far = (S) => C.walked !== null && S.own.has("taken");
  const give = (x, t, to, n) => { x.S.bal.set(key(t, MANAGER), get(x.S.bal, key(t, MANAGER)) + n); C.move(x, t, MANAGER, to, n); };
  const buys = (x, t, n) => { const p = pool(x.S, t), net = (n * (1000n - C.cut)) / 1000n, out = (p.tok * net) / (p.eth + net); put(x, t, { eth: p.eth + net, tok: p.tok - out }); return out; };
  const sells = (x, t, n) => { const large = C.large && n > C.large.over ? C.large : null; if (large?.no) throw new Revert("execution reverted: not today"); const p = pool(x.S, t), net = (n * (1000n - (large?.cut ?? C.cut))) / 1000n, out = (p.eth * net) / (p.tok + net); put(x, t, { eth: p.eth - out, tok: p.tok + net }); return out; };
  const root = (S, t, end) => { const p = pool(S, t), up = BigInt(t) < BigInt(WETH), [a, b] = up ? [p.tok, p.eth] : [p.eth, p.tok]; return end ? (up ? 1461446703485210103287273052203988822378723970341n : 4295128740n) : BigInt(Math.round(Math.sqrt(Number(b) / Number(a)) * 2 ** 48)) << 48n; };
  C.token(OTHER, { symbol: "OTHER", name: "Other" });
  C.put(MC3, abi("function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[])", "function getEthBalance(address) view returns (uint256)", "function getBlockNumber() view returns (uint256)", "function getBasefee() view returns (uint256)"), {
    aggregate3: ([calls], x) => calls.map((c) => x.may(c.allowFailure, () => x.raw(c.target, c.callData, 0n))), getEthBalance: ([a], x) => get(x.S.eth, low(a)), getBlockNumber: () => BigInt(C.block().number), getBasefee: () => 1_000_000n, // (what the box asks for the wallet's amounts)
  });
  C.put(VIEW, abi("function getSlot0(bytes32) view returns (uint160,int24,uint24,uint24)", "function getLiquidity(bytes32) view returns (uint128)"), { getSlot0: ([id], x) => [root(x.S, id === C.otherId ? OTHER : TOKEN), 0, 0, 0], getLiquidity: () => 10n ** 24n });
  C.put(V3POOL, abi("function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)", "function liquidity() view returns (uint128)"), { slot0: (_, x) => [far(x.S) ? (BigInt(TOKEN) < BigInt(WETH) ? root(x.S, TOKEN) * C.walked : root(x.S, TOKEN) / C.walked) : root(x.S, TOKEN, left(x.S) === 0n), 0, 0, 0, 0, 0, true], liquidity: (_, x) => (left(x.S) === 0n ? 0n : far(x.S) ? 10n ** 20n : 10n ** 24n) });
  C.put(P2, abi("function approve(address token,address spender,uint160 amount,uint48 expiration)", "function allowance(address user,address token,address spender) view returns (uint160 amount,uint48 expiration,uint48 nonce)"), {
    approve: ([t, s, n, end], x) => { x.use(26_000n); x.S.own.set(key("p2", x.from, t, s), { n, end }); },
    allowance: ([u, t, s], x) => { const a = x.S.own.get(key("p2", u, t, s)); return a ? [a.n, Number(a.end), 0] : [0n, 0, 0]; },
  });
  const now = () => BigInt(Math.floor((C.chainTime?.() ?? Date.now()) / 1000));
  C.put(PROXY, abi(PROXY_CALL), { execute: ([router, t, n, codes, inputs, deadline], x) => { x.use(12_000n); x.call(t, abi("function transferFrom(address,address,uint256) returns (bool)"), "transferFrom", [x.from, router, n]); x.call(router, abi(UNI_CALL), "execute", [codes, inputs, deadline]); } });
  C.put(UNI, abi(UNI_CALL), { execute: ([codes, inputs, deadline], x) => {
    x.use(150_000n);
    if (deadline < now()) throw new Revert("execution reverted", "0x5bf6f916");
    const me = low(x.from), it = low(UNI), who = (a) => (BigInt(a) === 1n ? me : BigInt(a) === 2n ? it : low(a)), eth = (a, n) => x.S.eth.set(a, get(x.S.eth, a) + n), has = (t) => (t === ZERO ? get(x.S.eth, it) : get(x.S.bal, key(t, it))), all = (n, t) => (n === 1n << 255n ? has(t) : n);
    const pay = (t, to, n) => { if (n <= 0n || to === it) return; if (t === ZERO) { eth(it, -n); eth(to, n); } else C.move(x, t, UNI, to, n); };
    const take = (t, n, to = MANAGER) => { // from the seller, through Permit2
      const p = x.S.own.get(key("p2", me, t, UNI));
      if (!p || p.n < n || BigInt(p.end) < now()) throw new Revert("execution reverted", "0xd81b2f2e");
      if (get(x.S.allow, key(t, me, P2)) < n) throw new Revert("execution reverted: TRANSFER_FROM_FAILED");
      C.move(x, t, me, to, n);
    };
    const few = () => new Revert("execution reverted", `0x8b063d73${"0".repeat(128)}`);
    codes.slice(2).match(/../g).forEach((code, i) => {
      const d = inputs[i];
      if (code === "0b") { const n = all(open(["address", "uint256"], d)[1], ZERO); eth(it, -n); x.S.bal.set(key(WETH, it), has(WETH) + n); }
      else if (code === "06") { const [t, to, bps] = open(["address", "address", "uint256"], d); pay(low(t), who(to), (has(low(t)) * bps) / 10_000n); }
      else if (code === "04") { const [t, to, least] = open(["address", "address", "uint256"], d), n = has(low(t)); if (n < least) throw few(); x.use(2_000n); pay(low(t), who(to), n); }
      else if (code === "0c") { const [to, least] = open(["address", "uint256"], d), n = has(WETH); if (n < least) throw few(); x.use(2_000n); if (n > 0n) { x.S.bal.set(key(WETH, it), 0n); eth(it, n); x.event(WETH, [WITHDRAWN, V.pad(it)], V.toHex(n, { size: 32 })); pay(ZERO, who(to), n); } }
      else if (code === "0e") { const [o, t, least] = open(["address", "address", "uint256"], d); if (get(x.S.bal, key(t, o)) < least) throw few(); }
      else if (code === "00") { // a v3 pool: what is beyond its money stays with whoever pays
        const [to, amount, least, way, mine] = open(["address", "uint256", "uint256", "bytes", "bool"], d), a = V.getAddress(way.slice(0, 42)), b = V.getAddress(`0x${way.slice(-40)}`), wants = all(amount, a), free = left(x.S);
        const n = low(a) === low(WETH) && free !== null && wants > free ? free : wants;
        if (mine) take(a, n, V3POOL); else pay(low(a), low(V3POOL), n);
        x.S.own.set("taken", (x.S.own.get("taken") ?? 0n) + n);
        const out = low(a) === low(WETH) ? buys(x, b, n) : sells(x, a, n);
        if (out < least) throw new Revert("execution reverted", "0x849eaf98");
        give(x, b, who(to), out);
      } else if (code === "10") {
        const [acts, parts] = open(["bytes", "bytes[]"], d), a = acts.slice(2).match(/../g), s = V.decodeAbiParameters(SWAP, parts[a.indexOf("06")])[0], [, to] = open(["address", "address"], parts[a.indexOf("0e")]), [t0, t1] = s[0], [from, into] = s[1] ? [t0, t1] : [t1, t0];
        const buy = low(from) === low(WETH), [, paid, mine] = open(["address", "uint256", "bool"], parts[a.indexOf("0b")]), n = s[2] || (mine ? paid : has(low(from)));
        if (mine) take(from, n); else pay(low(from), low(MANAGER), n);
        const out = buy ? buys(x, into, n) : sells(x, from, n);
        if (out < s[3]) throw few();
        give(x, into, who(to), out);
      } else throw new Error(`the made-up router does not know ${code}`);
    });
  } });
  C.put(FEE_ROUTER, abi("function appFeeBps() view returns (uint16)", "function feeRecipient() view returns (address)", "function curveBuy(address,address,uint256,uint256,address,uint256) returns (uint256)", "function curveSell(address,address,uint256,uint256,address,uint256) returns (uint256)"), {
    appFeeBps: () => 30, feeRecipient: () => SITE,
    curveBuy: ([, t, n, least, to], x) => { x.use(260_000n); x.pull(WETH, n); const cut = (n * 30n) / 10_000n, takes = C.ends !== null && C.ends < n - cut ? C.ends : n - cut, out = (takes * C.price * 99n) / 100n; if (out < least) throw new Revert("execution reverted", "0x7dd37f70"); C.move(x, WETH, FEE_ROUTER, SITE, cut); if (takes < n - cut) C.move(x, WETH, FEE_ROUTER, to, n - cut - takes); give(x, t, to, out); return out; },
    curveSell: ([, t, n, least, to], x) => { x.use(260_000n); x.pull(t, n); const all = (n * 99n) / (C.price * 100n), out = all - (all * 30n) / 10_000n; if (out < least) throw new Revert("execution reverted", "0x7dd37f70"); give(x, WETH, to, out); return out; },
  });
  C.put(VENUE, abi("function pad() view returns (address)", "function quote() view returns (address)", "function hook() view returns (address)", "function poolManager() view returns (address)", "function feeRouter() view returns (address)", "function keyOf(address) view returns ((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks))"), { pad: () => PAD, quote: () => WETH, hook: () => HOOK, poolManager: () => MANAGER, feeRouter: () => FEE_ROUTER, keyOf: ([t]) => keyOf(t) });
  C.row.virtualBase = 5n * E; C.row.virtualToken = 5n * E * C.price; C.api["/api/relay"] = { chains: [{ key: "ink", chainId: 57073, label: "Ink", relay: true }] };
  // a question that plays a trade: one call after another, on the balances it is given, and all of it is forgotten again
  const play = ([{ blockStateCalls: blocks }]) => {
    const S = C.state(), real = { ...S };
    if (blocks.length > 1) C.whole++;
    Object.assign(S, structuredClone(real));
    try { return { result: blocks.map((b, i) => {
      for (const [a, set] of Object.entries(b.stateOverrides ?? {})) if (set.balance) S.eth.set(low(a), BigInt(set.balance));
      const calls = b.calls.map((c) => { const r = C.run(c); if (r.ok) Object.assign(S, r.next); return r.ok ? { status: "0x1", gasUsed: hx(r.used), returnData: r.data, logs: [] } : { status: "0x0", gasUsed: hx(r.used), returnData: r.error.data ?? "0x", logs: [], error: { code: 3, message: r.error.message, data: r.error.data } }; });
      return { number: hx(Number(C.block().number) + 1 + i), timestamp: hx(now() + 1n + BigInt(i)), calls };
    }) }; } finally { Object.assign(S, real); }
  };
  // what a node hands out of a transaction: the call it carries (a smart account's stands inside its carrier's)
  const pay = C.pay, sent = new Map(), carried = ([h]) => { const tx = sent.get(h); return tx ? { result: { hash: h, from: tx.by ?? tx.from, to: tx.to, input: tx.by ? `0x765e827f${"0".repeat(64)}${tx.data.slice(2)}` : tx.data } } : undefined; };
  C.pay = (tx) => { const h = pay(tx); sent.set(h, tx); return h; };
  C.fault = (m, host, p) => C.line?.(m, host, p) ?? (m === "eth_simulateV1" ? play(p) : m === "eth_getTransactionByHash" ? carried(p) : undefined);
  C.setEth(ME, 40n * E); wallet.hub = null; wallet.mute = null; popups.length = 0; session.clear(); inView = true;
  return C;
}

// ── The box, and a person in front of it ────────────────────────────────────────────────────────────────────────────
const box = (props = {}) => draw("components/inkpad/InkTradeBox.tsx", "InkTradeBox", { token: TOKEN, symbol: "PROOF", decimals: 18, supply: 1e9, price: 1e-6, ethUsd: 2500, own: true, taxBps: 300, ways: poolWay(props.token), onDone: () => {}, ...props });
const field = (h) => all(h).find((e) => e.props?.id === "trade-amount"), typing = async (h, v) => { field(h).props.onChange({ target: { value: v } }); await pause(20); };
const go = (h) => all(h).find((e) => e.props?.["data-ink-trade-go"] !== undefined), words = (n) => text(n).replace(/\s+/g, " ").trim();
const state = (h) => all(h).find((e) => e.props?.id === "trade-panel")?.props["data-priced"], priced = (h) => until(() => state(h) === "yes", () => `a figure (${state(h)}): ${words(h).slice(0, 300)}`, 20_000);
const told = (h) => words(all(h).find((e) => e.props?.["data-ink-told"] !== undefined));
/** The finger comes down on the button and leaves it again a tenth of a second later. */
async function tap(h, ms = 100) {
  const b = await until(() => { const b = go(h); return b && !b.props.disabled ? b : null; }, () => `the button (${words(go(h))})`, 20_000);
  b.props.onPointerDown?.({}); await pause(ms); go(h).props.onClick?.({}); await pause(20);
}
/** A trade that loses a lot: the first press only turns the button's words, the second one a moment later sends it. */
async function twice(h) { const n = wallet.asked.length; await tap(h); assert.match(words(go(h)), /^(Buy|Sell) anyway, lose /); assert.equal(wallet.asked.length, n, "the first press asked the wallet"); await pause(900); await tap(h); }
/** The box with an amount in it that has its figure. */
async function ready(C, amount = "1", props) { const h = await box(props); await pause(500); await typing(h, amount); await priced(h); return h; }
const bought = (C) => C.log.filter((l) => l.ok && (l.name === "execute" || l.name === "curveBuy")).length;
const ends = (h) => until(() => told(h) || popups.length, () => `an end (${words(go(h))})`, 60_000);

afterEach(async () => { wallet.takes = 0; wallet.says = null; wallet.mute = null; wallet.hub = null; wallet.chainId = 57073; await calm(); leaveAll(); });
after(end);

// ── The code that only sending needs ────────────────────────────────────────────────────────────────────────────────
// (this one is first: that part of the page is fetched once, and all the tests below have it)
test("the part of the page that sends does not come: the box says so and asks no wallet, and the next press sends the trade", async () => {
  later.cut = true; const C = await makeTrading(), h = await ready(C); assert.ok(later.asked > 0, "it comes by itself, before anybody presses");
  await tap(h); await ends(h); assert.equal(told(h), "A part of this page could not be loaded, so nothing was sent. Reload the page and try again."); assert.equal(wallet.asked.length, 0);
  later.cut = false; await tap(h); await until(() => bought(C), "the trade", 30_000); assert.equal(wallet.asked.length, 1);
});

test("the box is drawn without the code that only sending needs", () => {
  const SENDS = /^(sendTransaction|writeContract|deployContract|sendCalls|prepareTransactionRequest|simulateContract|waitForTransactionReceipt|useSendTransaction|useWriteContract|useWaitForTransactionReceipt)\b/, seen = new Set(), found = [];
  const file = (from, spec) => { const at = spec.startsWith("@/") ? path.join(WEB, spec.slice(2)) : spec.startsWith(".") ? path.resolve(path.dirname(from), spec) : null; return at && [".ts", ".tsx", "/index.ts", "/index.tsx"].map((e) => at + e).find(existsSync); };
  const walk = (f) => {
    if (seen.has(f)) return; seen.add(f);
    for (const [, names, spec] of readFileSync(f, "utf8").matchAll(/^(?:import|export)\s+(?!type\b)(?:([\w$*\s{},]*?)\s*from\s*)?["']([^"']+)["']/gm)) {
      const real = (names ?? "").replace(/[{}]/g, "").split(",").map((n) => n.trim()).filter((n) => n && !n.startsWith("type ")), to = file(f, spec);
      if (names?.trim().startsWith("{") && !real.length) continue; // (types alone)
      if (to) walk(to); else if (/^(wagmi|@wagmi|viem)/.test(spec)) for (const n of real) if (SENDS.test(n)) found.push(`${path.relative(WEB, f)}: ${n}`);
    }
  };
  walk(path.join(WEB, "components/inkpad/InkTradeBox.tsx")); assert.ok(seen.size > 60, `only ${seen.size} files`); assert.deepEqual(found, []);
});

// ── Money that a pool does not take ─────────────────────────────────────────────────────────────────────────────────
test("a buy that is larger than a pool's money: the box says how much it takes, warns, and nothing stays in the router", async () => {
  const C = await makeTrading(); C.deep = 10n * E; C.room = 4n * E;
  let trade = null; const h = await ready(C, "20", { ways: oldPoolWay(), onDone: (t) => { trade = t; } }), page = words(h);
  assert.match(page, /This pool takes only 4\.00\d* ETH\. That is what you pay\./);
  assert.match(page, /You pay \$10,010\.00 and get about \$6,9\d\d\.\d\d worth of \$PROOF\. An amount this large moves the price against you\./);
  const had = C.eth(ME); await twice(h); await until(() => trade, "the end", 30_000); await calm();
  const paid = wallet.asked.at(-1).value;
  assert.ok(paid >= 4n * E && (paid * 997n) / 1000n < 4n * E, `the wallet was asked for ${paid}`);
  assert.equal(C.weth(UNI), 0n); assert.equal(C.eth(UNI), 0n); assert.equal(trade.eth, paid);
  assert.ok(had - C.eth(ME) - paid < E / 1000n, "only the network's fee on top");
});

test("a pool whose money shrinks while a buy lands: the rest comes back in the same transaction, and the trade counts what was spent", async () => {
  const C = await makeTrading(); C.room = 100n * E;
  let trade = null; const h = await ready(C, "10", { ways: oldPoolWay(), onDone: (t) => { trade = t; } });
  wallet.says = (q, send) => { C.room = (9_990n * E) / 1000n - E / 25n; return send(); }; // (somebody else was quicker: a bit less than 10 ETH is left, the site's fee is off it)
  const had = C.eth(ME); await tap(h); await until(() => trade, () => `the end: ${told(h)}`, 30_000); await calm();
  assert.equal(C.weth(UNI), 0n, "what stays in the router belongs to whoever calls it next"); assert.equal(C.eth(UNI), 0n);
  const spent = had - C.eth(ME);
  assert.ok(spent < 10n * E - E / 100n, "a part came back"); assert.ok(spent - trade.eth < E / 1000n && trade.eth < 10n * E, `counted ${trade.eth}, spent ${spent}`);
});

test("every coin that a v3 pool may leave in the router is sent back to the buyer; ways without one stay as they were, to the last byte", async () => {
  const R = await app("lib/inkpad/swap/route.ts"), W = await app("lib/inkpad/swap/ways.ts");
  const parts = (way, side) => {
    const c = R.callOf(way, { side, amount: E, minOut: 5n, fee: { bps: 30, recipient: SITE }, deadline: 1_900_000_000n, who: ME }), short = c.to === PROXY, args = V.decodeFunctionData({ abi: abi(short ? PROXY_CALL : UNI_CALL), data: c.data }).args.slice(short ? 3 : 0);
    assert.equal(short, side === "sell" && !way.permit2); return args[0].slice(2).match(/../g).map((x, i) => [x, args[1][i]]);
  };
  const back = (p) => p.map(([c, d]) => (c === "04" ? open(["address", "address", "uint256"], d) : c === "0c" ? [WETH, ...open(["address", "uint256"], d)] : null)).filter((x) => x && [1n, BigInt(ME)].includes(BigInt(x[1])) && x[2] === 0n).map((x) => low(x[0]));
  const v3 = (a, b, n) => ({ v: 3, pool: V.getAddress(V.pad(hx(n), { size: 20 })), a, b, fee: 500 });
  const one = { via: "uni", token: TOKEN, hops: [v3(TOKEN, WETH, 1)] }, two = { via: "uni", token: TOKEN, hops: [v3(WETH, USDC, 1), v3(USDC, TOKEN, 2)] }, mixed = W.wayThrough(TOKEN, { v: 3, pool: V3POOL, a: TOKEN, b: W.USDG, fee: 500 });
  assert.deepEqual(back(parts(one, "buy")), [low(WETH)]); assert.deepEqual(back(parts(mixed, "buy")), [low(W.USDG)]); assert.deepEqual(back(parts(two, "buy")).sort(), [low(WETH), low(USDC)].sort());
  assert.deepEqual(back(parts({ ...two, permit2: true }, "sell")), [low(USDC)], "through Permit2 a pool takes a seller's tokens out of the wallet itself, the coin in the middle can stay behind"); assert.deepEqual(back(parts({ ...one, permit2: true }, "sell")), []);
  assert.deepEqual(back(parts(two, "sell")).sort(), [low(USDC), low(TOKEN)].sort(), "with one allowance the tokens are in the router first"); assert.deepEqual(back(parts(one, "sell")), [low(TOKEN)]);
  assert.deepEqual(back(parts(poolWay()[0], "buy")), []); assert.deepEqual(parts(poolWay()[0], "buy").map(([c]) => c), ["06", "0b", "10"], "the site's fee leaves as ETH, before the pool");
});

test("a trade that walks out of the range where a pool's money lies: the box says what it costs and warns, and \"Fees\" are the fees", async () => {
  const C = await makeTrading(); C.deep = 6n * E; C.cut = 10n; C.walked = 5n;
  const h = await ready(C, "3", { ways: oldPoolWay(), own: false, taxBps: 0 });
  assert.match(words(h), /You pay \$7,500\.00 and get about \$4,9\d\d\.\d\d worth of \$PROOF\. An amount this large moves the price against you\./); assert.equal(words(all(h).find((e) => e.props?.["data-fee-total"] !== undefined)), "1.3%");
});

// ── The wallet sends, and its answer is an error ────────────────────────────────────────────────────────────────────
const lostLine = () => new Error("Failed to fetch"), says = () => [told, (h) => popups.map((p) => p.text).join(" / ")];
/** Everything the page has said so far: the line under the button and the pop-ups. */
const heard = (h) => says().map((f) => f(h)).filter(Boolean).join(" | ");
for (const [name, spoil] of [
  ["and the line is fine", (C) => { wallet.says = (q, send) => { send(); throw lostLine(); }; }],
  ["and Ink cannot be reached for ten seconds", (C) => { wallet.takes = 1_500; wallet.says = (q, send) => { send(); const end = Date.now() + 10_000; C.line = () => (Date.now() < end ? "away" : undefined); throw lostLine(); }; }],
  ["and the page slept meanwhile: its count of the wallet's transactions comes when the trade is in a block already", (C) => { let asleep = true; const real = globalThis.fetch; globalThis.fetch = async (u, i) => { if (String(i?.body).includes("eth_getTransactionCount")) while (asleep) await pause(50); return real(u, i); }; wallet.says = async (q, send) => { send(); await pause(3_000); asleep = false; throw lostLine(); }; }],
  ["and no node counts the wallet's transactions", (C) => { C.line = (m) => (m === "eth_getTransactionCount" ? "busy" : undefined); wallet.says = async (q, send) => { send(); await pause(1_500); throw lostLine(); }; }],
  ["and it is a smart account, whose own count stands still", (C) => { wallet.by = V.getAddress("0x00000000000000000000000000000000000ca44e"); C.line = (m) => (m === "eth_getTransactionCount" ? { result: "0x1" } : undefined); wallet.says = (q, send) => { send(); throw lostLine(); }; }],
]) test(`the wallet sends the buy and answers with an error, ${name}: the buy is found and told, never "not sent"`, async () => {
  const C = await makeTrading(); let trade = null; const h = await ready(C, "1", { onDone: (t) => { trade = t; } });
  spoil(C); await tap(h); await ends(h);
  assert.match(heard(h), /^Bought [\d,]+(\.\d+)? \$PROOF · confirmed$/); assert.equal(bought(C), 1);
  assert.equal(trade.hash, C.log.find((l) => l.name === "execute").hash); assert.equal(field(h).props.value, "", "nothing stands there to be pressed again");
});

test("the wallet's answer is an error and nobody can say what it did: that is what the box says, and not \"nothing was sent\"", async () => {
  const C = await makeTrading(), h = await ready(C);
  wallet.says = () => { C.line = () => "away"; throw lostLine(); };
  await tap(h); await until(() => /Checking if it was sent/.test(words(go(h))), "the button says what it is doing", 5_000); await skip(28_000); await ends(h);
  assert.equal(told(h), "Your wallet may have sent this trade. Look at the trades before you press again."); assert.doesNotMatch(heard(h), /[Nn]othing was sent/);
});

test("a smart account's wallet answers with an error and nothing of it is seen: its own count proves nothing, so the box does not say \"nothing was sent\"", async () => {
  const C = await makeTrading(), h = await ready(C); C.line = (m, host, p) => (m === "eth_getCode" && low(p[0]) === low(ME) ? { result: `0xef0100${"ab".repeat(20)}` } : undefined);
  wallet.says = () => { throw lostLine(); };
  await tap(h); await ends(h); assert.equal(told(h), "Your wallet may have sent this trade. Look at the trades before you press again."); assert.doesNotMatch(heard(h), /[Nn]othing was sent/);
});

test("another amount is typed: words about a trade that was never sent go, those about one that may have been sent stay", async () => {
  const C = await makeTrading(), h = await ready(C);
  wallet.says = () => { throw lostLine(); }; await tap(h); await ends(h); assert.match(told(h), /Nothing was sent\. Try again\.$/); popups.length = 0;
  await typing(h, "0.2"); assert.equal(told(h), "", "it was about the amount before"); await until(() => state(h) === "yes", "its figure", 20_000);
  wallet.says = () => { C.line = () => "away"; throw lostLine(); };
  await tap(h); await skip(28_000); await ends(h); const said = "Your wallet may have sent this trade. Look at the trades before you press again."; assert.equal(told(h), said);
  await typing(h, "0.3"); assert.equal(told(h), said); C.line = null; wallet.says = null;
});

test("the wallet's answer is an error and it sent nothing: the box says so once Ink has been asked", async () => {
  const C = await makeTrading(), h = await ready(C), at = Date.now();
  wallet.says = () => { throw lostLine(); };
  await tap(h); await ends(h);
  assert.match(told(h), /Nothing was sent\. Try again\./); assert.ok(Date.now() - at > 5_000, "a wallet may send a moment after its error"); assert.equal(C.log.length, 0);
  wallet.says = null; await priced(h); popups.length = 0; await tap(h); await until(() => popups.length, "the second press"); assert.match(heard(h), /Bought/); assert.equal(bought(C), 1);
});

test("Ink's first node is silent: \"Bought\" comes as soon as another one has the trade", async () => {
  const C = await makeTrading(); C.line = (m, host) => (host.startsWith("rpc-gel") ? { lost: true } : undefined);
  const h = await ready(C); let answered = 0;
  wallet.says = async (q, send) => { const x = await send(); answered = Date.now(); return x; };
  await tap(h); await until(() => popups.length, "the end"); const ms = Date.now() - answered;
  assert.match(heard(h), /Bought/); assert.ok(ms < 2_500, `${ms} ms after the wallet had sent it`); // (a block takes a second)
});

// ── Selling ─────────────────────────────────────────────────────────────────────────────────────────────────────────
/** What the wallet was asked for: what it does, and at which contract; an allowance with who may take and how much. */
const asked = () => wallet.asked.map((q) => (q.data?.startsWith("0x095ea7b3") ? ["allow", V.getAddress(q.to), ...open(["address", "uint256"], `0x${q.data.slice(10)}`)] : [q.to === PROXY || q.to === UNI ? "sale" : "other", q.to]));
/** The box on "sell", with so many tokens in it. */
async function selling(C, amount, props) { const h = await box(props); await pause(500); sideButton(h, "sell").props.onClick(); await pause(20); await typing(h, amount); await priced(h); return h; }
const MAX = (1n << 256n) - 1n, nothingLeft = (C) => { for (const a of [UNI, PROXY]) { assert.equal(C.weth(a), 0n); assert.equal(C.eth(a), 0n); assert.equal(C.tok(a), 0n); } };
for (const [what, ways] of [["its own v4 pool", poolWay], ["a v3 pool", oldPoolWay]]) test(`the first sale on ${what}: one allowance and the sale, the next one the sale alone. It is paid in ETH, the site's fee too, and nobody ever holds it in its token form`, async () => {
  const C = await makeTrading(); C.setTok(ME, 5_000_000n * E); let trade = null, had = C.eth(ME), fees = C.eth(SITE);
  const h = await selling(C, "1000000", { ways: ways(), onDone: (t) => { trade = t; } });
  for (const [n, want] of [[1, [["allow", TOKEN, PROXY, MAX], ["sale", PROXY]]], [2, [["sale", PROXY]]]]) {
    await tap(h); await until(() => trade, () => `sale ${n}: ${heard(h)}`, 30_000); await calm();
    assert.deepEqual(asked(), want, `sale ${n}`); assert.match(heard(h), /^Sold 1M \$PROOF · confirmed$/);
    const got = C.eth(ME) - had, fee = C.eth(SITE) - fees, all = trade.eth + fee;
    assert.ok(trade.eth > (E * 95n) / 100n && trade.eth - got > 0n && trade.eth - got < E / 1000n, `counted ${trade.eth}, ${got} came, only the network's fee apart`); assert.equal(trade.wrapped, false);
    assert.ok(fee >= (all * 30n) / 10_000n - 1n && fee <= (all * 30n) / 10_000n, `the site's 0.3%: ${fee} of ${all}`);
    assert.equal(C.weth(ME), 0n); assert.equal(C.weth(SITE), 0n); nothingLeft(C); assert.equal(C.tok(ME), (5_000_000n - BigInt(n) * 1_000_000n) * E);
    if (n === 2) break;
    wallet.asked.length = 0; popups.length = 0; trade = null; had = C.eth(ME); fees = C.eth(SITE); await typing(h, "1000000"); await priced(h);
  }
});

test("a wallet that has allowed this token the old way sells with one confirmation while that lasts; once it has run out, one allowance and the sale", async () => {
  const C = await makeTrading(); C.setTok(ME, 5_000_000n * E); C.setAllow(ME, P2, MAX); const days = (n) => C.state().own.set(key("p2", ME, TOKEN, UNI), { n: (1n << 160n) - 1n, end: BigInt(Math.floor(Date.now() / 1000) + n * 86_400) });
  days(20); let trade = null; const h = await selling(C, "1000000", { onDone: (t) => { trade = t; } });
  await tap(h); await until(() => trade, () => `the sale: ${heard(h)}`, 30_000); await calm(); assert.deepEqual(asked(), [["sale", UNI]]); assert.equal(C.weth(ME), 0n); nothingLeft(C);
  days(0); wallet.asked.length = 0; trade = null; await typing(h, "1000000"); await priced(h); await pause(3_000);
  await tap(h); await until(() => trade, () => `the sale: ${heard(h)}`, 30_000); await calm(); assert.deepEqual(asked(), [["allow", TOKEN, PROXY, MAX], ["sale", PROXY]]); assert.equal(C.weth(ME), 0n); nothingLeft(C);
});

test("the allowance is given and the sale refused: nothing was sold, and the next press asks for the sale alone", async () => {
  const C = await makeTrading(); C.setTok(ME, 5_000_000n * E); let trade = null; const h = await selling(C, "1000000", { onDone: (t) => { trade = t; } });
  wallet.says = () => { if (wallet.asked.length === 2) throw refused(); }; await tap(h); await ends(h);
  assert.equal(heard(h), "Cancelled in your wallet. Nothing was sold."); assert.equal(C.tok(ME), 5_000_000n * E); assert.equal(C.allow(ME, PROXY), MAX);
  wallet.says = null; wallet.asked.length = 0; popups.length = 0; await priced(h); await tap(h); await until(() => trade, () => `the sale: ${heard(h)}`, 30_000); assert.deepEqual(asked(), [["sale", PROXY]]);
});

// ── A curve buy asks three questions, and ends at one of them ───────────────────────────────────────────────────────
const ASIDE = "Your ETH is set aside for the next buy. You can collect it in the trade box.";
/** A token on its curve, 1 ETH typed. `C.setEth(ME, 2 ETH)`: nothing is set aside yet. */
async function onCurve(props) { const C = await makeTrading(); C.setEth(ME, 2n * E); C.row.mode = 1; return { C, h: await ready(C, "1", { ways: curveWay(), ...props }) }; }
for (const [n, sent] of [[1, "Cancelled in your wallet. Nothing was sent."], [2, `Cancelled in your wallet. Nothing was bought. ${ASIDE}`], [3, `Cancelled in your wallet. Nothing was bought. ${ASIDE}`]]) test(`a curve buy, refused at window ${n} of 3: what is said is what the wallet holds`, async () => {
  const { C, h } = await onCurve();
  wallet.says = () => { if (wallet.asked.length === n) throw refused(); };
  await tap(h); await ends(h); assert.equal(heard(h), sent); if (n === 1) return assert.equal(C.weth(ME), 0n);
  await pause(3_000); assert.equal(C.weth(ME), E); assert.equal(say(h, "data-ink-unwrap-held"), "1", "and there is the way back"); assert.doesNotMatch(words(h), /WETH|wrap/i);
});

test("a curve buy whose line breaks after the ETH was wrapped: not \"nothing was sent\"", async () => {
  const { C, h } = await onCurve(); let off = 0;
  C.line = (m) => { if (Date.now() < off && m === "eth_simulateV1") throw new TypeError("Failed to fetch"); }; wallet.says = () => { if (wallet.asked.length === 2) off = Date.now() + 8_000; };
  await tap(h); await ends(h); assert.equal(heard(h), `Ink could not be reached just now. Nothing was bought. Try again. ${ASIDE}`); assert.equal(C.weth(ME), E);
});

test("a curve buy whose first step nobody has seen for two minutes: when it turns up it is told as that step, not as a trade that was turned back", async () => {
  const { C, h } = await onCurve(); let gone = false;
  wallet.says = async (q, send) => { const x = await send(); setTimeout(() => { gone = true; }, 0); return x; }; C.line = () => (gone ? "away" : undefined);
  await tap(h); await pause(1_000); await skip(125_000); await until(() => told(h), "a word", 60_000);
  assert.match(told(h), /^The step before the trade was sent, but Ink has not confirmed it yet\. Nothing was bought\./); popups.length = 0; gone = false; wallet.says = null; C.line = null;
  await until(() => popups.length, "it turns up", 60_000); assert.equal(heard(h), "Your ETH is ready. Press Buy again."); assert.equal(C.weth(ME), E);
});

// ── Another token is opened while a trade is under way (the terminal takes the old box away) ────────────────────────
const openOther = async (h) => { leave(h); return box({ token: OTHER, symbol: "OTHER" }); };
test("a trade is turned back while another token is open: it is told, with the token's name", async () => {
  const C = await makeTrading(), h = await ready(C);
  wallet.says = (q, send) => { C.deep *= 1_000n; C.price /= 2n; return send(); }; // (the price halves while it lands)
  await tap(h); const b = await openOther(h); await until(() => popups.length, "a word", 40_000);
  assert.match(heard(b), /^\$PROOF: The price moved past your slippage limit while the trade was landing\. Nothing was bought, only the network fee was spent\.$/); assert.equal(told(b), "", "not in the other token's box");
});

test("another token is opened before the wallet was asked: its window does not open for the one that is gone", async () => {
  const C = await makeTrading(), h = await ready(C); await pause(3_000); C.delay = 2_500;
  await tap(h); await pause(200); C.delay = 0; await openOther(h); await pause(6_000); assert.equal(wallet.asked.length, 0); assert.deepEqual(popups, []);
});

test("another token is opened between two windows of a curve buy: no second window, and a word about the ETH that was set aside", async () => {
  const { C, h } = await onCurve(); wallet.takes = 600; let other = null;
  wallet.says = (q, send) => { const x = send(); if (!other) other = openOther(h); return x; };
  await tap(h); await until(() => popups.length, "a word", 40_000); await pause(2_000);
  assert.equal(wallet.asked.length, 1); assert.equal(heard(await other), `$PROOF: ${ASIDE}`); assert.equal(C.weth(ME), E);
});

// ── Waiting ─────────────────────────────────────────────────────────────────────────────────────────────────────────
test("a wallet that does not even say which account it is: after fifteen seconds there is a way to stop waiting", async () => {
  const C = await makeTrading(), h = await ready(C), stop = () => all(h).find((e) => e.props?.["data-ink-stop"] !== undefined);
  wallet.mute = (m) => m === "eth_accounts";
  await tap(h); await pause(1_000); assert.ok(!stop()); await skip(14_500); await until(stop, () => `the way out (${words(go(h))})`, 10_000);
  stop().props.onClick(); await until(() => !go(h).props.disabled, "the button again", 5_000); assert.equal(wallet.asked.length, 0);
});

test("finger down, press: the question asked as the finger came down is the one that is waited for, and the visit's first press asks the node nothing about itself", async () => {
  const C = await makeTrading(); C.delay = 150; const h = await ready(C), count = () => C.asked.eth_simulateV1; await pause(1_000); const own = C.asked.eth_chainId ?? 0;
  const n = count(); await until(() => count() > n, "a lap", 20_000); await pause(3_000);
  let opened = 0; wallet.says = () => { opened = Date.now(); throw refused(); }; const before = count(); C.delay = 900;
  go(h).props.onPointerDown(); await pause(540); go(h).props.onClick(); const at = Date.now(); await until(() => opened, "the wallet", 10_000);
  assert.equal(count() - before, 1, "one question, not two"); assert.equal(C.asked.eth_chainId ?? 0, own); assert.ok(opened - at < 700, `the window opens ${opened - at} ms after the press (a question takes 900, and 540 of them were over)`);
});

// ── Pressed before the amount has its figure ────────────────────────────────────────────────────────────────────────
const line = (h, hook) => words(all(h).find((e) => e.props?.[hook] !== undefined));
test("an amount pressed before its figure is there, and it moves the price by a third: nothing is sent, the figure and its warning stand there, and the next press sends it", async () => {
  const C = await makeTrading(); C.deep = 2n * E; C.delay = 400; const h = await ready(C, "0.01");
  wallet.says = () => { throw refused(); };
  await typing(h, "1"); await pause(150); assert.notEqual(state(h), "yes"); await tap(h, 90); await until(() => told(h) || wallet.asked.length, "an end", 20_000);
  assert.equal(wallet.asked.length, 0, "the wallet was asked for a trade that nobody had seen"); assert.equal(told(h), "This buy would lose a lot, so nothing was sent yet. Look at what you get, then press Buy anyway.");
  assert.equal(state(h), "yes"); assert.match(words(h), /You pay \$2,500\.00 and get about \$1,\d{3}\.\d\d worth of \$PROOF\./); assert.match(words(go(h)), /^Buy anyway, lose about 3\d%$/, "what it loses stands on the button that sends it"); assert.match(line(h, "data-min-received"), /Auto 3% slippage\) ?[\d,]+/);
  await pause(900); await tap(h); await until(() => wallet.asked.length, "the wallet", 20_000);
});

test("an amount pressed before its figure is there, and it moves the price by more than a twentieth: the box shows it first, and the next press sends it", async () => {
  const C = await makeTrading(); C.deep = (17n * E) / 10n; C.delay = 400; const h = await ready(C, "0.001");
  wallet.says = () => { throw refused(); };
  await typing(h, "0.1"); await pause(150); assert.notEqual(state(h), "yes"); await tap(h, 90); await until(() => told(h) || wallet.asked.length, "an end", 20_000);
  assert.equal(wallet.asked.length, 0); assert.equal(told(h), "This buy moves the price a lot, so nothing was sent yet. Check what you get, then press Buy again.");
  assert.match(words(h), /This buy moves the price by 5(\.\d+)?%/); assert.equal(words(go(h)), "Buy $PROOF"); await tap(h); await until(() => wallet.asked.length, "the wallet", 20_000);
});

// ── A trade that loses a lot (the buy of 2026-12-24 that lost more than nine tenths) ────────────────────────────────
const note = (h) => line(h, "data-ink-loss"), kind = (h) => all(h).find((e) => e.props?.["data-ink-loss"] !== undefined)?.props["data-ink-loss"];
test("a buy that loses a fifth goes out on the second press, a double tap is one press, and the next buy of the same amount is asked about again", async () => {
  const C = await makeTrading(); C.deep = 10n * E; let trade = null; const h = await ready(C, "2", { onDone: (t) => { trade = t; } });
  assert.equal(kind(h), "ask"); assert.match(note(h), /^You pay \$5,000\.00 and get about \$4,0\d\d\.\d\d worth of \$PROOF\. An amount this large moves the price against you\. Buy 0\.\d\d ETH instead$/); assert.equal(words(go(h)), "Buy $PROOF");
  await tap(h); assert.match(words(go(h)), /^Buy anyway, lose about (19|20)%$/); await tap(h, 40); assert.equal(wallet.asked.length, 0, "a double tap sent it");
  await pause(900); await tap(h); await until(() => trade, "the trade", 30_000); assert.equal(wallet.asked.length, 1);
  C.deep = 10n * E; await until(() => !go(h).props.disabled, "the button", 20_000); await typing(h, "2"); await priced(h); assert.equal(words(go(h)), "Buy $PROOF", "what was agreed to was the first one");
});
test("somebody taps the button on and on: that agrees to nothing that costs a lot, a press after a moment does", async () => {
  const C = await makeTrading(); C.deep = 10n * E; const h = await ready(C, "2"); await tap(h); assert.match(words(go(h)), /^Buy anyway/);
  for (let i = 0; i < 14; i++) await tap(h, 130); assert.equal(wallet.asked.length, 0, "a row of taps sent it"); await pause(900); await tap(h); await until(() => wallet.asked.length, "the wallet", 20_000);
});
test("the page does not know what an ETH costs: a sale whose size costs 0.03 ETH or more is asked about all the same", async () => {
  const C = await makeTrading(); C.deep = 40n * E; C.setTok(ME, 9_000_000n * E); const h = await ready(C, "0.1", { ethUsd: 0, taxBps: 0 }); sideButton(h, "sell").props.onClick(); await typing(h, "2000000"); await priced(h);
  assert.equal(kind(h), "ask", "tokens worth two ETH went out on one press and lost a tenth of one"); assert.match(note(h), /^You lose about \d% of what it is worth\. An amount this large moves the price against you\./); await typing(h, "300000"); await priced(h); assert.equal(note(h), "");
});
test("a sale through a side pool that stands a little below the real price: what its size costs there is asked about", async () => {
  const C = await makeTrading(), other = { pool: `0x${"17".repeat(32)}`, place: "Calamari" }; C.deep = 10n * E; C.cut = 3n; C.setTok(ME, 9_000_000n * E); const h = await ready(C, "0.1", { own: false, taxBps: 0, price: 1.07e-6, main: other });
  sideButton(h, "sell").props.onClick(); await typing(h, "900000"); await priced(h); assert.equal(kind(h), "ask", "tokens worth $2,407 were sold for $2,052 without a word"); assert.match(note(h), /An amount this large moves the price against you\./); await twice(h); await until(() => wallet.asked.length, "the wallet", 20_000);
});
test("too large for its pool: the amount that would go out on one press is a tap away, for a buy and for a sale", async () => {
  const C = await makeTrading(); C.deep = 10n * E; C.setTok(ME, 90_000_000n * E); const h = await ready(C, "5"), less = () => all(h).find((e) => e.props?.["data-ink-less"] !== undefined);
  assert.equal(kind(h), "ask"); const n = /Buy (0\.\d+) ETH instead$/.exec(note(h))?.[1]; assert.ok(n, note(h)); less().props.onClick(); await pause(20); assert.equal(field(h).props.value, n); await priced(h);
  assert.equal(note(h), "", "that amount is asked about as well"); assert.equal(words(go(h)), "Buy $PROOF"); assert.equal(less(), undefined);
  sideButton(h, "sell").props.onClick(); await typing(h, "5000000"); await priced(h); assert.equal(kind(h), "ask"); const m = /Sell (\S+) \$PROOF instead$/.exec(note(h))?.[1]; assert.ok(m, note(h)); less().props.onClick(); await pause(20); await priced(h); assert.equal(note(h), ""); assert.equal(words(go(h)), "Sell $PROOF");
  assert.ok(Number(field(h).props.value) > 0 && Number(field(h).props.value) < 5_000_000, field(h).props.value);
});
test("another amount is another trade: what was agreed to does not cover it", async () => {
  const C = await makeTrading(); C.deep = 10n * E; const h = await ready(C, "2"); await tap(h); assert.match(words(go(h)), /^Buy anyway/);
  await typing(h, "3"); await priced(h); assert.equal(words(go(h)), "Buy $PROOF"); await pause(900); await tap(h); assert.equal(wallet.asked.length, 0); assert.match(words(go(h)), /^Buy anyway, lose about 2\d%$/);
});
test("a buy that would lose half or more is not sent, however it is pressed: the button is off and the reason stands above it", async () => {
  const C = await makeTrading(); C.deep = E; C.delay = 400; const h = await ready(C, "0.001");
  await typing(h, "2"); await pause(150); assert.notEqual(state(h), "yes"); await tap(h, 90); await until(() => told(h) || wallet.asked.length, "an end", 20_000);
  assert.equal(told(h), "This buy would lose too much, so it was stopped. Nothing was sent."); assert.equal(wallet.asked.length, 0);
  await priced(h); assert.equal(kind(h), "stop"); assert.ok(go(h).props.disabled); assert.equal(words(go(h)), "This buy is blocked");
  assert.match(note(h), /^This buy is blocked: you would pay \$5,000\.00 and get about \$1,6\d\d\.\d\d worth of \$PROOF\. An amount this large moves the price against you\. Buy 0\.\d+ ETH instead$/);
  go(h).props.onClick({}); await pause(200); assert.equal(wallet.asked.length, 0, "pressed all the same (a page that is a moment behind): it asks no wallet");
  await typing(h, "0.01"); await priced(h); assert.equal(note(h), ""); assert.equal(words(go(h)), "Buy $PROOF");
});
test("a pool that keeps 85% of every trade: no buy however small, and whoever holds the token can still sell it", async () => {
  const C = await makeTrading(); C.cut = 850n; C.setTok(ME, 5_000_000n * E); const h = await ready(C, "0.001", { own: false, taxBps: 0 });
  assert.equal(kind(h), "stop"); assert.match(note(h), /^This buy is blocked: you would pay \$2\.50 and get about \$0\.3\d+ worth of \$PROOF\. The pool and the fees keep 85%\.$/, "and nobody is told to buy less"); assert.ok(go(h).props.disabled);
  sideButton(h, "sell").props.onClick(); await typing(h, "1000000"); await priced(h); assert.equal(kind(h), "ask"); assert.match(note(h), /^You give about \$2,500\.00 worth of \$PROOF and get \$37\d\.\d\d\. The pool and the fees keep 85%\.$/);
  await twice(h); await until(() => wallet.asked.length, "the wallet", 20_000);
});
test("a pool whose price is ten times the token's real one is told by the real price, and the token's own main pool is not measured by it", async () => {
  const { poolOf } = await app("lib/inkpad/swap/sim.ts"), M = await app("lib/inkpad/market.ts"), C = await makeTrading(), other = { pool: `0x${"17".repeat(32)}`, place: "Calamari" }, k = keyOf(TOKEN), mine = { pool: poolOf(poolWay()[0]), place: "Uniswap v4" };
  assert.equal(mine.pool, M.idOf({ kind: "v4", maker: MANAGER, a: low(k.currency0), b: low(k.currency1), fee: 0, spacing: 60, hooks: low(HOOK), at: "" }), "the pool has one name in the list and in the box");
  const h = await ready(C, "0.1", { own: false, price: 1e-7, main: other }); assert.equal(kind(h), "stop"); assert.match(note(h), /^This buy is blocked: you would pay \$250\.00 and get about \$2[34]\.\d\d worth of \$PROOF\. On Calamari it costs far less\.$/); leave(h);
  const same = await ready(C, "0.1", { own: false, price: 1e-7, main: mine }); assert.equal(note(same), ""); assert.equal(words(go(same)), "Buy $PROOF"); leave(same);
  const near = await ready(C, "0.1", { own: false, price: 0.9e-6, main: other }); assert.equal(note(near), "", "a tenth is what a price read a moment ago can be off by");
});
test("a token that costs two fifths to buy and sell again: the test trade's loss stands there before the first press", async () => {
  const C = await makeTrading(), h = await ready(C, "0.1", { own: false, back: () => 0.6 }); assert.equal(kind(h), "ask"); assert.equal(note(h), "A test buy and the sale right after it lost 40% of the money.");
  await twice(h); await until(() => wallet.asked.length, "the wallet", 20_000);
});

// A token that was not launched here. The page's own test is played with a few dollars, and a token can leave those alone.
const elsewhere = { own: false, taxBps: 0, back: () => 0.92, ways: [{ ...poolWay()[0], taxed: true }] };
test("a token from elsewhere that keeps most of a larger sale: the typed amount is bought and sold again on the chain, and such a buy is not sent", async () => {
  const C = await makeTrading(); C.large = { over: 50_000n * E, cut: 900n }; const h = await ready(C, "0.01", elsewhere);
  await until(() => C.whole, "the small one is tried as well", 20_000); await pause(1_000); assert.equal(note(h), "", "ten thousand of them: nothing is lost");
  await typing(h, "1"); await priced(h); await until(() => note(h), () => words(h).slice(0, 400), 20_000); assert.equal(kind(h), "stop");
  assert.match(note(h), /^This buy is blocked: a test buy and the sale right after it lost 9\d% of the money\. Buy less\.$/); assert.ok(go(h).props.disabled); assert.equal(words(go(h)), "This buy is blocked"); assert.equal(wallet.asked.length, 0);
  await typing(h, "0.02"); await priced(h); await pause(2_000); assert.equal(note(h), ""); await tap(h); await until(() => bought(C), "the trade", 20_000); assert.equal(wallet.asked.length, 1);
});
test("such a token, pressed before anybody knows how it treats the sale of that much: the press finds out, no wallet is asked, and the reason stands there", async () => {
  const C = await makeTrading(); C.large = { over: 50_000n * E, no: true }; const h = await ready(C, "0.01", elsewhere);
  await typing(h, "1"); await priced(h); await tap(h, 20); await until(() => told(h) || wallet.asked.length, "an end", 20_000); assert.equal(wallet.asked.length, 0);
  assert.equal(told(h), "This buy would lose too much, so it was stopped. Nothing was sent."); assert.equal(note(h), "This buy is blocked: the sale of what it brings was refused in a test. Buy less."); assert.ok(go(h).props.disabled);
  C.setTok(ME, 5_000_000n * E); C.large = null; sideButton(h, "sell").props.onClick(); await pause(500); await typing(h, "1000000"); await priced(h); const n = C.whole; await tap(h); await until(() => wallet.asked.length, "a sale is nobody's to stop", 20_000); assert.equal(C.whole, n);
});
test("such a token keeps a third of a larger sale: it is said, also when the press came first, and the next press buys it", async () => {
  const C = await makeTrading(); C.large = { over: 50_000n * E, cut: 330n }; const h = await ready(C, "0.01", elsewhere);
  await typing(h, "1"); await priced(h); await tap(h, 20); await until(() => /anyway/.test(words(go(h))), () => `${words(go(h))} ${told(h)}`, 20_000); assert.equal(wallet.asked.length, 0);
  assert.match(note(h), /^A test buy and the sale right after it lost 3\d% of the money\. A smaller buy loses less\.$/); assert.match(words(go(h)), /^Buy anyway, lose about 3\d%$/);
  await pause(900); await tap(h); await until(() => bought(C), "the trade", 20_000); assert.equal(wallet.asked.length, 1);
});
test("no node plays the typed amount and its sale: a press waits two and a half seconds for it at most and buys, for the small test has passed", async () => {
  const C = await makeTrading(), h = await ready(C, "0.01", elsewhere); C.line = (m, host, p) => (m === "eth_simulateV1" && p[0].blockStateCalls.length > 1 ? new Promise(() => {}) : undefined);
  await typing(h, "1"); await priced(h); const at = Date.now(); await tap(h, 20); await until(() => wallet.asked.length, "the wallet", 20_000); const ms = Date.now() - at; assert.ok(ms > 1_500 && ms < 5_000, `${ms} ms`); assert.equal(note(h), "");
});
test("a token that was launched here is not bought and sold again: its contracts are known, and its press waits for nothing", async () => {
  const C = await makeTrading(), h = await ready(C, "1"); await pause(3_000); await tap(h); await until(() => bought(C), "the trade", 20_000); assert.equal(C.whole, 0);
});
test("the typed amount is tried once it stands still, not at every digit, and once more a minute later", async () => {
  const C = await makeTrading(), h = await ready(C, "0.01", elsewhere); await until(() => C.whole, "the first", 20_000); await pause(1_000); const n = C.whole;
  for (const v of ["1", "1.", "1.2", "1.23"]) await typing(h, v); await priced(h); await pause(3_000); const one = C.whole - n; assert.ok(one >= 1 && one <= 2, `${one} for four digits`);
  await pause(50_000); assert.equal(C.whole - n, one, "the same amount is not asked again and again"); await pause(12_000); assert.ok(C.whole - n > one);
});

test("an amount pressed before its figure is there: one press is enough for an ordinary trade, and the box shows it while the wallet is open", async () => {
  const C = await makeTrading(); C.delay = 400; const h = await ready(C, "0.01"); let open = false;
  wallet.says = async () => { open = true; await pause(2_000); throw refused(); };
  await typing(h, "1"); await pause(150); assert.notEqual(state(h), "yes"); await tap(h, 90); await until(() => open, "the wallet", 20_000); await pause(100);
  assert.equal(state(h), "yes"); assert.match(line(h, "data-you-get"), /^≈ 9[56]\d,\d{3}(\.\d+)? \$PROOF$/); assert.match(line(h, "data-min-received"), /slippage\) ?9[56]\d,\d{3}/);
});

test("more than a curve has left is pressed before its figure is there: nothing is wrapped and no fee is paid on the rest, the box says how much is left", async () => {
  const C = await makeTrading(); C.setEth(ME, 20n * E); C.row.mode = 1; C.ends = E / 2n; C.delay = 400; const h = await ready(C, "0.01", { ways: curveWay() });
  wallet.says = () => { throw refused(); };
  await typing(h, "10"); await pause(150); assert.notEqual(state(h), "yes"); await tap(h, 90); await until(() => told(h) || wallet.asked.length, "an end", 20_000);
  assert.equal(wallet.asked.length, 0, "the wallet was asked to wrap all of it"); await until(() => /Only 0\.50\d* ETH is left to buy on this curve\. That is what you pay\./.test(words(h)), () => words(h), 10_000);
  await tap(h); await until(() => wallet.asked.length, "the wallet", 20_000); assert.ok(wallet.asked[0].value < (E * 51n) / 100n, `${wallet.asked[0].value}`);
});

// ── What stands in the box ──────────────────────────────────────────────────────────────────────────────────────────
const sideButton = (h, s) => all(h).find((e) => e.type === "button" && e.props?.["aria-pressed"] !== undefined && words(e) === s);
test("the side that is lit is pressed again, in the box or in a phone's bar: the amount stays; the other side empties the field", async () => {
  const C = await makeTrading(), h = await ready(C, "1.5"), bar = async (s) => { globalThis.window.dispatchEvent(Object.assign(new Event("trade:side"), { detail: s })); await pause(20); };
  sideButton(h, "buy").props.onClick(); await pause(20); assert.equal(field(h).props.value, "1.5"); await bar("buy"); assert.equal(field(h).props.value, "1.5");
  await bar("sell"); assert.equal(field(h).props.value, ""); await typing(h, "1250000"); await bar("sell"); sideButton(h, "sell").props.onClick(); await pause(20); assert.equal(field(h).props.value, "1250000");
  sideButton(h, "buy").props.onClick(); await pause(20); assert.equal(field(h).props.value, "");
});

test("a slippage of 50% picked by hand: the box says what it may cost, and the next token starts at Auto", async () => {
  const C = await makeTrading(), h = await ready(C), gear = (h) => all(h).find((e) => e.props?.slippage?.onChange).props.slippage;
  assert.doesNotMatch(words(h), /you may get/); gear(h).onChange(9_900); await pause(20); assert.match(words(h), /At 50% slippage you may get 50% less\./);
  gear(h).onChange(300); await pause(20); assert.doesNotMatch(words(h), /you may get/); gear(h).onChange(900); await pause(20); leave(h);
  const other = await box({ token: OTHER, symbol: "OTHER" }); assert.ok(gear(other).auto.active, "the next token"); leave(other);
  const back = await box(); assert.equal(gear(back).bps, 900); assert.ok(!gear(back).auto.active, "this token again"); gear(back).onChange(5_000); await pause(20); leave(back);
  const later = await box(); assert.ok(gear(later).auto.active, "a wide one is not kept for the visit"); void C;
});

test("a slippage above 10% picked by hand is for one trade: the next one starts at Auto; a smaller one stays", async () => {
  const C = await makeTrading(), h = await ready(C), gear = () => all(h).find((e) => e.props?.slippage?.onChange).props.slippage;
  gear().onChange(2_000); await pause(20); assert.match(words(h), /At 20% slippage you may get 20% less\. For this trade only\./);
  wallet.says = () => { throw refused(); }; await tap(h); await until(() => popups.length || told(h), "the no in the wallet", 20_000); assert.equal(gear().bps, 2_000, "no trade, nothing used up"); wallet.says = null; popups.length = 0;
  await priced(h); await tap(h); await until(() => /Bought/.test(heard(h)), () => `bought: ${told(h)}`, 30_000); assert.ok(gear().auto.active, "it ended with its trade"); popups.length = 0;
  await typing(h, "0.1"); await until(() => state(h) === "yes", "a figure", 20_000); gear().onChange(800); await pause(20); await tap(h); await until(() => /Bought/.test(heard(h)), () => `bought again: ${told(h)}`, 30_000);
  assert.equal(gear().bps, 800); assert.ok(!gear().auto.active); assert.equal(bought(C), 2);
});

test("0.0044 of a dear token is not \"0 held\"", async () => {
  const C = await makeTrading(); C.setTok(ME, 44n * 10n ** 14n);
  const h = await box(); sideButton(h, "sell").props.onClick(); await until(() => /held/.test(line(h, "data-ink-has")), "the balance", 10_000); assert.equal(line(h, "data-ink-has"), "0.0044 held");
});

// ── Paid from another chain ─────────────────────────────────────────────────────────────────────────────────────────
const DEPOT = V.getAddress("0x00000000000000000000000000000000000d3b07"), REQUEST = `0x${"77".repeat(32)}`;
/** The same wallet on Base (the made-up chain stands for both). `S.status`, `S.inTx`: what Relay says of the payment. `S.asked`: what the
 *  site was asked for a price or a payment. `S.tired`: Relay has no time, for the site's address or for the visitor's either. */
async function onBase() {
  const C = await makeTrading(), S = { C, status: "waiting", inTx: undefined, asked: [], tired: false }, { originKey, RELAY_ORIGINS } = await app("lib/relayBuy.ts");
  S.from = RELAY_ORIGINS.find((o) => o.chainId === 8453 && o.symbol === "ETH");
  if (!wagmiConfig.chains[1]) wagmiConfig.chains.push({ ...wagmiConfig.chains[0], id: 8453, name: "Base", blockExplorers: { default: { url: "https://basescan.org" } } });
  wallet.chainId = 8453; wallet.hub = { conns: { evm: { address: ME, brand: "metamask" } } };
  C.line = (m, host, p) => S.line?.(m, host, p) ?? (m === "eth_chainId" ? { result: hx(wallet.chainId) } : undefined);
  const ink = globalThis.fetch;
  globalThis.fetch = async (u, i) => {
    if (String(u).includes("//api.relay.link/")) return new Response("{}", { status: 429 });
    if (!String(u).includes("/api/relay")) return ink(u, i);
    const q = JSON.parse(i.body), n = String(q.amountIn ?? 3n * 10n ** 14n), look = q.look === true; await pause(150);
    if (q.op === "buy" || q.op === "bridge") { S.asked.push(q); if (S.tired && !look) return new Response(JSON.stringify({ error: "Relay is rate-limiting quotes right now - try again in a few seconds.", ask: { door: "quote", question: {} } }), { status: 429 }); }
    return new Response(JSON.stringify(q.op === "chains" ? C.api["/api/relay"] : q.op === "status" ? { status: S.status, inTx: S.inTx } : { quote: { ...(look ? { look } : {}), requestId: look ? "" : REQUEST, origin: S.from, destChainId: 57073, in: { amount: n, usd: 1 }, out: S.out ?? {}, fees: { relayerUsd: S.fee ?? 0.01, gasUsd: 0, appUsd: 0 }, seconds: 2, recipient: ME, steps: { kind: "evm", chainId: 8453, approval: null, txs: look ? [] : [{ to: DEPOT, data: "0x", value: n, chainId: 8453 }] } } }), { headers: { "content-type": "application/json" } });
  };
  S.payments = () => { C.land(); return C.log.filter((l) => l.ok && low(l.to) === low(DEPOT)).length; };
  /** The box with an amount that is to be paid from Base. */
  S.pick = (h) => all(h).find((e) => e.props?.onOpen && e.props?.onChange).props.onChange(originKey(S.from));
  S.box = async () => { const h = await ready(C, "1"); S.pick(h); await until(() => /Pay with ETH on Base/.test(words(go(h))) && !go(h).props.disabled, () => `the price there (${words(h).slice(-300)})`, 30_000); return h; };
  return S;
}
test("paid from Base: what a trade loses counts there too, and so does what the way over costs", async () => {
  const S = await onBase(), h = await S.box(); assert.equal(note(h), ""); leave(h);
  S.C.deep = 5n * E; const big = await S.box(); assert.equal(kind(big), "ask"); await tap(big); assert.match(words(go(big)), /^Buy anyway, lose about (19|20)%$/); assert.equal(S.payments(), 0); await pause(900); await tap(big); await until(() => S.payments(), "the payment", 20_000); leave(big);
});
test("paid from Base: a buy that would lose half or more is not paid for, and a way over that costs a third is asked about", async () => {
  const S = await onBase(); S.C.deep = E / 2n; const h = await ready(S.C, "1"); S.pick(h); await until(() => words(go(h)) === "This buy is blocked", () => words(go(h)), 20_000); await pause(1_500); assert.ok(go(h).props.disabled); go(h).props.onClick({}); await pause(500); assert.equal(S.payments(), 0); leave(h);
  S.C.deep = 1_000_000n * E; S.fee = 0.33; const dear = await S.box(); await until(() => kind(dear) === "ask", () => note(dear), 20_000); assert.match(note(dear), /Most of the difference is the cost of bringing the money over\.$/);
});

test("paid from Base: only a price is asked for while the page stands there, and the whole cost of the way over is named, not just the fees", async () => {
  const S = await onBase(); S.out = { usd: 0.96 }; const h = await S.box(), cost = all(h).find((e) => e.props?.extras)?.props.extras;
  assert.deepEqual(cost, [{ label: "Relay fee", text: "$0.04" }]); await pause(60_000 / 10); assert.ok(S.asked.length > 0 && S.asked.every((q) => q.look === true && !("maxIn" in q)), JSON.stringify(S.asked.map((q) => [q.look, q.maxIn])));
  S.asked.length = 0; await tap(h); await until(() => S.payments(), "the payment", 20_000); const own = S.asked.filter((q) => !q.look); assert.equal(own.length, 1); assert.equal(own[0].amountIn, String(E)); assert.equal(own[0].maxIn, String((E * 1_005n) / 1_000n));
});
test("paid from Base while Relay has no time for anybody: the press waits and says so, and pays once Relay answers", async () => {
  const S = await onBase(), h = await S.box(); S.tired = true; await tap(h); await until(() => words(go(h)) === "Relay is busy. Asking again…", () => words(go(h)), 20_000); assert.equal(S.payments(), 0); assert.equal(heard(h), "");
  S.tired = false; await until(() => S.payments(), "the payment, without another press", 30_000); assert.equal(S.payments(), 1);
});
test("paid from Base, and Relay never finds the time: the box says whose fault it is and that nothing was sent, and the button is free again", async () => {
  const S = await onBase(), h = await S.box(); S.tired = true; await tap(h); await until(() => heard(h), "a word", 90_000); assert.equal(heard(h), "Relay is busy just now. Nothing was sent. Try again in a minute."); assert.equal(S.asked.filter((q) => !q.look).length, 5);
  await until(() => !go(h).props.disabled, "the button again", 20_000); assert.match(words(go(h)), /Pay with ETH on Base/); assert.equal(S.payments(), 0);
});
test("the ETH for a sale's network fee, from Base, while Relay is busy: it is waited for there as well", async () => {
  const S = await onBase(), gas = (h) => all(h).find((e) => e.props?.["data-ink-bring-gas"] !== undefined), h = await draw("components/inkpad/InkGetEth.tsx", "InkNeedGas", { from: S.from, who: ME, onArrived: () => {} });
  S.tired = true; gas(h).props.onClick(); await until(() => words(gas(h)) === "Relay is busy. Asking again…", () => words(gas(h)), 20_000); S.tired = false; await until(() => S.payments(), "the payment", 30_000); assert.equal(S.payments(), 1); assert.equal(heard(h), "");
});

test("the ETH for a sale's network fee, when bringing it over costs more than it is worth: nothing is sent, and it says what it would cost", async () => {
  const S = await onBase(), gas = (h) => all(h).find((e) => e.props?.["data-ink-bring-gas"] !== undefined), h = await draw("components/inkpad/InkGetEth.tsx", "InkNeedGas", { from: S.from, who: ME, onArrived: () => {} });
  S.fee = 1.4; gas(h).props.onClick(); await until(() => heard(h), "a word", 20_000); assert.equal(heard(h), "Bringing 0.0003 ETH from Base would cost about $1.40 just now, so nothing was sent. The bridge has other networks."); assert.equal(S.payments(), 0);
  await until(() => !gas(h).props.disabled, "the button again", 20_000); S.fee = 0.2; gas(h).props.onClick(); await until(() => S.payments(), "the payment", 30_000); assert.equal(S.payments(), 1);
});

const closed = () => new Error("The connection to the wallet was closed."), paidWords = (h) => words(all(h).find((e) => e.props?.["data-ink-paid"] !== undefined));

test("the wallet pays on Base and answers with an error: the payment is looked for and found, and until then no second one is offered", async () => {
  const S = await onBase(), h = await S.box();
  wallet.says = async (q, send) => { S.sent = send(); await pause(1_500); throw closed(); };
  await tap(h); await until(() => paidWords(h) || heard(h), "a word", 40_000);
  assert.equal(paidWords(h), "Looking for your payment on Base…"); assert.equal(heard(h), ""); assert.ok(go(h).props.disabled, "the button would pay a second time");
  S.status = "pending"; S.inTx = S.sent; await until(() => /^Paid on Base\. Buying \$PROOF on Ink…/.test(paidWords(h)), () => paidWords(h), 20_000);
  assert.ok(go(h).props.disabled); assert.ok(all(h).some((e) => e.props?.href === `https://basescan.org/tx/${S.sent}`), "a link to the payment");
  S.status = "success"; await until(() => popups.length, "the end", 20_000); assert.match(heard(h), /^Bought \$PROOF · confirmed$/); assert.equal(S.payments(), 1); assert.equal(paidWords(h), "");
});

test("a phone leaves the page while the wallet is asked to pay on Base: back on the page the payment is looked for, not offered again", async () => {
  const S = await onBase(), h = await S.box();
  wallet.says = (q, send) => { send(); return new Promise(() => {}); }; // (the page that waited for the answer is gone)
  await tap(h); await until(() => S.payments(), "the payment", 20_000); leave(h); wallet.says = null;
  const again = await ready(S.C, "1"); assert.equal(paidWords(again), "Looking for your payment on Base…"); S.pick(again); await pause(3_000);
  assert.match(words(go(again)), /Pay with ETH on Base/); assert.ok(go(again).props.disabled, "the button would pay a second time");
  S.status = "success"; await until(() => popups.length, "the end", 20_000); assert.match(heard(again), /^Bought \$PROOF/); assert.equal(S.payments(), 1);
});

test("a payment on Base that was asked for and never seen: after a minute the button opens again, with a word to look first", async () => {
  const S = await onBase(), h = await S.box();
  wallet.says = async (q, send) => { S.line = (m) => (m === "eth_getTransactionCount" ? "busy" : undefined); throw closed(); };
  await tap(h); await until(() => paidWords(h), "a word", 40_000); assert.equal(paidWords(h), "Looking for your payment on Base…"); S.line = null;
  await skip(60_000); await until(() => !go(h).props.disabled, "the button again", 20_000);
  assert.equal(paidWords(h), "Your wallet may have paid on Base. Look at your ETH there before you pay again."); assert.doesNotMatch(heard(h), /[Nn]othing was sent/);
});

for (const [name, no, says] of [
  ["its owner said no", refused, /^Cancelled in your wallet\. Nothing was sent\.$/],
  ["there is too little on Base", () => new Error("insufficient funds for gas * price + value"), /^Not enough on Base for this and its network fee\. Nothing was sent\./],
  ["its line broke before it had sent anything", closed, /^Your wallet couldn't send the payment: The connection to the wallet was closed\./],
]) test(`a payment on Base that was not made, because ${name}: the box says so, and it can be tried again`, async () => {
  const S = await onBase(), h = await S.box();
  wallet.says = () => { throw no(); };
  await tap(h); await until(() => heard(h), "a word", 40_000); assert.match(heard(h), says); assert.equal(paidWords(h), ""); assert.equal(S.payments(), 0);
  await until(() => !go(h).props.disabled, "the button again", 20_000); leave(h); assert.equal(paidWords(await ready(S.C, "1")), "", "nothing is remembered of it");
});

test("on a narrow phone \"Confirm the payment in your wallet…\" and \"Pay from Arbitrum\" are not cut off", async () => {
  const S = await onBase(), h = await S.box(), cut = (h, t) => all(h).some((e) => /\btruncate\b/.test(e.props?.className ?? "") && words(e).includes(t)), says = "Confirm the payment in your wallet…";
  wallet.says = () => new Promise(() => {}); await tap(h); await until(() => words(go(h)).includes(says), () => words(go(h)), 20_000); assert.ok(!cut(h, says));
  const more = await draw("components/inkpad/InkGetEth.tsx", "InkGetEth", { from: { ...S.from, chain: "Arbitrum", chainId: 42161 }, onPay: () => {} }); assert.match(words(more), /^Pay from Arbitrum/); assert.ok(!cut(more, "Pay from Arbitrum"));
});

test("the ETH for a sale's network fee, sent from Base: followed over an error of the wallet and over a turn of the page, and never sent twice", async () => {
  const S = await onBase(), gas = (h) => all(h).find((e) => e.props?.["data-ink-bring-gas"] !== undefined); let arrived = 0;
  S.gas = () => draw("components/inkpad/InkGetEth.tsx", "InkNeedGas", { from: S.from, who: ME, onArrived: () => { arrived++; } });
  const h = await S.gas(); assert.equal(words(gas(h)), "Bring 0.0003 ETH from Base");
  wallet.says = async (q, send) => { send(); await pause(1_500); throw closed(); };
  gas(h).props.onClick(); await until(() => words(gas(h)) === "Looking for your payment on Base…" || heard(h), () => words(gas(h)), 40_000);
  assert.equal(heard(h), ""); assert.ok(gas(h).props.disabled); wallet.says = null;
  leave(h); const again = await S.gas(); assert.equal(words(gas(again)), "Looking for your payment on Base…"); // (the other side of the box and back, or a reload)
  S.status = "pending"; await until(() => words(gas(again)) === "On its way to Ink…", () => words(gas(again)), 20_000); assert.ok(gas(again).props.disabled);
  await skip(300_000); assert.ok(gas(again).props.disabled, "five minutes are no reason to send it again");
  S.status = "success"; await until(() => arrived, "its end", 40_000); assert.match(heard(again), /^0\.0003 ETH arrived on Ink\. You can sell now\.$/); assert.equal(S.payments(), 1);
});
