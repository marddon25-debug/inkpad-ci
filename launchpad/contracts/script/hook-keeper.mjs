// The keeper for UniOracleHook (src/crosschain/UniOracleHook.sol): a multi-chain token's Uniswap v4 market on a
// non-home chain that moves exactly as its Arc home pool does.
//  - PUSH: Arc's pool state (sqrtPrice, tick, liquidity), its shape (tick bitmap words around the price and each
//    initialized tick's liquidityNet), its fee hook's bps and the gas coin's price in raw USDC. Read at ONE pinned Arc
//    block; sent on change and as a heartbeat. The layout is re-sent when Arc's liquidity changes (ModifyLiquidity on
//    the pool) or the price leaves the covered words.
//  - MIRROR: every fill's own home swap (`homeSwapOf`: direction, exact-in / exact-out amount) replayed on Arc, in
//    order, in ONE Universal Router transaction, each with a limit from the fill's expected Arc amount (± tolerance).
//    Then a push names the last replayed fill (`mirrored`): from that push on, the hook's state IS Arc's.
//  - WATCHDOG: any PricePushed / LayoutPushed / FeesPushed this keeper did not send halts the pool and has the guardian
//    pause it (a leaked pusher key). A fill id gap, or fills it can't tell were replayed (a fresh state dir), halt too.
// Keys: PUSHER (pushes on the remote chain), KEEPER (trades on Arc: USDC + tokens float, Permit2 to the UR),
// GUARDIAN (pause only). Nothing here moves money anywhere but the keeper's own replays.
// Remote chains: EVM (UniOracleHook) inline; Starknet (the Cairo port, UniOracleExtension) through
// hook-keeper-starknet.mjs, `kind: "starknet"` in the pool config. The Arc replay is the same for both.
import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync, renameSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";

const here = path.dirname(fileURLToPath(import.meta.url));
const req = createRequire(path.join(here, "../../web/package.json"));
const { createPublicClient, createWalletClient, defineChain, fallback, http, webSocket, parseAbi, encodeAbiParameters, encodeFunctionData, encodePacked, concat, erc20Abi, keccak256, maxUint256, getAddress, decodeEventLog } = req("viem");
const { privateKeyToAccount } = req("viem/accounts");
import { starknetDriver } from "./hook-keeper-starknet.mjs";

export const HOOK_ABI = parseAbi([
  "function pushLayout(int24 tickSpacing, bool tokenIs0, int16 wordLow, int16 wordHigh, int16[] words, uint256[] bits, int24[] ticks, int128[] nets)",
  "function pushFees(uint16 platformBuyBps, uint16 creatorBuyBps, uint16 platformSellBps, uint16 creatorSellBps)",
  "function pushPrice(uint160 sqrtPriceX96, int24 tick, uint128 liquidity, uint64 mirrored, uint256 rate)",
  "function home() view returns (uint160 sqrtPriceX96, int24 tick, uint128 liquidity, uint64 mirrored, uint64 pushedAt, uint64 epoch)",
  "function live() view returns (uint160 sqrtPriceX96, int24 tick, uint128 liquidity)",
  "function fees() view returns (uint16 platformBuyBps, uint16 creatorBuyBps, uint16 platformSellBps, uint16 creatorSellBps)",
  "function layoutOf(uint64 epoch) view returns (int24 tickSpacing, bool tokenIs0, int16 wordLow, int16 wordHigh)",
  "function fills() view returns (uint64)",
  "function rate() view returns (uint256)",
  "function homeSwapOf(uint64 id) view returns (bool zeroForOne, int128 amountSpecified)",
  "function limits() view returns (uint128 minFillQuote, uint128 maxFillTokens, uint128 maxFillQuote, uint128 windowTokensOut, uint128 windowQuoteOut, uint32 window, uint32 maxAge)",
  "function pause()",
  "event Fill(uint64 indexed id, address indexed taker, bool isBuy, uint256 amountIn, uint256 amountOut, uint256 homeFee, uint64 mirrored, bool homeZeroForOne, int256 homeAmountSpecified, uint256 homeAmountOther)",
  "event PricePushed(uint160 sqrtPriceX96, int24 tick, uint128 liquidity, uint64 mirrored, uint256 rate, uint64 epoch)",
  "event LayoutPushed(uint64 epoch, int24 tickSpacing, bool tokenIs0, int16 wordLow, int16 wordHigh, uint256 ticks)",
  "event FeesPushed(uint16 platformBuyBps, uint16 creatorBuyBps, uint16 platformSellBps, uint16 creatorSellBps)",
]);
const ev = (n) => HOOK_ABI.find((x) => x.type === "event" && x.name === n);
const STATE_VIEW = parseAbi([
  "function getSlot0(bytes32 poolId) view returns (uint160 sqrtPriceX96, int24 tick, uint24 protocolFee, uint24 lpFee)",
  "function getLiquidity(bytes32 poolId) view returns (uint128)",
  "function getTickBitmap(bytes32 poolId, int16 wordPos) view returns (uint256)",
  "function getTickLiquidity(bytes32 poolId, int24 tick) view returns (uint128 liquidityGross, int128 liquidityNet)",
]);
const POOL_KEY = "(address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks)";
const VENUE = parseAbi([`function keyOf(address token) view returns (${POOL_KEY})`]);
const DYN_FEE = parseAbi([
  "function buyFeeBps(address token) view returns (uint256 platformBps, uint256 creatorBps)",
  "function sellFeeBps(address token) view returns (uint256 platformBps, uint256 creatorBps)",
]);
const FEED = parseAbi(["function latestRoundData() view returns (uint80, int256 answer, uint256, uint256 updatedAt, uint80)", "function decimals() view returns (uint8)"]);
const PM_EVENTS = parseAbi(["event ModifyLiquidity(bytes32 indexed id, address indexed sender, int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt)"]);
const UR = parseAbi(["function execute(bytes commands, bytes[] inputs, uint256 deadline) payable"]);
const PERMIT2 = "0x000000000022D473030F116dDEE9F6B43aC78BA3";
const REFUSED = /insufficient|not enough|underpriced|intrinsic gas|gas limit|exceeds|invalid|max fee|nonce/i;
const INBOX_ABI = parseAbi(["function sendL2Message(bytes messageData) returns (uint256)"]);
const PERMIT2_ABI = parseAbi([
  "function allowance(address user, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)",
  "function approve(address token, address spender, uint160 amount, uint48 expiration)",
]);
const KEY_T = { type: "tuple", components: [{ name: "currency0", type: "address" }, { name: "currency1", type: "address" }, { name: "fee", type: "uint24" }, { name: "tickSpacing", type: "int24" }, { name: "hooks", type: "address" }] };
const MAX_TICK = 887272;

/** The tick bitmap's word for a tick (v4 TickBitmap.compress + position). */
export function wordOf(tick, ts) {
  let c = Math.trunc(tick / ts);
  if (tick < 0 && tick % ts !== 0) c--;
  return c >> 8;
}

/** Universal Router V4_SWAP replaying `swaps` in order, each settled and taken at once (no netting, so each is the
 *  exact home swap the fill recorded). `v2`: the newer ExactInputSingleParams with a hop-price field. */
export function encodeReplay(key, swaps, v2) {
  const single = v2
    ? [{ type: "tuple", components: [{ name: "poolKey", ...KEY_T }, { name: "zeroForOne", type: "bool" }, { name: "amount", type: "uint128" }, { name: "limit", type: "uint128" }, { name: "hopPriceX36", type: "uint256" }, { name: "hookData", type: "bytes" }] }]
    : [{ type: "tuple", components: [{ name: "poolKey", ...KEY_T }, { name: "zeroForOne", type: "bool" }, { name: "amount", type: "uint128" }, { name: "limit", type: "uint128" }, { name: "hookData", type: "bytes" }] }];
  const actions = [];
  const params = [];
  for (const s of swaps) {
    const [cin, cout] = s.zeroForOne ? [key.currency0, key.currency1] : [key.currency1, key.currency0];
    const p = { poolKey: key, zeroForOne: s.zeroForOne, amount: s.amount, limit: s.limit, hookData: "0x", ...(v2 ? { hopPriceX36: 0n } : {}) };
    actions.push(s.exactIn ? 0x06 : 0x08, 0x0c, 0x0f);
    params.push(encodeAbiParameters(single, [p]), encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [cin, maxUint256]), encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [cout, 0n]));
  }
  const input = encodeAbiParameters([{ type: "bytes" }, { type: "bytes[]" }], [encodePacked(actions.map(() => "uint8"), actions), params]);
  return { commands: "0x10", inputs: [input] };
}

// one sender per (chain, account), shared by every keeper instance in this process (the registry runs one instance per
// token, all replaying from the same Arc key): local nonces (a send is one round trip: no nonce or fee read), fees
// cached a few seconds, every hash handed out BEFORE broadcast, and a transaction that sits unmined re-signed at the
// same nonce with a higher fee (a gas spike, a dropped tx, an RPC that lost it). `service()` runs each tick.
const SENDERS = new Map();
// `via` (Arbitrum Orbit chains with no public sequencer, Elysium): a signed tx goes to the chain's RPCs first (a relay
// is fastest); one that no RPC accepts goes in through the parent chain's Inbox as sendL2Message(0x04 ++ raw), sent by
// the SAME key from its own sender on the parent (its own nonce line). The L2 hash is keccak(raw) either way, so
// receipts, replacements and the watchdog don't change.
function evmSender(c, account, o, via = null) {
  const id = `${c.chain.id}:${account.address}`;
  // (every keeper instance on this key hears the sender's alerts: the registry replaces instances)
  if (SENDERS.has(id)) { SENDERS.get(id).listen(o); return SENDERS.get(id); }
  const ls = new Set([o]);
  const tell = (f, ...a) => { for (const l of ls) l[f]?.(...a); };
  let next = null, fees = null, feesAt = 0, initP = null;
  const out = new Map(); // nonce -> { req, hashes, raw, at, bumps, maxFeePerGas, maxPriorityFeePerGas, onHash }
  // (a cached fee is used at once and refreshed in the background: a send is one round trip)
  let feeBusy = null;
  const refreshFee = () => (feeBusy ??= c.pub.estimateFeesPerGas().then((f) => { fees = f; feesAt = Date.now(); }).finally(() => { feeBusy = null; }));
  const fee = async () => {
    if (!fees) await refreshFee();
    else if (Date.now() - feesAt > (o.feeTtlMs ?? 3000)) refreshFee().catch(() => {});
    return fees;
  };
  const max = (a, b) => (a > b ? a : b);
  // to every RPC at once, the first acceptance wins (one signed tx: the same hash everywhere, never a second one)
  // -> "rpc" | "inbox" | null (nothing took it)
  async function broadcast(raw) {
    const to = c.each?.length ? c.each : [c.pub];
    const m = await Promise.any(to.map((pc) => pc.sendRawTransaction({ serializedTransaction: raw }).catch((e) => {
      if (/known|already|nonce too low/i.test(e.shortMessage ?? e.message ?? "")) return null; // (in a pool already)
      throw e;
    }))).then(() => null, (e) => e.errors?.[0]?.shortMessage ?? e.errors?.[0]?.message ?? e.message ?? "");
    if (m == null) return "rpc";
    // (only an RPC that couldn't be reached falls back: one that REFUSED the tx (no gas money, fee too low) would
    // refuse it the same way out of the delayed inbox, after the parent gas was spent)
    if (!via || REFUSED.test(m)) { o.log(`send ${id}: ${m} (kept: re-sent until mined)`); return null; }
    const data = encodeFunctionData({ abi: INBOX_ABI, functionName: "sendL2Message", args: [concat(["0x04", raw])] });
    return via.parent.send({ to: via.inbox, data, gas: BigInt(via.gas ?? 400_000) }).then(() => "inbox", (e) => {
      o.log(`send ${id}: RPC ${m}; Inbox ${e.shortMessage ?? e.message} (kept: re-sent until mined)`);
      return null;
    });
  }
  async function put(nonce, req, onHash, prev) {
    const f = await fee();
    let maxFeePerGas = f.maxFeePerGas * 2n, maxPriorityFeePerGas = f.maxPriorityFeePerGas ?? 0n;
    // a replacement must beat the one it replaces by 10%+ on both; never past `maxFeeX` x today's fee (a spike that
    // outlasts that waits, alerted: compounding +30% each round would empty the key)
    if (prev) {
      const cap = f.maxFeePerGas * BigInt(o.maxFeeX ?? 10);
      maxFeePerGas = max(maxFeePerGas, (prev.maxFeePerGas * 13n) / 10n);
      maxPriorityFeePerGas = max(maxPriorityFeePerGas, (prev.maxPriorityFeePerGas * 13n) / 10n + 1n);
      if (maxFeePerGas > cap) { prev.path = await broadcast(prev.raw); return null; }
      if (maxPriorityFeePerGas > maxFeePerGas) maxPriorityFeePerGas = maxFeePerGas;
    }
    const raw = await account.signTransaction({ chainId: c.chain.id, type: "eip1559", nonce, gas: req.gas, to: req.to, data: req.data, value: req.value ?? 0n, maxFeePerGas, maxPriorityFeePerGas });
    const hash = keccak256(raw);
    const e = out.get(nonce) ?? { req, hashes: [], onHash, bumps: 0 };
    Object.assign(e, { raw, at: Date.now(), maxFeePerGas, maxPriorityFeePerGas });
    e.hashes.push(hash);
    out.set(nonce, e);
    onHash?.(hash, nonce);
    e.path = await broadcast(raw);
    return { hash, nonce, hashes: e.hashes };
  }
  const S = {
    address: account.address,
    /** req: { to, data, gas, value? }; onHash(hash) runs before each broadcast (the first and any replacement) */
    async send(req, onHash) {
      await fee(); // (a fee read failing must not burn a nonce)
      // (one first read shared by concurrent sends: each takes its own nonce after it)
      if (next == null) { const n0 = await (initP ??= c.pub.getTransactionCount({ address: account.address, blockTag: "pending" }).finally(() => { initP = null; })); if (next == null) next = n0; }
      return put(next++, req, onHash, null);
    },
    /** a transaction this process didn't send (a restart): tracked, re-broadcast at once, replaced if it sits */
    async adopt(nonce, req, onHash, hashes) {
      if (out.has(nonce)) return out.get(nonce).hashes;
      if (next == null) { const n0 = await (initP ??= c.pub.getTransactionCount({ address: account.address, blockTag: "pending" }).finally(() => { initP = null; })); if (next == null) next = n0; }
      next = max(next, nonce + 1);
      const r = await put(nonce, req, onHash, null);
      r.hashes.unshift(...hashes.filter((h) => !r.hashes.includes(h)));
      return r.hashes;
    },
    hashesOf: (nonce) => out.get(nonce)?.hashes ?? null,
    async service() {
      if (!out.size) return;
      const mined = await c.pub.getTransactionCount({ address: account.address, blockTag: "latest" });
      for (const [n, e] of [...out]) if (n < mined) { out.delete(n); if (e.bumps) tell("onUnstuck", id, n); }
      if (next != null && mined > next) next = mined; // the key was used elsewhere
      for (const [n, e] of [...out].sort((a, b) => a[0] - b[0])) {
        // (an Inbox message waits for the sequencer to pull it from the delayed inbox: re-wrapping every few seconds
        // would only spend parent gas, so a via-sender waits `viaStuckMs` first)
        if (Date.now() - e.at < (e.path === "inbox" ? (o.viaStuckMs ?? 120_000) : (o.stuckMs ?? 4000))) continue;
        const r = await put(n, e.req, e.onHash, e).catch((x) => { o.log(`replace ${id} #${n}: ${x.shortMessage ?? x.message}`); return undefined; });
        if (r === null) { e.at = Date.now(); tell("onStuck", id, n, e.bumps, true); continue; } // (at the fee cap: re-broadcast, wait)
        e.bumps++;
        tell("onStuck", id, n, e.bumps, false);
      }
    },
    outstanding: () => out.size,
    reset: () => { next = null; out.clear(); },
    listen: (l) => ls.add(l),
    unlisten: (l) => ls.delete(l),
  };
  SENDERS.set(id, S);
  return S;
}
export const _sendersForTests = SENDERS;
export const _evmSenderForTests = evmSender;

export async function createHookKeeper(cfg) {
  const log = cfg.log ?? ((...a) => console.log(new Date().toISOString().slice(11, 23), ...a));
  const live = !!cfg.live;
  // timing hooks for measurement (fill-seen, replay-sent, replay-landed, push-sent, push-confirmed)
  const emit = (e) => { try { cfg.onEvent?.({ at: Date.now(), ...e }); } catch {} };
  mkdirSync(cfg.stateDir, { recursive: true });
  const stFile = path.join(cfg.stateDir, "hook-keeper-state.json");
  const st = existsSync(stFile) ? JSON.parse(readFileSync(stFile, "utf8")) : {};
  if (typeof st.replayFailures !== "object") st.replayFailures = {}; // (was one number for every market)
  if (typeof st.layoutDirty !== "object") st.layoutDirty = {};
  for (const k of ["mirrored", "pushed", "pushCursor", "fillCursor", "halted", "pending", "lastPush", "layoutHash", "unreplayedSince", "softPaused", "seenPushes"]) st[k] ??= {};
  st.confirmedPushAt ??= {}; // (the last push known mined: what the market's own staleness counts from)
  delete st.gapSince; // (a gap's clock starts again with this process: a restart must not skip its grace)
  // (atomic: a kill mid-write must not leave half a state file: the replay record in it is what prevents a double)
  const save = () => { writeFileSync(stFile + ".tmp", JSON.stringify(st, (k, v) => (typeof v === "bigint" ? v.toString() : v))); renameSync(stFile + ".tmp", stFile); };
  const ledger = (x) => appendFileSync(path.join(cfg.stateDir, "hook-ledger.jsonl"), JSON.stringify({ t: Date.now(), ...x }, (k, v) => (typeof v === "bigint" ? v.toString() : v)) + "\n");

  // ── alerts: logged, kept for /health, written to the ledger, POSTed to cfg.alertWebhook (one per kind + market per
  //    5 minutes); `clear` marks the condition over (health shows only open ones) ──
  const alerts = [];
  const open = new Map();
  function alert(kind, hook, msg) {
    const k = `${kind}:${hook ?? ""}`;
    const prev = open.get(k);
    open.set(k, { kind, hook, msg, since: prev?.since ?? Date.now(), at: Date.now() });
    if (prev && Date.now() - prev.at < 300_000) { open.get(k).at = prev.at; return; }
    log(`ALERT ${kind}${hook ? ` ${hook}` : ""}: ${msg}`);
    alerts.push({ t: Date.now(), kind, hook, msg });
    if (alerts.length > 100) alerts.splice(0, alerts.length - 100);
    ledger({ kind: "alert", alert: kind, hook, msg });
    const url = cfg.alertWebhook ?? process.env.HOOK_KEEPER_ALERT_WEBHOOK;
    if (url) fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: `hook-keeper ALERT ${kind}${hook ? ` ${hook}` : ""}: ${msg}`, kind, hook, msg }), signal: AbortSignal.timeout(5000) }).catch(() => {});
  }
  const clear = (kind, hook) => { if (open.delete(`${kind}:${hook ?? ""}`)) log(`cleared ${kind}${hook ? ` ${hook}` : ""}`); };

  const pusher = cfg.pusherKey ? privateKeyToAccount(cfg.pusherKey) : null; // EVM pools only
  const keeper = privateKeyToAccount(cfg.keeperKey);
  const guardian = cfg.guardianKey ? privateKeyToAccount(cfg.guardianKey) : null;
  const client = (c) => {
    const chain = defineChain({ id: c.chainId, name: String(c.chainId), nativeCurrency: { name: "N", symbol: "N", decimals: 18 }, rpcUrls: { default: { http: c.rpc } } });
    // keep-alive sockets (undici: one TLS handshake per host), short timeouts, the next RPC on failure
    const transport = fallback(c.rpc.map((u) => http(u, { retryCount: 1, retryDelay: 150, timeout: cfg.rpcTimeoutMs ?? 4_000 })));
    // (one client per RPC too: a signed tx goes to all of them at once)
    const each = c.rpc.length > 1 ? c.rpc.map((u) => createPublicClient({ chain, transport: http(u, { retryCount: 0, timeout: cfg.rpcTimeoutMs ?? 4_000 }) })) : null;
    return { chain, transport, each, pub: createPublicClient({ chain, transport, pollingInterval: 150, cacheTime: 0 }), wal: (a) => createWalletClient({ chain, account: a, transport }) };
  };
  const senderOpts = { log, stuckMs: cfg.stuckMs, viaStuckMs: cfg.viaStuckMs, maxFeeX: cfg.maxFeeX, onStuck: (id, n, b, capped) => alert("tx-stuck", null, capped ? `${id} nonce ${n} unmined at the fee cap (${cfg.maxFeeX ?? 10}x today's fee): re-broadcast, waiting` : `${id} nonce ${n} unmined: re-signed with a higher fee (${b})`), onUnstuck: () => clear("tx-stuck", null) };
  const home = { ...cfg.home, token: getAddress(cfg.home.token), c: client(cfg.home) };
  const arcTx = evmSender(home.c, keeper, senderOpts);
  // each remote chain behind one driver: head, fills, fill logs, push logs, send (records the hash), receipt, pause
  const evmDriver = (p) => {
    const rd = (functionName, blockNumber) => p.c.pub.readContract({ address: p.hook, abi: HOOK_ABI, functionName, blockNumber });
    // an Orbit chain with no public sequencer (p.inbox: {address, parentChainId, parentRpc}): sends via its Inbox; the
    // key pays HYPE on the parent (the Inbox call) and on the child (the tx itself)
    const parentC = p.inbox ? client({ chainId: p.inbox.parentChainId, rpc: [].concat(p.inbox.parentRpc) }) : null;
    const parents = [];
    const viaFor = (acct) => {
      if (!p.inbox) return null;
      const parent = evmSender(parentC, acct, senderOpts);
      parents.push(parent);
      return { parent, inbox: getAddress(p.inbox.address), gas: p.inbox.gas };
    };
    const tx = pusher ? evmSender(p.c, pusher, senderOpts, viaFor(pusher)) : null;
    const guard = guardian && p.inbox ? evmSender(p.c, guardian, senderOpts, viaFor(guardian)) : null;
    const gas = {}; // fn -> { g, at }: an estimate, reused for a minute (each estimate is a round trip)
    async function gasFor(fn, data, extra) {
      const g = gas[fn];
      if (fn !== "pushLayout" && g && Date.now() - g.at < 60_000) return g.g + extra;
      const e = await p.c.pub.estimateGas({ account: pusher.address, to: p.hook, data });
      gas[fn] = { g: (e * 3n) / 2n, at: Date.now() };
      return gas[fn].g + extra;
    }
    return {
      chunk: 999n,
      head: () => p.c.pub.getBlockNumber({ cacheTime: 0 }),
      mirrored: async () => Number((await rd("home"))[3]),
      fills: async (blockNumber) => Number(await rd("fills", blockNumber)),
      maxAge: async () => Number((await rd("limits"))[6]),
      inventory: async () => (await rd("inventory")).map(String),
      fillLogs: async (fromBlock, toBlock) => (await p.c.pub.getLogs({ address: p.hook, event: ev("Fill"), fromBlock, toBlock })).map((l) => ({ ...l.args, id: Number(l.args.id), block: l.blockNumber, tx: l.transactionHash })),
      pushLogs: async (fromBlock, toBlock) => (await p.c.pub.getLogs({ address: p.hook, events: [ev("PricePushed"), ev("LayoutPushed"), ev("FeesPushed")], fromBlock, toBlock })).map((l) => ({ name: l.eventName, tx: l.transactionHash })),
      /** -> { hash, hashes (grows if it is replaced) } */
      async send(fn, args, record, pendingFills = 0) {
        const data = encodeFunctionData({ abi: HOOK_ABI, functionName: fn, args });
        // (each fill not yet on home is replayed inside pushPrice: room for it)
        return tx.send({ to: p.hook, data, gas: await gasFor(fn, data, fn === "pushPrice" ? 120_000n * BigInt(pendingFills) : 0n) }, record);
      },
      async receipt(hashes) {
        for (const h of hashes) {
          const rc = await p.c.pub.getTransactionReceipt({ hash: h }).catch(() => null);
          if (rc) return { status: rc.status === "success" ? "success" : "reverted", hash: h };
        }
        return null;
      },
      pause: () => (guard ? guard.send({ to: p.hook, data: encodeFunctionData({ abi: HOOK_ABI, functionName: "pause" }), gas: 200_000n }).then((r) => r.hash)
        : guardian ? p.c.wal(guardian).writeContract({ address: p.hook, abi: HOOK_ABI, functionName: "pause", account: guardian, chain: p.c.chain }) : null),
      service: () => Promise.all([tx?.service(), guard?.service(), ...parents.map((x) => x.service())]),
      normHash: (h) => h.toLowerCase(),
    };
  };
  const pools = cfg.pools.map((p) => {
    const feedC = p.feed ? client({ chainId: p.feed.chainId, rpc: p.feed.rpc }) : null;
    if (p.kind === "starknet") {
      // Starknet: accounts are contracts (address + key); the label stands in for an EVM chain id in logs
      const q = { ...p, hook: p.hook.toLowerCase(), chainId: p.chainId ?? "starknet", feedC };
      q.drv = starknetDriver(q, { pusher: cfg.starknetPusher, guardian: cfg.starknetGuardian }, log);
      const send = q.drv.send;
      q.drv.send = async (fn, args, record) => { const h = q.drv.normHash(await send(fn, args)); record(h); return { hash: h, hashes: [h] }; };
      return q;
    }
    const q = { ...p, hook: getAddress(p.hook), c: client(p), feedC };
    q.drv = evmDriver(q);
    return q;
  });
  const span = cfg.wordSpan ?? 3;
  const tol = BigInt(cfg.mirrorToleranceBps ?? 50);
  const heartbeat = (cfg.heartbeatS ?? 10) * 1000;

  // ── Arc: the pool's key and fee hook, then state + layout at one pinned block ──
  const key = cfg.home.key ?? (await home.c.pub.readContract({ address: getAddress(cfg.home.venue), abi: VENUE, functionName: "keyOf", args: [home.token] }));
  const poolId = keccak256(encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "uint24" }, { type: "int24" }, { type: "address" }], [key.currency0, key.currency1, key.fee, key.tickSpacing, key.hooks]));
  const tokenIs0 = key.currency0.toLowerCase() === home.token.toLowerCase();
  const ts = Number(key.tickSpacing);
  const sv = getAddress(cfg.home.stateView);
  const read = (fn, args, blockNumber) => home.c.pub.readContract({ address: sv, abi: STATE_VIEW, functionName: fn, args, blockNumber });

  async function readArc(blockNumber) {
    const [[sqrtPriceX96, tick, protocolFee, lpFee], liquidity] = await Promise.all([read("getSlot0", [poolId], blockNumber), read("getLiquidity", [poolId], blockNumber)]);
    if (protocolFee !== 0 || lpFee !== 0) throw new Error(`Arc pool has protocolFee ${protocolFee} / lpFee ${lpFee}: the hook replicates LP fee 0, no protocol fee`);
    return { block: blockNumber, sqrtPriceX96, tick: Number(tick), liquidity };
  }
  async function readLayout(tick, blockNumber) {
    const w0 = wordOf(tick, ts);
    const top = (Math.trunc(MAX_TICK / ts)) >> 8, bottom = -top - 1;
    const lo = Math.max(bottom, w0 - span), hi = Math.min(top, w0 + span);
    const words = [];
    for (let w = lo; w <= hi; w++) words.push(w);
    const bits = await Promise.all(words.map((w) => read("getTickBitmap", [poolId, w], blockNumber)));
    const ticks = [];
    words.forEach((w, i) => { for (let b = 0; b < 256; b++) if ((bits[i] >> BigInt(b)) & 1n) ticks.push((w * 256 + b) * ts); });
    const nets = await Promise.all(ticks.map((t) => read("getTickLiquidity", [poolId, t], blockNumber).then((r) => r[1])));
    return { lo, hi, words, bits, ticks, nets, hash: keccak256(encodeAbiParameters([{ type: "int16[]" }, { type: "uint256[]" }, { type: "int24[]" }, { type: "int128[]" }], [words, bits, ticks, nets])) };
  }
  async function readFees(blockNumber) {
    const [[pb, cb], [ps, cs]] = await Promise.all(["buyFeeBps", "sellFeeBps"].map((fn) => home.c.pub.readContract({ address: key.hooks, abi: DYN_FEE, functionName: fn, args: [home.token], blockNumber })));
    return [Number(pb), Number(cb), Number(ps), Number(cs)];
  }
  /** raw USDC per 1e18 wei of the pool chain's gas coin, scaled 1e18 (the hook's `rate`). Read at most every
   *  `rateTtlMs`; a stale or failing feed throws: no push goes out with a price the keeper can't vouch for. */
  async function readRateFresh(p) {
    if (p.rateFixed) return BigInt(p.rateFixed);
    if (p.pragma && p.drv?.readRate) return p.drv.readRate(p.pragma); // Starknet: Pragma's STRK/USD on Starknet
    const [[, answer, , updatedAt], dec] = await Promise.all([
      p.feedC.pub.readContract({ address: p.feed.address, abi: FEED, functionName: "latestRoundData" }),
      p.feedC.pub.readContract({ address: p.feed.address, abi: FEED, functionName: "decimals" }),
    ]);
    if (answer <= 0n || Date.now() / 1000 - Number(updatedAt) > (p.feed.maxAgeS ?? 7200)) throw new Error("gas coin price feed stale");
    return (answer * 10n ** 24n) / 10n ** BigInt(dec);
  }
  const rates = {};
  async function readRate(p) {
    const r = rates[p.hook];
    if (r && Date.now() - r.at < (cfg.rateTtlMs ?? 5000)) return r.v;
    const v = await readRateFresh(p);
    rates[p.hook] = { v, at: Date.now() };
    return v;
  }

  // ── start-up: fills this state can't account for halt the pool (never replay a fill twice, never skip one) ──
  for (const p of pools) {
    if (st.mirrored[p.hook] != null) continue;
    const [m, f] = await Promise.all([p.drv.mirrored(), p.drv.fills()]);
    st.mirrored[p.hook] = m;
    if (f > m) st.halted[p.hook] = `fills ${m + 1}..${f} may or may not be on Arc already (no keeper state): check the keeper's Arc transactions, then set mirrored by hand`;
    save();
  }
  // a restart with a replay out (the last process died mid-flight): said, then resolved from the record (resolve())
  for (const p of pools) if (st.pending[p.hook]) alert("restart", p.hook, `started with replay ..#${st.pending[p.hook].upTo} out (nonce ${st.pending[p.hook].nonce}, ${st.pending[p.hook].hashes?.length ?? 0} hash(es)): resolving it from the record`);
  const maxAgeMs = {};
  const inventory = {};
  // gas balances: the Arc replayer and each chain's pusher, alerted under cfg.minBalances (wei; defaults: Arc 0.5 USDC,
  // an EVM pusher 0.002 ETH, a Starknet pusher 5 STRK) before they run dry
  const balances = {};
  const minBal = { arc: 5n * 10n ** 17n, evm: 2n * 10n ** 15n, starknet: 5n * 10n ** 18n, ...Object.fromEntries(Object.entries(cfg.minBalances ?? {}).map(([k, v]) => [k, BigInt(v)])) };
  function checkBalance(name, who, v, min) {
    if (v == null) return;
    balances[name] = { who, wei: v.toString(), min: min.toString() };
    if (v < min) alert("low-balance", name, `${who} holds ${Number(v) / 1e18} (< ${Number(min) / 1e18}): top it up`);
    else clear("low-balance", name);
  }
  async function refreshLimits() {
    await Promise.all([
      ...pools.map(async (p) => {
        maxAgeMs[p.hook] = (await p.drv.maxAge?.().catch(() => null) ?? p.maxAgeS ?? 60) * 1000;
        inventory[p.hook] = { at: Date.now(), v: await p.drv.inventory?.().catch(() => null) };
      }),
      home.c.pub.getBalance({ address: keeper.address }).then((v) => checkBalance("arc-keeper", keeper.address, v, minBal.arc), () => {}),
      ...[...new Map(pools.map((p) => [String(p.chainId), p])).values()].map(async (p) => {
        if (p.kind === "starknet") return checkBalance(`pusher-${p.chainId}`, cfg.starknetPusher?.address, await p.drv.balance?.().catch(() => null), minBal.starknet);
        if (pusher) checkBalance(`pusher-${p.chainId}`, pusher.address, await p.c.pub.getBalance({ address: pusher.address }).catch(() => null), minBal.evm);
      }),
    ]);
  }
  await refreshLimits();
  let limitsAt = Date.now();

  async function halt(p, reason) {
    if (st.halted[p.hook]) return;
    st.halted[p.hook] = reason;
    save();
    alert("halt", p.hook, `${reason}: halted`);
    ledger({ kind: "halt", hook: p.hook, reason });
    if ((guardian || cfg.starknetGuardian) && live) {
      const h = await p.drv.pause()?.catch((e) => log(`pause failed: ${e.shortMessage ?? e.message}`));
      if (h) ledger({ kind: "paused", hook: p.hook, hash: h });
    }
  }

  // ── fills on the remote chain, in id order, no gaps ──
  const lastTotal = {};
  const countAt = {};
  async function pollFills(p) {
    // fast path (one round trip): the logs since the cursor up to the latest block. A run of new fills that starts
    // right after the last mirrored one is replayed at once; the exact path below (the count at one block, the cursor
    // moved) runs every 2 s, and whenever the fast path finds nothing usable.
    if (Date.now() - (countAt[p.hook] ?? 0) < (cfg.countEveryMs ?? 2000) && st.fillCursor[p.hook] != null) {
      const done = st.mirrored[p.hook];
      const logs = await p.drv.fillLogs(BigInt(st.fillCursor[p.hook]), "latest").catch(() => []);
      const byId = new Map(logs.filter((l) => l.id > done).map((l) => [l.id, l]));
      const run = [];
      for (let id = done + 1; byId.has(id); id++) run.push(byId.get(id));
      if (run.length) { lastTotal[p.hook] = Math.max(lastTotal[p.hook] ?? 0, run[run.length - 1].id); return run; }
      if (!byId.size) return [];
    }
    countAt[p.hook] = Date.now();
    return pollFillsExact(p);
  }
  async function pollFillsExact(p) {
    // the count AT the head the logs are read to (one block for both: a count from a node behind the head's would say
    // "nothing new" and move the cursor past a fill: found on Robinhood testnet's load-balanced RPC)
    const head = await p.drv.head();
    const total = await p.drv.fills(head);
    lastTotal[p.hook] = total;
    const done = st.mirrored[p.hook];
    if (total <= done) {
      // nothing unreplayed: the scan can start past this head (keeps every later scan to the new blocks)
      if (!st.pending[p.hook]) st.fillCursor[p.hook] = (head + 1n).toString();
      return [];
    }
    let from = BigInt(st.fillCursor[p.hook] ?? p.fromBlock ?? head - 5_000n);
    const byId = new Map();
    while (from <= head && byId.size < total - done) {
      const to = from + p.drv.chunk > head ? head : from + p.drv.chunk;
      for (const l of await p.drv.fillLogs(from, to)) if (l.id > done) byId.set(l.id, l);
      from = to + 1n;
    }
    const run = [];
    for (let id = done + 1; byId.has(id); id++) run.push(byId.get(id));
    // a fill the count has and no log shows: an RPC whose log index lags its state (seen on Robinhood testnet: 12 s+)
    // looks the same as a fill that will never show. Alerted at 10 s; halted (and the market paused) only if it lasts
    // `gapHaltMs` (2 min): pausing a market for an RPC's lag would be the bigger harm
    if (run.length < total - done && from > head) {
      st.gapSince = st.gapSince ?? {};
      const since = (st.gapSince[p.hook] ??= Date.now());
      const what = `fill ids ${done + run.length + 1}..${total} not found in the logs (scanned from ${st.fillCursor[p.hook] ?? p.fromBlock} to ${head}; found ${[...byId.keys()].join(",") || "none"})`;
      if (Date.now() - since >= (cfg.gapHaltMs ?? 120_000)) await halt(p, `${what} for ${Math.round((Date.now() - since) / 1000)} s`);
      else if (Date.now() - since >= (cfg.gapAlertMs ?? 10_000)) alert("fill-gap", p.hook, `${what} for ${Math.round((Date.now() - since) / 1000)} s (an RPC's log index behind?)`);
    } else if (st.gapSince?.[p.hook]) { delete st.gapSince[p.hook]; clear("fill-gap", p.hook); }
    // the cursor moves only with what is REPLAYED on Arc (resolve()): a replay that reverts must find its fills again
    return run;
  }

  // ── the replay on Arc: each fill's own home swap, in order, one transaction ──
  let urV2 = cfg.home.urV2 ?? null;
  async function ensureApprovals() {
    const w = home.c.wal(keeper);
    for (const t of [key.currency0, key.currency1]) {
      const a = await home.c.pub.readContract({ address: t, abi: erc20Abi, functionName: "allowance", args: [keeper.address, PERMIT2] });
      if (a < maxUint256 / 2n) await home.c.pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: t, abi: erc20Abi, functionName: "approve", args: [PERMIT2, maxUint256], account: keeper, chain: home.c.chain }) });
      const [amt, exp] = await home.c.pub.readContract({ address: PERMIT2, abi: PERMIT2_ABI, functionName: "allowance", args: [keeper.address, t, cfg.home.ur] });
      if (amt < 2n ** 159n || exp < Date.now() / 1000 + 86400 * 30) await home.c.pub.waitForTransactionReceipt({ hash: await w.writeContract({ address: PERMIT2, abi: PERMIT2_ABI, functionName: "approve", args: [t, cfg.home.ur, 2n ** 160n - 1n, 2 ** 48 - 1], account: keeper, chain: home.c.chain }) });
    }
  }
  async function urVersion(swaps) {
    if (urV2 != null) return urV2;
    for (const v2 of [false, true]) {
      const { commands, inputs } = encodeReplay(key, swaps, v2);
      const ok = await home.c.pub.simulateContract({ address: cfg.home.ur, abi: UR, functionName: "execute", args: [commands, inputs, BigInt(Math.floor(Date.now() / 1000) + 120)], account: keeper }).then(() => true).catch(() => false);
      if (ok) return (urV2 = v2);
    }
    throw new Error("Arc's Universal Router took neither ExactSingle layout");
  }
  const signing = new Set(); // markets whose replay this process is signing right now (a record without a nonce yet)
  const recordReplayHash = (hook) => (h) => { const pd = st.pending[hook]; if (pd && !pd.hashes.includes(h)) { pd.hashes.push(h); save(); } };
  /** a pending replay's outcome from its receipts: "success" | "reverted" | null (not mined, or mined at a later block than `atBlock`) */
  async function replayOutcome(pd, atBlock) {
    for (const h of pd.hashes) {
      const rc = await home.c.pub.getTransactionReceipt({ hash: h }).catch(() => null);
      if (rc && (atBlock == null || rc.blockNumber <= atBlock)) return { status: rc.status, block: rc.blockNumber, hash: h };
    }
    return null;
  }
  function settle(p, pd, r) {
    delete st.pending[p.hook];
    if (r.status === "success") {
      st.mirrored[p.hook] = pd.upTo;
      if (pd.upToBlock) st.fillCursor[p.hook] = pd.upToBlock;
      st.replayFailures[p.hook] = 0;
      st.minHomeBlock = (r.block > BigInt(st.minHomeBlock ?? 0) ? r.block : BigInt(st.minHomeBlock ?? 0)).toString();
      ledger({ kind: "replay", hook: p.hook, upTo: pd.upTo, hash: r.hash, block: r.block, lagMs: Date.now() - pd.firstFillAt, sendMs: Date.now() - pd.sentAt });
      log(`REPLAY ${p.chainId} ..#${pd.upTo} on Arc ${r.hash} (block ${r.block}, ${Date.now() - pd.firstFillAt} ms after the fill was seen)`);
      emit({ kind: "replay-landed", hook: p.hook, upTo: pd.upTo, hash: r.hash, block: r.block });
      for (const k of ["replay-reverted", "replay-lost", "replay-slow", "replay-resumed", "restart"]) clear(k, p.hook);
    } else if (r.status === "reverted") {
      st.replayFailures[p.hook] = (st.replayFailures[p.hook] ?? 0) + 1;
      alert("replay-reverted", p.hook, `replay ${r.hash} reverted (${st.replayFailures[p.hook]}): Arc moved past the tolerance; ${st.replayFailures[p.hook] >= (cfg.replayRetries ?? 1) ? "the next one goes at the market" : "retrying"}`);
    } else {
      alert("replay-lost", p.hook, `replay nonce ${pd.nonce} was used by another transaction of the keeper key: the fills go again`);
    }
    save();
  }
  /** a pending replay: settled from its receipts; re-sent from its record after a restart; replaced if it sits */
  async function resolve(p) {
    const pd = st.pending[p.hook];
    if (!pd) return;
    // (no hash in the record: it was never broadcast, its hash is handed out first)
    if (pd.nonce == null) { if (!signing.has(p.hook)) { delete st.pending[p.hook]; save(); } return; }
    const r = await replayOutcome(pd);
    if (r) return settle(p, pd, r);
    const minedNonce = await home.c.pub.getTransactionCount({ address: keeper.address, blockTag: "latest" });
    if (minedNonce > pd.nonce) {
      // its nonce is used: by one of its hashes (a receipt the node hasn't served yet) or by something else
      const again = await replayOutcome(pd);
      if (again) return settle(p, pd, again);
      // (a receipt lagging the nonce on a load-balanced RPC looks the same as a nonce taken by something else: never
      // sent again on a timeout; mined hashes are looked up directly, and an unexplained one halts the market)
      for (const h of pd.hashes) {
        const tx = await home.c.pub.getTransaction({ hash: h }).catch(() => null);
        if (tx?.blockNumber != null) return; // mined: its receipt will come
      }
      if (Date.now() - (pd.nonceUsedAt ??= Date.now()) > (cfg.lostAfterMs ?? 120_000)) return halt(p, `replay ..#${pd.upTo} (nonce ${pd.nonce}): the nonce is used, none of its ${pd.hashes.length} hash(es) is found: check the keeper's Arc transactions, then set mirrored / pending by hand`);
      return;
    }
    // this process doesn't hold it (a restart): broadcast it again from the record (same nonce: never a double)
    if (live && !arcTx.hashesOf(pd.nonce)) {
      alert("replay-resumed", p.hook, `replay ..#${pd.upTo} (nonce ${pd.nonce}) not on Arc and not held by this process (a restart): re-broadcast from the saved record`);
      await arcTx.adopt(pd.nonce, { to: pd.to, data: pd.data, gas: BigInt(pd.gas) }, recordReplayHash(p.hook), pd.hashes);
    }
    if (Date.now() - pd.sentAt > (cfg.replayAlertMs ?? 15_000)) alert("replay-slow", p.hook, `replay ..#${pd.upTo} unmined after ${Math.round((Date.now() - pd.sentAt) / 1000)} s`);
  }
  async function mirror(p, fills) {
    // (the Arc loop may have settled a replay since these fills were read: never send one again)
    fills = fills.filter((f) => f.id > st.mirrored[p.hook]);
    if (st.pending[p.hook] || !fills.length || fills[0].id !== st.mirrored[p.hook] + 1) return;
    // each swap's limit: what the fill expected on Arc, within the tolerance (a front-runner can take at most that);
    // after a reverted replay, at the market (keeping Arc and the remote chain one price matters more than the P&L)
    const market = (st.replayFailures[p.hook] ?? 0) >= (cfg.replayRetries ?? 1);
    const swaps = fills.map((f) => {
      const exactIn = f.homeAmountSpecified < 0n;
      const amount = exactIn ? -f.homeAmountSpecified : f.homeAmountSpecified;
      const limit = market ? (exactIn ? 0n : 2n ** 128n - 1n) : exactIn ? (f.homeAmountOther * (10_000n - tol)) / 10_000n : (f.homeAmountOther * (10_000n + tol)) / 10_000n;
      return { zeroForOne: f.homeZeroForOne, exactIn, amount, limit };
    });
    const upTo = fills[fills.length - 1].id;
    if (!live) { log(`DRY would replay ${fills.length} fill(s) ..#${upTo} on Arc`); return; }
    // the record (with every hash, BEFORE its broadcast) is what a restart resolves the replay by: never sent twice.
    // Taken before any await: one replay out per market.
    const pd = { upTo, upToBlock: fills[fills.length - 1].block.toString(), hashes: [], nonce: null, to: cfg.home.ur, data: null, gas: null, sentAt: Date.now(), firstFillAt: fills[0].seenAt ?? Date.now() };
    st.pending[p.hook] = pd;
    signing.add(p.hook);
    let r;
    try {
      const v2 = await urVersion(swaps.map((s) => ({ ...s, limit: s.exactIn ? 0n : 2n ** 128n - 1n })));
      const { commands, inputs } = encodeReplay(key, swaps, v2);
      pd.data = encodeFunctionData({ abi: UR, functionName: "execute", args: [commands, inputs, BigInt(Math.floor(Date.now() / 1000) + 600)] });
      const gas = BigInt(200_000 + 180_000 * swaps.length);
      pd.gas = gas.toString();
      r = await arcTx.send({ to: cfg.home.ur, data: pd.data, gas }, (h, n) => { pd.nonce = n; recordReplayHash(p.hook)(h); });
    } catch (e) {
      if (pd.nonce == null && st.pending[p.hook] === pd) delete st.pending[p.hook]; // (never signed: nothing went out)
      throw e;
    } finally {
      signing.delete(p.hook);
    }
    pd.nonce = r.nonce;
    save();
    emit({ kind: "replay-sent", hook: p.hook, from: fills[0].id, upTo, hash: r.hash });
  }

  // ── pushes (recorded as sent: the watchdog accepts only these) ──
  function send(p, fn, args, pendingFills) {
    return p.drv.send(fn, args, (hash) => {
      // (sent, not yet seen by the watchdog: it moves each to `seenPushes` when its log shows; only a replaced tx that
      // never lands stays, and the list is long enough for hours of a blind watchdog)
      (st.pushed[p.hook] ??= []).push(hash.toLowerCase());
      if (st.pushed[p.hook].length > 20_000) st.pushed[p.hook].splice(0, 5_000);
      save();
    }, pendingFills);
  }
  /** the last price push's outcome: a reverted one is pushed again at once (and alerted) */
  async function checkPush(p) {
    const lp = st.lastPush[p.hook];
    if (!lp?.hashes || lp.ok) return;
    const r = await p.drv.receipt(lp.hashes).catch(() => null);
    if (r?.status === "success") { lp.ok = true; lp.confirmMs = Date.now() - lp.at; st.confirmedPushAt[p.hook] = lp.at; clear("push-reverted", p.hook); clear("push-lost", p.hook); save(); emit({ kind: "push-confirmed", hook: p.hook, arcBlock: lp.arcBlock, mirrored: lp.mirrored, hash: r.hash }); return; }
    if (r?.status === "reverted") {
      alert("push-reverted", p.hook, `pushPrice ${r.hash} reverted on ${p.chainId}: pushing again`);
      delete st.lastPush[p.hook];
      st.layoutAt && delete st.layoutAt[p.hook]; // (a reverted layout/fees before it: re-send all three)
      save();
      return;
    }
    if (Date.now() - lp.at > (cfg.pushLostMs ?? 60_000)) { alert("push-lost", p.hook, `pushPrice ${lp.hash} unmined after 60 s: pushing again`); delete st.lastPush[p.hook]; save(); }
  }
  async function push(p, arcState, fees, mirroredAtB) {
    if (!live || st.halted[p.hook]) return;
    const b = arcState.block;
    const lp = st.lastPush[p.hook]?.sqrtPriceX96 != null ? st.lastPush[p.hook] : null;
    st.layoutAt ??= {};
    const la = st.layoutAt[p.hook];
    const w0 = wordOf(arcState.tick, ts);
    const layoutStale = !la || Math.abs(w0 - la.center) >= Math.max(1, span - 1) || !!st.layoutDirty[p.hook];
    const rate = await readRate(p);
    const m = mirroredAtB;
    const moved = !lp || BigInt(lp.sqrtPriceX96) !== arcState.sqrtPriceX96 || BigInt(lp.liquidity) !== arcState.liquidity || lp.mirrored !== m
      || lp.fees !== fees.join(",") || Number(rate > BigInt(lp.rate) ? rate - BigInt(lp.rate) : BigInt(lp.rate) - rate) / Number(lp.rate) > (cfg.rateMoveBps ?? 2) / 1e4;
    if (!moved && !layoutStale && Date.now() - lp.at < (p.heartbeatS != null ? p.heartbeatS * 1000 : heartbeat)) return;
    // (an older Arc block than the last push's: a lagging RPC node; never push the price backwards)
    if (lp && BigInt(lp.arcBlock) > b) return;
    const t0 = Date.now();
    if (layoutStale) {
      const L = await readLayout(arcState.tick, b);
      await send(p, "pushLayout", [ts, tokenIs0, L.lo, L.hi, L.words, L.bits, L.ticks, L.nets]);
      st.layoutDirty[p.hook] = false;
      st.layoutAt[p.hook] = { center: w0, hash: L.hash };
    }
    if (!lp || lp.fees !== fees.join(",")) await send(p, "pushFees", fees);
    const r = await send(p, "pushPrice", [arcState.sqrtPriceX96, arcState.tick, arcState.liquidity, BigInt(m), rate], Math.max(0, (lastTotal[p.hook] ?? m) - m));
    st.lastPush[p.hook] = { sqrtPriceX96: arcState.sqrtPriceX96.toString(), liquidity: arcState.liquidity.toString(), mirrored: m, fees: fees.join(","), rate: rate.toString(), at: Date.now(), arcBlock: b.toString(), arcBlockSeenAt: arcState.seenAt, hash: r.hash, hashes: r.hashes };
    save();
    ledger({ kind: "push", hook: p.hook, arcBlock: b, mirrored: m, hash: r.hash, layout: layoutStale, ms: Date.now() - t0 });
    emit({ kind: "push-sent", hook: p.hook, arcBlock: b, arcSeenAt: arcState.seenAt, mirrored: m, hash: r.hash });
  }

  async function watchdog(p) {
    const head = await p.drv.head();
    let from = BigInt(st.pushCursor[p.hook] ?? head);
    while (from <= head) {
      const to = from + p.drv.chunk > head ? head : from + p.drv.chunk;
      for (const l of await p.drv.pushLogs(from, to)) {
        const h = p.drv.normHash(l.tx);
        const sent = st.pushed[p.hook] ?? [];
        const i = sent.indexOf(h);
        const seen = (st.seenPushes[p.hook] ??= []);
        if (i >= 0) { sent.splice(i, 1); seen.push(h); if (seen.length > 500) seen.splice(0, 100); continue; }
        if (seen.includes(h)) continue; // (a range read again after a restart)
        return halt(p, `a ${l.name} this keeper did not send (${l.tx}): the pusher key may be out`);
      }
      st.pushCursor[p.hook] = (to + 1n).toString();
      from = to + 1n;
    }
  }

  // Arc liquidity changes (anyone's ModifyLiquidity on the pool) make the layout stale
  let lpCursor = null;
  async function watchLayout(head) {
    const from = lpCursor ?? head;
    if (from > head) return;
    const logs = await home.c.pub.getLogs({ address: getAddress(cfg.home.poolManager), event: PM_EVENTS[0], args: { id: poolId }, fromBlock: from, toBlock: head });
    // (dirty for EVERY market: each clears its own flag with its own layout push)
    if (logs.length) { for (const p of pools) st.layoutDirty[p.hook] = true; log(`Arc liquidity changed (${logs.length} ModifyLiquidity): layout re-push`); }
    lpCursor = head + 1n;
  }

  // ── wake-ups: Arc's new heads over a websocket (cfg.home.ws) end the loop's wait at once; without one, the loop
  //    polls every HOOK_KEEPER_TICK_MS ──
  let wakeUp = null;
  let wsHead = null;
  let woken = false; // (a head that came during a round: the next round starts at once)
  const wake = () => { const w = wakeUp; wakeUp = null; if (w) w(); else woken = true; };
  const wait = (ms) => new Promise((r) => {
    if (woken) { woken = false; return r(); }
    const t = setTimeout(() => { wakeUp = null; r(); }, ms);
    wakeUp = () => { clearTimeout(t); woken = false; r(); };
  });
  let unwatch = null;
  if (cfg.home.ws) {
    const wc = createPublicClient({ chain: home.c.chain, transport: webSocket(cfg.home.ws, { keepAlive: { interval: 10_000 }, reconnect: { attempts: 1e9, delay: 1000 } }) });
    unwatch = wc.watchBlockNumber({ emitOnBegin: true, onBlockNumber: (n) => { wsHead = { n, at: Date.now() }; wake(); }, onError: (e) => log(`arc ws: ${e.shortMessage ?? e.message}`) });
  }

  // consecutive failures per step and market: an alert once one keeps failing (10 in a row, or for 5 s: a
  // dead RPC can take seconds per try)
  const errs = {};
  const failed = (k, hook, e) => {
    const id = `${k}:${hook ?? ""}`;
    const x = (errs[id] ??= { n: 0, since: Date.now(), alerted: false });
    x.n++;
    log(`${k}${hook ? ` ${hook}` : ""}: ${e.shortMessage ?? e.message}${e.details ? ` (${e.details})` : ""}`);
    if (!x.alerted && (x.n >= (cfg.errorAlertAfter ?? 10) || Date.now() - x.since >= (cfg.errorAlertMs ?? 5000))) { x.alerted = true; alert(k, hook, `failing ${x.n} times in a row for ${Math.round((Date.now() - x.since) / 1000)} s: ${e.shortMessage ?? e.message}`); }
  };
  const ok = (k, hook) => { const id = `${k}:${hook ?? ""}`; if (errs[id]) { delete errs[id]; clear(k, hook); } };

  /** the oldest fill not yet on Arc past the market's maxAge stops the pushes for it: the hook refuses fills once its
   *  last push is maxAge old (StalePrice), and takes them again with the first push after the replay lands */
  function lagCheck(p) {
    const lag = (lastTotal[p.hook] ?? 0) > st.mirrored[p.hook];
    if (!lag) { delete st.unreplayedSince[p.hook]; if (st.softPaused[p.hook]) { delete st.softPaused[p.hook]; clear("lag", p.hook); log(`${p.chainId}: replays caught up: pushes resume`); } return; }
    st.unreplayedSince[p.hook] ??= Date.now();
    const age = Date.now() - st.unreplayedSince[p.hook];
    if (age > (maxAgeMs[p.hook] ?? 60_000) && !st.softPaused[p.hook]) {
      st.softPaused[p.hook] = Date.now();
      alert("lag", p.hook, `fills ${st.mirrored[p.hook] + 1}..${lastTotal[p.hook]} not on Arc after ${Math.round(age / 1000)} s (> maxAge): pushes stop, the market refuses fills within maxAge until the replay lands`);
      save();
    }
  }

  let approved = false;
  let lastArcBlock = null;
  const watchAt = {};
  const seenIds = {};
  // ── the two loops: REMOTE (each chain at once: the watchdog, new fills, their replay sent) and ARC (pending
  //    replays settled, Arc read at one block, pushes). Run together (`run`), a slow remote RPC never holds up a push;
  //    `tick` runs one of each in turn (the harnesses). ──
  let remoteBusy = false, arcBusy = false;
  async function remoteTick() {
    if (remoteBusy) return;
    remoteBusy = true;
    try {
      if (live && !approved) { await ensureApprovals(); approved = true; }
      if (Date.now() - limitsAt > 30_000) { limitsAt = Date.now(); refreshLimits().catch(() => {}); }
      await Promise.all(pools.map(async (p) => {
        try {
          // (the watchdog once a second: its reads are the remote RPC's biggest share)
          if (Date.now() - (watchAt[p.hook] ?? 0) >= (cfg.watchdogMs ?? 1000)) { await watchdog(p); watchAt[p.hook] = Date.now(); }
          if (st.halted[p.hook]) return;
          const fills = await pollFills(p);
          const seen = (seenIds[p.hook] ??= new Map());
          for (const f of fills) { if (!seen.has(f.id)) { seen.set(f.id, Date.now()); emit({ kind: "fill-seen", hook: p.hook, id: f.id, tx: f.tx }); } f.seenAt = seen.get(f.id); }
          if (seen.size > 5000) seen.clear();
          await mirror(p, fills);
          lagCheck(p);
          ok("pool", p.hook);
        } catch (e) { failed("pool", p.hook, e); }
      }));
    } finally {
      remoteBusy = false;
    }
  }
  async function arcTick() {
    if (arcBusy) return;
    arcBusy = true;
    try {
      // senders (stuck txs re-signed), pending replays (receipts), then Arc at one block: the pool, its fees and the
      // keeper's nonce at that block, which says exactly whether a replay out is in this state (pushes go on while
      // one is out: the hook replays the fills after `mirrored` on top of the pushed state)
      // (all at once: the remote chains' receipt checks must not hold up the Arc read)
      const [head] = await Promise.all([
        wsHead && Date.now() - wsHead.at < 2000 ? wsHead.n : home.c.pub.getBlockNumber({ cacheTime: 0 }),
        arcTx.service().then(() => ok("arc-send"), (e) => failed("arc-send", null, e)),
        ...pools.map((p) => p.drv.service?.()?.catch((e) => failed("send", p.hook, e))),
        ...pools.map((p) => (st.halted[p.hook] ? null : resolve(p).catch((e) => failed("resolve", p.hook, e)))),
        ...pools.map((p) => checkPush(p).catch((e) => failed("push", p.hook, e))),
      ]);
      const b = head > BigInt(st.minHomeBlock ?? 0) ? head : BigInt(st.minHomeBlock ?? 0);
      // Arc is read once per new block (an unchanged block has nothing new to push), and for a heartbeat or a
      // replay out: the Arc RPC's quota is the scarce thing
      const due = pools.some((p) => { const lp = st.lastPush[p.hook]; return !lp || Date.now() - lp.at >= (p.heartbeatS != null ? p.heartbeatS * 1000 : heartbeat) - 300; });
      if (lastArcBlock && BigInt(lastArcBlock.n) === b && !due && !pools.some((p) => st.pending[p.hook] || st.layoutDirty[p.hook])) return;
      const [arcState, fees, nonceAtB] = await Promise.all([
        readArc(b), readFees(b),
        pools.some((p) => st.pending[p.hook]) ? home.c.pub.getTransactionCount({ address: keeper.address, blockNumber: b }) : null,
        watchLayout(b).catch((e) => log(`layout watch: ${e.shortMessage ?? e.message}`)),
      ]);
      arcState.seenAt = Date.now();
      const mAt = {};
      for (const p of pools) {
        const pd = st.pending[p.hook];
        mAt[p.hook] = st.mirrored[p.hook];
        // (no nonce yet: not signed, so not broadcast before this block was read; not in it)
        if (!pd || pd.nonce == null) continue;
        if (nonceAtB == null) { mAt[p.hook] = null; continue; } // (it came out after the read began: next round)
        if (nonceAtB <= pd.nonce) continue;
        const r = await replayOutcome(pd, b);
        if (r) { settle(p, pd, r); if (r.status === "success") mAt[p.hook] = pd.upTo; } else mAt[p.hook] = null; // (in by b, receipt not served yet)
      }
      ok("arc-read");
      lastArcBlock = { n: b.toString(), at: Date.now() };
      await Promise.all(pools.map(async (p) => {
        try {
          if (mAt[p.hook] == null || st.softPaused[p.hook]) return;
          await push(p, arcState, fees, mAt[p.hook]);
          ok("push", p.hook);
        } catch (e) { failed("push", p.hook, e); }
      }));
    } catch (e) { failed("arc-read", null, e); }
    finally {
      arcBusy = false;
    }
  }
  async function tick() {
    await remoteTick();
    await arcTick();
  }
  let running = false;
  let remoteWake = null;
  /** both loops until stop(): the Arc one wakes on each new Arc head (cfg.home.ws) or every arcEveryMs */
  function run({ remoteEveryMs = 200, arcEveryMs = 200 } = {}) {
    running = true;
    // (a Starknet head over its websocket, p.ws, starts a remote round at once)
    const unheads = pools.map((p) => p.ws && p.drv.watchHeads?.(p.ws, () => remoteWake?.(), log)).filter(Boolean);
    const remote = (async () => {
      while (running) {
        await remoteTick().catch((e) => log("remote tick:", e.message));
        await new Promise((r) => { const t = setTimeout(() => { remoteWake = null; r(); }, remoteEveryMs); remoteWake = () => { clearTimeout(t); remoteWake = null; r(); }; });
      }
      for (const u of unheads) u();
    })();
    const arcL = (async () => { while (running) { await arcTick().catch((e) => log("arc tick:", e.message)); await wait(arcEveryMs); } })();
    return Promise.all([remote, arcL]);
  }
  function status() {
    const now = Date.now();
    const markets = Object.fromEntries(pools.map((p) => {
      const lp = st.lastPush[p.hook];
      const pd = st.pending[p.hook];
      const pushAgeS = lp ? (now - lp.at) / 1000 : null;
      const maxAgeS = (maxAgeMs[p.hook] ?? 60_000) / 1000;
      // (stale counts from the last push known MINED: pushes sent and reverting leave the market refusing fills)
      const ca = st.confirmedPushAt[p.hook];
      const confirmedAgeS = ca ? (now - ca) / 1000 : null;
      const state = st.halted[p.hook] ? "halted" : st.softPaused[p.hook] ? "paused-lag" : confirmedAgeS == null || confirmedAgeS > maxAgeS ? "stale" : "ok";
      return [p.hook, {
        // (halted: false or the reason; the setup job unpauses only on halted === false)
        pool: p.hook, chain: p.chainId, state, halted: st.halted[p.hook] ?? false,
        fills: lastTotal[p.hook] ?? null, mirrored: st.mirrored[p.hook], unreplayed: Math.max(0, (lastTotal[p.hook] ?? 0) - st.mirrored[p.hook]),
        replayLagS: st.unreplayedSince[p.hook] ? (now - st.unreplayedSince[p.hook]) / 1000 : 0,
        replayOut: pd ? { upTo: pd.upTo, ageS: (now - pd.sentAt) / 1000, hashes: pd.hashes } : null,
        lastConfirmedPushAgeS: confirmedAgeS, lastPush: lp ? { ageS: pushAgeS, arcBlock: lp.arcBlock, mirrored: lp.mirrored, confirmed: !!lp.ok, confirmMs: lp.confirmMs ?? null, hash: lp.hash } : null,
        maxAgeS, inventory: inventory[p.hook]?.v ?? null,
      }];
    }));
    const ok = Object.values(markets).every((m) => m.state === "ok") && !open.size;
    return { ok, live, keeper: keeper.address, pusher: pusher?.address ?? cfg.starknetPusher?.address ?? null, guardian: guardian?.address ?? cfg.starknetGuardian?.address ?? null, arc: { block: lastArcBlock?.n ?? null, ageS: lastArcBlock ? (now - lastArcBlock.at) / 1000 : null, ws: !!cfg.home.ws }, balances, markets, openAlerts: [...open.values()], alerts: alerts.slice(-20), mirrored: st.mirrored, pending: st.pending, halted: st.halted, lastPush: st.lastPush };
  }
  const stop = () => { running = false; wake(); unwatch?.(); for (const x of SENDERS.values()) x.unlisten(senderOpts); };
  return { tick, remoteTick, arcTick, run, wait, stop, status, alerts, key, poolId, tokenIs0, readArc, readLayout, readFees, readRate, pools, home, st, save, arcTx };
}

/**
 * The markets a server-side registry (web GET /api/multichain/markets) lists for THIS keeper: Starknet ones on `net`
 * whose `keeper` is our Arc replayer and whose status asks for pushes ("awaiting-push": deployed + paused, the setup job
 * unpauses it after our first fresh push; "live"). Grouped by home token: one keeper instance per token (its home pool),
 * each with its markets; the heartbeat sits just under each market's max_age.
 */
export function marketsToInstances(reg, { keeper, net, homes, pragma }) {
  const want = net === "mainnet" ? 358974494 : 23448591;
  const by = new Map();
  for (const m of reg?.markets ?? []) {
    if (m.kind !== "starknet" || Number(m.chainId) !== want) continue;
    if (String(m.keeper ?? "").toLowerCase() !== keeper.toLowerCase()) continue;
    if (m.status !== "awaiting-push" && m.status !== "live") continue;
    const h = homes[m.home];
    if (!h) continue;
    const id = `${m.home}:${String(m.homeToken).toLowerCase()}`;
    const g = by.get(id) ?? { id, home: { chainId: Number(m.home), rpc: h.rpc, token: m.homeToken, ...(m.homeKey ? { key: m.homeKey } : h.keys?.[String(m.homeToken).toLowerCase()] ? { key: h.keys[String(m.homeToken).toLowerCase()] } : { venue: h.venue }), stateView: h.stateView, ur: h.ur, poolManager: h.poolManager }, pools: [], heartbeatS: 600 };
    const maxAge = Number(m.limits?.maxAgeS ?? 60);
    g.heartbeatS = Math.min(g.heartbeatS, Math.max(10, maxAge - 60));
    g.pools.push({ kind: "starknet", chainId: net === "mainnet" ? "starknet" : "starknet-sepolia", rpc: h.starknetRpc, ...(h.starknetWs ? { ws: h.starknetWs } : {}), hook: String(m.pool).toLowerCase(), fromBlock: Number(m.fromBlock), syncA: false, ...(net === "mainnet" ? { pragma } : { rateFixed: h.rateFixed }) });
    by.set(id, g);
  }
  return [...by.values()];
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const cfg = JSON.parse(readFileSync(process.env.HOOK_KEEPER_CONFIG, "utf8"));
  if (cfg.registry) await runRegistry(cfg);
  // a Starknet account: STARKNET_PUSHER_ADDRESS + STARKNET_PUSHER_KEY (or _KEY_FILE); same for STARKNET_GUARDIAN
  const snKey = (n) => (process.env[`${n}_ADDRESS`] ? { address: process.env[`${n}_ADDRESS`], key: (process.env[`${n}_KEY`] || readFileSync(process.env[`${n}_KEY_FILE`], "utf8")).trim() } : undefined);
  const key = (v, f) => (process.env[v] || (process.env[f] ? readFileSync(process.env[f], "utf8") : "")).match(/0x[0-9a-fA-F]{64}/)?.[0];
  const k = await createHookKeeper({ ...cfg, live: process.env.HOOK_KEEPER_LIVE === "1", pusherKey: key("PUSHER_KEY", "PUSHER_KEY_FILE"), keeperKey: key("KEEPER_KEY", "KEEPER_KEY_FILE"), guardianKey: key("GUARDIAN_KEY", "GUARDIAN_KEY_FILE"), starknetPusher: snKey("STARKNET_PUSHER"), starknetGuardian: snKey("STARKNET_GUARDIAN"), stateDir: process.env.HOOK_KEEPER_STATE_DIR || ".hook-keeper" });
  createServer((rq, rs) => { rs.writeHead(rq.url === "/health" ? 200 : 404, { "content-type": "application/json" }); rs.end(JSON.stringify(rq.url === "/health" ? k.status() : { error: "not found" })); }).listen(Number(process.env.PORT || 8091));
  console.log(`hook keeper: pusher ${k.status().pusher}, keeper ${k.status().keeper}, ${k.pools.length} pool(s), ${process.env.HOOK_KEEPER_LIVE === "1" ? "LIVE" : "dry run"}`);
  // the remote loop and the Arc loop (a new Arc head over cfg.home.ws starts an Arc round at once)
  const every = Number(process.env.HOOK_KEEPER_TICK_MS || 200);
  await k.run({ remoteEveryMs: every, arcEveryMs: every });
}

/** cfg.registry = { url, net: "mainnet" | "sepolia", everyS }: keeps one keeper instance per listed home token, each
 *  running its own loops (they share the Arc replayer key's sender: one nonce line, never two transactions on one
 *  nonce), adds new markets as the registry lists them and drops the ones it stops asking pushes for. */
async function runRegistry(cfg) {
  const snKey = (n) => (process.env[`${n}_ADDRESS`] ? { address: process.env[`${n}_ADDRESS`], key: (process.env[`${n}_KEY`] || readFileSync(process.env[`${n}_KEY_FILE`], "utf8")).trim() } : undefined);
  const key = (v, f) => (process.env[v] || (process.env[f] ? readFileSync(process.env[f], "utf8") : "")).match(/0x[0-9a-fA-F]{64}/)?.[0];
  const keeperKey = key("KEEPER_KEY", "KEEPER_KEY_FILE");
  const keeperAddr = privateKeyToAccount(keeperKey).address;
  const live = process.env.HOOK_KEEPER_LIVE === "1";
  const base = process.env.HOOK_KEEPER_STATE_DIR || ".hook-keeper";
  const inst = new Map(); // id -> { k, sig }
  let lastRead = 0;
  const status = () => Object.fromEntries([...inst].map(([id, x]) => [id, x.k.status()]));
  createServer((rq, rs) => { rs.writeHead(rq.url === "/health" ? 200 : 404, { "content-type": "application/json" }); rs.end(JSON.stringify(rq.url === "/health" ? { ok: [...inst.values()].every((x) => x.k.status().ok), registry: cfg.registry.url, keeper: keeperAddr, markets: Object.assign({}, ...[...inst.values()].map((x) => x.k.status().markets)), instances: status() } : { error: "not found" })); }).listen(Number(process.env.PORT || 8091));
  console.log(`hook keeper (registry ${cfg.registry.url}, ${cfg.registry.net}): keeper ${keeperAddr}, ${live ? "LIVE" : "dry run"}`);
  for (;;) {
    if (Date.now() - lastRead > (cfg.registry.everyS ?? 60) * 1000) {
      lastRead = Date.now();
      try {
        const reg = await (await fetch(cfg.registry.url, { cache: "no-store", signal: AbortSignal.timeout(10_000) })).json();
        const want = marketsToInstances(reg, { keeper: keeperAddr, net: cfg.registry.net, homes: cfg.homes, pragma: cfg.pragma });
        for (const w of want) {
          // (fromBlock left out: the registry may restate it; the instance's own cursor is what it reads from)
          const sig = JSON.stringify({ ...w, pools: w.pools.map(({ fromBlock, ...q }) => q) });
          if (inst.get(w.id)?.sig === sig) continue;
          // new or changed (a market added / removed for this token): the old instance stopped first (its loops ended:
          // one writer of the state dir), then a fresh one on the same state dir
          const old = inst.get(w.id);
          if (old) { old.k.stop(); await old.running; inst.delete(w.id); }
          const k = await createHookKeeper({ home: w.home, pools: w.pools, heartbeatS: w.heartbeatS, mirrorToleranceBps: cfg.mirrorToleranceBps ?? 50, live, keeperKey, starknetPusher: snKey("STARKNET_PUSHER"), starknetGuardian: snKey("STARKNET_GUARDIAN"), stateDir: path.join(base, w.id.replace(/[^0-9a-zA-Zx]/g, "_")) });
          const every = Number(process.env.HOOK_KEEPER_TICK_MS || 250);
          inst.set(w.id, { k, sig, running: k.run({ remoteEveryMs: every, arcEveryMs: every }).catch((e) => console.log(`${w.id} stopped:`, e.message)) });
          console.log(`market(s) for ${w.id}: ${w.pools.map((p) => p.hook).join(", ")} (heartbeat ${w.heartbeatS} s)`);
        }
        for (const id of [...inst.keys()]) if (!want.some((w) => w.id === id)) { inst.get(id).k.stop(); inst.delete(id); console.log(`${id}: no longer listed for pushes`); }
      } catch (e) { console.log("registry read failed:", e.message); }
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}
