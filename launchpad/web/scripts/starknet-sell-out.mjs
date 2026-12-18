// Opt-in (network, not in npm test): sell a meme or launch token STRAIGHT TO ANOTHER CHAIN in ONE
// Starknet signature (fee + swap + Layerswap deposit), on REAL mainnet dry runs from a real holder
// (nothing is signed or sent; Layerswap swap records are created, never funded). Checks: the quote
// returns; the one multicall dry-runs; STARKPad's fee is exactly 1% of the input, once, in the input
// token; the user's tokens go only to the fee wallet, the swap venue and ONE Layerswap deposit of
// exactly the bridged amount; the swap output lands with the user first; Layerswap's swap record
// pays the destination address given, and nothing else.
//   node scripts/starknet-sell-out.mjs        ONLY=JOB node scripts/starknet-sell-out.mjs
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
  ...(!L("JOB") && L("WPL") ? { WPL: L("WPL") } : {}), // STARKPad launch (STONKS, taxed, has no bids to sell into)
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


const O = await import(`${WEB}/lib/server/starknet/bridgeOut.ts`);
const SPENDERS = [C.EKUBO.router, A.AVNU_EXCHANGE].map(pad);
const DEST = { evm: "0x8ba1f109551bD432803012645Ac136ddd64DBA72", solana: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", tron: "TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE" };
const OUT = [["BASE_MAINNET", "USDC"], ["ARBITRUM_MAINNET", "ETH"], ["BSC_MAINNET", "USDT"], ["SOLANA_MAINNET", "USDC"], ["SOLANA_MAINNET", "SOL"], ["POLYGON_MAINNET", "USDC"], ["OPTIMISM_MAINNET", "ETH"]];
const nets = await O.outNetworks();
let pass = 0, fail = 0;
const only = process.env.ONLY;
for (const [sk, sell] of Object.entries(SOURCES)) {
  if (only && !sk.includes(only)) continue;
  const taker = await holder(sell);
  if (!taker) { console.log(`${sk}: no holder found`); continue; }
  const bal = await balanceOf(sell.address, taker);
  const amount = String(Number(bal / 3n) / 10 ** sell.decimals);
  for (const [network, destToken] of OUT) {
    const t0 = Date.now();
    const line = `${sk.padEnd(12)} -> ${destToken.padEnd(5)} on ${network.padEnd(17)}`;
    const n = nets.find((x) => x.name === network);
    try {
      if (!n) throw new Error("network not offered");
      if (!n.tokens.some((t) => t.symbol === destToken)) throw new Error(`${destToken} not offered there (${n.tokens.map((t) => t.symbol).join(",")})`);
      const destAddress = DEST[n.type] ?? DEST.evm;
      const req = { token: sell.address, amount, network, destToken, destAddress, starknetAddress: taker };
      const plan = await O.planOut(req);
      const r = plan.routes[0];
      const built = await O.createOut({ ...req, via: r.bridgeToken });
      const s = await SIM.simulateCalls(taker, built.calls);
      if (!s.ok) throw new Error(`dry run reverted: ${String(s.revertReason).slice(0, 160)}`);
      const notes = [];
      const tr = transfers(s.events);
      const raw = L2raw(amount, sell.decimals);
      const fee = raw / 100n;
      const wi = built.calls.findIndex((c) => c.entry_point === "watch");
      const dep = built.calls[wi - 1];
      const depTo = pad(dep.calldata[0]);
      const depAmt = BigInt(dep.calldata[1]) + (BigInt(dep.calldata[2]) << 128n);
      const out = tr.filter((x) => x.from === pad(taker));
      const toFee = tr.filter((x) => x.to === pad(FEE));
      if (toFee.length !== 1 || toFee[0].token !== pad(sell.address) || toFee[0].amount !== fee) notes.push(`fee ${toFee.map((x) => `${x.amount} ${x.token.slice(0, 8)}`)} != 1% ${fee}`);
      const bad = out.filter((x) => !(x.to === pad(FEE) || SPENDERS.includes(x.to) || (x.to === depTo && x.token === pad(dep.contract_address) && x.amount === depAmt)));
      if (bad.length) notes.push(`paid elsewhere: ${bad.map((x) => `${x.amount} to ${x.to.slice(0, 10)}`)}`);
      if (out.filter((x) => x.to === depTo).length !== 1) notes.push("not exactly one deposit");
      const paidIn = out.filter((x) => x.token === pad(sell.address)).reduce((a, x) => a + x.amount, 0n);
      if (paidIn !== raw) notes.push(`input paid ${paidIn} != ${raw}`);
      const swapped = E.sameAddress(dep.contract_address, sell.address) ? null : tr.filter((x) => x.to === pad(taker) && x.token === pad(dep.contract_address)).reduce((a, x) => a + x.amount, 0n);
      if (swapped !== null && swapped < depAmt) notes.push(`swap out ${swapped} < deposit ${depAmt}`);
      const rec = await fetch(`https://api.layerswap.io/api/v2/swaps/${built.id}`).then((x) => x.json()).catch(() => null);
      const dst = rec?.data?.swap?.destination_address;
      if (!dst || dst.toLowerCase() !== destAddress.toLowerCase()) notes.push(`Layerswap pays ${dst} not ${destAddress}`);
      const ok = !notes.length;
      ok ? pass++ : fail++;
      console.log(`${ok ? "PASS" : "FAIL"} ${line} via ${r.via.padEnd(16)} ${built.calls.length} calls, 1 tx | in ${amount} ${sk} ($${r.inputUsd.toFixed(2)}) -> ${r.receive} ${destToken} ($${r.outputUsd.toFixed(2)}) | fee ${fee} | deposit ${depAmt} ${r.bridgeToken} | to ${dst} ${((Date.now() - t0) / 1000).toFixed(1)}s ${notes.join(" | ")}`);
    } catch (e) {
      fail++;
      console.log(`FAIL ${line} ${String(e.message).slice(0, 220)} ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    }
  }
}
function L2raw(v, d) { const [w, f = ""] = v.split("."); return BigInt(w) * 10n ** BigInt(d) + BigInt((f + "0".repeat(d)).slice(0, d) || "0"); }
console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
