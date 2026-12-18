// Opt-in (not in npm test): fee-locker launches planned by the APP's own planner and DRY-RUN against
// Starknet MAINNET and the LIVE fee locker (starknet_simulateTransactions, SKIP_VALIDATE: nothing is
// signed or sent).
//   KV_REST_API_URL= KV_REST_API_TOKEN= node --conditions=react-server scripts/starknet-mainnet-fee-dryrun.mjs
// For an untaxed 1% launch and a 2%-tax launch at a 6% platform fee, each with an opening buy:
//   1. the plan's pool key carries the fee locker and tier + tax + platform fee; its dry run passes;
//   2. the launch ALONE is simulated with the token's and locker's views appended to the same
//      multicall (their real post-launch answers, from the trace), and the registry's own listing
//      checks (launches.ts verifyLaunchEvents) must accept those events;
//   3. the launch + a SELL through Ekubo's router + collect + a SELL through AVNU's exchange +
//      collect is simulated in one multicall: the platform must receive exactly its fee of each
//      sell's pool input (live Ekubo, live AVNU, live fee locker).
import { register } from "node:module";
const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
// .env.local's KV is PRODUCTION: never touch it from a script.
process.env.KV_REST_API_URL = "";
process.env.KV_REST_API_TOKEN = "";
delete process.env.STARKNET_RPC_URL;
const { V2, V6 } = await import(`${WEB}/lib/starknet/v2.ts`);
// the app's fee wallet as in production (the platform wallet): the launch's 1% supply allocation
process.env.STARKPAD_FEE_RECIPIENT ||= V2.platformRecipient;
const L = await import(`${WEB}/lib/server/starknet/launch.ts`);
const REG = await import(`${WEB}/lib/server/starknet/launches.ts`);
const SIM = await import(`${WEB}/lib/server/starknet/sim.ts`);
const SW = await import(`${WEB}/lib/server/starknet/swap.ts`);
const R = await import(`${WEB}/lib/server/starknet/rpc.ts`);
const E = await import(`${WEB}/lib/starknet/ekubo.ts`);
const C = await import(`${WEB}/lib/starknet/constants.ts`);
const V2LIVE = await import(`${WEB}/lib/server/starknet/v2.ts`);
const { hash } = await import("starknet");
const out = [];
const check = (n, ok, x = "") => { out.push(!!ok); console.log(`${ok ? "PASS" : "FAIL"} ${n}${x ? ` - ${x}` : ""}`); };
const hx = (v) => "0x" + BigInt(v).toString(16);
const same = (a, b) => BigInt(a) === BigInt(b);
const SEL = (n) => BigInt(hash.getSelectorFromName(n));
const creator = SW.QUOTE_TAKER;
const STRK = C.STRK.address;
const M128 = (1n << 128n) - 1n;

check("the app's fee locker is v2.json's (live on mainnet)", V6 && same(V6.locker, "0x007e64319cf296e0a4946d63e9060de28412cd174612d0a2e4c44aa4da27fda8"));
check("v6Live(): deployed with its class", await V2LIVE.v6Live());
const plat = await R.snCall(V6.locker, "platform");
check("live range = 1%-6%, platform recipient = the platform wallet", Number(BigInt(plat[1])) === 100 && Number(BigInt(plat[2])) === 600 && same(plat[0], V2.platformRecipient), plat.join(","));

/** Simulated INVOKEs, in order on the same state (SKIP_VALIDATE: no signature, so any account can
 *  be "impersonated"), from `creator` unless a step names its sender. Returns the LAST one's
 *  per-call results and events (and every step's revert reason). */
const simulateAs = (sender, calls, before = []) => simulate(calls, before, sender);
async function simulate(calls, before = [], sender = creator) {
  const z = { max_amount: "0x0", max_price_per_unit: "0x0" };
  const steps = [...before, { sender, calls }];
  const nonces = new Map();
  const txs = [];
  for (const st of steps) {
    const k = BigInt(st.sender).toString();
    const n = nonces.has(k) ? nonces.get(k) : BigInt(await R.snNonce(st.sender));
    nonces.set(k, n + 1n);
    txs.push({ type: "INVOKE", version: "0x3", sender_address: hx(st.sender), calldata: SIM.executeCalldata(st.calls), signature: [], nonce: hx(n), resource_bounds: { l1_gas: z, l1_data_gas: z, l2_gas: { max_amount: "0x2540be400", max_price_per_unit: "0x0" } }, tip: "0x0", paymaster_data: [], account_deployment_data: [], nonce_data_availability_mode: "L1", fee_data_availability_mode: "L1" });
  }
  const sims = await R.snRpc("starknet_simulateTransactions", { block_id: "latest", transactions: txs, simulation_flags: ["SKIP_VALIDATE", "SKIP_FEE_CHARGE"] }, { timeoutMs: 60_000 });
  for (const x of sims.slice(0, -1)) if (x.transaction_trace.execute_invocation.revert_reason) return { ok: false, reason: "an earlier step reverted: " + x.transaction_trace.execute_invocation.revert_reason, results: [], events: [] };
  const r = sims[sims.length - 1];
  const inv = r.transaction_trace.execute_invocation;
  if (inv.revert_reason) return { ok: false, reason: inv.revert_reason, results: [], events: [] };
  // depth first, the multicall's calls in order (enough for these checks: one swap / one collect
  // per top-level call)
  const events = [];
  const walk = (i) => {
    for (const e of i.events ?? []) events.push({ from: i.contract_address, keys: e.keys, data: e.data });
    for (const c of i.calls ?? []) walk(c);
  };
  walk(inv);
  return { ok: true, results: (inv.calls ?? []).map((c) => c.result), events, fee: BigInt(r.fee_estimation?.overall_fee ?? 0) };
}

for (const [label, opts, platBps, taxBps] of [
  ["untaxed 1%", { kind: "meme", platformFeePct: 1 }, 100, 0],
  ["2% tax + 6% platform", { kind: "meme", taxPct: 2, burnPct: 20, platformFeePct: 6 }, 600, 200],
]) {
  const plan = await L.planLaunch({ creator, name: `Dry fee ${platBps}`, symbol: "DRYFEE", supply: 1_000_000_000, poolPct: 95, quote: "STRK", startMcapUsd: 5000, devBuy: "100", protection: "standard", holdersPct: 50, ...opts });
  const key = { ...plan.price.key, fee: BigInt(plan.price.key.fee) };
  check(`[${label}] planned onto the live fee locker at ${platBps / 100}%`, plan.onchainFee && same(plan.onchainFee.locker, V6.locker) && plan.onchainFee.platformBps === platBps && plan.onchainFee.taxBps === taxBps, JSON.stringify(plan.onchainFee));
  check(`[${label}] pool key: extension = the fee locker, fee = 1% + ${taxBps / 100}% tax + ${platBps / 100}% platform`, same(key.extension, V6.locker) && key.fee === C.launchFeeKey("1", taxBps, platBps).fee, `${key.extension} ${key.fee}`);
  // the opening buy is a swap: the app fee (0.3%) on top of the pool's on-chain fee (when the fee is on)
  check(`[${label}] app fee (0.3%) on the opening buy`, !plan.platformFee || BigInt(plan.platformFee.quote) === (100n * 10n ** 18n * 30n) / 10_000n, JSON.stringify(plan.platformFee));
  check(`[${label}] the planner's mainnet dry run passes (incl. its launch checks)`, plan.sim.ok && plan.sim.simulated, plan.sim.revertReason);
  const id = BigInt(plan.onchainFee.launchId);

  // 2. the launch alone + the views the registry reads, answered by the same simulated state
  const views = [
    { contract_address: plan.token, entry_point: "total_supply", calldata: [] },
    { contract_address: plan.token, entry_point: "name", calldata: [] },
    { contract_address: plan.token, entry_point: "symbol", calldata: [] },
    { contract_address: plan.token, entry_point: "protection", calldata: [] },
    { contract_address: V6.locker, entry_point: "position", calldata: [hx(id)] },
    // the on-chain token settings check (live-contract audit M-2)
    { contract_address: plan.token, entry_point: "reward_token", calldata: [] },
    { contract_address: plan.token, entry_point: "locker", calldata: [] },
    { contract_address: plan.token, entry_point: "creator", calldata: [] },
    ...[C.EKUBO.core, C.EKUBO.positions, C.EKUBO.router, V6.locker].map((a) => ({ contract_address: plan.token, entry_point: "is_excluded", calldata: [hx(BigInt(a))] })),
  ];
  const s1 = await simulate([...plan.calls, ...views]);
  check(`[${label}] launch + views simulate`, s1.ok, s1.reason?.slice(0, 200));
  if (s1.ok) {
    const res = s1.results.slice(-views.length);
    const reads = { call: async (c, e, d = []) => { const i = views.findIndex((v) => same(v.contract_address, c) && v.entry_point === e && (e !== "is_excluded" || BigInt(v.calldata[0]) === BigInt(d[0]))); if (i < 0) throw new Error(`unplanned read ${e}`); return res[i]; } };
    let rec = null, err = "";
    try { rec = await REG.verifyLaunchEvents(s1.events, { creator, txHash: "0x1", block: 0 }, reads); } catch (e) { err = e.message; }
    check(`[${label}] the registry's listing checks accept the simulated launch`, !!rec, err);
    if (rec) check(`[${label}] ... as a fee-locker launch at ${platBps / 100}% (${taxBps / 100}% tax, pooled ${rec.pooledPct}%)`, rec.feeLocker === true && rec.platformFeeBps === platBps && (rec.taxBps ?? 0) === taxBps && same(rec.pool.extension, V6.locker) && rec.positionId === String(id), JSON.stringify({ fl: rec.feeLocker, p: rec.platformFeeBps, t: rec.taxBps, ext: rec.pool.extension, id: rec.positionId }));
    // a tampered copy is refused: the same events with the pool's fee changed
    const bad = s1.events.map((e) => (same(e.from, C.EKUBO.core) && BigInt(e.keys[0]) === SEL("PoolInitialized") ? { ...e, data: e.data.map((x, i) => (i === 2 ? hx(C.LAUNCH_FEE) : x)) } : e));
    let refused = "";
    try { await REG.verifyLaunchEvents(bad, { creator, txHash: "0x1", block: 0 }, reads); } catch (e) { refused = e.message; }
    check(`[${label}] (control) the same launch with a pool fee lacking the platform fee is refused`, !!refused, refused);
  }

  // 2b. the Fee receivers card / Takeover panel on a fee-locker launch: the locker's receivers and
  // owner (what rewards.ts reads into `shares`, adminable), then the platform owner's own
  // admin_set_creator - the owner wallet impersonated in the simulation - lands, moves the
  // creator share, and leaves the liquidity where it was.
  const OWNER = V6.owner, NEW_CREATOR = "0x0bee5";
  const viewsR = [
    { contract_address: V6.locker, entry_point: "receivers", calldata: [hx(id)] },
    { contract_address: V6.locker, entry_point: "owner", calldata: [] },
    { contract_address: V6.locker, entry_point: "position_state", calldata: [hx(id)] },
  ];
  const sR = await simulate([...viewsR], [{ sender: creator, calls: plan.calls }]);
  check(`[${label}] receivers + owner read on the simulated launch`, sR.ok, sR.reason?.slice(0, 200));
  const recv = sR.results?.[0] ?? [], own = sR.results?.[1] ?? [], st0 = sR.results?.[2] ?? [];
  check(`[${label}] receivers = (the creator, wallet; tax to the creator) and owner = the platform wallet: the card's admin controls show for it`, recv.length === 4 && same(recv[0], creator) && BigInt(recv[1]) === 0n && same(recv[2], creator) && same(own[0], OWNER), JSON.stringify({ recv, own }));
  const sA = await simulate([...viewsR], [{ sender: creator, calls: plan.calls }, { sender: OWNER, calls: [{ contract_address: V6.locker, entry_point: "admin_set_creator", calldata: [hx(id), NEW_CREATOR] }, ...(taxBps ? [{ contract_address: V6.locker, entry_point: "admin_set_community", calldata: [hx(id), "0x0", "0x1"] }] : [])] }]);
  check(`[${label}] the owner's admin_set_creator${taxBps ? " + admin_set_community (tax -> holders)" : ""} lands on the live fee locker`, sA.ok, sA.reason?.slice(0, 300));
  if (sA.ok) {
    const r2 = sA.results[0], st1 = sA.results[2];
    check(`[${label}] ... the creator share now goes to the new wallet${taxBps ? ", the tax to the holders" : ""}`, same(r2[0], NEW_CREATOR) && BigInt(r2[1]) === 0n && (taxBps ? BigInt(r2[3]) === 1n : true), JSON.stringify(r2));
    check(`[${label}] ... and the launch's liquidity is untouched`, BigInt(st1[0]) === BigInt(st0[0]) && BigInt(st0[0]) > 0n, `${st0[0]} -> ${st1[0]}`);
  }
  // the Takeover panel's "lower platform fee" (owner): down lands, up and same are refused
  const lowTo = platBps === 600 ? 100 : 50;
  const lower = (bps) => ({ sender: OWNER, calls: [{ contract_address: V6.locker, entry_point: "lower_platform_fee", calldata: [hx(id), hx(bps)] }] });
  const sL = await simulate([{ contract_address: V6.locker, entry_point: "terms", calldata: [hx(id)] }, { contract_address: V6.locker, entry_point: "position_state", calldata: [hx(id)] }], [{ sender: creator, calls: plan.calls }, lower(lowTo)]);
  check(`[${label}] the owner's lower_platform_fee ${platBps / 100}% -> ${lowTo / 100}% lands; terms read (now ${lowTo / 100}%, launched at ${platBps / 100}%), liquidity untouched`, sL.ok && Number(BigInt(sL.results[0][1])) === lowTo && Number(BigInt(sL.results[0][2])) === platBps && BigInt(sL.results[1][0]) === BigInt(st0[0] ?? -1), sL.reason?.slice(0, 200) ?? JSON.stringify(sL.results?.[0]));
  for (const [what, bps, pre] of [["raise it back", platBps, [lower(lowTo)]], ["raise it", Math.min(600, platBps + 100), []], ["set the same rate", platBps, []]]) {
    const sO = await simulateAs(OWNER, lower(bps).calls, [{ sender: creator, calls: plan.calls }, ...pre]);
    check(`[${label}] (control) the owner can't ${what} (${bps / 100}%)`, !sO.ok && /only go down/.test(String(sO.reason)), String(sO.reason).match(/'[^']+'/g)?.join(" ") ?? "");
  }
  const sX = await simulate([{ contract_address: V6.locker, entry_point: "admin_set_creator", calldata: [hx(id), NEW_CREATOR] }], [{ sender: creator, calls: plan.calls }]);
  check(`[${label}] (control) anyone else's admin_set_creator is refused`, !sX.ok && /not the owner/.test(String(sX.reason)), String(sX.reason).match(/'[^']+'/g)?.join(" ") ?? "");

  // 3. sells right after the launch, in the same simulated transaction: router, then AVNU
  // 200k tokens (0.02% of the supply, from the creator's kept share) each: the pool holds about
  // 100 STRK from the opening buy, so both sells fill in full
  const sellAmt = 200_000n * 10n ** 18n;
  // AVNU's sqrt-ratio distance (its API sizes it to the route): from the opening price, wide enough
  // for the sell (selling token0 lowers the price: half of it; token1 raises it: 3x)
  const tokenIs0 = BigInt(plan.token) < BigInt(STRK);
  const sp = BigInt(Math.floor(Math.sqrt(E.priceOfTick(plan.price.initialTick)) * 2 ** 64)) << 64n;
  const avnuDist = hx(tokenIs0 ? sp / 2n : sp * 3n);
  const collect = { contract_address: V6.locker, entry_point: "collect", calldata: [hx(id)] };
  const s2 = await simulate([
    ...plan.calls,
    ...E.swapCalls({ key, tokenIn: plan.token, tokenOut: STRK, amountIn: sellAmt, minOut: 1n, recipient: creator }),
    collect,
    { contract_address: plan.token, entry_point: "approve", calldata: [V2.avnuExchange, hx(sellAmt & M128), hx(sellAmt >> 128n)] },
    { contract_address: V2.avnuExchange, entry_point: "multi_route_swap", calldata: [plan.token, hx(sellAmt & M128), hx(sellAmt >> 128n), STRK, "0x1", "0x0", "0x1", "0x0", creator, "0x0", "0x0", "0x1", plan.token, STRK, C.EKUBO.core, "0xe8d4a51000", "0x6", ...E.poolKeyFelts(key), avnuDist] },
    collect,
  ]);
  check(`[${label}] launch + router sell + collect + AVNU sell + collect simulate`, s2.ok, s2.ok ? "" : (String(s2.reason).match(/\('[^']+'\)|Failure reason:[^\n]*/g) ?? [String(s2.reason).slice(-600)]).join(" | "));
  if (s2.ok) {
    // each sell's pool input: core's Swapped delta of the token (positive = paid in); each
    // collect's platform payment: the token's Transfer from the locker to the platform wallet
    const swaps = s2.events.filter((e) => same(e.from, C.EKUBO.core) && BigInt(e.keys[0]) === SEL("Swapped") && (same(e.data[1], plan.token) || same(e.data[2], plan.token)));
    const ins = swaps.map((e) => { const i = same(e.data[1], plan.token) ? 12 : 14; return BigInt(e.data[i + 1]) === 0n ? BigInt(e.data[i]) : 0n; }).filter((x) => x > 0n);
    const pays = s2.events.filter((e) => same(e.from, plan.token) && BigInt(e.keys[0]) === SEL("Transfer") && e.keys.length === 3 && same(e.keys[1], V6.locker) && same(e.keys[2], V2.platformRecipient)).map((e) => BigInt(e.data[0]) + (BigInt(e.data[1]) << 128n));
    const routes = ["Ekubo router", "AVNU"];
    for (let i = 0; i < 2; i++) {
      const want = ((ins[i] ?? 0n) * BigInt(platBps)) / 10_000n;
      const got = pays[i] ?? 0n;
      check(`[${label}] ${routes[i]} sell of ${Number(ins[i] ?? 0n) / 1e18} tokens: the platform gets exactly ${platBps / 100}% (${got} vs ${want})`, ins.length === 2 && got + 4n >= want && got <= want + 4n);
    }
    console.log(`   [${label}] simulated fee of the whole multicall: ${(Number(s2.fee) / 1e18).toFixed(4)} STRK`);
  }
}
console.log(`\n${out.filter((x) => !x).length} failed of ${out.length}`);
process.exit(out.every(Boolean) ? 0 : 1);
