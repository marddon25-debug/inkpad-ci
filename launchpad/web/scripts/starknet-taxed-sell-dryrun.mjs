// Opt-in (network, not in npm test): SELLING a STARKPad launch on the tax-pool extension, on a
// REAL mainnet dry run (starknet_simulateTransactions: nothing is signed or sent). STONKS' pool
// holds no STRK on mainnet (nobody has bought it: every sell quotes 0, so the planner rightly says
// "no route"), so ONE multicall first buys it (the planner's own STRK -> STONKS calls), then sells
// what it bought into STRK (the tax pool alone) and into USDC / ETH (tax pool -> STRK -> the major,
// one multihop swap through Ekubo's router), the way swap.ts builds an Ekubo route: STARKPad's 1%
// fee transfer + the router swap + clear_minimum_to_recipient. Checks: the sell leg lands at least
// its minimum (fill - auto slippage), the 1% fee is taken once on the sell's input, the tax
// extension takes its cut inside the pool (the pool fee), and nothing goes anywhere else.
//   node scripts/starknet-taxed-sell-dryrun.mjs
import { register, registerHooks } from "node:module";
import { mkdtempSync, mkdirSync, rmSync, cpSync } from "node:fs";
import os from "node:os";
import path from "node:path";
registerHooks({
  resolve(spec, ctx, next) {
    if (spec === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
    if (spec === "next/server") return next("next/server.js", ctx);
    return next(spec, ctx);
  },
});
const WEB = "/Users/shinshi/Desktop/Desktop/pushapp/launchpad/web";
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
process.env.KV_REST_API_URL = ""; // .env.local's KV is PRODUCTION: never touch it
process.env.KV_REST_API_TOKEN = "";
delete process.env.STARKNET_RPC_URL;
delete process.env.STARKPAD_FEE_BPS;
const V2 = (await import(`${WEB}/lib/starknet/v2.json`, { with: { type: "json" } })).default;
const FEE = V2.platformRecipient;
process.env.STARKPAD_FEE_RECIPIENT = FEE;
const tmp = mkdtempSync(path.join(os.tmpdir(), "taxsell-"));
mkdirSync(path.join(tmp, ".data"));
if (process.env.REG) cpSync(process.env.REG, path.join(tmp, ".data"), { recursive: true });
process.chdir(tmp);
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));

const SW = await import(`${WEB}/lib/server/starknet/swap.ts`);
const SIM = await import(`${WEB}/lib/server/starknet/sim.ts`);
const LS = await import(`${WEB}/lib/server/starknet/launches.ts`);
const R = await import(`${WEB}/lib/server/starknet/rpc.ts`);
const E = await import(`${WEB}/lib/starknet/encode.ts`);
const EK = await import(`${WEB}/lib/starknet/ekubo.ts`);
const C = await import(`${WEB}/lib/starknet/constants.ts`);

const STONKS = "0x0026a22cebdd28cbc5df80298d6066d043d63aeed1b6a8f6fd5dfd7d158ba5eb";
if (!(await LS.getLaunch(STONKS))) await LS.registerLaunch("0x02b5cb1c4631d29a1c42844a56da42b06d05589337f0b0192a0b83a5d149eae0");
const l = await LS.getLaunch(STONKS);
const key = { ...l.pool, fee: BigInt(l.pool.fee) };
const taker = SW.QUOTE_TAKER;
const pad = (a) => "0x" + BigInt(a).toString(16).padStart(64, "0");
const TRANSFER = BigInt(R.selector("Transfer"));
const transfers = (events) => events.filter((e) => e.keys.length && BigInt(e.keys[0]) === TRANSFER).map((e) => {
  const f = e.keys.length === 3 ? [e.keys[1], e.keys[2], e.data[0], e.data[1]] : e.data;
  return { token: pad(e.from), from: pad(f[0]), to: pad(f[1]), amount: BigInt(f[2]) + (BigInt(f[3]) << 128n) };
});
const MIN = 18447191164202170524n, MAX = 6276949602062853172742588666607187473671941430179807625216n;
const multihop = (path, tokenIn, tokenOut, amountIn, minOut) => {
  const nodes = [E.hexFelt(path.length)];
  let t = tokenIn;
  for (const k of path) {
    const s0 = E.sameAddress(t, k.token0);
    nodes.push(...EK.poolKeyFelts(k), ...E.u256(s0 ? MIN : MAX), "0x0");
    t = s0 ? k.token1 : k.token0;
  }
  return [
    { contract_address: tokenIn, entry_point: "transfer", calldata: [C.EKUBO.router, ...E.u256(amountIn)] },
    { contract_address: C.EKUBO.router, entry_point: "multihop_swap", calldata: [...nodes, E.hexFelt(BigInt(tokenIn)), ...E.i129(amountIn)] },
    { contract_address: C.EKUBO.router, entry_point: "clear_minimum_to_recipient", calldata: [E.hexFelt(BigInt(tokenOut)), ...E.u256(minOut), E.hexFelt(BigInt(taker))] },
    { contract_address: C.EKUBO.router, entry_point: "clear", calldata: [E.hexFelt(BigInt(tokenIn))] },
  ];
};

// 1) the planner's own buy, dry-run alone: how much STONKS it lands
const buy = await SW.planSwap({ taker, sell: C.STRK.address, buy: STONKS, amount: "200" });
const b = await SIM.simulateCalls(taker, buy.calls);
const bought = SIM.tokenDeltas(b.events, taker).get(pad(STONKS)) ?? 0n;
console.log(`buy 200 STRK -> ${bought} STONKS via ${buy.route} (min ${buy.buy.minimum}) ok=${b.ok}`);
let pass = 0, fail = 0;
for (const [sym, out] of [["STRK", C.STRK], ["USDC", C.USDC], ["ETH", C.ETH]]) {
  const amountIn = bought / 2n;
  const feeRaw = amountIn / 100n;
  const ekIn = amountIn - feeRaw;
  const hop = sym === "STRK" ? null : await SW.bestEkuboPool(C.STRK.address, out.address, 10n ** 19n);
  const sellCalls = (minOut) => [
    { contract_address: STONKS, entry_point: "transfer", calldata: [E.hexFelt(BigInt(FEE)), ...E.u256(feeRaw)] },
    ...(hop ? multihop([key, hop.key], STONKS, out.address, ekIn, minOut) : EK.swapCalls({ key, tokenIn: STONKS, tokenOut: out.address, amountIn: ekIn, minOut, recipient: taker, refundIn: false })),
  ];
  const notes = [];
  // the fill (no minimum), then the minimum the planner would set (auto slippage for a meme pool)
  const s0 = await SIM.simulateCalls(taker, [...buy.calls, ...sellCalls(0n)]);
  if (!s0.ok) { fail++; console.log(`FAIL STONKS -> ${sym}: ${s0.revertReason}`); continue; }
  const strkSpentOnBuy = BigInt(buy.sell.amount);
  const d0 = SIM.tokenDeltas(s0.events, taker).get(pad(out.address)) ?? 0n;
  const fill = sym === "STRK" ? d0 + strkSpentOnBuy : d0;
  const slip = SW.autoSlippageBps({ core: false, impactPct: null, driftBps: 0 });
  const minimum = SW.minOut(fill, slip);
  const s = await SIM.simulateCalls(taker, [...buy.calls, ...sellCalls(minimum)]);
  if (!s.ok) { fail++; console.log(`FAIL STONKS -> ${sym}: with the minimum: ${s.revertReason}`); continue; }
  const d = SIM.tokenDeltas(s.events, taker).get(pad(out.address)) ?? 0n;
  const got = sym === "STRK" ? d + strkSpentOnBuy : d;
  if (got < minimum) notes.push(`got ${got} < min ${minimum}`);
  const tr = transfers(s.events);
  const sold = tr.filter((x) => x.token === pad(STONKS) && x.from === pad(taker));
  const toFee = sold.filter((x) => x.to === pad(FEE));
  if (toFee.length !== 1 || toFee[0].amount !== feeRaw) notes.push(`fee ${toFee.map((x) => x.amount)} != ${feeRaw}`);
  const elsewhere = sold.filter((x) => x.to !== pad(FEE) && x.to !== pad(C.EKUBO.router));
  if (elsewhere.length) notes.push(`STONKS paid to ${elsewhere.map((x) => x.to.slice(0, 10))}`);
  if (sold.reduce((a, x) => a + x.amount, 0n) !== amountIn) notes.push("paid != amount");
  // the sell must hit the tax pool (its extension) and nothing outside Ekubo pays the seller
  const outs = tr.filter((x) => x.token === pad(out.address) && x.to === pad(taker));
  if (!outs.length) notes.push("no output to the seller");
  const ok = !notes.length;
  ok ? pass++ : fail++;
  console.log(`${ok ? "PASS" : "FAIL"} STONKS -> ${sym.padEnd(4)} ${hop ? "ekubo-multihop2 (tax pool -> STRK -> " + sym + ")" : "ekubo-direct (tax pool)"} 1 tx: sold ${amountIn} (fee ${feeRaw}) got ${got} >= min ${minimum} (auto ${slip} bps) ${notes.join(" | ")}`);
}
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
