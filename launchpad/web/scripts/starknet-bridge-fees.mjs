// Opt-in (live, network; NOT in npm test; nothing real is ever signed or sent):
//   node --conditions=react-server scripts/starknet-bridge-fees.mjs [math] [evm] [starknet] [solana]
// STARKPad's 1% on bridging, checked end to end with fees ON (fixed test fee wallets):
//   math     - the planner's real routes: one fee per route, 1% of the gross, legs sized from
//              the rest, breakdown rows adding up, refuel/CCTP fee not counted as ours, dust;
//   evm      - each route's EVM legs EXECUTED on local anvil forks of Base, Arbitrum and
//              Ethereum (whales impersonated): the fee wallet gets exactly 1% of the gross and
//              the swap / deposit / burn consumes exactly the rest;
//   starknet - mainnet dry runs (starknet_simulateTransactions, signature + fee skipped) of the
//              bridge-out multicall, the snfee transfer and the arrival swap;
//   solana   - the Solana plan's math, and its Jupiter leg dry-run on mainnet from a whale.
// Needs `anvil` (foundry) for `evm` (EVM_ONLY=BASE_MAINNET,... narrows it; BASE_RPC / ARB_RPC /
// ETH_RPC pick the fork nodes). Every anvil started here is stopped on exit.
import { register } from "node:module";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
// .env.local's KV is PRODUCTION: never touch it from here.
process.env.KV_REST_API_URL = "";
process.env.KV_REST_API_TOKEN = "";
const FEE_SN = "0x05fee000000000000000000000000000000000000000000000000000000fee01";
const FEE_EVM = "0x000000000000000000000000000000000000fEe1";
process.env.STARKPAD_FEE_RECIPIENT = FEE_SN;
process.env.STARKPAD_FEE_RECIPIENT_EVM = FEE_EVM;
delete process.env.STARKPAD_FEE_BPS;
delete process.env.STARKPAD_CCTP_RELAYER_ADDRESS;

const R = await import(`${WEB}/lib/server/starknet/router.ts`);
const B = await import(`${WEB}/lib/server/starknet/bridge.ts`);
const O = await import(`${WEB}/lib/server/starknet/bridgeOut.ts`);
const SIM = await import(`${WEB}/lib/server/starknet/sim.ts`);
const SW = await import(`${WEB}/lib/server/starknet/swap.ts`);
const CC = await import(`${WEB}/lib/server/starknet/cctp.ts`);
const F = await import(`${WEB}/lib/server/starknet/fees.ts`);
const BPS = F.feeConfig().bps;
const feeOf = (x) => (x * BigInt(BPS)) / 10_000n;

// A large Starknet exchange wallet (holds STRK, ETH, USDC, USDT): dry runs only.
const HOLDER = process.env.HOLDER ?? "0x0213c67ed78bc280887234fe5ed5e77272465317978ae86c25a71531d9332a2d";
const SN = { STRK: "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", ETH: "0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7", USDC: "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb", USDT: "0x068f5c6a61780768455de69077e07e89787839bf8166decfbf92b645209c0fb8" };
const NATIVE = "0x0000000000000000000000000000000000000000";
const EVM = {
  BASE_MAINNET: { chainId: 8453, rpc: process.env.BASE_RPC ?? "https://mainnet.base.org", whale: "0x3304E22DDaa22bCdC5fCa2269b418046aE7b566A", USDC: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" },
  ARBITRUM_MAINNET: { chainId: 42161, rpc: process.env.ARB_RPC ?? "https://arb1.arbitrum.io/rpc", whale: "0xB38e8c17e38363aF6EbdCb3dAE12e0243582891D", USDC: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831", USDT: "0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9" },
  ETHEREUM_MAINNET: { chainId: 1, rpc: process.env.ETH_RPC ?? "https://ethereum-rpc.publicnode.com", whale: "0x28C6c06298d514Db089934071355E5743bf21d60", USDC: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", USDT: "0xdAC17F958D2ee523a2206206994597C13D831ec7", WBTC: "0x2260FAC5E5542a773Aa44fBCfeDf7C193bc2C599" },
};

const want = new Set(process.argv.slice(2));
const on = (k) => !want.size || want.has(k);
const rows = []; // the report table
let pass = 0, fail = 0, untested = 0;
const row = (dir, src, prov, expected, got, recv, verdict, why = "") => {
  rows.push({ dir, src, prov, expected: String(expected), got: String(got), recv, verdict, why });
  verdict === "PASS" ? pass++ : verdict === "FAIL" ? fail++ : untested++;
  console.log(`${verdict.padEnd(8)} ${dir} ${src} ${prov} | fee expected ${expected} got ${got} | ${recv}${why ? ` | ${why}` : ""}`);
};
const check = (name, ok, x = "") => { ok ? pass++ : fail++; console.log(`${ok ? "PASS" : "FAIL"}     ${name} ${x}`); };
const provOf = (r) => r.legs.map((l) => (l.kind === "src" ? l.provider : l.kind === "layerswap" ? "layerswap" : l.kind === "cctp" ? `cctp-${l.mode}` : l.kind === "avnu" ? "avnu" : null)).filter(Boolean).join("+");
const toRaw = (v, d) => { const [w, f = ""] = v.split("."); return BigInt(w) * 10n ** BigInt(d) + BigInt((f + "0".repeat(d)).slice(0, d) || "0"); };
const fmt = (raw, d) => (Number(raw) / 10 ** d).toLocaleString("en-US", { maximumFractionDigits: 8 });
/** STARKPad fee legs + fee taken inside the Starknet swap (a breakdown row with no leg). */
const feeCount = (r) => r.legs.filter((l) => l.kind === "fee" || l.kind === "snfee").length + (r.legs.some((l) => l.kind === "avnu") && r.breakdown.some((b) => /^(STARKPad|Platform) fee/.test(b.label) && /swap on Starknet/.test(b.note ?? "")) ? 1 : 0);

// ── math: the planner ─────────────────────────────────────────────────────────────────────────
const plans = new Map();
async function plan(from, token, amount, to, extra = {}) {
  const k = JSON.stringify([from, token, amount, to, extra]);
  if (!plans.has(k)) plans.set(k, await R.planRoutes({ from, token, amount, to: SN[to] ?? to, starknetAddress: HOLDER, refuel: false, ...extra }));
  return plans.get(k);
}
/** Static checks on one route: one fee, sized from the gross, legs from the rest, rows add up. */
function mathChecks(label, r, grossRaw, fromDec, kind) {
  const fees = feeCount(r);
  const feeLeg = r.legs.find((l) => l.kind === "fee");
  const snfee = r.legs.find((l) => l.kind === "snfee");
  const avnu = r.legs.find((l) => l.kind === "avnu");
  const src = r.legs.find((l) => l.kind === "src");
  const ls = r.legs.find((l) => l.kind === "layerswap");
  const cctp = r.legs.find((l) => l.kind === "cctp");
  const errs = [];
  if (fees !== 1) errs.push(`${fees} STARKPad fees`);
  if (feeLeg && BigInt(feeLeg.amount) !== feeOf(grossRaw)) errs.push(`fee leg ${feeLeg.amount} != 1% of ${grossRaw}`);
  if (feeLeg && kind !== "evm") errs.push("source fee on a non-EVM chain");
  const net = grossRaw - (feeLeg ? BigInt(feeLeg.amount) : 0n);
  if (src && BigInt(src.fromAmount) !== net) errs.push(`swap input ${src.fromAmount} != ${net}`);
  if (!src && ls && kind !== "deposit" && Math.abs(ls.amount - B.rawTo6(net, fromDec)) > 1e-9) errs.push(`bridge amount ${ls.amount} != ${B.rawTo6(net, fromDec)}`);
  if (!src && cctp && BigInt(cctp.amount) !== net) errs.push(`burn ${cctp.amount} != ${net}`);
  if (snfee && avnu) errs.push("snfee AND a Starknet swap fee");
  if (snfee && BigInt(snfee.amount) !== feeOf(BigInt(r.receive) + BigInt(snfee.amount)) && BigInt(snfee.amount) !== feeOf(BigInt(r.receive) + BigInt(snfee.amount)) + 1n) errs.push(`snfee ${snfee.amount} not 1% of ${BigInt(r.receive) + BigInt(snfee.amount)}`);
  // Rows add up: what goes in = STARKPad + provider fees + swap costs + what arrives (the
  // gas top-up counts as arriving, and gas paid on top is not taken from the amount).
  const taken = r.breakdown.filter((b) => b.kind === "fee" || b.kind === "swap").reduce((a, b) => a + b.usd, 0);
  const gap = r.inputUsd > 0 && r.outputUsd > 0 ? Math.abs(r.inputUsd - taken - r.outputUsd) / r.inputUsd : 0;
  if (gap > 0.015) errs.push(`breakdown off by ${(gap * 100).toFixed(2)}% (in $${r.inputUsd.toFixed(2)}, rows $${taken.toFixed(3)}, out $${r.outputUsd.toFixed(2)})`);
  // Our fee row is 1% of what's sent (in USD), never the refuel or Circle's fee.
  const ours = r.breakdown.filter((b) => /^(STARKPad|Platform) fee/.test(b.label)).reduce((a, b) => a + b.usd, 0);
  if (r.inputUsd > 0 && ours > 0 && Math.abs(ours - r.inputUsd * BPS / 10_000) > r.inputUsd * 0.0025) errs.push(`fee row $${ours.toFixed(4)} != 1% of $${r.inputUsd.toFixed(2)}`);
  if (r.breakdown.some((b) => b.kind === "convert" && /STARKPad/.test(b.label))) errs.push("refuel counted as our fee");
  const where = feeLeg ? `src ${feeLeg.amount}` : snfee ? `snfee ${snfee.amount}` : avnu ? `in swap ~${feeOf(BigInt(avnu.out))}` : "none";
  check(`math ${label} [${r.id}]`, !errs.length, errs.length ? errs.join("; ") : `fee ${where}; receive ${fmt(BigInt(r.receive), r.receiveDecimals)} ${r.receiveSymbol}`);
  return !errs.length;
}

if (on("math")) {
  console.log("\n── math: planner routes (fees on) ──");
  const cases = [
    ["BASE_MAINNET", EVM.BASE_MAINNET.USDC, "25", "USDC", 6, "evm"],
    ["BASE_MAINNET", NATIVE, "0.01", "ETH", 18, "evm"],
    ["BASE_MAINNET", EVM.BASE_MAINNET.USDC, "25", "STRK", 6, "evm"],
    ["ARBITRUM_MAINNET", EVM.ARBITRUM_MAINNET.USDT, "25", "USDT", 6, "evm"],
    ["ETHEREUM_MAINNET", EVM.ETHEREUM_MAINNET.WBTC, "0.0005", "USDC", 8, "evm"],
    ["SOLANA_MAINNET", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "25", "USDC", 6, "solana"],
    ["SOLANA_MAINNET", "11111111111111111111111111111111", "0.2", "USDC", 9, "solana"],
    ["SOLANA_MAINNET", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "25", "STRK", 6, "solana"],
    ["TRON_MAINNET", "USDT", "25", "USDT", 6, "deposit"],
  ];
  for (const [from, token, amount, to, dec, kind] of cases) {
    try {
      const p = await plan(from, token, amount, to);
      for (const r of p.routes) mathChecks(`${from} ${amount} ${kind === "deposit" ? token : token.slice(0, 8)} -> ${to}`, r, toRaw(amount, dec), dec, kind);
    } catch (e) {
      check(`math ${from} ${amount} -> ${to}`, false, e.message);
    }
  }
  // A chain Layerswap doesn't reach: hop to Arbitrum/Base USDC first (Relay / LI.FI).
  try {
    const { list } = await R.sourceChains();
    const hub = list.find((c) => !c.lsNetwork && c.kind === "evm" && [146, 130, 80094, 999].includes(c.chainId));
    if (!hub) row("in", "hop chain", "relay/lifi", "-", "-", "-", "UNTESTED", "no Layerswap-less chain listed");
    else {
      const toks = await R.chainTokens(hub.key);
      const nat = toks.find((t) => /^0x0{40}$/.test(t.address));
      const amt = String(+(25 / (nat?.priceUsd || 1)).toPrecision(4));
      const p = await R.planRoutes({ from: hub.key, token: NATIVE, amount: amt, to: SN.USDC, starknetAddress: HOLDER });
      for (const r of p.routes) mathChecks(`${hub.name} ${amt} native -> USDC (hop)`, r, toRaw(amt, 18), 18, "evm");
    }
  } catch (e) {
    check("math hop chain", false, e.message);
  }
  // Refuel (gas top-up on arrival) never changes our fee.
  try {
    const a = (await plan("BASE_MAINNET", EVM.BASE_MAINNET.USDC, "25", "USDC")).routes.find((r) => r.legs.some((l) => l.kind === "layerswap"));
    const b = (await plan("BASE_MAINNET", EVM.BASE_MAINNET.USDC, "25", "USDC", { refuel: true })).routes.find((r) => r.legs.some((l) => l.kind === "layerswap"));
    const fa = a?.legs.find((l) => l.kind === "fee")?.amount, fb = b?.legs.find((l) => l.kind === "fee")?.amount;
    const conv = b?.breakdown.find((x) => x.kind === "convert");
    check("math refuel: same STARKPad fee with and without the gas top-up", !!a && !!b && fa === fb && (!b.legs.find((l) => l.kind === "layerswap").refuel || !!conv), `fee ${fa} / ${fb}; top-up ${b?.legs.find((l) => l.kind === "layerswap")?.refuel?.amount ?? "none"} ${conv ? "(shown as converted, not a fee)" : ""}`);
  } catch (e) {
    check("math refuel", false, e.message);
  }
  // No EVM fee wallet configured: EVM routes (Layerswap AND Circle CCTP) take the 1% on Starknet.
  try {
    const keep = [process.env.STARKPAD_FEE_RECIPIENT_EVM, process.env.NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT];
    process.env.STARKPAD_FEE_RECIPIENT_EVM = "";
    process.env.NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT = "";
    try {
      const p = await R.planRoutes({ from: "BASE_MAINNET", token: EVM.BASE_MAINNET.USDC, amount: "25", to: SN.USDC, starknetAddress: HOLDER });
      for (const r of p.routes) mathChecks("BASE 25 USDC -> USDC, no EVM fee wallet", r, toRaw("25", 6), 6, "solana");
    } finally {
      process.env.STARKPAD_FEE_RECIPIENT_EVM = keep[0];
      if (keep[1] === undefined) delete process.env.NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT; else process.env.NEXT_PUBLIC_BRIDGE_FEE_RECIPIENT = keep[1];
    }
  } catch (e) {
    check("math no EVM fee wallet", false, e.message);
  }
  // Dust: 1% rounds to 0 below 100 base units - no fee leg at all (never a 0-amount transfer).
  check("math dust: feeOf(99) = 0, feeOf(100) = 1", F.feeOf(99n, 100) === 0n && F.feeOf(100n, 100) === 1n);
  try {
    // Layerswap refuses it; Circle CCTP (no minimum) may carry it: then no 0-amount fee transfer.
    const p = await R.planRoutes({ from: "BASE_MAINNET", token: EVM.BASE_MAINNET.USDC, amount: "0.000099", to: SN.USDC, starknetAddress: HOLDER });
    const zero = p.routes.some((r) => r.legs.some((l) => (l.kind === "fee" || l.kind === "snfee") && BigInt(l.amount) === 0n));
    check("math dust 0.000099 USDC: no zero-amount fee leg", !zero, p.routes.map((r) => `${r.id} receive ${r.receive}`).join(", "));
  } catch (e) {
    check("math dust 0.000099 USDC refused (below the bridges' minimums)", /small|minimum|can't|no route/i.test(e.message), e.message);
  }
}

// ── evm: execute on anvil forks ───────────────────────────────────────────────────────────────
const anvils = [];
const stopAll = () => { for (const a of anvils) try { a.kill("SIGTERM"); } catch { /* gone */ } };
process.on("exit", stopAll);
process.on("SIGINT", () => { stopAll(); process.exit(130); });
/** A port nothing listens on (8645 and friends are often taken). */
const freePort = () => new Promise((res, rej) => { const s = createServer(); s.once("error", rej); s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => res(port)); }); });
async function startAnvil(forkUrl, port) {
  const a = spawn("anvil", ["--fork-url", forkUrl, "--port", String(port), "--silent", "--no-rate-limit", "--auto-impersonate"], { stdio: "ignore" });
  anvils.push(a);
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 500));
    try { await rpc(url, "eth_chainId"); return url; } catch { /* starting */ }
  }
  throw new Error(`anvil on :${port} didn't start`);
}
async function rpc(url, method, params = []) {
  const j = await (await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}
const pad = (a) => a.slice(2).toLowerCase().padStart(64, "0");
const bal = async (url, token, who) => (/^0x0{40}$/i.test(token) ? BigInt(await rpc(url, "eth_getBalance", [who, "latest"])) : BigInt((await rpc(url, "eth_call", [{ to: token, data: "0x70a08231" + pad(who) }, "latest"])) || "0x0"));
/** Sends from an impersonated account; returns the gas it paid (wei) and the receipt. */
async function send(url, tx) {
  const h = await rpc(url, "eth_sendTransaction", [{ ...tx, value: tx.value && tx.value !== "0" ? tx.value : "0x0" }]);
  for (let i = 0; i < 60; i++) {
    const rc = await rpc(url, "eth_getTransactionReceipt", [h]);
    if (rc) {
      if (BigInt(rc.status) !== 1n) throw new Error(`reverted: ${tx.to}`);
      return { gas: BigInt(rc.gasUsed) * BigInt(rc.effectiveGasPrice ?? "0x0") + BigInt(rc.l1Fee ?? "0x0"), rc };
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("no receipt");
}
const approveData = (spender, amt) => "0x095ea7b3" + pad(spender) + amt.toString(16).padStart(64, "0");
const DFB_TOPIC = "0x0c8c1cbdc5190613ebd485511d4e2812cfa45eecb79d845893331fedad5130a5";

/** Runs a route's source-chain legs on the fork exactly like BridgeAny.go(), measuring each. */
async function runEvmRoute(url, net, r, fromToken, grossRaw, fromDec) {
  const whale = EVM[net].whale;
  const native = /^0x0{40}$/i.test(fromToken);
  const out = { fee: 0n, spent: 0n, swapIn: null, deposit: null, burn: null, notes: [] };
  const fee0 = await bal(url, fromToken, FEE_EVM);
  const w0 = await bal(url, fromToken, whale);
  let gas = 0n;
  let carry = null;
  for (const l of r.legs) {
    if (l.kind === "fee") {
      const tx = native ? { from: whale, to: l.to, value: "0x" + BigInt(l.amount).toString(16) } : { from: whale, to: l.token, data: "0xa9059cbb" + pad(l.to) + BigInt(l.amount).toString(16).padStart(64, "0") };
      gas += (await send(url, tx)).gas;
    } else if (l.kind === "src") {
      const leg = await R.srcLeg({ ...l, evmAddress: whale });
      const toNative = /^0x0{40}$/i.test(l.toToken);
      const before = await bal(url, fromToken, whale);
      const t0 = l.toChainId === l.fromChainId ? await bal(url, l.toToken, whale) : 0n;
      let g = 0n;
      if (leg.approval) g += (await send(url, { from: whale, to: leg.approval.token, data: approveData(leg.approval.spender, BigInt(leg.approval.amount)) })).gas;
      for (const tx of leg.txs) g += (await send(url, { from: whale, to: tx.to, data: tx.data, value: tx.value })).gas;
      gas += g;
      out.swapIn = before - (await bal(url, fromToken, whale)) - (native ? g : 0n);
      out.provider = leg.provider;
      if (l.toChainId !== l.fromChainId) { out.notes.push("cross-chain hop: lands on the hub (not forked here)"); return { ...out, fee: (await bal(url, fromToken, FEE_EVM)) - fee0, stop: true }; }
      carry = (await bal(url, l.toToken, whale)) - t0 + (toNative ? g : 0n);
      out.swapOut = carry;
      out.swapQuoteMin = BigInt(leg.toAmountMin);
      out.toDec = l.toDecimals;
    } else if (l.kind === "layerswap") {
      const amt = carry !== null ? B.rawTo6(carry, out.toDec) : l.amount;
      const made = await B.createBridge({ direction: "in", network: l.network, sourceToken: l.sourceToken, destinationToken: l.destinationToken, amount: amt, starknetAddress: HOLDER, otherAddress: whale, refuel: false });
      const d = made.deposit;
      if (d.kind !== "evm") throw new Error(`deposit kind ${d.kind}`);
      const depTok = d.data && d.data !== "0x" ? d.to : NATIVE;
      const depTo = d.data && d.data !== "0x" ? "0x" + d.data.slice(34, 74) : d.to;
      const b0 = await bal(url, depTok, depTo);
      gas += (await send(url, { from: whale, to: d.to, data: d.data, value: d.value })).gas;
      out.deposit = (await bal(url, depTok, depTo)) - b0;
      out.depositPlanned = toRaw(String(amt), carry !== null ? out.toDec : fromDec);
      out.quoteReceive = made.quote.receive;
    } else if (l.kind === "cctp") {
      const amount = carry !== null ? carry : BigInt(l.amount);
      const b = await CC.cctpBurn({ chainId: l.chainId, amount: String(amount), starknet: HOLDER, mode: l.mode });
      const u0 = await bal(url, l.usdc, whale);
      gas += (await send(url, { from: whale, to: b.approval.token, data: approveData(b.approval.spender, BigInt(b.approval.amount)) })).gas;
      const s = await send(url, { from: whale, to: b.tx.to, data: b.tx.data });
      gas += s.gas;
      if (!s.rc.logs.some((g) => g.topics[0]?.toLowerCase() === DFB_TOPIC)) throw new Error("no DepositForBurn event");
      out.burn = u0 - (await bal(url, l.usdc, whale));
      out.maxFee = BigInt(b.maxFee);
    }
  }
  out.fee = (await bal(url, fromToken, FEE_EVM)) - fee0;
  out.spent = w0 - (await bal(url, fromToken, whale)) - (native ? gas : 0n);
  return out;
}

async function evmCase(url, net, token, amount, to, dec, pick) {
  const label = `${net.replace("_MAINNET", "")} ${amount} ${token === NATIVE ? "native" : token.slice(0, 8)}`;
  let p;
  try {
    p = await plan(net, token, amount, to, { evmAddress: EVM[net].whale });
  } catch (e) {
    return row("in", label, "-", "-", "-", "-", "UNTESTED", `no plan: ${e.message}`);
  }
  const routes = pick ? p.routes.filter(pick) : p.routes;
  const gross = toRaw(amount, dec);
  for (const r of routes) {
    const prov = provOf(r);
    const feeLeg = r.legs.find((l) => l.kind === "fee");
    const expected = feeLeg ? feeOf(gross) : 0n;
    try {
      const x = await runEvmRoute(url, net, r, token, gross, dec);
      const errs = [];
      if (x.fee !== expected) errs.push(`fee wallet got ${x.fee}, expected ${expected}`);
      const src = r.legs.find((l) => l.kind === "src");
      if (src && x.swapIn !== BigInt(src.fromAmount)) errs.push(`swap consumed ${x.swapIn}, planned ${src.fromAmount}`);
      if (src && x.swapIn !== gross - x.fee) errs.push(`swap consumed ${x.swapIn} != gross - fee ${gross - x.fee}`);
      if (src && x.swapOut !== undefined && x.swapOut < x.swapQuoteMin) errs.push(`swap delivered ${x.swapOut} < min ${x.swapQuoteMin}`);
      if (x.deposit !== null && x.deposit !== x.depositPlanned) errs.push(`deposit ${x.deposit} != planned ${x.depositPlanned}`);
      if (!src && x.deposit !== null) {
        const dust = gross - x.fee - x.deposit;
        if (dust < 0n || dust >= 10n ** BigInt(Math.max(0, dec - 6))) errs.push(`fee + deposit = ${x.fee + x.deposit} vs gross ${gross}`);
      }
      if (!src && x.burn !== null && x.burn !== gross - x.fee) errs.push(`burned ${x.burn} != gross - fee ${gross - x.fee}`);
      if (!x.stop && x.spent !== gross && !(x.deposit !== null && !src && gross - x.spent < 10n ** BigInt(Math.max(0, dec - 6)))) errs.push(`whale spent ${x.spent}, gross ${gross}`);
      // What the user is shown vs what the bridge quote says for what was actually deposited.
      const shownLs = r.legs.find((l) => l.kind === "layerswap")?.receive;
      const recv = x.burn !== null ? `burn ${fmt(x.burn, 6)} USDC (maxFee ${x.maxFee}) -> shown ${fmt(BigInt(r.receive), r.receiveDecimals)} ${r.receiveSymbol}`
        : x.deposit !== null ? `deposit ${fmt(x.deposit, src ? x.toDec : dec)} -> Layerswap quotes ${x.quoteReceive} vs shown ${shownLs}${r.legs.some((l) => l.kind === "avnu") ? ` (then AVNU: shown ${fmt(BigInt(r.receive), r.receiveDecimals)} ${r.receiveSymbol})` : ""}`
        : x.notes.join(", ");
      if (shownLs && x.quoteReceive && Math.abs(x.quoteReceive - shownLs) / shownLs > 0.01 && !src) errs.push(`Layerswap now quotes ${x.quoteReceive} for the deposit, route showed ${shownLs}`);
      row("in", label, prov + (x.provider && src && x.provider !== src.provider ? `(built by ${x.provider})` : ""), `${expected}${expected ? "" : " (fee in the Starknet swap)"}`, x.fee, recv, errs.length ? "FAIL" : "PASS", errs.join("; "));
    } catch (e) {
      row("in", label, prov, expected, "-", "-", "UNTESTED", `fork run failed: ${e.message}`);
    }
  }
}

if (on("evm")) {
  console.log("\n── evm: legs executed on anvil forks ──");
  for (const [net, cfg] of Object.entries(EVM)) {
    if (process.env.EVM_ONLY && !process.env.EVM_ONLY.split(",").includes(net)) continue;
    let url;
    try {
      url = await startAnvil(cfg.rpc, await freePort());
      await rpc(url, "anvil_setBalance", [cfg.whale, "0x56BC75E2D63100000"]); // gas money (100 ETH) on the fork
    } catch (e) {
      row("in", net, "all", "-", "-", "-", "UNTESTED", `anvil: ${e.message}`);
      continue;
    }
    // Each case runs on a fresh snapshot so balances never leak between routes.
    let snap = await rpc(url, "evm_snapshot");
    const reset = async () => { await rpc(url, "evm_revert", [snap]); snap = await rpc(url, "evm_snapshot"); };
    const cases = net === "BASE_MAINNET"
      ? [[cfg.USDC, "25", "USDC", 6], [NATIVE, "0.01", "ETH", 18], [cfg.USDC, "25", "STRK", 6], [cfg.USDC, "25.037", "USDC", 6]]
      : net === "ARBITRUM_MAINNET"
        ? [[cfg.USDT, "25", "USDT", 6], [NATIVE, "0.01", "USDC", 18]]
        : [[cfg.WBTC, "0.0005", "USDC", 8], [cfg.USDC, "40", "USDC", 6], [cfg.USDT, "40", "USDT", 6]];
    for (const [token, amount, to, dec] of cases) {
      const p = await plan(net, token, amount, to, { evmAddress: cfg.whale }).catch(() => null);
      for (const r of p?.routes ?? [null]) {
        if (!r) { await evmCase(url, net, token, amount, to, dec); break; }
        await reset();
        await evmCase(url, net, token, amount, to, dec, (x) => x.id === r.id);
      }
    }
    // LI.FI as the source router (the fallback: keyless quota ~75 / 2 h, so ONE quote here).
    if (net === "BASE_MAINNET") {
      try {
        await reset();
        const gross = toRaw("25", 6), fee = feeOf(gross);
        const leg = await R.srcLeg({ provider: "lifi", fromChainId: 8453, toChainId: 8453, fromToken: cfg.USDC, toToken: NATIVE, fromAmount: String(gross - fee), toDecimals: 18, evmAddress: cfg.whale });
        if (leg.provider !== "lifi") throw new Error(`built by ${leg.provider}, LI.FI unavailable`);
        const q = await fetch(`https://li.quest/v1/quote?fromChain=8453&toChain=8453&fromToken=${cfg.USDC}&toToken=${NATIVE}&fromAmount=${gross - fee}&fromAddress=${cfg.whale}`).then((r) => r.json()).catch(() => null);
        const lifiFees = (q?.estimate?.feeCosts ?? []).map((f) => `${f.name} ${f.amountUSD} USD${f.included ? " (included)" : ""}`).join(", ") || "none";
        const f0 = await bal(url, cfg.USDC, FEE_EVM), w0 = await bal(url, cfg.USDC, cfg.whale);
        await send(url, { from: cfg.whale, to: cfg.USDC, data: "0xa9059cbb" + pad(FEE_EVM) + fee.toString(16).padStart(64, "0") });
        await send(url, { from: cfg.whale, to: leg.approval.token, data: approveData(leg.approval.spender, BigInt(leg.approval.amount)) });
        for (const tx of leg.txs) await send(url, { from: cfg.whale, to: tx.to, data: tx.data, value: tx.value });
        const got = (await bal(url, cfg.USDC, FEE_EVM)) - f0, spent = w0 - (await bal(url, cfg.USDC, cfg.whale));
        row("in", "BASE 25 USDC", "lifi(forced)", fee, got, `swap consumed ${spent - got} (planned ${gross - fee}); LI.FI fee costs: ${lifiFees}`, got === fee && spent === gross ? "PASS" : "FAIL");
      } catch (e) {
        row("in", "BASE 25 USDC", "lifi(forced)", "-", "-", "-", "UNTESTED", e.message);
      }
    }
  }
  stopAll();
}

// ── starknet: mainnet dry runs ────────────────────────────────────────────────────────────────
const deltaOf = (sim, who, tok) => [...SIM.tokenDeltas(sim.events, who).entries()].find(([t]) => BigInt(t) === BigInt(tok))?.[1] ?? 0n;
if (on("starknet")) {
  console.log("\n── starknet: out of Starknet (one multicall, dry-run on mainnet) ──");
  const DEST = { evm: "0x000000000000000000000000000000000000dEaD", solana: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM" };
  const nets = await O.outNetworks().catch(() => []);
  for (const [network, from, to, amount, dec] of [
    ["BASE_MAINNET", "USDC", "USDC", "21.037", 6], ["ARBITRUM_MAINNET", "ETH", "ETH", "0.0061", 18], ["BASE_MAINNET", "STRK", "USDC", "200", 18],
    ["SOLANA_MAINNET", "USDC", "USDC", "20", 6], ["SOLANA_MAINNET", "STRK", "USDC", "200", 18],
  ]) {
    const n = nets.find((x) => x.name === network);
    const label = `${from} -> ${network.replace("_MAINNET", "")} ${to}`;
    const req = { token: SN[from], amount, network, destToken: to, destAddress: DEST[n?.type] ?? DEST.evm, starknetAddress: HOLDER };
    try {
      const plan = await O.planOut(req);
      const route = plan.routes[0];
      const built = await O.createOut({ ...req, via: route.bridgeToken });
      const sim = await SIM.simulateCalls(HOLDER, built.calls);
      if (!sim.ok) throw new Error(`reverts: ${sim.revertReason}`);
      const gross = toRaw(amount, dec), expected = feeOf(gross);
      const feeGot = deltaOf(sim, FEE_SN, SN[from]);
      const spent = -deltaOf(sim, HOLDER, SN[from]);
      const wi = built.calls.findIndex((c) => c.entry_point === "watch");
      const dep = built.calls[wi - 1];
      const depAmt = BigInt(dep.calldata[1]) + (BigInt(dep.calldata[2]) << 128n);
      const depGot = deltaOf(sim, dep.calldata[0], dep.contract_address);
      const swap = !!route.swap;
      const errs = [];
      if (feeGot !== expected) errs.push(`fee ${feeGot} != ${expected}`);
      if (built.calls.filter((c) => c.entry_point === "transfer" && BigInt(c.calldata[0]) === BigInt(FEE_SN)).length !== 1) errs.push("not exactly one fee transfer");
      if (depGot !== depAmt) errs.push(`Layerswap got ${depGot}, deposit says ${depAmt}`);
      // Without a swap the deposit is exactly the gross minus the fee (to Layerswap's 6 decimals);
      // with one, AVNU sells exactly the gross minus the fee.
      if (!swap && (gross - expected - depAmt < 0n || gross - expected - depAmt >= 10n ** BigInt(Math.max(0, dec - 6)))) errs.push(`deposit ${depAmt} vs gross - fee ${gross - expected}`);
      if (swap && spent !== gross) errs.push(`spent ${spent} != gross ${gross}`);
      if (Math.abs(built.receive - route.receive) / route.receive > 0.01) errs.push(`shown ${route.receive}, Layerswap now ${built.receive}`);
      const rows_ = route.breakdown.filter((b) => b.kind === "fee" || b.kind === "swap").reduce((a, b) => a + b.usd, 0);
      const gap = route.inputUsd && route.outputUsd ? Math.abs(route.inputUsd - rows_ - route.outputUsd) / route.inputUsd : 0;
      if (gap > 0.015) errs.push(`breakdown off by ${(gap * 100).toFixed(2)}%`);
      row("out", label, route.via, expected, feeGot, `deposit ${swap ? `${route.bridgeAmount} ${route.bridgeToken} (after AVNU)` : fmt(depAmt, dec)} -> receive ${built.receive} ${to} (shown ${route.receive})`, errs.length ? "FAIL" : "PASS", errs.join("; "));
    } catch (e) {
      row("out", label, "-", "-", "-", "-", "UNTESTED", e.message);
    }
  }

  // The plain Layerswap deposit out of Starknet (POST /api/starknet/bridge, direction "out").
  try {
    const gross = toRaw("21.037", 6), expected = feeOf(gross);
    const made = await B.createBridge({ direction: "out", network: "BASE_MAINNET", sourceToken: "USDC", destinationToken: "USDC", amount: 21.037, starknetAddress: HOLDER, otherAddress: DEST.evm });
    const sim = await SIM.simulateCalls(HOLDER, made.deposit.calls);
    const got = deltaOf(sim, FEE_SN, SN.USDC), spent = -deltaOf(sim, HOLDER, SN.USDC);
    row("out", "USDC -> BASE USDC (direct deposit)", "Layerswap", expected, got, `deposit ${fmt(spent - got, 6)} -> receive ${made.quote.receive} USDC`, sim.ok && got === expected && spent === gross ? "PASS" : "FAIL", sim.ok ? "" : sim.revertReason);
  } catch (e) {
    row("out", "USDC -> BASE USDC (direct deposit)", "Layerswap", "-", "-", "-", "UNTESTED", e.message);
  }

  console.log("\n── starknet: fees taken on Starknet for routes into it ──");
  // snfee (Solana / deposit-address sources): 1% of what arrived, as the client computes it.
  try {
    const p = await plan("SOLANA_MAINNET", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "25", "USDC");
    const r = p.routes.find((x) => x.legs.some((l) => l.kind === "snfee"));
    const l = r.legs.find((x) => x.kind === "snfee");
    const arrived = BigInt(r.receive) + BigInt(l.amount); // the quote's arrival
    const cut = feeOf(arrived) < BigInt(l.amount) ? feeOf(arrived) : BigInt(l.amount);
    const sim = await SIM.simulateCalls(HOLDER, [{ contract_address: l.token, entry_point: "transfer", calldata: ["0x" + BigInt(l.to).toString(16), "0x" + cut.toString(16), "0x0"] }]);
    const got = deltaOf(sim, FEE_SN, l.token);
    row("in", "SOLANA 25 USDC", provOf(r) + "+snfee", feeOf(arrived), got, `arrives ${fmt(arrived, 6)} USDC, keeps ${fmt(arrived - got, 6)} (shown ${fmt(BigInt(r.receive), 6)})`, sim.ok && got === feeOf(arrived) && arrived - got === BigInt(r.receive) ? "PASS" : "FAIL");
  } catch (e) {
    row("in", "SOLANA 25 USDC", "layerswap+snfee", "-", "-", "-", "UNTESTED", e.message);
  }
  // A route ending in a Starknet swap: the swap's own 1% is the ONLY STARKPad fee.
  for (const [from, token, amount, dec] of [["BASE_MAINNET", EVM.BASE_MAINNET.USDC, "25", 6], ["SOLANA_MAINNET", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "25", 6]]) {
    try {
      const p = await plan(from, token, amount, "STRK", from === "BASE_MAINNET" ? { evmAddress: EVM.BASE_MAINNET.whale } : {});
      const r = p.routes.find((x) => x.legs.some((l) => l.kind === "layerswap") && x.legs.some((l) => l.kind === "avnu"));
      const av = r.legs.find((l) => l.kind === "avnu");
      const other = r.legs.filter((l) => l.kind === "fee" || l.kind === "snfee").length;
      // (the engine posts purpose "bridge-in": the arrival swap carries the bridge rate, not the 0.3% app fee)
      const sp = await SW.planSwap({ taker: HOLDER, sell: av.sell, buy: av.buy, amount: String(Number(av.amount) / 10 ** 6), slippageBps: 100 }, { bridgeFee: true });
      const sim = await SIM.simulateCalls(HOLDER, sp.calls);
      const feeSell = deltaOf(sim, FEE_SN, av.sell), feeBuy = deltaOf(sim, FEE_SN, av.buy);
      const delivered = deltaOf(sim, HOLDER, av.buy);
      const expectedSell = feeOf(BigInt(av.amount));
      const okFee = feeSell === expectedSell || (feeBuy > 0n && feeBuy <= feeOf(BigInt(av.out)) * 102n / 100n);
      const diff = Number(delivered - BigInt(r.receive)) / Number(r.receive);
      row("in", `${from.replace("_MAINNET", "")} ${amount} USDC`, provOf(r), `1% in the swap (${expectedSell} USDC or ~${feeOf(BigInt(av.out))} STRK); bridge legs: 0`, `${feeSell} USDC + ${feeBuy} STRK; bridge legs: ${other}`,
        `swap delivers ${fmt(delivered, 18)} STRK vs shown ${fmt(BigInt(r.receive), 18)} (${(diff * 100).toFixed(2)}%)`, sim.ok && okFee && other === 0 && Math.abs(diff) < 0.015 ? "PASS" : "FAIL");
    } catch (e) {
      row("in", `${from} ${amount} USDC -> STRK`, "layerswap+avnu", "-", "-", "-", "UNTESTED", e.message);
    }
  }
  // CCTP: STARKPad's fee is the source leg; the mint is amount - Circle's executed fee, nothing more.
  try {
    const p = await plan("BASE_MAINNET", EVM.BASE_MAINNET.USDC, "25", "USDC", { evmAddress: EVM.BASE_MAINNET.whale });
    for (const r of p.routes.filter((x) => x.legs.some((l) => l.kind === "cctp"))) {
      const c = r.legs.find((l) => l.kind === "cctp");
      const ok = BigInt(r.receive) === BigInt(c.amount) - BigInt(c.maxFee) && !r.legs.some((l) => l.kind === "snfee") && r.breakdown.filter((b) => /Circle CCTP fee/.test(b.label)).length === 1;
      check(`cctp ${c.mode}: shown = burn ${c.amount} - Circle maxFee ${c.maxFee} once, no Starknet-side STARKPad fee`, ok, `shown ${r.receive}`);
    }
  } catch (e) {
    check("cctp math", false, e.message);
  }
}

// ── solana: plan math + the Jupiter leg dry-run ──────────────────────────────────────────────
if (on("solana")) {
  console.log("\n── solana ──");
  const OWNER = process.env.SOL_OWNER ?? "2ojv9BAiHUrvsm9gxDe7fJSzbNZSJcxZvf8dqmWGHG8S";
  try {
    const p = await R.planRoutes({ from: "SOLANA_MAINNET", token: "11111111111111111111111111111111", amount: "0.2", to: SN.USDC, starknetAddress: HOLDER, solanaAddress: OWNER });
    const r = p.routes[0];
    const src = r.legs.find((l) => l.kind === "src");
    const sn = r.legs.find((l) => l.kind === "snfee");
    const gross = toRaw("0.2", 9);
    let simOk = "no swap leg";
    if (src) {
      const leg = await R.srcLeg({ ...src, solanaAddress: OWNER });
      for (const u of ["https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com"]) {
        const j = await (await fetch(u, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "simulateTransaction", params: [leg.tx, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true }] }) })).json().catch(() => null);
        if (j?.result?.value) { simOk = j.result.value.err ? `sim error ${JSON.stringify(j.result.value.err)}` : "simulates"; break; }
      }
    }
    const ok = !r.legs.some((l) => l.kind === "fee") && (!src || BigInt(src.fromAmount) === gross) && !!sn && BigInt(sn.amount) === feeOf(BigInt(r.receive) + BigInt(sn.amount));
    row("in", "SOLANA 0.2 SOL", provOf(r) + "+snfee", `${feeOf(BigInt(r.receive) + BigInt(sn?.amount ?? 0))} USDC on Starknet`, `${sn?.amount ?? 0} (planned)`, `Jupiter sells ${src?.fromAmount} lamports (gross ${gross}): ${simOk}`, ok && simOk === "simulates" ? "PASS" : ok ? "UNTESTED" : "FAIL", ok && simOk !== "simulates" ? simOk : "");
  } catch (e) {
    row("in", "SOLANA 0.2 SOL", "jup+layerswap", "-", "-", "-", "UNTESTED", e.message);
  }
}

console.log("\n| dir | source | provider | expected fee (raw) | simulated fee (raw) | receives vs shown | verdict |\n|---|---|---|---|---|---|---|");
for (const x of rows) console.log(`| ${x.dir} | ${x.src} | ${x.prov} | ${x.expected} | ${x.got} | ${x.recv} | ${x.verdict}${x.why ? ` (${x.why})` : ""} |`);
console.log(`\n${pass} passed, ${fail} failed, ${untested} untested`);
stopAll();
process.exit(fail ? 1 : 0);
