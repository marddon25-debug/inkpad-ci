// THE ORACLE KEEPER for multi-chain UniPad tokens on UniOraclePool (src/crosschain/UniOraclePool.sol).
// One market, the home pool; every other chain fills instantly at the home price against its UniOraclePool.
//
//   quote server   POST /quote {chainId, token, taker}  ->  an EIP-712 quote: the home pool's reserves (in that chain's
//                  gas coin), `mirrored` = the last fill there the home reserves already include, fee = home fee +
//                  spread, a 2 s life, a nonce; signed by the SIGNER key (one hot key, rotated by the pool owner).
//   mirror loop    every remote Fill is replayed onto the home pool (fills since the last mirror netted into one home
//                  trade per pool), so the home price moves as if the trade had happened there; then the snapshot the
//                  quotes are built from advances (reserves read at the mirror's own block + the new `mirrored`).
//   settle         each pool's net obligations are settled by the KEEPER key (tokens from its float there, gas coin
//                  back to it), restoring the LPs' inventory.
//   rebalance      the keeper's token float per chain is refilled through the token's route (UniWarpHub); its quote
//                  float is an alert (owner top-up / CCTP).
// Dry run (no sends, no quotes signed) unless ORACLE_LIVE=1. Kill: ORACLE_KILL=1 or <state>/KILL.
//
//   node --experimental-strip-types script/oracle-keeper.mjs
// env: ORACLE_CONFIG (JSON: { home: {chainId, token, rpc[], v2?}, pools: [{chainId, pool, token, rpc[], v2?}],
//      spreadBps, ttlS, homeFeeBps? }), SIGNER_KEY, KEEPER_KEY (files: *_FILE), ORACLE_STATE_DIR, PORT (8090).
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const web = path.resolve(here, "../../web");
const req = createRequire(path.join(web, "package.json"));
const { createPublicClient, createWalletClient, defineChain, fallback, http, parseAbi, parseEventLogs, getAddress, formatUnits, parseUnits, erc20Abi, maxUint256, encodeFunctionData, keccak256 } = req("viem");
const { privateKeyToAccount } = req("viem/accounts");
const IO = await import(path.join(web, "lib/multichain/keeperIo.ts"));
const K = await import(path.join(web, "lib/multichain/keeper.ts"));

const QT = "(address taker,uint256 tokenReserve,uint256 quoteReserve,uint64 mirrored,uint64 issuedAt,uint64 expiry,uint16 feeBps,uint8 side,uint256 maxIn,uint256 nonce)";
export const ORACLE_POOL_ABI = parseAbi([
  `function buy(${QT} q, bytes sig, uint256 minOut, address to) payable returns (uint256)`,
  `function sell(${QT} q, bytes sig, uint256 amountIn, uint256 minOut, address to) returns (uint256)`,
  "function reservesFor(uint256 tokenReserve, uint256 quoteReserve, uint64 mirrored) view returns (uint256, uint256)",
  "function settle(uint64 upTo) payable",
  "function settledUpTo() view returns (uint64)",
  "function cumOwedTokens(uint64) view returns (int256)",
  "function cumTokensOut(uint64) view returns (int256)",
  "function cumQuoteIn(uint64) view returns (int256)",
  "function cumOwedQuote(uint64) view returns (int256)",
  "function pause()",
  "function paused() view returns (bool)",
  "function fills() view returns (uint64)",
  "function owedTokens() view returns (int256)",
  "function owedQuote() view returns (int256)",
  "function limits() view returns (uint128 maxFillTokens, uint128 maxFillQuote, uint128 windowTokensOut, uint128 windowQuoteOut, uint32 window, uint32 maxTtl, uint16 maxImpactBps, uint16 minFeeBps, uint16 lpFeeBps)",
  "event ObligationsLapsed(int256 tokens, int256 quote)",
  "event Fill(uint64 indexed id, address indexed taker, bool isBuy, uint256 amountIn, uint256 amountOut, uint256 fee, uint64 mirrored, address to)",
]);
const FILL_EVENT = ORACLE_POOL_ABI.find((x) => x.type === "event" && x.name === "Fill");
// UniOracleHook (src/crosschain/UniOracleHook.sol): the Uniswap v4 hook variant. Same Fill event; the price is PUSHED
// by the signer key (as `pusher`), no quotes, no settlement (the inventory is the keeper treasury's).
export const ORACLE_HOOK_ABI = parseAbi([
  "function pushPrice(uint128 tokenReserve, uint128 quoteReserve, uint64 mirrored, uint16 feeBps, uint128 tokenDepth, uint128 quoteDepth)",
  "function price() view returns (uint128 tokenReserve, uint128 quoteReserve, uint64 mirrored, uint64 at, uint16 feeBps, uint128 tokenDepth, uint128 quoteDepth)",
  "function reserves() view returns (uint256 T, uint256 Q)",
  "function fills() view returns (uint64)",
  "function inventory() view returns (uint256 tokens, uint256 quoteAmt)",
  "function limits() view returns (uint128 maxFillTokens, uint128 maxFillQuote, uint128 windowTokensOut, uint128 windowQuoteOut, uint32 window, uint32 maxAge, uint16 maxImpactBps, uint16 minFeeBps)",
  "function pause()",
  "event PricePushed(uint128 tokenReserve, uint128 quoteReserve, uint64 mirrored, uint16 feeBps, uint128 tokenDepth, uint128 quoteDepth)",
]);
const PUSHED_EVENT = ORACLE_HOOK_ABI.find((x) => x.type === "event" && x.name === "PricePushed");
export const QUOTE_TYPES = {
  Quote: [
    { name: "taker", type: "address" }, { name: "tokenReserve", type: "uint256" }, { name: "quoteReserve", type: "uint256" },
    { name: "mirrored", type: "uint64" }, { name: "issuedAt", type: "uint64" }, { name: "expiry", type: "uint64" },
    { name: "feeBps", type: "uint16" }, { name: "side", type: "uint8" }, { name: "maxIn", type: "uint256" }, { name: "nonce", type: "uint256" },
  ],
};
const num = (raw, dec) => Number(formatUnits(raw, dec));
const lc = (a) => a.toLowerCase();
/** The only errors /quote returns (anything else is logged, never sent: viem errors carry RPC URLs). */
export class QuoteError extends Error {
  code;
  constructor(code) { super(code); this.code = code; }
}

const DEFAULT_FEED_RPC = { 8453: ["https://mainnet.base.org", "https://base-rpc.publicnode.com"] };
export async function createOracleKeeper(cfg) {
  const log = cfg.log ?? ((...a) => console.log(new Date().toISOString().slice(11, 23), ...a));
  const live = !!cfg.live;
  mkdirSync(cfg.stateDir, { recursive: true });
  const ledgerFile = path.join(cfg.stateDir, "oracle-ledger.jsonl");
  const stateFile = path.join(cfg.stateDir, "oracle-state.json");
  const ledger = (row) => appendFileSync(ledgerFile, `${JSON.stringify({ t: Date.now(), ...row }, (k, v) => (typeof v === "bigint" ? v.toString() : v))}\n`);
  const st = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
  st.mirrored ??= {}; // pool -> last fill id the home pool includes
  st.cursor ??= {}; // pool -> block to scan from (the last seen fill's block)
  st.pending ??= {}; // pool -> { upTo, hash|null, sentAt } a home mirror sent but not resolved
  st.halted ??= {}; // pool -> reason (the watchdog's; cleared by hand only)
  st.minHomeBlock ??= "0"; // the home block of the last confirmed mirror: no read may come from before it
  st.judged ??= {}; // pool -> last fill id the watchdog judged (each fill once)
  st.signed ??= {}; // pool -> recent distinct signed (reserves, mirrored, fee), persisted for the watchdog
  const firstLook = {}; // pool -> its chain time when this process first scanned it
  const save = () => writeFileSync(stateFile, JSON.stringify(st, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  const signer = privateKeyToAccount(cfg.signerKey);
  const keeperAcct = privateKeyToAccount(cfg.keeperKey);
  const guardianAcct = cfg.guardianKey ? privateKeyToAccount(cfg.guardianKey) : null;
  // a fill that pays the taker this much more than the home curve (after the fills before it) is a bad quote
  const maxFillDeviation = cfg.maxFillDeviation ?? 0.02;
  const maxLeakUsd = cfg.maxLeakUsdPerWindow ?? 100; // cumulative taker-favourable deviation per 10 min, then halt
  const killed = () => process.env.ORACLE_KILL === "1" || existsSync(path.join(cfg.stateDir, "KILL"));

  // a mirror whose hash was never recorded (a crash between send and record) can't be told apart from "not sent":
  // that pool stops until a person checks the keeper's home transactions and clears st.pending
  for (const [pool, pd] of Object.entries(st.pending)) if (!pd.hash) st.halted[pool] = `mirror up to #${pd.upTo} sent without a recorded hash: check by hand`;

  const mk = (c, isHome) => {
    const base = IO.KEEPER_CHAINS[c.chainId];
    if (!base) throw new Error(`chain ${c.chainId} not in KEEPER_CHAINS`);
    const chainCfg = { ...base, v2: c.v2 ?? base.v2, ...(c.tipWei != null ? { tipWei: BigInt(c.tipWei) } : {}) };
    const chain = defineChain({ id: c.chainId, name: chainCfg.name, nativeCurrency: { name: chainCfg.native, symbol: chainCfg.native, decimals: 18 }, rpcUrls: { default: { http: c.rpc } } });
    const transport = fallback(c.rpc.map((u) => http(u, { retryCount: 2, retryDelay: 300, timeout: 15_000 })));
    const pub = createPublicClient({ chain, transport, pollingInterval: 250 });
    return { chain: chainCfg, viemChain: chain, account: keeperAcct.address, pub, wal: live ? createWalletClient({ chain, account: keeperAcct, transport }) : undefined, isHome };
  };
  const home = { ...cfg.home, token: getAddress(cfg.home.token), ctx: mk(cfg.home, true) };
  // UniOracleHook v3 (Arc's pool replicated) has its own keeper, script/hook-keeper.mjs: this one drives UniOraclePool
  if (cfg.pools.some((p) => p.kind === "hook")) throw new Error("hook pools are driven by script/hook-keeper.mjs (UniOracleHook v3)");
  const pools = cfg.pools.map((p) => ({ ...p, pool: getAddress(p.pool), token: getAddress(p.token), ctx: mk(p, false) }));
  const ctxs = Object.fromEntries([home, ...pools].map((x) => [x.chainId, x.ctx]));
  // a gas coin priced by a feed on ANOTHER chain (Robinhood's ETH/USD is Base's Chainlink feed): read-only client
  // for that chain, or the push would find no price and silently never happen
  for (const id of Object.keys(ctxs)) {
    const fc = IO.KEEPER_CHAINS[id]?.nativeUsd?.feedChain;
    if (!fc || ctxs[fc]) continue;
    const urls = cfg.feedRpc?.[fc] ?? DEFAULT_FEED_RPC[fc];
    if (!urls) throw new Error(`chain ${id} prices its gas coin on chain ${fc}: set feedRpc.${fc}`);
    ctxs[fc] = { chain: IO.KEEPER_CHAINS[fc], pub: createPublicClient({ transport: fallback([urls].flat().map((u) => http(u, { retryCount: 2, timeout: 10_000 }))) }) };
  }
  const dec = cfg.decimals ?? 18;

  // A pool this state has never seen starts at its on-chain settledUpTo: the keeper only ever settles fills it has
  // mirrored, so those are on home already (a fresh state dir must never mirror old fills a second time). Fills
  // after that point but before this start are unknown: the pool waits for a person (st.halted) rather than guess.
  for (const p of pools.filter((x) => x.kind === "hook")) {
    if (st.mirrored[p.pool] != null) continue;
    // only mirrored fills are ever pushed as `mirrored`: those are on home; anything after is unknown
    const [pr, fills] = await Promise.all([
      p.ctx.pub.readContract({ address: p.pool, abi: ORACLE_HOOK_ABI, functionName: "price" }),
      p.ctx.pub.readContract({ address: p.pool, abi: ORACLE_HOOK_ABI, functionName: "fills" }),
    ]);
    st.mirrored[p.pool] = Number(pr[2]);
    st.judged[p.pool] = Number(fills);
    if (fills > pr[2]) st.halted[p.pool] = `new state: hook fills ${Number(pr[2]) + 1}..${Number(fills)} may or may not be on home: check by hand, then set st.mirrored`;
    st.pushCursor ??= {};
    st.pushCursor[p.pool] = (await p.ctx.pub.getBlockNumber()).toString();
  }
  for (const p of pools.filter((x) => x.kind !== "hook")) {
    if (st.mirrored[p.pool] != null) continue;
    const [settled, fills] = await Promise.all([
      p.ctx.pub.readContract({ address: p.pool, abi: ORACLE_POOL_ABI, functionName: "settledUpTo" }),
      p.ctx.pub.readContract({ address: p.pool, abi: ORACLE_POOL_ABI, functionName: "fills" }),
    ]);
    st.mirrored[p.pool] = Number(settled);
    st.judged[p.pool] = Number(fills);
    if (fills > settled) st.halted[p.pool] = `new state: fills ${Number(settled) + 1}..${Number(fills)} are unsettled and may or may not be on home: check by hand, then set st.mirrored`;
    // settledUpTo also moves on a lapse (anyone, 6 h after the last fill): those fills were never mirrored
    const head = await p.ctx.pub.getBlockNumber();
    for (let a = BigInt(p.fromBlock ?? 0); a <= head; a += 10_000n) {
      const b = a + 9_999n > head ? head : a + 9_999n;
      const lapsed = await p.ctx.pub.getLogs({ address: p.pool, event: ORACLE_POOL_ABI.find((x) => x.type === "event" && x.name === "ObligationsLapsed"), fromBlock: a, toBlock: b }).catch(() => null);
      if (lapsed === null || lapsed.length) { st.halted[p.pool] = lapsed === null ? "new state: could not check the pool for lapsed obligations: check by hand" : "new state: obligations lapsed on this pool (fills never mirrored): check home by hand, then clear the halt"; break; }
    }
  }
  save();
  // the quote life each pool accepts (its maxTtl), capped by config: long enough for a wallet prompt
  const ttlOf = {};
  for (const p of pools.filter((x) => x.kind !== "hook")) {
    const l = await p.ctx.pub.readContract({ address: p.pool, abi: ORACLE_POOL_ABI, functionName: "limits" }).catch(() => null);
    ttlOf[p.pool] = Math.max(2, Math.min(cfg.ttlS ?? 30, l ? Number(l[5]) : 8));
  }

  // ── the home snapshot: reserves AT a block, and which fills that block includes ──
  let snap = null; // { block, read, tokenReserve, quoteReserve, quoteUsd, homeFeeBps, at, mirrored }
  // pools with a home mirror sent but not resolved: their quotes come only from the snapshot frozen at send time
  // (fresher home state already includes their fills while `mirrored` doesn't). Restored from st.pending at start.
  const inFlight = new Set(Object.keys(st.pending));
  const frozen = {}; // pool -> snapshot at send time
  async function readHome(blockNumber) {
    if (blockNumber < BigInt(st.minHomeBlock)) throw new Error("home read below the last mirror's block");
    // every read pinned to that block (a lagging RPC errors instead of answering from before the mirror)
    const r = await IO.readPool(home.ctx, home.token, blockNumber);
    if (!r) throw new Error("home pool unreadable");
    const qd = IO.quoteDecimals(home.ctx.chain);
    const usd = await usdOf(home.chainId);
    const fee = r.kind === "arcV4" ? r.buyBps ?? 100 : home.ctx.chain.v2.feeBps;
    return { read: r, block: blockNumber, tokenReserve: r.tokenReserve, quoteReserve: r.quoteReserve, quoteUsd: num(r.quoteReserve, qd) * usd, homeFeeBps: fee, tokenDepth: r.realToken, quoteDepthUsd: num(r.realQuote, qd) * usd, at: Date.now() };
  }
  // `mirrored` is copied BEFORE the reserves are read and never while a mirror is in flight, so a snapshot can only
  // over-count pending fills (conservative), never miss or double one
  async function refreshSnap() {
    const m = { ...st.mirrored };
    const head = await home.ctx.pub.getBlockNumber({ cacheTime: 0 });
    const b = head > BigInt(st.minHomeBlock) ? head : BigInt(st.minHomeBlock);
    const s = await readHome(b);
    snap = { ...s, mirrored: m };
    return true;
  }
  const usdCache = {};
  async function usdOf(chainId) {
    const c = usdCache[chainId];
    if (c && Date.now() - c.at < 15_000) return c.v;
    const v = await IO.nativeUsd(ctxs, chainId);
    usdCache[chainId] = { v, at: Date.now() };
    return v;
  }

  // ── quotes ──
  let nonce = BigInt(Date.now()) * 1000n;
  const spreadBps = cfg.spreadBps ?? 50;
  const ttl = cfg.ttlS ?? 30; // upper bound; per pool: ttlOf (its maxTtl). In the pool chain's block time.
  const chainTime = {};
  async function chainNow(p) {
    const c = chainTime[p.chainId];
    if (c && Date.now() - c.at < 500) return c.ts + BigInt(Math.floor((Date.now() - c.at) / 1000));
    const b = await p.ctx.pub.getBlock();
    chainTime[p.chainId] = { ts: b.timestamp, at: Date.now() };
    return b.timestamp;
  }
  const lastQuote = new Map();

  // `preview`: the price and reserves a quote would carry, UNSIGNED (the card's display; nothing to fill with)
  async function quote({ chainId, token, taker, side, maxIn, preview, ip }) {
    if (!live || killed()) throw new QuoteError("paused");
    const p = pools.find((x) => x.chainId === Number(chainId) && lc(x.token) === lc(token));
    if (!p) throw new QuoteError("no_pool");
    if (st.halted[p.pool]) throw new QuoteError("halted");
    if (!/^0x[0-9a-fA-F]{40}$/.test(String(taker ?? ""))) throw new QuoteError("bad_request");
    const sideN = side === "buy" ? 1 : side === "sell" ? 2 : 0;
    if (!sideN) throw new QuoteError("bad_request");
    let max;
    try { max = BigInt(maxIn ?? 0); } catch { throw new QuoteError("bad_request"); }
    if (max <= 0n || max >= 2n ** 256n) throw new QuoteError("bad_request");
    if (!preview) {
      // a small burst per (wallet, caller): one wallet's budget can't be spent by someone else's IP
      const k = `${p.pool}:${lc(taker)}:${ip ?? ""}`;
      const now = Date.now();
      const b = (lastQuote.get(k) ?? []).filter((t) => now - t < 5_000);
      if (b.length >= (cfg.quoteBurst ?? 3)) throw new QuoteError("slow_down");
      b.push(now);
      lastQuote.set(k, b);
      if (lastQuote.size > 50_000) lastQuote.clear();
    }
    // never sign over a snapshot older than the newest home block (a home trade it doesn't know is an arbitrage)
    let use;
    if (inFlight.has(p.pool)) {
      use = frozen[p.pool];
      if (!use || Date.now() - use.at > 3_000) throw new QuoteError("busy");
    } else {
      const head = await home.ctx.pub.getBlockNumber({ cacheTime: 0 });
      if (!snap || head > snap.block || Date.now() - snap.at > (cfg.maxSnapAgeMs ?? 1_000)) await refreshSnap();
      use = snap;
    }
    const usd = await usdOf(p.chainId);
    if (!usd) throw new QuoteError("busy");
    const now = await chainNow(p);
    const life = ttlOf[p.pool] ?? 8;
    const q = {
      taker: getAddress(taker), tokenReserve: use.tokenReserve, quoteReserve: parseUnits((use.quoteUsd / usd).toFixed(18), 18),
      mirrored: BigInt(use.mirrored[p.pool] ?? 0), issuedAt: now, expiry: now + BigInt(life), feeBps: use.homeFeeBps + spreadBps,
      side: sideN, maxIn: max, nonce: ++nonce,
    };
    if (preview) return { quote: q, sig: null, pool: p.pool, preview: true, homeBlock: use.block.toString() };
    const sig = await signer.signTypedData({ domain: { name: "UniOraclePool", version: "1", chainId: p.chainId, verifyingContract: p.pool }, types: QUOTE_TYPES, primaryType: "Quote", message: q });
    const list = (st.signed[p.pool] ??= []);
    const last = list[list.length - 1];
    const same = last && last.tokenReserve === q.tokenReserve.toString() && last.quoteReserve === q.quoteReserve.toString() && last.mirrored === q.mirrored.toString() && last.feeBps === q.feeBps;
    // times in the POOL CHAIN's clock (the fills are dated by its blocks), never the wall clock
    const at = Number(now) * 1000;
    if (same) last.at = at; // re-signed: still current (a quiet market must not age it out)
    else list.push({ tokenReserve: q.tokenReserve.toString(), quoteReserve: q.quoteReserve.toString(), mirrored: q.mirrored.toString(), feeBps: q.feeBps, at });
    while (list.length > 1 && at - list[0].at > 600_000) list.shift();
    return { quote: q, sig, pool: p.pool, homeBlock: use.block.toString() };
  }

  // ── fills (by id; paged log scans) ──
  async function pollFills(p) {
    const total = Number(await p.ctx.pub.readContract({ address: p.pool, abi: ORACLE_POOL_ABI, functionName: "fills" }));
    const done = st.mirrored[p.pool] ?? 0;
    if (total <= done) return [];
    const head = await p.ctx.pub.getBlockNumber({ cacheTime: 0 });
    let from = BigInt(st.cursor[p.pool] ?? p.fromBlock ?? (head > 5_000n ? head - 5_000n : 0n));
    const page = BigInt(cfg.logPage ?? 1_000);
    const byId = new Map();
    while (from <= head && byId.size < total - done) {
      const to = from + page - 1n > head ? head : from + page - 1n;
      const logs = await p.ctx.pub.getLogs({ address: p.pool, event: FILL_EVENT, fromBlock: from, toBlock: to });
      for (const l of logs) {
        const id = Number(l.args.id);
        if (id > done && !byId.has(id)) byId.set(id, { id, block: l.blockNumber, isBuy: l.args.isBuy, amountIn: l.args.amountIn, amountOut: l.args.amountOut, fee: l.args.fee, tx: l.transactionHash });
      }
      if (byId.size === 0) st.cursor[p.pool] = to.toString(); // an empty page never needs scanning again
      from = to + 1n;
    }
    const run = [];
    for (let id = done + 1; byId.has(id); id++) run.push(byId.get(id));
    if (run.length) st.cursor[p.pool] = run[run.length - 1].block.toString();
    if (!firstLook[p.pool]) firstLook[p.pool] = Number((await p.ctx.pub.getBlock({ blockNumber: head })).timestamp) * 1000;
    for (const f of run) f.ts = Number((await p.ctx.pub.getBlock({ blockNumber: f.block })).timestamp) * 1000;
    return run;
  }

  // ── the watchdog: each fill against the home curve AFTER the unmirrored fills before it ──
  const leak = {}; // pool -> [{t, usd}]
  async function halt(p, reason) {
    st.halted[p.pool] = reason;
    save();
    log(`ALERT ${p.ctx.chain.name}: ${reason}: halted, no more quotes`);
    ledger({ kind: "halt", pool: p.pool, reason });
    if (guardianAcct && live) {
      const w = createWalletClient({ chain: p.ctx.viemChain, account: guardianAcct, transport: http(p.rpc[0]) });
      const h = await w.writeContract({ address: p.pool, abi: ORACLE_POOL_ABI, functionName: "pause", args: [], account: guardianAcct, chain: p.ctx.viemChain }).catch((e) => { log(`pause failed: ${e.shortMessage ?? e.message}`); return null; });
      if (h) { await p.ctx.pub.waitForTransactionReceipt({ hash: h }); ledger({ kind: "paused", pool: p.pool, hash: h }); }
    }
  }
  // Each fill is judged ONCE against the quotes the signer actually issued: the candidate's reserves projected
  // through the pool's own cumulative curve deltas up to the fill before it (exact, same-block fills included), with
  // the candidate's own fee. A fill that beats every quote the signer issued in the last ttl + slack by more than
  // maxFillDeviation is a quote the signer never issued (a leaked key) or a broken one.
  async function watchdog(p, fills) {
    if (p.kind === "hook") return checkPushes(p); // a hook fills at its pushed price: the pushes are what to check
    const judged = st.judged[p.pool] ?? 0;
    const todo = fills.filter((f) => f.id > judged);
    if (!todo.length) return;
    const usd = await usdOf(p.chainId);
    const cum = async (fn, id) => p.ctx.pub.readContract({ address: p.pool, abi: ORACLE_POOL_ABI, functionName: fn, args: [BigInt(id)] });
    for (const f of todo) {
      st.judged[p.pool] = f.id;
      // a quote can only fill inside its life: signed at most ttl before the fill's block, never after it
      const cands = (st.signed[p.pool] ?? []).filter((c) => c.at <= f.ts && c.at >= f.ts - (ttl + 2) * 1000 && Number(c.mirrored) <= f.id - 1);
      // filled before this process first looked at the pool and no persisted quote explains it: not judged
      if (!cands.length && f.ts < (firstLook[p.pool] ?? 0)) continue;
      const [toPrev, qiPrev] = await Promise.all([cum("cumTokensOut", f.id - 1), cum("cumQuoteIn", f.id - 1)]);
      let best = Infinity;
      for (const c of cands) {
        const [toM, qiM] = await Promise.all([cum("cumTokensOut", c.mirrored), cum("cumQuoteIn", c.mirrored)]);
        const T = num(BigInt(c.tokenReserve) - (toPrev - toM), dec), Q = num(BigInt(c.quoteReserve) + (qiPrev - qiM), 18);
        if (!(T > 0 && Q > 0)) continue;
        const fee = c.feeBps / 1e4;
        let dev;
        if (f.isBuy) { const inNet = num(f.amountIn, 18) * (1 - fee); dev = num(f.amountOut, dec) / ((T * inNet) / (Q + inNet)) - 1; }
        else { const tin = num(f.amountIn, dec); dev = num(f.amountOut, 18) / (((Q * tin) / (T + tin)) * (1 - fee)) - 1; }
        if (dev < best) best = dev;
      }
      if (best === Infinity) best = 1; // no quote the signer issued explains this fill
      const usdValue = (f.isBuy ? num(f.amountIn, 18) : num(f.amountOut + f.fee, 18)) * usd;
      if (best > 0) {
        const w = (leak[p.pool] ??= []);
        w.push({ t: Date.now(), usd: best * usdValue });
        while (w.length && Date.now() - w[0].t > 600_000) w.shift();
      }
      const leaked = (leak[p.pool] ?? []).reduce((a, x) => a + x.usd, 0);
      if (best > maxFillDeviation) { await halt(p, `fill #${f.id} beat every quote the signer issued by ${(best * 100).toFixed(2)}% (${f.tx})`); return; }
      if (leaked > maxLeakUsd) { await halt(p, `taker-favourable deviation $${leaked.toFixed(2)} in 10 min`); return; }
    }
  }

  // ── hooks: push the home price (on change and as a heartbeat); every on-chain push must be one we sent ──
  st.pushed ??= {}; // pool -> recent push tx hashes we sent
  st.lastPush ??= {};
  const pusherWal = {};
  async function pushPrice(p) {
    if (!live || killed() || st.halted[p.pool] || inFlight.has(p.pool) || !snap) return;
    // the keeper prices hooks quoted in the chain's gas coin only (18 dp); a USDC-quoted hook would be off by the
    // gas coin's price: refuse instead of mispricing
    if ((p.quote ?? "native") !== "native") { await halt(p, "hook quoted in something other than the gas coin: not supported by this keeper"); return; }
    const usd = await usdOf(p.chainId);
    if (!usd) return;
    const T = snap.tokenReserve, Q = parseUnits((snap.quoteUsd / usd).toFixed(18), 18);
    // home's real depth (its bounded position): the hook refuses what home's curve couldn't take
    const dT = snap.tokenDepth > T ? T : snap.tokenDepth;
    const dQ0 = parseUnits((snap.quoteDepthUsd / usd).toFixed(18), 18), dQ = dQ0 > Q ? Q : dQ0;
    const m = BigInt(snap.mirrored[p.pool] ?? 0), fee = snap.homeFeeBps + spreadBps;
    const last = st.lastPush[p.pool];
    const moved = !last || BigInt(last.m) !== m || last.fee !== fee || Math.abs(Number(T) / Number(last.T) - 1) > 0.0003 || Math.abs(Number(Q) / Number(last.Q) - 1) > 0.0003;
    const age = last ? Date.now() - last.at : Infinity;
    if (!moved && age < (cfg.heartbeatS ?? 15) * 1000) return;
    const w = (pusherWal[p.pool] ??= createWalletClient({ chain: p.ctx.viemChain, account: signer, transport: fallback(p.rpc.map((u) => http(u, { retryCount: 2, retryDelay: 300 }))) }));
    // signed here and its hash recorded BEFORE it is broadcast: a send that errors after reaching the mempool must
    // still be recognised as ours by checkPushes
    const reqTx = await w.prepareTransactionRequest({ to: p.pool, data: encodeFunctionData({ abi: ORACLE_HOOK_ABI, functionName: "pushPrice", args: [T, Q, m, fee, dT, dQ] }), account: signer, chain: p.ctx.viemChain });
    const signedTx = await signer.signTransaction(reqTx);
    const h = keccak256(signedTx);
    (st.pushed[p.pool] ??= []).push(h.toLowerCase());
    if (st.pushed[p.pool].length > 500) st.pushed[p.pool].splice(0, 100);
    st.lastPush[p.pool] = { T: T.toString(), Q: Q.toString(), m: m.toString(), fee, at: Date.now(), hash: h };
    save();
    await p.ctx.pub.sendRawTransaction({ serializedTransaction: signedTx }).catch((e) => { if (!/known|nonce too low/i.test(e.shortMessage ?? e.message ?? "")) throw e; });
    // not awaited: a slow receipt must not hold up mirroring on other pools
    void p.ctx.pub.waitForTransactionReceipt({ hash: h, timeout: 60_000 }).then((rc) => ledger({ kind: "push", pool: p.pool, chainId: p.chainId, T, Q, mirrored: m, fee, hash: h, ok: rc.status === "success", gasWei: IO.receiptGasWei(rc) })).catch(() => ledger({ kind: "push", pool: p.pool, hash: h, ok: null }));
  }
  async function checkPushes(p) {
    st.pushCursor ??= {};
    const head = await p.ctx.pub.getBlockNumber({ cacheTime: 0 });
    let from = BigInt(st.pushCursor[p.pool] ?? head);
    while (from <= head) {
      const to = from + 999n > head ? head : from + 999n;
      const logs = await p.ctx.pub.getLogs({ address: p.pool, event: PUSHED_EVENT, fromBlock: from, toBlock: to });
      for (const l of logs) {
        if ((st.pushed[p.pool] ?? []).includes(l.transactionHash.toLowerCase())) continue;
        await halt(p, `a price push this keeper did not send (${l.transactionHash}): the pusher key may be out`);
        return;
      }
      st.pushCursor[p.pool] = (to + 1n).toString();
      from = to + 1n;
    }
  }

  // ── mirroring onto home ──
  let busy = false;
  const stats = { mirrors: 0, fills: 0, lagMs: [] };
  const failures = {};

  async function finalizeMirror(p, upTo, res, rcBlock, fills) {
    st.mirrored[p.pool] = upTo;
    delete st.pending[p.pool];
    if (rcBlock > BigInt(st.minHomeBlock)) st.minHomeBlock = rcBlock.toString();
    save();
    inFlight.delete(p.pool);
    delete frozen[p.pool];
    const m = { ...st.mirrored };
    const s = await readHome(rcBlock > BigInt(st.minHomeBlock) ? rcBlock : BigInt(st.minHomeBlock));
    snap = { ...s, mirrored: m };
    const now = Date.now();
    for (const f of fills ?? []) stats.lagMs.push(now - f.ts);
    if (stats.lagMs.length > 2000) stats.lagMs.splice(0, stats.lagMs.length - 2000);
    stats.mirrors++;
    stats.fills += fills?.length ?? 0;
    ledger({ kind: "mirror", pool: p.pool, chainId: p.chainId, upTo, homeTx: res?.hash ?? null, homeIn: res?.amountIn ?? 0n, homeOut: res?.amountOut ?? 0n, gasWei: res?.gasWei ?? 0n, lagMs: (fills ?? []).map((f) => now - f.ts) });
    log(`MIRROR ${p.ctx.chain.name} ..#${upTo} -> home ${res?.hash ?? "(net zero)"}`);
  }

  async function mirrorPool(p, fills) {
    // a mirror already sent: resolve it by its hash; never send again while it is unresolved
    const pd = st.pending[p.pool];
    if (pd) {
      if (!pd.hash) return; // halted at start-up: a person resolves it
      const rc = await home.ctx.pub.getTransactionReceipt({ hash: pd.hash }).catch(() => null);
      if (!rc) {
        const age = Date.now() - pd.sentAt;
        if (age > 120_000) log(`ALERT mirror ${pd.hash} unresolved for ${(age / 1000).toFixed(0)} s`);
        // dropped from every mempool (not mined, not known): safe to send again
        if (age > 600_000 && !(await home.ctx.pub.getTransaction({ hash: pd.hash }).catch(() => null))) { delete st.pending[p.pool]; inFlight.delete(p.pool); delete frozen[p.pool]; save(); log(`mirror ${pd.hash} was dropped: resending`); }
        return;
      }
      if (rc.status === "success") return finalizeMirror(p, pd.upTo, { hash: pd.hash, amountIn: 0n, amountOut: 0n, gasWei: IO.receiptGasWei(rc) }, rc.blockNumber, null);
      delete st.pending[p.pool]; inFlight.delete(p.pool); delete frozen[p.pool]; save(); // reverted: free to retry
      failures[p.pool] = (failures[p.pool] ?? 0) + 1;
      return;
    }
    if (!fills.length) return;
    // what the pool's reserves moved by. UniOraclePool: buys' fee is off the input (quote). The hook prices along the
    // Arc pools' own curve: the fee off the OUTPUT on both sides (tokens on buys), the full input moves the price.
    const hookCurve = p.kind === "hook";
    let net = 0n, netQuoteWei = 0n;
    for (const f of fills) {
      if (f.isBuy) { net += hookCurve ? f.amountOut + f.fee : f.amountOut; netQuoteWei += hookCurve ? f.amountIn : f.amountIn - f.fee; }
      else { net -= f.amountIn; netQuoteWei -= f.amountOut + f.fee; }
    }
    const upTo = fills[fills.length - 1].id;
    if (!live || killed()) { log(`${live ? "STOPPED" : "DRY"} would mirror ${fills.length} fill(s) on ${p.ctx.chain.name}: ${net >= 0n ? "buy" : "sell"} ${num(net < 0n ? -net : net, dec).toFixed(2)} tokens on home`); return; }
    if (net === 0n) return finalizeMirror(p, upTo, null, BigInt(st.minHomeBlock), fills);
    const h = await readHome(await home.ctx.pub.getBlockNumber({ cacheTime: 0 }));
    const usd = await usdOf(p.chainId);
    // the floor comes from the QUOTED snapshot (what the fills were priced on), so a trade slipped in ahead of the
    // mirror makes it revert rather than fill at the moved price; after 3 such reverts it goes at the market price
    // The floor is what the fills themselves were priced at (the quoted home state): a net buy must get back at least
    // the tokens the pool paid out, a net sell at least the gas coin's worth the pool's curve took. Someone trading
    // ahead of the mirror makes it revert, not fill at the moved price. After 3 reverts: the market, with an alert.
    const fromQuote = (failures[p.pool] ?? 0) < (cfg.mirrorRetries ?? 2);
    const tol = BigInt(cfg.mirrorToleranceBps ?? 300); // honest home flow in the seconds between quote and mirror; also the most a front-runner can take
    const qd = IO.quoteDecimals(home.ctx.chain);
    const homeUsd = await usdOf(home.chainId);
    let side, amountIn, floor;
    if (net > 0n) {
      // Arc's fee comes off the output, so the same full input moves home exactly as it moved the hook; a fee-on-input
      // home (v2) needs the input grossed up for the same move
      const feeOnOutput = hookCurve && h.read.kind === "arcV4";
      const inUsd = feeOnOutput ? num(netQuoteWei, 18) * usd : (num(netQuoteWei, 18) * usd) / (1 - h.homeFeeBps / 1e4);
      side = "buy"; amountIn = parseUnits((inUsd / homeUsd).toFixed(qd), qd);
      const gets = feeOnOutput ? (net * BigInt(10_000 - h.homeFeeBps)) / 10_000n : net; // home's fee comes off these tokens
      floor = fromQuote ? (gets * (10_000n - tol)) / 10_000n : K.floorOf(await IO.quoteLeg(home.ctx, h.read, home.token, "buy", amountIn), 300);
    } else {
      side = "sell"; amountIn = -net;
      const outUsd = num(-netQuoteWei, 18) * usd * (1 - h.homeFeeBps / 1e4);
      floor = fromQuote ? (parseUnits((outUsd / homeUsd).toFixed(qd), qd) * (10_000n - tol)) / 10_000n : K.floorOf(await IO.quoteLeg(home.ctx, h.read, home.token, "sell", amountIn), 300);
    }
    const fromSnap = fromQuote;
    if (!fromSnap) log(`ALERT ${p.ctx.chain.name}: mirror reverted twice against the quoted price; sending at the market price`);
    // record the intent first: a crash after the send leaves a hashless pending entry, which halts the pool on restart
    st.pending[p.pool] = { upTo, hash: null, sentAt: Date.now() };
    frozen[p.pool] = snap ? { ...snap, at: Date.now() } : null; // this pool's quotes, until the mirror resolves
    inFlight.add(p.pool);
    save();
    const res = await IO.sendLeg(home.ctx, h.read, home.token, side, amountIn, floor);
    if (res.ok) {
      failures[p.pool] = 0;
      const rcBlock = (await home.ctx.pub.getTransactionReceipt({ hash: res.hash })).blockNumber;
      return finalizeMirror(p, upTo, res, rcBlock, fills);
    }
    if (res.hash) { st.pending[p.pool] = { upTo, hash: res.hash, sentAt: Date.now() }; save(); } // pending or reverted: resolved by hash next tick
    else { delete st.pending[p.pool]; inFlight.delete(p.pool); delete frozen[p.pool]; save(); failures[p.pool] = (failures[p.pool] ?? 0) + 1; }
    log(`MIRROR ${res.pending ? "PENDING" : "FAILED"} ${p.ctx.chain.name} ..#${upTo}: ${res.error}`);
    ledger({ kind: res.pending ? "mirrorPending" : "mirrorFailed", pool: p.pool, upTo, error: res.error, hash: res.hash });
  }

  // ── settlement of exactly the mirrored fills ──
  async function settlePool(p) {
    if (p.kind === "hook") return; // the hook's inventory is the treasury's: nothing to settle
    const upTo = BigInt(st.mirrored[p.pool] ?? 0);
    const settled = await p.ctx.pub.readContract({ address: p.pool, abi: ORACLE_POOL_ABI, functionName: "settledUpTo" });
    if (settled > upTo) { await halt(p, `obligations lapsed on the pool up to #${settled} (mirrored only ..#${upTo}): check home by hand`); return; }
    if (upTo <= settled || !live || killed()) return;
    const [t1, t0, q1, q0] = await Promise.all([
      p.ctx.pub.readContract({ address: p.pool, abi: ORACLE_POOL_ABI, functionName: "cumOwedTokens", args: [upTo] }),
      p.ctx.pub.readContract({ address: p.pool, abi: ORACLE_POOL_ABI, functionName: "cumOwedTokens", args: [settled] }),
      p.ctx.pub.readContract({ address: p.pool, abi: ORACLE_POOL_ABI, functionName: "cumOwedQuote", args: [upTo] }),
      p.ctx.pub.readContract({ address: p.pool, abi: ORACLE_POOL_ABI, functionName: "cumOwedQuote", args: [settled] }),
    ]);
    const ot = t1 - t0, oq = q1 - q0;
    if (ot > 0n) {
      const have = await p.ctx.pub.readContract({ address: p.token, abi: erc20Abi, functionName: "balanceOf", args: [keeperAcct.address] });
      if (have < ot) { log(`ALERT settle ${p.ctx.chain.name}: keeper float ${num(have, dec).toFixed(2)} < owed ${num(ot, dec).toFixed(2)} tokens: refill through the route`); return; }
      await IO.ensureAllowance(p.ctx, p.token, p.pool, ot);
    }
    if (oq < 0n) {
      const eth = await p.ctx.pub.getBalance({ address: keeperAcct.address });
      if (eth < -oq + parseUnits(String(p.ctx.chain.gasReserve), 18)) { log(`ALERT settle ${p.ctx.chain.name}: keeper ${p.ctx.chain.native} ${num(eth, 18)} < owed ${num(-oq, 18)}: top up`); return; }
    }
    const h = await p.ctx.wal.writeContract({ address: p.pool, abi: ORACLE_POOL_ABI, functionName: "settle", args: [upTo], value: oq < 0n ? -oq : 0n, account: keeperAcct, chain: p.ctx.viemChain });
    const rc = await p.ctx.pub.waitForTransactionReceipt({ hash: h });
    ledger({ kind: "settle", pool: p.pool, chainId: p.chainId, upTo, owedTokens: ot, owedQuote: oq, hash: h, ok: rc.status === "success", gasWei: IO.receiptGasWei(rc) });
    log(`SETTLE ${p.ctx.chain.name} ..#${upTo}: tokens ${num(ot, dec).toFixed(2)} quote ${num(oq, 18).toFixed(6)} ${rc.status}`);
  }

  // ── floats: alerts (the route/CCTP refills of web/scripts/multichain-keeper.mjs apply to the same key) ──
  const lastFloatAlert = {};
  async function checkFloats(p) {
    if (!cfg.floatTokens) return;
    const have = await p.ctx.pub.readContract({ address: p.token, abi: erc20Abi, functionName: "balanceOf", args: [keeperAcct.address] });
    const want = parseUnits(String(cfg.floatTokens), dec);
    if (have * 100n < want * 35n && Date.now() - (lastFloatAlert[p.pool] ?? 0) > 3_600_000) {
      lastFloatAlert[p.pool] = Date.now();
      log(`ALERT ${p.ctx.chain.name}: keeper token float ${num(have, dec).toFixed(0)} under 35% of ${cfg.floatTokens}: move tokens from home through the route`);
    }
  }

  // Mirrors are paid from the keeper's own float on home, and no remote chain here can send a message to Arc
  // (Solana's Hyperlane can't pay to Arc; BSC and Robinhood have no CCTP): the float drifts and is refilled through
  // each pool's `rebalance` route. This only alerts; moving money stays a person's (or the route tool's) job.
  async function checkHomeFloat() {
    const hf = cfg.homeFloat;
    if (!hf || Date.now() - (lastFloatAlert.home ?? 0) < 3_600_000) return;
    const [usdc, tok] = await Promise.all([
      hf.usdc ? home.ctx.pub.readContract({ address: getAddress(hf.usdc), abi: erc20Abi, functionName: "balanceOf", args: [keeperAcct.address] }) : null,
      home.ctx.pub.readContract({ address: home.token, abi: erc20Abi, functionName: "balanceOf", args: [keeperAcct.address] }),
    ]);
    const low = [];
    if (usdc != null && hf.minUsdc != null && usdc < parseUnits(String(hf.minUsdc), 6)) low.push(`USDC ${num(usdc, 6).toFixed(2)} < ${hf.minUsdc}`);
    if (hf.minTokens != null && tok < parseUnits(String(hf.minTokens), dec)) low.push(`tokens ${num(tok, dec).toFixed(0)} < ${hf.minTokens}`);
    if (!low.length) return;
    lastFloatAlert.home = Date.now();
    const routes = pools.filter((p) => p.rebalance).map((p) => `${p.ctx.chain.name}: quote ${p.rebalance.quote ?? "-"}, tokens ${p.rebalance.tokens ?? "-"}`);
    log(`ALERT home float low (${low.join(", ")}): refill${routes.length ? ` via ${routes.join("; ")}` : " from the remote inventories"}`);
    ledger({ kind: "home_float_low", low });
  }

  async function tick() {
    if (busy) return;
    busy = true;
    try {
      if (!snap) await refreshSnap();
      for (const p of pools) {
        try {
          // a halted pool still resolves a mirror it already sent; its new fills are not mirrored (a bad quote must
          // not move home)
          if (st.halted[p.pool]) { if (st.pending[p.pool]?.hash) await mirrorPool(p, []); continue; }
          const f = await pollFills(p);
          await watchdog(p, f);
          if (st.halted[p.pool]) continue;
          await mirrorPool(p, f);
        } catch (e) { log(`pool ${p.ctx.chain.name}: ${e.shortMessage ?? e.message}`); }
      }
      save();
      if (pools.some((x) => x.kind === "hook")) {
        const head = await home.ctx.pub.getBlockNumber({ cacheTime: 0 }).catch(() => null);
        if (head != null && (!snap || head > snap.block)) await refreshSnap().catch(() => {});
        for (const p of pools.filter((x) => x.kind === "hook")) await pushPrice(p).catch((e) => log(`push ${p.ctx.chain.name} failed: ${e.shortMessage ?? e.message}`));
      }
      for (const p of pools) {
        await settlePool(p).catch((e) => log(`settle ${p.ctx.chain.name} failed: ${e.shortMessage ?? e.message}`));
        await checkFloats(p).catch(() => {});
      }
      await checkHomeFloat().catch(() => {});
      if (Date.now() - (snap?.at ?? 0) > 2_000) await refreshSnap().catch(() => {});
    } finally {
      busy = false;
    }
  }

  function status() {
    const lag = [...stats.lagMs].sort((a, b) => a - b);
    return {
      live, killed: killed(), signer: signer.address, keeper: keeperAcct.address, guardian: guardianAcct?.address ?? null, mirrored: st.mirrored, pending: st.pending, halted: st.halted,
      mirrors: stats.mirrors, fills: stats.fills,
      lagMs: lag.length ? { n: lag.length, p50: lag[Math.floor(lag.length / 2)], p95: lag[Math.floor(lag.length * 0.95)], max: lag[lag.length - 1] } : null,
      snapshot: snap ? { block: snap.block.toString(), ageMs: Date.now() - snap.at, homeUsd: snap.quoteUsd / num(snap.tokenReserve, dec) } : null,
    };
  }

  return { quote, tick, status, home, pools, ctxs, refreshSnap, signer: signer.address, keeper: keeperAcct.address };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const cfg = JSON.parse(readFileSync(process.env.ORACLE_CONFIG, "utf8"));
  const key = (v, f) => (process.env[v] || (process.env[f] ? readFileSync(process.env[f], "utf8") : "")).match(/0x[0-9a-fA-F]{64}/)?.[0];
  const k = await createOracleKeeper({ ...cfg, live: process.env.ORACLE_LIVE === "1", signerKey: key("SIGNER_KEY", "SIGNER_KEY_FILE"), keeperKey: key("KEEPER_KEY", "KEEPER_KEY_FILE"), guardianKey: key("GUARDIAN_KEY", "GUARDIAN_KEY_FILE"), stateDir: process.env.ORACLE_STATE_DIR || ".oracle" });
  createServer(async (rq, rs) => {
    const json = (c, b) => { rs.writeHead(c, { "content-type": "application/json" }); rs.end(JSON.stringify(b, (x, v) => (typeof v === "bigint" ? v.toString() : v))); };
    if (rq.method === "POST" && rq.url === "/quote") {
      // only the web app's quote route calls this (ORACLE_API_TOKEN shared with it); never exposed publicly
      if (!process.env.ORACLE_API_TOKEN || rq.headers["x-oracle-token"] !== process.env.ORACLE_API_TOKEN) return json(403, { error: "forbidden" });
      let body = "";
      for await (const ch of rq) body += ch;
      try {
        const b = JSON.parse(body);
        return json(200, await k.quote({ ...b, ip: String(rq.headers["x-caller-ip"] ?? "").slice(0, 64) }));
      } catch (e) {
        if (e instanceof QuoteError) return json(e.code === "slow_down" ? 429 : e.code === "bad_request" || e.code === "no_pool" ? 400 : 503, { error: e.code });
        console.log("quote failed:", e.shortMessage ?? e.message);
        return json(503, { error: "busy" });
      }
    }
    if (rq.url === "/health") return json(200, k.status());
    json(404, { error: "not found" });
  }).listen(Number(process.env.PORT || 8090));
  console.log(`oracle keeper: signer ${k.signer}, keeper ${k.keeper}, ${k.pools.length} pool(s), ${process.env.ORACLE_LIVE === "1" ? "LIVE" : "dry run"}`);
  for (;;) {
    await k.tick().catch((e) => console.log("tick failed:", e.shortMessage ?? e.message));
    await new Promise((r) => setTimeout(r, Number(process.env.ORACLE_TICK_MS || 400)));
  }
}
