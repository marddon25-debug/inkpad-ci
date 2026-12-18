// Opt-in (network, not in npm test): AUTO slippage on REAL Starknet mainnet dry runs (nothing is
// signed or sent). A small major trade, a large meme trade (over 10% price impact) and a taxed
// launch trade plan with no slippage given (auto), and each must: pick a sensible slippage (majors
// 0.5-1%, memes more, never above 12%), plan normally at any impact (no refusal), dry-run to at
// least its minimum, and have that minimum enforced on chain (a minimum just above the fill reverts).
//   node scripts/starknet-auto-slippage.mjs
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
  ...(!L("JOB") && L("STONKS") ? { STONKS: L("STONKS") } : {}), // STARKPad launch on the tax-pool extension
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


const QT = SW.QUOTE_TAKER;
const CASES = [
  ["small major STRK->USDC", C.STRK, C.USDC, "50", QT, [50, 100]],
  ["small major USDC->ETH", C.USDC, C.ETH, "20", QT, [50, 100]],
  ["large meme buy STRK->SI (>10% impact)", C.STRK, SOURCES.SI, "40000", QT, [150, 1200]],
  ...(TARGETS.STONKS ? [["taxed launch STRK->STONKS", C.STRK, TARGETS.STONKS, "100", QT, [50, 400]]] : []),
  ["large meme sell SI->STRK", SOURCES.SI, C.STRK, null, null, [150, 1200]],
];
let pass = 0, fail = 0;
for (const [label, sell, buy, amt, who, [lo, hi]] of CASES) {
  const notes = [];
  try {
    const taker = who ?? (await holder(sell));
    const amount = amt ?? String(Number((await balanceOf(sell.address, taker)) / 2n) / 10 ** sell.decimals);
    const plan = await SW.planSwap({ taker, sell: sell.address, buy: buy.address, amount });
    const s = await SIM.simulateCalls(taker, plan.calls);
    const got = s.ok ? SIM.tokenDeltas(s.events, taker).get(pad(buy.address)) ?? 0n : -1n;
    const min = BigInt(plan.buy.minimum);
    if (!plan.slippageAuto) notes.push("not auto");
    if (plan.slippageBps < lo || plan.slippageBps > hi) notes.push(`slippage ${plan.slippageBps} outside ${lo}-${hi}`);
    if (!(min > 0n)) notes.push("minimum 0");
    if (!s.ok) notes.push(`dry run reverted ${s.revertReason}`);
    else if (got < min) notes.push(`got ${got} < min ${min}`);
    const tight = (m) => plan.route === "avnu" ? SW.withAvnuMinimum(plan.calls, m) : plan.calls.map((c) => (c.entry_point === "clear_minimum_to_recipient" ? { ...c, calldata: [c.calldata[0], ...E.u256(m), c.calldata[3]] } : c));
    const over = got > 0n ? await SIM.simulateCalls(taker, tight(got + got / 200n + 1n)) : { ok: true };
    if (over.ok) notes.push("a minimum above the fill did not revert");
    const ok = !notes.length;
    ok ? pass++ : fail++;
    console.log(`${ok ? "PASS" : "FAIL"} ${label.padEnd(40)} ${plan.route.padEnd(5)} impact ${String(plan.priceImpactPct).padStart(6)}% auto slippage ${(plan.slippageBps / 100).toFixed(2)}% | expected ${plan.buy.expected} min ${min} got ${got} | pool fee ${plan.poolFee ? plan.poolFee.pct + "%" : "-"} ${notes.join(" | ")}`);
  } catch (e) {
    fail++;
    console.log(`FAIL ${label.padEnd(40)} ${e.message}`);
  }
}
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
