// Opt-in proof (not in npm test): the hook keeper's Starknet driver (contracts/script/hook-keeper-starknet.mjs) under the
// two Starknet faults the EVM chaos fork (contracts/script/hook-keeper-chaos-fork.mjs) can only stand in for:
//   1 a Starknet push that REVERTS on chain (the pusher's role pulled mid-run, the push sent on cached fee bounds),
//   2 Pragma's STRK/USD going STALE (its timestamp rewritten old by a proxy in front of the devnet),
//   3 Pragma DOWN (its calls answered with an RPC error).
// The real keeper (createHookKeeper, in process) runs its own loops against an Arc mainnet fork (anvil, the live UniPad
// launch 0xeefC…6D62) and a Starknet mainnet fork (starknet-devnet, already running; real Pragma) holding a fresh
// UniOracleExtension. Each case checks: the alert fired; /health doesn't vouch for the market while it lasts (the setup
// job's keeperMarketOk); no push went out with a rate the keeper can't vouch for; the extension refuses trades
// once its price is max_age old (StalePrice); and after the fault clears, by itself: pushes land again, the alert
// clears, the extension holds Arc's state and a fresh Pragma rate, quotes work.
//   starknet-devnet --seed 0 --port 5086 --host 127.0.0.1 --accounts 5 \
//     --fork-network https://starknet-rpc.publicnode.com --fork-block <head-2> --initial-balance 1000000000000000000000000
//   (cd cairo/oracle_pool && scarb build)
//   node --experimental-strip-types scripts/oracle-ext-keeper-chaos-devnet.mjs   (SN_FORK_RPC, ARC_FORK_RPC, ARC_FORK_BLOCK)
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createRequire } from "node:module";

const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const CONTRACTS = `${WEB}/../contracts`;
const require = createRequire(`${WEB}/package.json`);
const { Account, RpcProvider, hash, json } = require("starknet");
const { createPublicClient, defineChain, http, parseAbi, keccak256, encodeAbiParameters, toHex, parseEther } = require("viem");
const { generatePrivateKey } = require("viem/accounts");
const E = await import(`${WEB}/lib/starknet/encode.ts`);
const { EKUBO, STRK: STRK_T } = await import(`${WEB}/lib/starknet/constants.ts`);
const { keeperMarketOk } = await import(`${WEB}/lib/multichain/starknetSetup.ts`);
const { createHookKeeper } = await import(`${CONTRACTS}/script/hook-keeper.mjs`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();
const log = (...a) => console.log(`${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s`, ...a);
const results = [];
const numbers = {};
const check = (name, ok, extra = "") => { results.push({ name, ok }); console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra ? `  (${extra})` : ""}`); };
const P = 2n ** 251n + 17n * 2n ** 192n + 1n;
const sf = (x) => (BigInt(x) < 0n ? P + BigInt(x) : BigInt(x));
const u256 = (r, i = 0) => BigInt(r[i]) + (BigInt(r[i + 1]) << 128n);
const procs = [];
const done = (code) => { for (const p of procs) try { p.kill(); } catch {} process.exit(code); };

// ═══ Arc: mainnet fork (the home the keeper reads; no fill happens here, so no replay). A block a second: the keeper
// pushes on Arc heads (heartbeat included), as on mainnet ═══
const ARC_TOKEN = "0xeefCE28b0629f02E5289eD96C1fBA4D3fDB46D62";
const VENUE = "0x5acC37E70b1eBbc567260470d3762960703323a5";
const USDC = "0x3600000000000000000000000000000000000000";
const STATE_VIEW = "0xF3334192D15450CdD385c8B70e03f9A6bD9E673b";
const ARC_PM = "0x8366a39CC670B4001A1121B8F6A443A643e40951";
const ARC_UR = "0x4fcA4a51Ab4F23A7447b3284fBd7D73289A89Fb1";
const ARC_PORT = Number(process.env.ARC_FORK_PORT || 18766);
const art = (f, c) => JSON.parse(fs.readFileSync(`${CONTRACTS}/out/${f}/${c}.json`, "utf8"));
const anvil = spawn("anvil", [...(process.env.ARC_FORK_BLOCK ? ["--fork-block-number", process.env.ARC_FORK_BLOCK] : []), "--fork-url", process.env.ARC_FORK_RPC || "https://arc.drpc.org", "--port", String(ARC_PORT), "--chain-id", "5042", "--silent", "--no-rate-limit", "--timeout", "60000", "--base-fee", "1", "--gas-price", "2", "--block-time", "1"], { stdio: "ignore" });
procs.push(anvil);
process.on("uncaughtException", (e) => { console.error(e); done(1); });
const arcRpc = `http://127.0.0.1:${ARC_PORT}`;
const arcChain = defineChain({ id: 5042, name: "arc-fork", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: [arcRpc] } } });
const arc = createPublicClient({ chain: arcChain, transport: http(arcRpc, { timeout: 120_000 }), pollingInterval: 100 });
for (let i = 0; ; i++) { try { await arc.getBlockNumber(); break; } catch { if (i > 120) throw new Error("anvil didn't start"); await sleep(500); } }
const keeperKey = generatePrivateKey();
const { privateKeyToAccount } = require("viem/accounts");
// the keeper's start-up approvals need gas and an ERC-20 at Arc's USDC address (a fork has no native-USDC precompile)
await arc.request({ method: "anvil_setBalance", params: [privateKeyToAccount(keeperKey).address, toHex(parseEther("1000"))] });
await arc.request({ method: "anvil_setCode", params: [USDC, art("UniOracleHookArcParity.t.sol", "ParityUsdcStub").deployedBytecode.object] });
const KEY_T = { type: "tuple", components: [{ name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" }, { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" }] };
const VKEY = parseAbi(["function keyOf(address token) view returns ((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks))"]);
const SV = parseAbi(["function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)", "function getLiquidity(bytes32 poolId) view returns (uint128)"]);
const key = await arc.readContract({ address: VENUE, abi: VKEY, functionName: "keyOf", args: [ARC_TOKEN] });
const poolId = keccak256(encodeAbiParameters([KEY_T], [key]));
const arcSlot = async () => { const [[sp, tick], L] = await Promise.all([arc.readContract({ address: STATE_VIEW, abi: SV, functionName: "getSlot0", args: [poolId] }), arc.readContract({ address: STATE_VIEW, abi: SV, functionName: "getLiquidity", args: [poolId] })]); return { sp, tick: Number(tick), L }; };
log("Arc fork ready", JSON.stringify(await arcSlot(), (k, v) => (typeof v === "bigint" ? v.toString() : v)));

// ═══ Starknet: mainnet fork, behind a fault proxy (Pragma fresh | stale | down) ═══
const DEV = process.env.SN_FORK_RPC || "http://127.0.0.1:5086/rpc";
const PRAGMA = "0x2a85bd616f912537c50a49a4076db02c00b29b2cdc8a197ce92ed1837fa875b";
const SEL_MEDIAN = BigInt(hash.getSelectorFromName("get_data_median"));
const raw = async (method, params = {}) => { const j = await (await fetch(DEV, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (j.error) throw new Error(JSON.stringify(j.error)); return j.result; };
// `estimate: "stale"` answers the pusher's fee estimates with its last real one: the push is sent on bounds estimated
// against an earlier state and reverts on inclusion (what a real reverted push is: the state changed in between)
const px = { pragma: "fresh", pragmaCalls: 0, rewritten: 0, estimate: "live", lastEstimate: null, fakedEstimates: 0, pusher: null };
const isPusherEstimate = (x) => { try { return x?.method === "starknet_estimateFee" && BigInt((x.params?.request ?? x.params?.[0])?.[0]?.sender_address) === BigInt(px.pusher); } catch { return false; } };
const isPragma = (rq) => { const r = rq?.params?.request ?? rq?.params?.[0]; try { return r && BigInt(r.contract_address) === BigInt(PRAGMA) && BigInt(r.entry_point_selector) === SEL_MEDIAN; } catch { return false; } };
const proxy = createServer((rq, rs) => {
  let body = "";
  rq.on("data", (d) => (body += d));
  rq.on("end", async () => {
    let j = null;
    try { j = JSON.parse(body); } catch {}
    const reqs = Array.isArray(j) ? j : [j];
    if (reqs.some(isPragma)) px.pragmaCalls++;
    if (px.pragma === "down" && reqs.some(isPragma)) {
      rs.writeHead(200, { "content-type": "application/json" });
      return rs.end(JSON.stringify(reqs.map((x) => ({ jsonrpc: "2.0", id: x?.id, error: { code: 40, message: "Contract error (Pragma down: chaos proxy)" } }))[Array.isArray(j) ? "slice" : "at"](0)));
    }
    if (px.estimate === "stale" && px.lastEstimate && !Array.isArray(j) && isPusherEstimate(j)) {
      px.fakedEstimates++;
      rs.writeHead(200, { "content-type": "application/json" });
      return rs.end(JSON.stringify({ jsonrpc: "2.0", id: j.id, result: px.lastEstimate }));
    }
    const up = await fetch(DEV, { method: "POST", headers: { "content-type": "application/json" }, body }).catch(() => null);
    if (!up) { rs.writeHead(502); return rs.end(); }
    let out = await up.text();
    // the median's timestamp (result[2]): "fresh" = 5 s old (whatever the fork block's age), "stale" = 2 h old
    if (reqs.some(isPragma)) {
      try {
        const o = JSON.parse(out);
        for (const x of Array.isArray(o) ? o : [o]) if (Array.isArray(x?.result) && x.result.length >= 3) { x.result[2] = toHex(Math.floor(Date.now() / 1000) - (px.pragma === "stale" ? 7200 : 5)); px.rewritten++; }
        out = JSON.stringify(o);
      } catch {}
    }
    if (!Array.isArray(j) && isPusherEstimate(j)) try { const o = JSON.parse(out); if (o.result) px.lastEstimate = o.result; } catch {}
    rs.writeHead(up.status, { "content-type": "application/json" });
    rs.end(out);
  });
});
await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
const PX = `http://127.0.0.1:${proxy.address().port}/rpc`;

const provider = new RpcProvider({ nodeUrl: DEV });
const call = (to, fn, cd = []) => raw("starknet_call", { request: { contract_address: to, entry_point_selector: hash.getSelectorFromName(fn), calldata: cd.map((x) => E.hexFelt(sf(x))) }, block_id: "latest" });
const accts = await raw("devnet_getPredeployedAccounts");
const mk = (i) => ({ addr: "0x" + BigInt(accts[i].address).toString(16).padStart(64, "0"), key: accts[i].private_key, a: new Account({ provider, address: accts[i].address, signer: accts[i].private_key }) });
const [owner, trader, pusher, guardian, keeperSn] = [0, 1, 2, 3, 4].map(mk);
px.pusher = pusher.addr;
const exec = async (who, calls) => {
  try {
    const r = await who.a.execute(calls.map((c) => ({ contractAddress: c.to, entrypoint: c.fn, calldata: c.cd.map((x) => E.hexFelt(sf(x))) })), { tip: 0n });
    const rc = await provider.waitForTransaction(r.transaction_hash);
    return { ok: rc.execution_status === "SUCCEEDED", reason: rc.revert_reason ?? "" };
  } catch (e) { return { ok: false, reason: String(e?.message ?? e) }; }
};
const OUT = `${WEB}/cairo/oracle_pool/target/dev`;
async function declareClass(name) {
  const contract = json.parse(fs.readFileSync(`${OUT}/oracle_pool_${name}.contract_class.json`, "utf8"));
  const casm = json.parse(fs.readFileSync(`${OUT}/oracle_pool_${name}.compiled_contract_class.json`, "utf8"));
  const classHash = hash.computeContractClassHash(contract);
  const known = await raw("starknet_getClass", { block_id: "latest", class_hash: classHash }).then(() => true).catch(() => false);
  if (!known) { const r = await owner.a.declare({ contract, casm }); await provider.waitForTransaction(r.transaction_hash); }
  return classHash;
}
const salt = BigInt(Date.now());
const dep = async (classHash, cd) => {
  const r = await owner.a.deploy({ classHash, constructorCalldata: cd.map((x) => E.hexFelt(sf(x))), salt: E.hexFelt(salt), unique: true });
  await provider.waitForTransaction(r.transaction_hash);
  return "0x" + BigInt(r.contract_address[0]).toString(16).padStart(64, "0");
};
const STRK = STRK_T.address;
const E18 = 10n ** 18n;
const U128 = 2n ** 128n - 1n;
const MAX_AGE = 45n; // (a devnet fork step takes up to ~20 s: the heartbeat cadence there is ~20 s, not 3)
const [extClass, tokClass] = [await declareClass("UniOracleExtension"), await declareClass("MockErc20")];
const copy = await dep(tokClass, [...E.byteArray("Chaos Copy"), ...E.byteArray("CCOPY"), ...E.u256(10n ** 33n), owner.addr]);
const lim = [0n, U128, U128, U128, U128, 600n, MAX_AGE, 30n, 20_000n];
const ext = await dep(extClass, [EKUBO.core, copy, STRK, owner.addr, pusher.addr, keeperSn.addr, guardian.addr, owner.addr, ...lim, 0n, 0n, 0n, owner.addr, owner.addr]);
await exec(owner, [{ to: copy, fn: "transfer", cd: [ext, ...E.u256(10n ** 32n)] }, { to: STRK, fn: "transfer", cd: [ext, ...E.u256(1_000_000n * E18)] }]);
const fromBlock = Number((await raw("starknet_blockNumber")));
log("extension", ext);

// a buy's quote: works only on a fresh price (StalePrice otherwise)
const quote = async () => { await raw("devnet_createBlock"); return call(ext, "quote", [1, 1, ...E.u256(100n * E18)]).then((r) => ({ ok: true, out: u256(r, 2) }), (e) => ({ ok: false, why: reason(e) })); };
// a revert's reason: "('Name')" or the felt's hex ("0x5374616c655072696365" = StalePrice)
function reason(e) {
  const m = String(e?.message ?? e);
  const named = m.match(/\('([A-Za-z]+)'\)/)?.[1];
  if (named) return named;
  for (const h of m.match(/0x[0-9a-f]{6,62}/gi) ?? []) { const t = Buffer.from(h.slice(2).padStart(h.length - 2 + (h.length % 2), "0"), "hex").toString("latin1"); if (/^[A-Za-z]{4,31}$/.test(t)) return t; }
  return m.slice(-160);
}
const extHome = async () => { const r = await call(ext, "home"); return { sp: u256(r), tick: Number(BigInt(r[2]) > P / 2n ? BigInt(r[2]) - P : BigInt(r[2])), L: BigInt(r[3]), pushedAt: Number(BigInt(r[5])) }; };
const extRate = async () => u256(await call(ext, "rate"));
const pragmaRate = async () => { const r = (await raw("starknet_call", { request: { contract_address: PRAGMA, entry_point_selector: hash.getSelectorFromName("get_data_median"), calldata: ["0x0", "0x5354524b2f555344"] }, block_id: "latest" })).map(BigInt); return (r[0] * 10n ** 24n) / 10n ** r[1]; };

// ═══ the keeper ═══
const events = [];
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "sn-keeper-chaos-"));
const keeperLog = [];
// (devnet opens a block when the previous tx lands and stamps the next tx with that time: a block a second keeps the
// extension's clock current, as mainnet's is)
const ticker = setInterval(() => raw("devnet_createBlock").catch(() => {}), 1000);
const k = await createHookKeeper({
  home: { chainId: 5042, rpc: [arcRpc], token: ARC_TOKEN, venue: VENUE, stateView: STATE_VIEW, ur: ARC_UR, poolManager: ARC_PM },
  pools: [{ kind: "starknet", chainId: "starknet-devnet", rpc: [PX], hook: ext.toLowerCase(), fromBlock, pragma: { address: PRAGMA, maxAgeS: 1800 }, syncA: false, heartbeatS: 3 }],
  live: true, keeperKey, starknetPusher: { address: pusher.addr, key: pusher.key }, starknetGuardian: { address: guardian.addr, key: guardian.key },
  stateDir, errorAlertMs: 5000, pushLostMs: 60_000,
  onEvent: (e) => events.push(e),
  log: (...a) => { const s = a.join(" "); keeperLog.push(`${((Date.now() - t0) / 1000).toFixed(1)} ${s}`); if (/ALERT|halt/.test(s) || process.env.VERBOSE) log("[keeper]", s); },
});
const loopP = k.run({ remoteEveryMs: 200, arcEveryMs: 500 });
const HOOK = k.pools[0].hook;
const health = () => JSON.parse(JSON.stringify(k.status()));
const vouched = () => keeperMarketOk(health(), ext);
const openKinds = () => health().openAlerts.map((a) => a.kind);
const pushesSince = (at) => events.filter((e) => e.kind === "push-sent" && e.at >= at);
const confirmedSince = (at) => events.filter((e) => e.kind === "push-confirmed" && e.at >= at);
async function waitFor(fn, ms, every = 200) { const s = Date.now(); for (;;) { const v = await Promise.resolve().then(fn).catch(() => null); if (v) return v; if (Date.now() - s > ms) return null; await sleep(every); } }
const atArc = async () => { const [h, a] = await Promise.all([extHome(), arcSlot()]); return h.sp === a.sp && h.tick === a.tick && h.L === a.L; };
const rateFresh = async () => { const [x, p] = await Promise.all([extRate(), pragmaRate()]); return x === p; };

// settle: layout + fees + price landed, health vouches
const settled = await waitFor(() => confirmedSince(0).length > 0 && vouched(), 120_000);
{
  const [a, rf, q] = [await atArc(), await rateFresh(), await quote()];
  check("0 the keeper settles on the devnet market: layout, fees and price pushed, /health vouches", !!settled && a && rf && q.ok, `${pushesSince(0).length} pushes, Pragma read ${px.pragmaCalls}x; atArc ${a} rate ${rf} quote ${q.ok || q.why}`);
}
numbers.settleS = (Date.now() - t0) / 1000;

// ── 1 a push that reverts on chain ──
// The role is pulled right after a confirmed push: the next one goes out on the fee bounds cached at its estimate
// (< 60 s old), so it's sent, included and reverts (NotAllowed), as a real reverted push would.
{
  px.estimate = "stale";
  const r = await exec(owner, [{ to: ext, fn: "set_roles", cd: [0x5afen, keeperSn.addr, guardian.addr, owner.addr] }]);
  const at = Date.now();
  const sawRevert = await waitFor(() => openKinds().includes("push-reverted"), 120_000);
  const notVouched = !vouched() && health().ok === false;
  const reverts = keeperLog.filter((l) => /reverted on starknet-devnet/.test(l)).length;
  // the outage outlasts max_age: the extension stops quoting by itself
  await sleep(Number(MAX_AGE) * 1000 + 2000);
  const qStale = await quote();
  const midState = health().markets[HOOK]?.state;
  check("1a a push that reverts on Starknet: 'push-reverted' alert, pushed again, /health stops vouching", r.ok && !!sawRevert && notVouched, `${reverts} reverted push(es) on chain by the alert (fee estimate replayed ${px.fakedEstimates}x); open: ${openKinds().join(",")}`);
  check("1b while it lasts past max_age the extension refuses trades by itself (StalePrice) and /health shows it", !qStale.ok && /StalePrice/.test(qStale.why) && !vouched() && midState === "stale", `quote: ${qStale.why}; keeper state ${midState} (aged from the last mined push)`);
  numbers.revertedPushes = keeperLog.filter((l) => /reverted on starknet-devnet/.test(l)).length;
  px.estimate = "live";
  const back = await exec(owner, [{ to: ext, fn: "set_roles", cd: [pusher.addr, keeperSn.addr, guardian.addr, owner.addr] }]);
  const b0 = Date.now();
  const healed = await waitFor(async () => confirmedSince(b0).length > 0 && vouched() && !openKinds().includes("push-reverted"), 180_000);
  numbers.revertRecoverS = (Date.now() - b0) / 1000;
  const q = await quote();
  check("1c the role back: the next push lands by itself, the alert clears, Arc's state + a fresh rate on Starknet, quotes again", back.ok && !!healed && (await atArc()) && (await rateFresh()) && q.ok, `recovered in ${numbers.revertRecoverS.toFixed(1)} s`);
}

// ── 2 Pragma stale ──
{
  await waitFor(() => vouched(), 120_000);
  px.pragma = "stale";
  const at = Date.now();
  const rate0 = await extRate();
  const alerted = await waitFor(() => health().openAlerts.find((a) => /Pragma STRK\/USD stale/.test(a.msg ?? a.message ?? JSON.stringify(a))), 120_000);
  const alertS = (Date.now() - at) / 1000;
  await sleep(Number(MAX_AGE) * 1000 + 2000);
  // (a push in flight when the feed turned carries the rate read before it; a devnet fork step takes up to ~20 s)
  const late = pushesSince(at + 30_000);
  const q = await quote();
  check("2a Pragma STRK/USD stale: no push goes out on it, the keeper alerts", !!alerted && late.length === 0 && (await extRate()) === rate0, `alert after ${alertS.toFixed(1)} s; pushes after the turn: ${late.length}; Pragma read ${px.pragmaCalls}x, ${px.rewritten} rewritten`);
  check("2b past max_age: the extension refuses trades (StalePrice), /health doesn't vouch (state stale)", !q.ok && /StalePrice/.test(q.why) && !vouched() && health().markets[HOOK]?.state === "stale", `quote: ${q.why}; state ${health().markets[HOOK]?.state}`);
  px.pragma = "fresh";
  const b0 = Date.now();
  const healed = await waitFor(async () => confirmedSince(b0).length > 0 && vouched() && !health().openAlerts.some((a) => /Pragma/.test(JSON.stringify(a))), 180_000);
  numbers.staleRecoverS = (Date.now() - b0) / 1000;
  const q2 = await quote();
  check("2c Pragma fresh again: pushes resume by themselves, the alert clears, a fresh rate on Starknet, quotes again", !!healed && (await rateFresh()) && (await atArc()) && q2.ok, `recovered in ${numbers.staleRecoverS.toFixed(1)} s`);
}

// ── 3 Pragma down (its calls error) ──
{
  await waitFor(() => vouched(), 120_000);
  px.pragma = "down";
  const at = Date.now();
  const alerted = await waitFor(() => health().openAlerts.some((a) => /Pragma down|Contract error/.test(JSON.stringify(a))), 120_000);
  await sleep(32_000);
  const late = pushesSince(at + 30_000);
  check("3a Pragma down: no push goes out, the keeper alerts", !!alerted && late.length === 0, `pushes after: ${late.length}`);
  px.pragma = "fresh";
  const b0 = Date.now();
  const healed = await waitFor(async () => confirmedSince(b0).length > 0 && vouched() && health().openAlerts.length === 0, 180_000);
  numbers.downRecoverS = (Date.now() - b0) / 1000;
  check("3b Pragma back: pushes resume, every alert clears, /health ok", !!healed && health().ok && (await rateFresh()), `recovered in ${numbers.downRecoverS.toFixed(1)} s`);
}

// invariants over the whole run: nothing halted, no fill, every confirmed push's rate = Pragma's (pushes carry the
// rate they read: fresh Pragma = the fork's one price)
check("9 over the run: never halted, no fill, the market ends at Arc's state with Pragma's rate", !health().markets[HOOK]?.halted && BigInt((await call(ext, "fills"))[0]) === 0n && (await atArc()) && (await rateFresh()));
numbers.pushes = { sent: pushesSince(0).length, confirmed: confirmedSince(0).length };

clearInterval(ticker);
k.stop();
await Promise.race([loopP, sleep(3000)]);
const passed = results.filter((r) => r.ok).length;
console.log(`${passed}/${results.length} passed`);
console.log(JSON.stringify({ ext, numbers }));
fs.writeFileSync(`${stateDir}/keeper.log`, keeperLog.join("\n"));
console.log("keeper log:", `${stateDir}/keeper.log`);
done(passed === results.length ? 0 : 1);
