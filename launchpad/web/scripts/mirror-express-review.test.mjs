// Review B (2026-10-29) repros for the Express bot, kept as regression tests: the filler's real functions
// (sliced from contracts/script/mirror-filler.mjs) run against stub chains; no network, no key.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getAddress, maxUint256 } from "viem";
import { planTick } from "../../contracts/script/mirror-filler-plan.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = readFileSync(path.resolve(here, "../../contracts/script/mirror-filler.mjs"), "utf8");
const E18 = 10n ** 18n;
const A = (n) => getAddress("0x" + n.toString(16).padStart(40, "0"));
const EX = A(0xe1), VAULT = A(0xa1), BOT = A(0xb0), TOK = A(0x71), UND = A(0x72), USDC = A(0x3600), USDG = A(0x5f), ORACLE = A(0x0c);
const ROUTER = getAddress("0x6131B5fae19EA4f9D964eAc0408E4408b66337b5");

const tok = (o = {}) => ({ symbol: "TSLA", token: TOK, underlying: UND, decimals: 18, priceUsd: 400, fresh: true, bal: 0n, held: 0n, owed: 0n, free: 0n, inflight: 0n, minDeposit: E18 / 1000n, homeBal: 0n, ...o });
const snap = (o = {}) => ({
  tokens: [tok(o.t)],
  express: { usdcBal: 0n, usdcHeld: 0n, usdcOwed: 0n, freeUsdc: 0n, pending: [], ...o.e },
  bot: { usdgRh: 500_000000n, ethRh: E18, usdcArc: 0n, bridging: false, ethLow: false, ...o.b },
  cfg: { bufferUsd: 0, usdcBufferUsd: 25, minLotUsd: 20, maxBuyUsd: 2000, takeAboveUsd: 20, dailyLeftUsd: 5000, ...o.c },
});
const kinds = (p) => p.map((a) => a.kind);

function harness(w) {
  const body = SRC.slice(SRC.indexOf("const loadState"), SRC.indexOf("if (!EX) throw")) + "\nreturn { loadState, saveState, snapshot, kyberSwap, depositHome, run, tick };";
  const sent = [], approvals = [], logs = [];
  let lastRoute = null;
  const rc = (h) => ({ status: "success", transactionHash: h });
  const arc = {
    readContract: async ({ address, functionName: f, args }) => {
      if (f === "orderCount") return BigInt(w.orders.length);
      if (f === "orders") return w.orders[Number(args[0])];
      if (f === "balanceOf" && address === USDC) return args[0] === EX ? w.exUsdc : w.botArcUsdc;
      if (f === "balanceOf" && address === TOK) return w.exTok;
      if (f === "usdcHeld") return w.usdcHeld ?? 0n;
      if (f === "usdcOwed") return w.usdcOwed ?? 0n;
      if (f === "freeUsdc") return w.exUsdc - (w.usdcHeld ?? 0n) - (w.usdcOwed ?? 0n);
      if (f === "operatorLimitAvailable") return 100_000_000000n;
      if (f === "tokenHeld") return 0n;
      if (f === "tokenOwed") return w.tokOwed;
      if (f === "freeTokens") return w.exTok > w.tokOwed ? w.exTok - w.tokOwed : 0n;
      if (f === "priceOf") return [BigInt(Math.round(w.price * 1e8)), 0n, w.fresh ?? true];
      if (f === "decimals") return 18;
      if (f === "totalSupply") return w.supply;
      throw new Error("arc read " + f);
    },
    waitForTransactionReceipt: async ({ hash }) => rc(hash),
    simulateContract: async (r) => ({ request: r }),
  };
  const rh = {
    readContract: async ({ address, functionName: f, args }) => {
      if (f === "balanceOf" && address === UND) return args[0] === VAULT ? w.reserve : w.homeBal;
      if (f === "balanceOf" && address === USDG) return w.usdg;
      if (f === "tokenCfg") return [true, true, E18 / 1000n];
      if (f === "allowance") return 0n;
      if (f === "quoteDeposit") return 10n ** 15n;
      throw new Error("rh read " + f);
    },
    getBalance: async () => w.eth ?? E18,
    waitForTransactionReceipt: async ({ hash }) => rc(hash),
    simulateContract: async (r) => { if (w.depositFails) throw new Error("InsufficientFee"); return { request: r }; },
  };
  const rhW = {
    sendTransaction: async (tx) => {
      sent.push(tx);
      if (lastRoute.tokenIn === USDG) { w.usdg -= BigInt(lastRoute.amountIn); w.homeBal += BigInt(lastRoute.amountOut); }
      else { w.homeBal -= BigInt(lastRoute.amountIn); w.usdg += BigInt(lastRoute.amountOut); }
      return "0xswap" + sent.length;
    },
    writeContract: async (r) => {
      if (r.functionName === "approve") { approvals.push({ token: r.address, spender: r.args[0], amount: r.args[1] }); return "0xapp"; }
      if (r.functionName === "deposit") { w.homeBal -= r.args[1]; w.reserve += r.args[1]; return "0xdep"; }
      throw new Error("rh write " + r.functionName);
    },
  };
  const arcW = { writeContract: async () => "0xarc", sendTransaction: async () => "0xarc" };
  const fetchStub = async (url) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/routes")) {
      const amountIn = u.searchParams.get("amountIn");
      lastRoute = { tokenIn: getAddress(u.searchParams.get("tokenIn")), amountIn, ...w.route(BigInt(amountIn), getAddress(u.searchParams.get("tokenIn"))) };
      return { json: async () => ({ data: { routeSummary: { amountOut: lastRoute.amountOut.toString(), amountOutUsd: String(lastRoute.amountOutUsd) } } }) };
    }
    if (u.pathname.endsWith("/route/build")) return { json: async () => ({ data: { data: "0x01", routerAddress: w.router ?? ROUTER, transactionValue: "0" } }) };
    if (u.hostname === "li.quest") return { json: async () => ({ status: "PENDING" }) };
    throw new Error("fetch " + url);
  };
  let stateText = w.stateText ?? null;
  const deps = {
    existsSync: () => stateText !== null, readFileSync: () => stateText, writeFileSync: (_, t) => { stateText = t; }, STATE: "/state.json", dry: false,
    arc, rh, arcW, rhW, EX, VAULT, app: { usdc: USDC, oracle: ORACLE }, exAbi: [], erc20Abi: [], oracleAbi: [], tokAbi: [], vaultAbi: [], hubAbi: [],
    acct: { address: BOT }, assets: [{ symbol: "TSLA", token: TOK, underlying: UND }], getAddress, maxUint256, planTick, fetch: fetchStub,
    cfg: { bufferUsd: 0, usdcBufferUsd: 0, minLotUsd: 20, maxBuyUsd: 2000, takeAboveUsd: 20, dailyUsd: 5000 },
    RH: { id: 4663, usdg: USDG, kyber: "robinhood" }, log: (...a) => logs.push(a.join(" ")),
  };
  const fns = new Function(...Object.keys(deps), body)(...Object.values(deps));
  return { ...fns, sent, approvals, logs, world: w, state: () => (stateText ? JSON.parse(stateText) : null) };
}
const order = (owed) => [A(0x99), TOK, true, false, 0n, 50_000000n, owed, 200000n];
const fairRoute = (price) => (amountIn, tokenIn) => tokenIn === USDG
  ? { amountOut: (amountIn * E18) / BigInt(price * 1e6), amountOutUsd: Number(amountIn) / 1e6 }
  : { amountOut: (amountIn * BigInt(price * 1e6)) / E18, amountOutUsd: (Number(amountIn) / 1e18) * price };

test("F1: real tokens already in the bot's wallet count; a failing deposit never buys a second lot", async () => {
  const owed = E18 / 8n;
  assert.ok(!kinds(planTick(snap({ t: { owed, homeBal: owed }, e: { pending: [{ id: 0, buy: true, owed, fillable: false }] }, c: { usdcBufferUsd: 0 } }))).includes("buyHome"));
  const h = harness({ orders: [order(owed)], exUsdc: 50_000000n, usdcHeld: 50_000000n, botArcUsdc: 0n, exTok: 0n, tokOwed: owed, price: 400, supply: 0n, reserve: 0n, homeBal: 0n, usdg: 5000_000000n, depositFails: true, route: fairRoute(400), stateText: JSON.stringify({ scanned: 0, pending: [], deposits: [], spent: [], bridge: null }) });
  for (let i = 0; i < 3; i++) await h.tick();
  assert.equal(h.sent.length, 1, `${h.sent.length} swaps for one order`);
});

test("F1: no ETH for the CCIP fee -> no purchase, and the log says ETH", () => {
  const owed = E18 / 8n;
  const p = planTick(snap({ t: { owed }, b: { ethLow: true }, e: { pending: [{ id: 0, buy: true, owed, fillable: false }] }, c: { usdcBufferUsd: 0 } }));
  assert.deepEqual(kinds(p), ["short"]);
  assert.equal(p[0].reason, "eth");
});

test("F2: a mint stuck > 2 h is still in flight (no re-buy), and a lost state file assumes the vault's unminted amount is ours", async () => {
  const owed = E18 / 8n, dep = owed + owed / 100n, now = Date.now();
  const stateText = JSON.stringify({ scanned: 1, pending: [0], deposits: [{ token: TOK, amount: dep.toString(), at: now - 3 * 3600_000, tx: "0xd" }], spent: [], bridge: null });
  const w = { orders: [order(owed)], exUsdc: 50_000000n, usdcHeld: 50_000000n, botArcUsdc: 0n, exTok: 0n, tokOwed: owed, price: 400, supply: 0n, reserve: dep, homeBal: 0n, usdg: 5000_000000n, route: fairRoute(400) };
  const h = harness({ ...w, stateText });
  const s = await h.snapshot(h.loadState());
  assert.equal(s.tokens[0].inflight, dep);
  assert.ok(!kinds(planTick(s)).includes("buyHome"));
  assert.ok(h.logs.some((l) => l.includes("STUCK")));
  const lost = harness({ ...w, stateText: null });
  const s2 = await lost.snapshot(lost.loadState());
  assert.ok(!kinds(planTick(s2)).includes("buyHome"), "lost state: no re-buy");
  // once the mint lands (gap closes) the record retires
  const landed = harness({ ...w, reserve: dep, supply: dep, exTok: dep, stateText });
  const st = landed.loadState();
  const s3 = await landed.snapshot(st);
  assert.equal(s3.tokens[0].inflight, 0n);
  assert.equal(st.deposits.length, 0);
});

test("F3: the swap guard is the on-chain price, both ways; nothing sells without a price", async () => {
  const half = harness({ orders: [], exUsdc: 0n, botArcUsdc: 0n, exTok: 0n, tokOwed: 0n, price: 400, supply: 0n, reserve: 0n, homeBal: 0n, usdg: 5000_000000n,
    route: (amountIn) => ({ amountOut: (amountIn * E18) / 800_000000n, amountOutUsd: Number(amountIn) / 1e6 }) });
  const t = { symbol: "TSLA", token: TOK, underlying: UND, decimals: 18, priceUsd: 400, fresh: true, minDeposit: 1n };
  await half.run({ deposits: [], spent: [] }, { tokens: [t] }, { kind: "buyHome", symbol: "TSLA", underlying: UND, usdgIn: 100_000000n }).catch(() => {});
  assert.equal(half.sent.length, 0, "half the tokens refused");
  assert.ok(!kinds(planTick(snap({ t: { fresh: false, priceUsd: 0, homeBal: E18 } }))).includes("sellHome"));
  const cheap = harness({ orders: [], exUsdc: 0n, botArcUsdc: 0n, exTok: 0n, tokOwed: 0n, price: 400, supply: 0n, reserve: 0n, homeBal: E18, usdg: 0n, route: () => ({ amountOut: 10_000n, amountOutUsd: 0.01 }) });
  await cheap.run({}, { tokens: [t] }, { kind: "sellHome", symbol: "TSLA", underlying: UND, amount: E18 }).catch(() => {});
  assert.equal(cheap.sent.length, 0, "1 TSLA for a cent refused");
  const fair = harness({ orders: [], exUsdc: 0n, botArcUsdc: 0n, exTok: 0n, tokOwed: 0n, price: 400, supply: 0n, reserve: 0n, homeBal: 0n, usdg: 5000_000000n, route: fairRoute(400) });
  await fair.run({ deposits: [], spent: [] }, { tokens: [t] }, { kind: "buyHome", symbol: "TSLA", underlying: UND, usdgIn: 100_000000n });
  assert.equal(fair.sent.length, 1, "a fair route goes through");
});

test("F4: exact approvals, and only to the pinned Kyber router", async () => {
  const h = harness({ orders: [], exUsdc: 0n, botArcUsdc: 0n, exTok: 0n, tokOwed: 0n, price: 400, supply: 0n, reserve: 0n, homeBal: 0n, usdg: 5000_000000n, route: fairRoute(400) });
  await h.kyberSwap(USDG, UND, 100_000000n, 1n, "buy");
  assert.deepEqual(h.approvals.map((a) => [a.spender, a.amount]), [[ROUTER, 100_000000n]]);
  const evil = harness({ orders: [], exUsdc: 0n, botArcUsdc: 0n, exTok: 0n, tokOwed: 0n, price: 400, supply: 0n, reserve: 0n, homeBal: 0n, usdg: 5000_000000n, route: fairRoute(400), router: A(0xbad) });
  await assert.rejects(evil.kyberSwap(USDG, UND, 100_000000n, 1n, "buy"), /unexpected router/);
  assert.equal(evil.approvals.length, 0);
});

test("F5/F6: USDC stranded on the bot's Arc wallet goes back to the Express first; SHORT says the real reason", () => {
  const e = { usdcBal: 0n, usdcOwed: 100_000000n, freeUsdc: 0n, pending: [{ id: 1, buy: false, owed: 99_600000n, fee: 400000n, fillable: false }] };
  const p = planTick(snap({ e, b: { usdgRh: 0n, usdcArc: 500_000000n } }));
  assert.deepEqual(kinds(p), ["sendArcUsdc"]);
  assert.equal(p[0].usdc, 125_000000n);
  assert.deepEqual(kinds(planTick(snap({ e: { usdcBal: 25_000000n, freeUsdc: 25_000000n }, b: { usdcArc: 100_000000n } }))), ["bridgeHome"], "a failed bridge home is retried");
  const owed = E18 / 8n;
  const s = planTick(snap({ t: { owed }, b: { usdgRh: 5000_000000n }, c: { usdcBufferUsd: 0, dailyLeftUsd: 0 } })).find((a) => a.kind === "short");
  assert.equal(s.reason, "daily limit");
});
