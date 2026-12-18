// LATENCY on testnet, both directions, with the real keeper (script/hook-keeper.mjs) running in-process against Arc
// Testnet (home: the TEST token's v4 pool) and its two remote markets: the Robinhood testnet hook and the Starknet
// Sepolia extension.
//   A. remote fill -> Arc replay -> chart: a fill on Robinhood (or Starknet); its confirmation as the trader sees it;
//      the keeper seeing it; the replay sent; the replay on Arc; the mirror push confirmed back on the remote chain;
//      the home chart's API (web dev server: /api/token/<home>/trades) showing the fill (pending) and its final row.
//   B. Arc trade -> remote: a swap on Arc; its confirmation; each remote market's pushed state equal to Arc's at
//      that block (read straight off the remote hook, every 100 ms).
// Each row is timed from the trader's own confirmation, and the chain's block time is reported next to it (the floor).
//   LAT_DIR=A-rh|A-sn|B (default all) LAT_N=50 WEB=http://127.0.0.1:3241 node script/hook-keeper-latency-testnet.mjs
// Keys: ~/.config/unipad/{keeper-testnet,oracle-signer-testnet,oracle-guardian-testnet,e2e-evm-testnet}.key,
// oracle-starknet-{pusher,guardian,trader}-sepolia.key, launchpad/.env.testnet.local DEPLOYER_PRIVATE_KEY (Arc trader).
// Output: crosschain/hook-keeper-latency-testnet.json
import { readFileSync, writeFileSync, mkdtempSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const contracts = path.resolve(here, "..");
const req = createRequire(path.join(contracts, "../web/package.json"));
const { createPublicClient, createWalletClient, defineChain, http, fallback, parseAbi, encodeAbiParameters, encodePacked, maxUint256, parseEther, parseUnits, keccak256, decodeEventLog } = req("viem");
const { privateKeyToAccount } = req("viem/accounts");
const { RpcProvider, Account } = req("starknet");
const { createHookKeeper, encodeReplay, HOOK_ABI } = await import("./hook-keeper.mjs");

const OUTF = path.join(contracts, "crosschain/hook-keeper-latency-testnet.json");
const N = Number(process.env.LAT_N || 50);
const DIRS = (process.env.LAT_DIR || "A-rh,A-sn,B").split(",");
const WEB = process.env.WEB || "http://127.0.0.1:3241";
const WITH_SN = process.env.LAT_SN !== "0"; // LAT_SN=0: the Robinhood market only (no Starknet pushes)
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const js = (x) => JSON.stringify(x, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2);
const key = (f) => readFileSync(path.join(homedir(), ".config/unipad", f), "utf8").match(/0x[0-9a-fA-F]{64}/)[0];
const snKey = (n) => JSON.parse(readFileSync(path.join(homedir(), `.config/unipad/oracle-starknet-${n}-sepolia.key`), "utf8"));

// ── the markets (web/lib/multichain/oraclePools.ts testnet entries) ──
const HOME = { chainId: 5042002, rpc: ["https://rpc.testnet.arc.io", "https://rpc.testnet.arc.network", "https://arc-testnet.drpc.org"], ws: "wss://rpc.testnet.arc.io", token: "0x41617d2ae099941eb23f642b40c0e146f138f19a",
  key: { currency0: "0x41617d2ae099941eb23f642b40c0e146f138f19a", currency1: "0xe384266b6b97c3774cc6b3a0f96df582467a0994", fee: 0, tickSpacing: 60, hooks: "0xF902168f32A86C0Ae410c01596B2c7af7fD02044" },
  stateView: "0xF3334192D15450CdD385c8B70e03f9A6bD9E673b", ur: "0x4fcA4a51Ab4F23A7447b3284fBd7D73289A89Fb1", poolManager: "0x8366a39CC670B4001A1121B8F6A443A643e40951" };
const POOL_ID = keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }], [HOME.key.currency0, HOME.key.currency1, HOME.key.fee, HOME.key.tickSpacing, HOME.key.hooks]));
const RH = { chainId: 46630, rpc: ["https://rpc.testnet.chain.robinhood.com", "https://explorer.testnet.chain.robinhood.com/api/eth-rpc"], hook: "0x93749C64Ea26a8E97495FfA5FC9302F64281A888", copy: "0x7d379b6f9ac0a68285a3e84dec1a14d6034fbd4f", router: "0xc4f34bcbd40a17893f99cc5d605035035a073686", fromBlock: 145543753, rateFixed: (3000n * 10n ** 24n).toString() };
const SN = { rpc: [process.env.STARKNET_SEPOLIA_RPC || "https://starknet-sepolia-rpc.publicnode.com"], hook: "0x06d8ab2589e783f168e796b9f575a2ba596e4499a854fabcab9347332d9737ce", fromBlock: 17390096, rateFixed: "150000000000000000000000" };
const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const P = 2n ** 251n + 17n * 2n ** 192n + 1n;

const arcChain = defineChain({ id: 5042002, name: "arc-testnet", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: HOME.rpc } } });
const rhChain = defineChain({ id: 46630, name: "rh-testnet", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: RH.rpc } } });
// (the measuring reads: every Arc RPC in turn, retried: the public ones rate-limit)
const arc = createPublicClient({ chain: arcChain, transport: fallback(HOME.rpc.map((u) => http(u, { retryCount: 4, retryDelay: 400 }))) });
// (the measuring reads go to the explorer's RPC: the public one's quota is the keeper's)
const rh = createPublicClient({ chain: rhChain, transport: http(RH.rpc[1], { retryCount: 3 }) });
// (the trader's own confirmation: the public RPC, as a wallet reads it)
const rhPub = createPublicClient({ chain: rhChain, transport: http(RH.rpc[0], { retryCount: 3 }) });
const sn = new RpcProvider({ nodeUrl: SN.rpc[0] });
const deployer = privateKeyToAccount(readFileSync(path.join(contracts, "../.env.testnet.local"), "utf8").match(/^DEPLOYER_PRIVATE_KEY=(0x[0-9a-fA-F]{64})/m)[1]);
const rhTrader = privateKeyToAccount(key("e2e-evm-testnet.key"));
const snTraderK = snKey("trader");
const snTrader = new Account({ provider: sn, address: snTraderK.address, signer: snTraderK.key });

const out = existsSync(OUTF) ? JSON.parse(readFileSync(OUTF, "utf8")) : {};
out.startedAt = new Date().toISOString();
const save = () => writeFileSync(OUTF, js(out));

// ── the keeper, with timing events ──
const events = [];
const stateDir = process.env.HOOK_KEEPER_STATE_DIR || mkdtempSync(path.join(tmpdir(), "hook-keeper-lat-"));
const keeper = await createHookKeeper({
  home: HOME,
  pools: [
    { chainId: 46630, rpc: RH.rpc, hook: RH.hook, fromBlock: RH.fromBlock, rateFixed: RH.rateFixed, heartbeatS: 30 },
    ...(WITH_SN ? [{ kind: "starknet", chainId: "starknet-sepolia", rpc: SN.rpc, hook: SN.hook, fromBlock: SN.fromBlock, rateFixed: SN.rateFixed, syncA: false, heartbeatS: Number(process.env.LAT_SN_HEARTBEAT_S || 45) }] : []),
  ],
  live: true, pusherKey: key("oracle-signer-testnet.key"), keeperKey: key("keeper-testnet.key"), guardianKey: key("oracle-guardian-testnet.key"),
  starknetPusher: snKey("pusher"), starknetGuardian: snKey("guardian"),
  stateDir, mirrorToleranceBps: 50, rpcTimeoutMs: 6000,
  onEvent: (e) => events.push(e),
  log: (...a) => { const s = a.join(" "); if (/ALERT|REPLAY|failing|halt/.test(s) || process.env.VERBOSE) log("[keeper]", s); },
});
const every = Number(process.env.HOOK_KEEPER_TICK_MS || 200);
const loopP = keeper.run({ remoteEveryMs: every, arcEveryMs: every }); // (as in production: the remote loop and the Arc loop)
const RH_HOOK = keeper.pools[0].hook, SN_HOOK = keeper.pools[1]?.hook;
const ev = (kind, hook, pred, since) => events.find((e) => e.kind === kind && e.hook === hook && e.at >= since && pred(e));
async function waitFor(fn, ms = 120_000, every = 100) { const t0 = Date.now(); for (;;) { const v = await fn().catch(() => null); if (v) return v; if (Date.now() - t0 > ms) return null; await sleep(every); } }

// the keeper settled (nothing unreplayed, pushes flowing) before any measurement
log("waiting for the keeper to settle…");
await waitFor(async () => { const s = keeper.status(); return Object.values(s.markets).every((m) => m.state === "ok" && m.unreplayed === 0 && m.lastPush?.confirmed); }, 300_000, 500);
log("keeper settled", js(Object.fromEntries(Object.entries(keeper.status().markets).map(([k, v]) => [k.slice(0, 10), v.state]))));

// ── block-time floors (avg over the last 200 blocks; Starknet 50) ──
async function evmBlockS(c) { const n = await c.getBlockNumber(); const [a, b] = await Promise.all([c.getBlock({ blockNumber: n - 200n }), c.getBlock({ blockNumber: n })]); return Number(b.timestamp - a.timestamp) / 200; }
async function snBlockS() { const n = await sn.getBlockNumber(); const [a, b] = await Promise.all([sn.getBlockWithTxHashes(n - 50), sn.getBlockWithTxHashes(n)]); return (b.timestamp - a.timestamp) / 50; }
out.floors = { arcBlockS: await evmBlockS(arc), rhBlockS: await evmBlockS(rhPub), snBlockS: await snBlockS().catch(() => null) };
log("block times", js(out.floors));

// ── traders ──
const URX = parseAbi(["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"]);
const SV = parseAbi(["function getSlot0(bytes32) view returns (uint160, int24, uint24, uint24)", "function getLiquidity(bytes32) view returns (uint128)"]);
// (the traders' wallets: every RPC in turn, retried, as a wallet with a fallback would)
const rhW = createWalletClient({ chain: rhChain, account: rhTrader, transport: fallback(RH.rpc.map((u) => http(u, { retryCount: 3, retryDelay: 400 }))) });
const arcW = createWalletClient({ chain: arcChain, account: deployer, transport: fallback(HOME.rpc.map((u) => http(u, { retryCount: 3, retryDelay: 400 }))) });
async function rcFast(c, hash) { for (;;) { const rc = await c.getTransactionReceipt({ hash }).catch(() => null); if (rc) return rc; await sleep(120); } }
// the market's router on Robinhood testnet: v4-core's PoolSwapTest (no Universal Router there)
const SWAP_TEST = parseAbi(["function swap((address currency0,address currency1,uint24 fee,int24 tickSpacing,address hooks) key, (bool zeroForOne,int256 amountSpecified,uint160 sqrtPriceLimitX96) params, (bool takeClaims,bool settleUsingBurn) testSettings, bytes hookData) payable returns (int256)"]);
async function rhFill(isBuy) {
  const k = { currency0: "0x0000000000000000000000000000000000000000", currency1: RH.copy, fee: 0, tickSpacing: 60, hooks: RH.hook };
  // (a sell of about what a buy bought: round trips, the trader's ETH kept)
  const amount = isBuy ? parseEther("0.00004") : 1_150n * 10n ** 18n;
  const t0 = Date.now();
  const hash = await rhW.writeContract({ address: RH.router, abi: SWAP_TEST, functionName: "swap", value: isBuy ? amount : 0n, gas: 1_200_000n,
    args: [k, { zeroForOne: isBuy, amountSpecified: -amount, sqrtPriceLimitX96: isBuy ? 4295128740n : 1461446703485210103287273052203988822378723970341n }, { takeClaims: false, settleUsingBurn: false }, "0x"] });
  const rc = await rcFast(rhPub, hash);
  return { t0, tConf: Date.now(), hash, ok: rc.status === "success" };
}
async function snFill(isBuy) {
  const amount = isBuy ? 10n ** 17n : 140n * 10n ** 18n; // 0.1 STRK in; about what that bought back out (round trips)
  const t0 = Date.now();
  const r = await snTrader.execute([{ contractAddress: SN.hook, entrypoint: "trade", calldata: [isBuy ? "1" : "0", "1", (amount & ((1n << 128n) - 1n)).toString(), (amount >> 128n).toString(), "0", "0", snTraderK.address] }]);
  for (;;) {
    const rc = await sn.getTransactionReceipt(r.transaction_hash).catch(() => null);
    const x = rc?.value ?? rc;
    if (x?.execution_status) return { t0, tConf: Date.now(), hash: r.transaction_hash, ok: x.execution_status === "SUCCEEDED" };
    await sleep(150);
  }
}
async function arcSwap(isBuy) {
  const tokenIs0 = true;
  const amount = isBuy ? parseUnits("2", 6) : 400n * 10n ** 18n;
  const { commands, inputs } = encodeReplay(HOME.key, [{ zeroForOne: isBuy ? !tokenIs0 : tokenIs0, exactIn: true, amount, limit: 0n }], true); // (Arc testnet's UR: the v2 ExactInputSingleParams)
  const t0 = Date.now();
  const hash = await arcW.writeContract({ address: HOME.ur, abi: URX, functionName: "execute", args: [commands, inputs, BigInt(Math.floor(Date.now() / 1000) + 300)], gas: 300_000n });
  const rc = await rcFast(arc, hash);
  return { t0, tConf: Date.now(), hash, block: rc.blockNumber, ok: rc.status === "success" };
}
// the home chart's API: the fill's row, first as pending, then final (its replay's place)
async function chartRow(tx, since) {
  const r = await fetch(`${WEB}/api/token/${HOME.token}/trades?chain=arc-testnet&since=${since}&fresh=1`, { cache: "no-store" }).then((x) => x.json()).catch(() => null);
  return r?.trades?.find((t) => String(t.txHash).toLowerCase() === tx.toLowerCase()) ?? null;
}

const stats = (xs) => { const v = xs.filter((x) => x != null).sort((a, b) => a - b); if (!v.length) return null; const q = (p) => v[Math.min(v.length - 1, Math.floor(p * v.length))]; return { n: v.length, p50: q(0.5), p95: q(0.95), max: v[v.length - 1], mean: Math.round(v.reduce((a, b) => a + b, 0) / v.length) }; };

async function dirA(name, hook, fill, chartOn) {
  const rows = [];
  for (let i = 0; i < N; i++) {
    const since = Math.floor(Date.now() / 1000) - 30;
    const f = await fill(i % 2 === 0).catch((e) => ({ ok: false, hash: null, err: String(e.shortMessage ?? e.message).slice(0, 160) }));
    if (!f.ok) { rows.push({ i, hash: f.hash, ok: false, err: f.err ?? "reverted" }); log(name, i, "failed", f.err ?? f.hash); await sleep(3000); continue; }
    // the keeper's events for this fill (by tx), then the chart
    // the remote hook's own pushed state names the fill (read off the chain: the mirror push is in); watched from now,
    // alongside the rest
    const mirroredOf = hook === RH_HOOK ? async () => Number((await rh.readContract({ address: RH.hook, abi: parseAbi(["function home() view returns (uint160, int24, uint128, uint64, uint64, uint64)"]), functionName: "home" }))[3]) : async () => Number((await sn.callContract({ contractAddress: SN.hook, entrypoint: "home" }, "latest"))[4]);
    let fillId = null;
    const pushedP = waitFor(async () => (fillId != null && (await mirroredOf()) >= fillId ? { at: Date.now() } : null), 150_000, 250);
    const seen = await waitFor(async () => ev("fill-seen", hook, (e) => String(e.tx).toLowerCase() === f.hash.toLowerCase() || BigInt(e.tx) === BigInt(f.hash), f.t0), 60_000, 50);
    const id = seen?.id;
    fillId = id ?? -1;
    const sent = id != null ? await waitFor(async () => ev("replay-sent", hook, (e) => e.from <= id && e.upTo >= id, f.t0), 60_000, 50) : null;
    const landed = id != null ? await waitFor(async () => ev("replay-landed", hook, (e) => e.upTo >= id, f.t0), 120_000, 50) : null;
    const pushed0 = pushedP;
    let pend = null, fin = null;
    if (chartOn) {
      const t1 = Date.now();
      for (; Date.now() - t1 < 60_000 && !fin;) {
        const r = await chartRow(f.hash, since);
        if (r && !pend) pend = Date.now();
        if (r && !r.pending && r.homeTx) fin = Date.now();
        if (!fin) await sleep(300);
      }
    }
    const pushed = id != null ? await pushed0 : null;
    const row = {
      i, side: i % 2 === 0 ? "buy" : "sell", id, hash: f.hash,
      confirmMs: f.tConf - f.t0, // send -> the trader sees it confirmed (the chain's own inclusion time + RPC)
      seenMs: seen ? seen.at - f.tConf : null, // confirmed -> the keeper sees the fill
      replaySentMs: sent ? sent.at - f.tConf : null,
      replayLandedMs: landed ? landed.at - f.tConf : null, // confirmed -> the replay is on Arc (keeper saw its receipt)
      mirrorPushConfirmedMs: pushed ? pushed.at - f.tConf : null, // confirmed -> the remote hook's state names it (push confirmed)
      chartPendingMs: pend ? pend - f.tConf : null, // confirmed -> any viewer's chart shows it (pending)
      chartFinalMs: fin ? fin - f.tConf : null, // confirmed -> the chart shows it in its replay's place
    };
    rows.push(row);
    log(name, i, js(row).replace(/\s+/g, " "));
    await sleep(500);
  }
  const ok = rows.filter((r) => r.ok !== false);
  out[name] = { n: rows.length, failed: rows.length - ok.length, confirm: stats(ok.map((r) => r.confirmMs)), seen: stats(ok.map((r) => r.seenMs)), replaySent: stats(ok.map((r) => r.replaySentMs)), replayLanded: stats(ok.map((r) => r.replayLandedMs)), mirrorPushConfirmed: stats(ok.map((r) => r.mirrorPushConfirmedMs)), chartPending: stats(ok.map((r) => r.chartPendingMs)), chartFinal: stats(ok.map((r) => r.chartFinalMs)), rows };
  save();
}

async function dirB() {
  const rows = [];
  const H = parseAbi(["function home() view returns (uint160, int24, uint128, uint64, uint64, uint64)"]);
  for (let i = 0; i < N; i++) {
    const t = await arcSwap(i % 2 === 0).catch((e) => ({ ok: false, hash: null, err: String(e.shortMessage ?? e.message).slice(0, 160) }));
    if (!t.ok) { rows.push({ i, hash: t.hash, ok: false, err: t.err ?? "reverted" }); log("B", i, "failed", t.err ?? t.hash); await sleep(2000); continue; }
    const [[sp], L] = await Promise.all([arc.readContract({ address: HOME.stateView, abi: SV, functionName: "getSlot0", args: [POOL_ID], blockNumber: t.block }), arc.readContract({ address: HOME.stateView, abi: SV, functionName: "getLiquidity", args: [POOL_ID], blockNumber: t.block })]);
    // each remote hook's pushed state = Arc's at the trade's block (or a later Arc state: no other trader here)
    const rhP = waitFor(async () => { const h = await rh.readContract({ address: RH.hook, abi: H, functionName: "home" }); return h[0] === sp && h[2] === L ? Date.now() : null; }, 90_000, 200);
    const snP = !WITH_SN ? null : waitFor(async () => { const r = (await sn.callContract({ contractAddress: SN.hook, entrypoint: "home" }, "latest")).map(BigInt); return r[0] + (r[1] << 128n) === sp && r[3] === L ? Date.now() : null; }, 120_000, 150);
    const [tRh, tSn] = await Promise.all([rhP, snP]);
    const rsent = ev("push-sent", RH_HOOK, (e) => BigInt(e.arcBlock) >= t.block, t.t0), ssent = SN_HOOK ? ev("push-sent", SN_HOOK, (e) => BigInt(e.arcBlock) >= t.block, t.t0) : null;
    const row = {
      i, hash: t.hash, block: t.block,
      confirmMs: t.tConf - t.t0,
      keeperReadArcMs: rsent ? rsent.arcSeenAt - t.tConf : null, // confirmed -> the keeper has Arc's state at that block
      rhPushSentMs: rsent ? rsent.at - t.tConf : null, rhEqualMs: tRh ? tRh - t.tConf : null,
      snPushSentMs: ssent ? ssent.at - t.tConf : null, snEqualMs: tSn ? tSn - t.tConf : null,
    };
    rows.push(row);
    log("B", i, js(row).replace(/\s+/g, " "));
    await sleep(800);
  }
  const ok = rows.filter((r) => r.ok !== false);
  out.B = { n: rows.length, failed: rows.length - ok.length, confirm: stats(ok.map((r) => r.confirmMs)), keeperReadArc: stats(ok.map((r) => r.keeperReadArcMs)), rhPushSent: stats(ok.map((r) => r.rhPushSentMs)), rhEqual: stats(ok.map((r) => r.rhEqualMs)), snPushSent: stats(ok.map((r) => r.snPushSentMs)), snEqual: stats(ok.map((r) => r.snEqualMs)), rows };
  save();
}

const chartOn = await fetch(`${WEB}/api/token/${HOME.token}/trades?chain=arc-testnet`).then((r) => r.ok).catch(() => false);
log("chart API", chartOn ? "up" : "DOWN (chart timings skipped)");
if (DIRS.includes("A-rh")) await dirA("A-rh", RH_HOOK, rhFill, chartOn);
if (DIRS.includes("B")) await dirB();
if (DIRS.includes("A-sn")) await dirA("A-sn", SN_HOOK, snFill, chartOn);
out.health = keeper.status();
out.finishedAt = new Date().toISOString();
save();
keeper.stop();
await loopP;
log("done", js(Object.fromEntries(["A-rh", "A-sn", "B"].filter((k) => out[k]).map((k) => [k, Object.fromEntries(Object.entries(out[k]).filter(([x]) => x !== "rows"))]))));
process.exit(0);
