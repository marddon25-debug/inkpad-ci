// Opt-in (network, not in npm test): "sell into ANY token" on REAL Starknet mainnet dry runs
// (starknet_simulateTransactions, signature and fee skipped: nothing is signed or sent).
// For each source (a STRK-paired meme, a ZEC-paired meme, a STARKPad launch) x target (the
// majors, a ZEC- and a strkBTC-paired meme, STARKPad launches incl. a taxed one, an AVNU-listed
// token) the planner's own calls are dry-run from a real holder, and the raw Transfer events must
// show: ONE transaction; the user pays exactly the amount; the user gets at least the minimum;
// the only other wallet paid is STARKPad's (1% of the input, or AVNU's output cut); every token
// leaving the user goes to the router / AVNU / the fee wallet.
//   node scripts/starknet-sell-any.mjs            ONLY=SI node scripts/starknet-sell-any.mjs
import { register, registerHooks } from "node:module";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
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
process.env.STARKPAD_FEE_RECIPIENT = FEE; // as in production
const REGISTRY = process.env.REGISTRY ?? "https://0xvault.dev/launchpad/api/starknet/launches";

const tmp = mkdtempSync(path.join(os.tmpdir(), "sellany-"));
mkdirSync(path.join(tmp, ".data"));
// REG=<dir>: a .data folder of launch records (rebuilt from the chain with registerLaunch), for
// when the production registry is unreachable; else the production registry.
let reg;
if (process.env.REG) {
  const { cpSync } = await import("node:fs");
  cpSync(process.env.REG, path.join(tmp, ".data"), { recursive: true });
} else {
  reg = await fetch(REGISTRY).then((r) => r.json());
  for (const l of reg.launches ?? []) writeFileSync(path.join(tmp, ".data", `starknet:launch:v2:${l.token}.json`), JSON.stringify(l));
  writeFileSync(path.join(tmp, ".data", "starknet:launches:index:v2.json"), JSON.stringify((reg.launches ?? []).map((l) => ({ token: l.token, symbol: l.symbol, name: l.name, createdAt: l.createdAt ?? 0 }))));
}
process.chdir(tmp);
if (!reg) reg = { launches: await (await import(`${WEB}/lib/server/starknet/launches.ts`)).listLaunches(100) };
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));

const SW = await import(`${WEB}/lib/server/starknet/swap.ts`);
const SIM = await import(`${WEB}/lib/server/starknet/sim.ts`);
const R = await import(`${WEB}/lib/server/starknet/rpc.ts`);
const E = await import(`${WEB}/lib/starknet/encode.ts`);
const C = await import(`${WEB}/lib/starknet/constants.ts`);
const A = await import(`${WEB}/lib/starknet/avnu.ts`);

const pad = (a) => "0x" + BigInt(a).toString(16).padStart(64, "0");
const T = (address, symbol, decimals = 18) => ({ address: pad(address), symbol, decimals });
const launch = (sym) => (reg.launches ?? []).find((l) => l.symbol === sym);
const L = (sym) => (launch(sym) ? T(launch(sym).token, sym) : null);
const SOURCES = {
  SI: T("0x06115e6838f8ee320b7f2650924e431c059beb8770709b0dfd93b9307c3cd7c2", "SI"), // STRK-paired meme
  SHIELDEDCAT: T("0x00d7ae4a00b27ec15c40b399293e198b26ad0cf60600c3be197dfeddc777c4ea", "SHIELDEDCAT"), // ZEC-paired meme
  ...(L("JOB") ? { JOB: L("JOB") } : {}), // STARKPad launch (creator tax)
  // (STONKS, on the tax-pool extension, has no bids on mainnet: its sells are dry-run after a buy
  // in scripts/starknet-taxed-sell-dryrun.mjs)
  ...(L("WPL") ? { WPL: L("WPL") } : {}), // STARKPad launch (v1, untaxed)
};
const TARGETS = {
  STRK: C.STRK, ETH: C.ETH, USDC: C.USDC, USDT: C.USDT, WBTC: C.WBTC,
  SHIELDEDCAT: SOURCES.SHIELDEDCAT,
  EKUBOCAT: T("0x02373d4d441bcc5208144c4317f5deb1ebfb85c2574c8714d3553dc71aca56b6", "EKUBOCAT"), // strkBTC-paired meme
  ...(L("STONKS") ? { STONKS: L("STONKS") } : {}), // STARKPad launch on the tax-pool extension
  ...(L("WPL") ? { WPL: L("WPL") } : {}), // another STARKPad launch
  LORDS: T("0x0124aeb495b947201f5fac96fd1138e326ad86195b98df6dec9009158a533b49", "LORDS"), // AVNU-listed
};
const TRANSFER = BigInt(R.selector("Transfer"));
function transfers(events) {
  const out = [];
  for (const e of events) {
    if (!e.keys.length || BigInt(e.keys[0]) !== TRANSFER) continue;
    let f;
    if (e.keys.length === 3 && e.data.length === 2) f = [e.keys[1], e.keys[2], e.data[0], e.data[1]];
    else if (e.keys.length === 1 && e.data.length === 4) f = e.data;
    else continue;
    out.push({ token: pad(e.from), from: pad(f[0]), to: pad(f[1]), amount: BigInt(f[2]) + (BigInt(f[3]) << 128n) });
  }
  return out;
}
const balanceOf = (t, who) => R.snCall(t, "balance_of", [who]).then((x) => E.fromU256(x[0], x[1] ?? "0x0")).catch(() => 0n);
const holders = new Map();
async function holder(t) {
  if (holders.has(t.address)) return holders.get(t.address);
  const tryAcct = async (a) => (await balanceOf(t.address, a)) > 10n ** BigInt(t.decimals) && ((await R.snNonce(a).catch(() => 0n)) ?? 0n) > 0n
    && (await SIM.simulateCalls(a, [{ contract_address: t.address, entry_point: "transfer", calldata: [a, ...E.u256(1n)] }]).catch(() => ({ ok: false }))).ok;
  const head = Number(await R.snRpc("starknet_blockNumber", []));
  const seen = new Set([pad(C.EKUBO.core), pad(C.EKUBO.router), pad(A.AVNU_EXCHANGE)]);
  let token;
  for (let page = 0; page < 8; page++) {
    const r = await R.snRpc("starknet_getEvents", { filter: { from_block: { block_number: Math.max(0, head - 400_000) }, to_block: "latest", address: t.address, keys: [[pad(TRANSFER)]], chunk_size: 1000, ...(token ? { continuation_token: token } : {}) } });
    const tos = transfers(r.events.map((e) => ({ ...e, from: t.address }))).map((x) => x.to).reverse();
    for (const a of tos) {
      if (seen.has(a) || seen.size > 150) continue;
      seen.add(a);
      if (await tryAcct(a)) return holders.set(t.address, a).get(t.address);
    }
    if (!r.continuation_token) break;
    token = r.continuation_token;
  }
  return holders.set(t.address, null).get(t.address);
}

const SPENDERS = [C.EKUBO.router, A.AVNU_EXCHANGE, FEE].map(pad);
let pass = 0, fail = 0;
const only = process.env.ONLY;
for (const [sk, sell] of Object.entries(SOURCES)) {
  if (only && !sk.includes(only)) continue;
  const taker = await holder(sell);
  if (!taker) { console.log(`${sk}: no holder found`); continue; }
  const bal = await balanceOf(sell.address, taker);
  const amount = String(Number(bal / 5n) / 10 ** sell.decimals);
  for (const [bk, buy] of Object.entries(TARGETS)) {
    if (E.sameAddress(sell.address, buy.address)) continue;
    const t0 = Date.now();
    const line = `${sk.padEnd(12)} -> ${bk.padEnd(12)}`;
    const notes = [];
    try {
      const plan = await SW.planSwap({ taker, sell: sell.address, buy: buy.address, amount, slippageBps: process.env.SLIP ? Number(process.env.SLIP) : undefined });
      const route = plan.route === "ekubo" ? (plan.calls.some((c) => c.entry_point === "multihop_swap") ? `ekubo-multihop${plan.calls.find((c) => c.entry_point === "multihop_swap").calldata[0]}` : `ekubo-direct${plan.calls.some((c) => c.entry_point === "clear") ? "+refund" : ""}`) : "avnu";
      const s = await SIM.simulateCalls(taker, plan.calls);
      if (!s.ok) throw new Error(`dry run reverted: ${String(s.revertReason).slice(0, 160)}`);
      const tr = transfers(s.events);
      const got = SIM.tokenDeltas(s.events, taker).get(pad(buy.address)) ?? 0n;
      const out = tr.filter((x) => x.from === pad(taker));
      const paid = out.filter((x) => x.token === pad(sell.address)).reduce((a, x) => a + x.amount, 0n);
      if (got < BigInt(plan.buy.minimum)) notes.push(`got ${got} < min ${plan.buy.minimum}`);
      if (paid !== BigInt(plan.sell.amount)) notes.push(`paid ${paid} != ${plan.sell.amount}`);
      if (out.some((x) => x.token !== pad(sell.address))) notes.push("another token left the wallet");
      if (out.some((x) => !SPENDERS.includes(x.to))) notes.push(`paid to ${out.filter((x) => !SPENDERS.includes(x.to)).map((x) => x.to.slice(0, 10))}`);
      const toFee = tr.filter((x) => x.to === pad(FEE));
      const feeIn = toFee.filter((x) => x.token === pad(sell.address)).reduce((a, x) => a + x.amount, 0n);
      if (feeIn > BigInt(plan.sell.amount) / 100n) notes.push(`fee ${feeIn} > 1%`);
      if (toFee.some((x) => x.token !== pad(sell.address) && x.token !== pad(buy.address))) notes.push("fee in a third token");
      // Every output Transfer of the bought token from a venue lands with the user (or the fee cut).
      const outs = tr.filter((x) => x.token === pad(buy.address) && SPENDERS.slice(0, 2).concat([pad(C.EKUBO.core)]).includes(x.from));
      // (AVNU's exchange also pays its own protocol fee, 0.1% of the output, to AVNU: in its quote)
      const gross = outs.filter((x) => x.from === pad(A.AVNU_EXCHANGE)).reduce((a, x) => a + x.amount, 0n);
      const third = outs.filter((x) => x.to !== pad(taker) && x.to !== pad(FEE) && !SPENDERS.includes(x.to) && x.to !== pad(C.EKUBO.core));
      const avnuFee = third.filter((x) => x.from === pad(A.AVNU_EXCHANGE) && x.amount * 1000n <= gross * 2n);
      if (third.length > avnuFee.length) notes.push(`output to a third party ${third.filter((x) => !avnuFee.includes(x)).map((x) => x.to.slice(0, 12))}`);
      if (avnuFee.length) notes.push(`(AVNU fee ${avnuFee.map((x) => `${x.amount} to ${x.to.slice(0, 12)}`)})`);
      const ok = !notes.some((n) => !n.startsWith("("));
      ok ? pass++ : fail++;
      console.log(`${ok ? "PASS" : "FAIL"} ${line} ${route.padEnd(16)} 1 tx/${plan.calls.length} calls got ${got} >= min ${plan.buy.minimum} impact ${plan.priceImpactPct}% slip ${plan.slippageBps}${plan.slippageAuto ? "a" : ""} $${(plan.sellUsd ?? 0).toFixed(2)}->$${(plan.buyUsd ?? 0).toFixed(2)} ${((Date.now() - t0) / 1000).toFixed(1)}s ${notes.join(" | ")}`);
    } catch (e) {
      fail++;
      console.log(`FAIL ${line} ${String(e.message).slice(0, 200)} ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    }
  }
}
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
