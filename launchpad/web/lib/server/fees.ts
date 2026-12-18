import "server-only";
import { encodePacked, getAddress, keccak256, parseAbi, type Address } from "viem";
import { CHAINS, NEAR_CHAINS, STELLAR_CHAINS, isDeployed, nearLive, quotesFor, stellarLive } from "../chains";
import { STARKNET_LIVE, starknetTokenHref } from "../starknet/deployments";
import {
  chainTotals, evmLockerSplit, rawUsd, starknetSplit, curveLpSplit, sumUsd, v3OwedFees,
  type ChainFees, type CreatorHeld, type EscrowEntry, type FeeAmount, type FeeRow, type LpFees, type PaidHistory,
} from "../fees";
import { evmHistory, evmPaidOf, starknetHistory, type EvmWatch, type HistView, type SnContract } from "./feeHistory";
import { clientsFor, type ChainClients } from "./client";
import { listTokens, type TokenSummary } from "./read";
import { quoteAssetUsdInfo } from "./prices";
import { MULTICALL3, mapLimited, swrCache } from "./cache";
import { UNREAD_QUOTE_USD } from "../unread";
import { ARC_DYN_FEE_HOOKS, ARC_LEGACY_FEE_HOOKS } from "../arcFeeResolver";

/**
 * FEES WAITING TO BE CLAIMED, per chain: every launch's uncollected LP fees split creator /
 * platform / holders by its locker's own rule, the creator tax booked in its RewardsVault and not
 * distributed, holder rewards booked and not claimed, and the F-1 fee escrows. Read from chain on
 * every refresh (cached 45 s), valued at the prices the feed already carries.
 *
 * RPC budget: an EVM chain costs TWO multicall rounds per refresh (lockers' terms + positions +
 * receivers + vaults, then pools + escrows; viem splits a round only past ~24 KB of calldata), one
 * `locker()` per legacy pad once per process, and the feed read the app already caches. Arc
 * rate-limits per IP; a few calls a minute is well inside it.
 *
 * Shapes and arithmetic: lib/fees.ts. Nothing here signs or sends anything.
 */

const ZERO = "0x0000000000000000000000000000000000000000";
const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a) && a.toLowerCase() !== ZERO;
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

const padAbi = parseAbi(["function locker() view returns (address)", "function router() view returns (address)"]);
const lockerAbi = parseAbi([
  "function creatorFeeBps() view returns (uint16)",
  "function platformShareBps() view returns (uint16)",
  "function protocolFeeRecipient() view returns (address)",
  "function positionOf(address) view returns (address pool, int24 tickLower, int24 tickUpper, address creator, uint64 unlockTime, bool exists, bool withdrawn)",
  "function escrowedOf(address, address) view returns (uint256)",
  "function receiverOf(address) view returns (address creatorRewards, uint8 creatorMode, address taxReceiver, uint8 taxMode, address pool)",
]);
// Arc v4 hook launches: the hook takes the creator's cut on every trade and books it to the token's
// treasury, an ArcSplitVault clone (contracts/src/arc/v2/ArcSplitVault.sol) that splits it on distribute().
const ARC_FEE_HOOKS = [...ARC_DYN_FEE_HOOKS, ...ARC_LEGACY_FEE_HOOKS].map((a) => a.toLowerCase());
const hookFeesAbi = parseAbi([
  "function feesOf(address) view returns (uint256 platformInToken, uint256 creatorInToken, uint256 platformInQuote, uint256 creatorInQuote, uint256 pendingPlatformToken, uint256 pendingCreatorToken, uint256 pendingPlatformQuote, uint256 pendingCreatorQuote)",
]);
const splitVaultAbi = parseAbi([
  "function reserved(uint256) view returns (uint256)",
  "function owedTotal(uint256) view returns (uint256)",
  "function holdersBps() view returns (uint16)",
  "function marketingBps() view returns (uint16)",
  "function totalShares() view returns (uint256)",
  "function creator() view returns (address)",
  "function payee() view returns (address)",
  "function marketing() view returns (address)",
  "function owedOf(address, uint8) view returns (uint256)",
]);
/** ArcSplitVault.MIN_ACCRUE_SHARES: below it the holders' slice goes to the creator. */
const SPLIT_MIN_ACCRUE_SHARES = 1_000_000n * 10n ** 18n;
const routerAbi = parseAbi([
  "function escrowedOf(address, address) view returns (uint256)",
  "function platformRecipient() view returns (address)",
]);
const erc20Abi = parseAbi(["function balanceOf(address) view returns (uint256)", "function decimals() view returns (uint8)", "function treasury() view returns (address)"]);
const vaultAbi = parseAbi([
  "function reservedQuote() view returns (uint256)",
  "function reservedReward() view returns (uint256)",
  "function rewardAsset() view returns (address)",
  "function rewardToken() view returns (address)",
  "function taxTokenToHolders() view returns (bool)",
  "function holdersBps() view returns (uint16)",
  "function marketingBps() view returns (uint16)",
]);
// Only the leading words are declared: Pancake v3 widens slot0's feeProtocol and some forks
// append fields; the ABI decoder reads by offset, so the tail is never decoded.
const poolAbi = parseAbi([
  "function positions(bytes32) view returns (uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick)",
  "function feeGrowthGlobal0X128() view returns (uint256)",
  "function feeGrowthGlobal1X128() view returns (uint256)",
  "function ticks(int24) view returns (uint128 liquidityGross, int128 liquidityNet, uint256 feeGrowthOutside0X128, uint256 feeGrowthOutside1X128)",
  "function token0() view returns (address)",
]);

type Call = { address: Address; abi: readonly unknown[]; functionName: string; args?: readonly unknown[] };
type Res = { status: "success" | "failure"; result?: unknown };

/** One multicall, all-or-nothing at the transport: a thrown error = nothing was read (Unread);
 *  a per-call failure = that contract reverted (absent function, or a real revert). */
async function multi(c: ChainClients, calls: Call[]): Promise<Res[]> {
  if (!calls.length) return [];
  return (await c.publicClient.multicall({
    contracts: calls as never,
    allowFailure: true,
    multicallAddress: MULTICALL3,
    // one eth_call per ~200 sub-calls: few requests, none near a node's calldata limits
    batchSize: 24_000,
  })) as Res[];
}
const ok = (r: Res | undefined) => !!r && r.status === "success";

// A pad's locker never changes (immutable in Launchpad's constructor): resolved once per process.
// Its router is too (a legacy pad keeps the router its tokens' sells went through).
const lockerMemo = new Map<string, { lockers: Address[]; routers: Address[] }>();
async function lockersOf(c: ChainClients): Promise<{ lockers: Address[]; routers: Address[] }> {
  const hit = lockerMemo.get(c.cfg.key);
  if (hit) return hit;
  const out: Address[] = isAddr(c.addr.locker) ? [getAddress(c.addr.locker)] : [];
  const routers: Address[] = isAddr(c.addr.router) ? [getAddress(c.addr.router)] : [];
  const legacy = c.addr.legacyLaunchpads.filter(isAddr);
  if (legacy.length) {
    const r = await multi(c, legacy.flatMap((p) => [{ address: p, abi: padAbi, functionName: "locker" }, { address: p, abi: padAbi, functionName: "router" }]));
    legacy.forEach((p, i) => {
      const x = r[2 * i], y = r[2 * i + 1];
      if (!ok(x)) throw new Error(`legacy pad ${p} did not answer locker()`);
      const a = x.result as string;
      if (isAddr(a) && !out.some((o) => same(o, a))) out.push(getAddress(a));
      const b = ok(y) ? (y.result as string) : "";
      if (isAddr(b) && !routers.some((o) => same(o, b))) routers.push(getAddress(b));
    });
  }
  const v = { lockers: out, routers };
  lockerMemo.set(c.cfg.key, v);
  return v;
}

interface LockerCaps { address: Address; creatorFeeBps: number; platformShareBps: number; protocolFeeRecipient: string; escrow: boolean }

const EMPTY_TOTALS: ChainFees["totals"] = { creatorUsd: 0, platformUsd: 0, totalUsd: 0, unreadRows: 0, paidCreatorUsd: 0, paidPlatformUsd: 0 };
const UNREAD_TOTALS: ChainFees["totals"] = { ...EMPTY_TOTALS, paidCreatorUsd: null, paidPlatformUsd: null };
/** The paid-to-date indexer runs only when FEES_HISTORY=on (server env). Off: no log sweeps, and the
 *  page shows pending fees only. */
const HISTORY_ON = process.env.FEES_HISTORY === "on";
const NO_HISTORY: ChainFees["history"] = { state: "none", progress: 1, note: "" };
const PAID_PENDING: PaidHistory = { state: "syncing", progress: 0, creator: [], creatorUsd: null, platformLp: [], platformLpUsd: null, note: "" };
/** A launch with nothing that can ever pay fees (no LP, nothing launched yet): paid is a real zero. */
const PAID_NONE: PaidHistory = { state: "synced", progress: 1, creator: [], creatorUsd: 0, platformLp: [], platformLpUsd: 0, note: "" };

const amount = (asset: string, symbol: string, decimals: number, raw: bigint, unitUsd: number | null): FeeAmount => ({ asset, symbol, decimals, raw: String(raw), usd: rawUsd(raw, decimals, unitUsd) });

async function evmChainFees(key: string): Promise<ChainFees> {
  const cfg = CHAINS.find((x) => x.key === key)!;
  const base: Omit<ChainFees, "status" | "note" | "rows" | "totals"> = { chain: key, label: cfg.label, chainId: cfg.chainId, facts: [], historyEnabled: HISTORY_ON, history: NO_HISTORY, at: Date.now() };
  const empty = EMPTY_TOTALS;
  let tokens: TokenSummary[];
  let c: ChainClients;
  try {
    c = clientsFor(key);
    tokens = await listTokens(key);
  } catch {
    return { ...base, status: "unread", note: "Unread: the token list did not load", rows: [], totals: UNREAD_TOTALS };
  }
  if (!tokens.length) return { ...base, status: "none", note: "No launches yet", rows: [], totals: empty };

  let lockers: Address[], routerList: Address[];
  try {
    ({ lockers, routers: routerList } = await lockersOf(c));
  } catch {
    return { ...base, status: "unread", note: "Unread: a legacy pad's locker did not answer", rows: [], totals: UNREAD_TOTALS };
  }

  // Quote decimals: the chain's own table, else read.
  const quoteMeta = new Map<string, { symbol: string; decimals: number | null }>();
  for (const t of tokens) {
    if (!isAddr(t.quote) || quoteMeta.has(t.quote.toLowerCase())) continue;
    const q = quotesFor(cfg).find((x) => same(x.address, t.quote));
    quoteMeta.set(t.quote.toLowerCase(), { symbol: t.quoteSymbol || q?.symbol || cfg.baseSymbol, decimals: q?.decimals ?? null });
  }

  // ── round 1: lockers' terms, every lockable token's position in every locker, vaults ──────
  const calls: Call[] = [];
  const capIdx = lockers.map((l) => {
    const i = calls.length;
    calls.push(
      { address: l, abi: lockerAbi, functionName: "creatorFeeBps" },
      { address: l, abi: lockerAbi, functionName: "platformShareBps" },
      { address: l, abi: lockerAbi, functionName: "protocolFeeRecipient" },
      { address: l, abi: lockerAbi, functionName: "escrowedOf", args: [ZERO, ZERO] },
    );
    return i;
  });
  const routerOk = isAddr(c.addr.router);
  const routerIdx = calls.length;
  if (routerOk) {
    calls.push(
      { address: c.addr.router, abi: routerAbi, functionName: "escrowedOf", args: [ZERO, ZERO] },
      { address: c.addr.router, abi: routerAbi, functionName: "platformRecipient" },
    );
  }
  const decIdx = new Map<string, number>();
  for (const [q, m] of quoteMeta) {
    if (m.decimals !== null) continue;
    decIdx.set(q, calls.length);
    calls.push({ address: q as Address, abi: erc20Abi, functionName: "decimals" });
  }
  const onCurve = (t: TokenSummary) => t.mode === "CURVE" && !t.graduated;
  const v2Pair = (t: TokenSummary) => (t.mode === "V2PAIR" || (t.mode === "CURVE" && t.gradV2)) && !onCurve(t);
  const posIdx = new Map<string, number>();
  const vaultIdx = new Map<string, number>();
  const treasuryIdx = new Map<string, number>();
  const hookIdx = new Map<string, number>();
  const hookOf = (t: TokenSummary) => (isAddr(t.pool) && ARC_FEE_HOOKS.includes(t.pool.toLowerCase()) ? (t.pool as Address) : null);
  for (const t of tokens) {
    const tk = t.address as Address;
    const hk = hookOf(t);
    if (hk) {
      hookIdx.set(t.address, calls.length);
      calls.push({ address: hk, abi: hookFeesAbi, functionName: "feesOf", args: [tk] });
    }
    if (!onCurve(t) && !v2Pair(t) && t.lpMode === "lock") {
      posIdx.set(t.address, calls.length);
      for (const l of lockers) calls.push({ address: l, abi: lockerAbi, functionName: "positionOf", args: [tk] });
      // pad v3.1+: who receives the creator's LP share (reassigned / community). Absent = the creator.
      for (const l of lockers) calls.push({ address: l, abi: lockerAbi, functionName: "receiverOf", args: [tk] });
    }
    if (isAddr(t.vault) && isAddr(t.quote)) {
      vaultIdx.set(t.address, calls.length);
      const v = t.vault as Address;
      calls.push(
        { address: tk, abi: erc20Abi, functionName: "balanceOf", args: [v] },
        { address: t.quote as Address, abi: erc20Abi, functionName: "balanceOf", args: [v] },
        ...(["reservedQuote", "reservedReward", "rewardAsset", "rewardToken", "taxTokenToHolders", "holdersBps", "marketingBps"] as const).map((fn) => ({ address: v, abi: vaultAbi, functionName: fn })),
      );
    }
    treasuryIdx.set(t.address, calls.length);
    calls.push({ address: tk, abi: erc20Abi, functionName: "treasury" });
  }

  let r1: Res[];
  try {
    r1 = await multi(c, calls);
  } catch {
    return { ...base, status: "unread", note: "Unread: the chain did not answer", rows: [], totals: UNREAD_TOTALS };
  }

  const caps: LockerCaps[] = lockers.map((l, k) => {
    const i = capIdx[k];
    return {
      address: l,
      creatorFeeBps: ok(r1[i]) ? Number(r1[i].result) : -1,
      // absent on lockers deployed before the platform share existed: those pay it as 0
      platformShareBps: ok(r1[i + 1]) ? Number(r1[i + 1].result) : 0,
      protocolFeeRecipient: ok(r1[i + 2]) ? String(r1[i + 2].result) : "",
      escrow: ok(r1[i + 3]),
    };
  });
  const routerEscrow = routerOk && ok(r1[routerIdx]);
  const routerPlatform = routerOk && ok(r1[routerIdx + 1]) ? String(r1[routerIdx + 1].result) : "";
  for (const [q, i] of decIdx) {
    const m = quoteMeta.get(q)!;
    if (ok(r1[i])) m.decimals = Number(r1[i].result);
  }
  base.facts.push(
    ...caps.map((k, n) => `${n === 0 ? "Locker" : `Legacy locker ${n}`} ${k.address.slice(0, 6)}…${k.address.slice(-4)}: ${k.creatorFeeBps >= 0 ? `${k.creatorFeeBps / 100}% of LP fees to the creator` : "terms unread"}${k.platformShareBps ? `, platform takes ${k.platformShareBps / 100}% of that` : ""}${k.escrow ? ", has fee escrow" : ", no fee escrow"}`),
    routerOk ? (routerEscrow ? "Router has fee escrow" : "Router has no fee escrow") : "",
  );
  base.facts = base.facts.filter(Boolean);

  // Prices: the token's own (the feed's), the quote's (shared reference).
  const quoteUsdMemo = new Map<string, number | null>();
  await Promise.all([...quoteMeta.keys()].map(async (q) => {
    const info = await quoteAssetUsdInfo(cfg.chainId, q, quoteMeta.get(q)!.symbol).catch(() => null);
    // `live: false` is the fixed anchor or a stale cache: a constant, not a price. Unread instead.
    quoteUsdMemo.set(q, info && info.live && info.usd > 0 ? info.usd : null);
  }));

  // ── round 2: each held position's pool state, the receiver, escrow entries ─────────────────
  type Recv = readonly [string, number, string, number, string];
  interface Held { t: TokenSummary; cap: LockerCaps; pool: Address; tl: number; tu: number; creator: string; withdrawn: boolean; recv: Recv | null }
  const held = new Map<string, Held | "none" | "unread">();
  for (const t of tokens) {
    const i = posIdx.get(t.address);
    if (i === undefined) continue;
    let found: Held | null = null;
    let unread = false;
    lockers.forEach((_, k) => {
      const r = r1[i + k];
      if (!ok(r)) { unread = true; return; }
      const p = r.result as readonly [string, number, number, string, bigint, boolean, boolean];
      const rv = r1[i + lockers.length + k];
      if (p[5] && !found) found = { t, cap: caps[k], pool: getAddress(p[0]), tl: Number(p[1]), tu: Number(p[2]), creator: p[3], withdrawn: p[6], recv: ok(rv) ? (rv.result as Recv) : null };
    });
    held.set(t.address, found ?? (unread ? "unread" : "none"));
  }
  const calls2: Call[] = [];
  const poolIdx = new Map<string, number>();
  const escIdx = new Map<string, { i: number; n: number; who: ("creator" | "platform")[]; assets: string[]; holders: string[]; contracts: string[]; kinds: ("locker" | "router")[] }>();
  for (const [addr, h] of held) {
    if (typeof h === "string" || h.withdrawn) continue;
    const key = keccak256(encodePacked(["address", "int24", "int24"], [h.cap.address, h.tl, h.tu]));
    poolIdx.set(addr, calls2.length);
    calls2.push(
      { address: h.pool, abi: poolAbi, functionName: "positions", args: [key] },
      { address: h.pool, abi: poolAbi, functionName: "slot0" },
      { address: h.pool, abi: poolAbi, functionName: "feeGrowthGlobal0X128" },
      { address: h.pool, abi: poolAbi, functionName: "feeGrowthGlobal1X128" },
      { address: h.pool, abi: poolAbi, functionName: "ticks", args: [h.tl] },
      { address: h.pool, abi: poolAbi, functionName: "ticks", args: [h.tu] },
      { address: h.pool, abi: poolAbi, functionName: "token0" },
    );
  }
  for (const t of tokens) {
    const h = held.get(t.address);
    const tre = treasuryIdx.get(t.address)!;
    const treasury = ok(r1[tre]) ? String(r1[tre].result) : "";
    const entries: { holder: string; who: "creator" | "platform"; asset: string; contract: Address }[] = [];
    if (h && typeof h !== "string" && h.cap.escrow) {
      for (const asset of [t.address, t.quote]) {
        // escrow is booked to the fee's payee: the reassigned receiver when there is one
        entries.push({ holder: h.recv && isAddr(h.recv[0]) ? h.recv[0] : h.creator, who: "creator", asset, contract: h.cap.address });
        if (isAddr(h.cap.protocolFeeRecipient)) entries.push({ holder: h.cap.protocolFeeRecipient, who: "platform", asset, contract: h.cap.address });
      }
    }
    if (routerEscrow && isAddr(t.quote)) {
      if (isAddr(treasury)) entries.push({ holder: treasury, who: "creator", asset: t.quote, contract: c.addr.router });
      if (isAddr(routerPlatform)) entries.push({ holder: routerPlatform, who: "platform", asset: t.quote, contract: c.addr.router });
    }
    if (!entries.length) continue;
    escIdx.set(t.address, { i: calls2.length, n: entries.length, who: entries.map((e) => e.who), assets: entries.map((e) => e.asset), holders: entries.map((e) => e.holder), contracts: entries.map((e) => e.contract), kinds: entries.map((e) => (same(e.contract, c.addr.router) ? "router" : "locker")) });
    for (const e of entries) calls2.push({ address: e.contract, abi: lockerAbi, functionName: "escrowedOf", args: [e.holder as Address, e.asset as Address] });
  }
  // Arc hook launches: the split vault (= the token's treasury) the hook pays the creator's cut into.
  const splitIdx = new Map<string, { i: number; vault: Address }>();
  for (const t of tokens) {
    if (!hookIdx.has(t.address) || !isAddr(t.quote)) continue;
    const tre = r1[treasuryIdx.get(t.address)!];
    if (!ok(tre) || !isAddr(tre.result)) continue;
    const v = getAddress(String(tre.result));
    splitIdx.set(t.address, { i: calls2.length, vault: v });
    calls2.push(
      { address: t.address as Address, abi: erc20Abi, functionName: "balanceOf", args: [v] },
      { address: t.quote as Address, abi: erc20Abi, functionName: "balanceOf", args: [v] },
      { address: v, abi: splitVaultAbi, functionName: "reserved", args: [0n] },
      { address: v, abi: splitVaultAbi, functionName: "reserved", args: [1n] },
      { address: v, abi: splitVaultAbi, functionName: "owedTotal", args: [0n] },
      { address: v, abi: splitVaultAbi, functionName: "owedTotal", args: [1n] },
      ...(["holdersBps", "marketingBps", "totalShares", "creator", "payee", "marketing"] as const).map((fn) => ({ address: v, abi: splitVaultAbi, functionName: fn })),
    );
  }
  let r2: Res[] | null = null;
  try {
    r2 = await multi(c, calls2);
  } catch {
    r2 = null; // every row that needed round 2 reads as Unread below
  }

  const hookEarned = new Map<string, { amounts: FeeAmount[]; usd: number | null }>();
  const rows: FeeRow[] = tokens.map((t) => {
    const q = t.quote.toLowerCase();
    const qm = quoteMeta.get(q);
    const qDec = qm?.decimals ?? null;
    const qSym = qm?.symbol ?? t.quoteSymbol;
    const qUsd = quoteUsdMemo.get(q) ?? null;
    // the feed's price rides on the quote's USD reference: an anchored one is not a price
    const tUsd = t.priceUsd > 0 && !t.unread.includes(UNREAD_QUOTE_USD) ? t.priceUsd : null;
    const unread: string[] = [];
    const payees: string[] = []; // creator-fee recipients besides the creator (creator-fees card)
    const unitUsd = (asset: string) => (same(asset, t.address) ? tUsd : same(asset, t.quote) ? qUsd : null);
    const decOf = (asset: string) => (same(asset, t.address) ? 18 : same(asset, t.quote) ? qDec : null);
    const symOf = (asset: string) => (same(asset, t.address) ? t.symbol : same(asset, t.quote) ? qSym : "?");
    if (qDec === null) unread.push(`${qSym} decimals`);

    // ── LP ──
    let lp: LpFees = { state: "none", venue: "", locker: "", amounts: [], usd: { creator: 0, platform: 0, holders: 0 }, splitNote: "" };
    if (onCurve(t)) lp = { ...lp, state: "on-curve", venue: "curve", note: "No LP yet. Curve fees are paid on each trade." };
    else if (v2Pair(t)) lp = { ...lp, state: "in-pool", venue: "v2", note: "v2 LP fees compound in the pair. They can't be claimed separately." };
    else if (t.lpToPlatform) lp = { ...lp, state: "platform-lock", venue: "", note: `LP locked until ${new Date(t.lockUnlockTime * 1000).toISOString().slice(0, 10)}, then released to the platform owner.` };
    else if (hookIdx.has(t.address)) lp = { ...lp, state: "trade-fee", venue: "", note: "The LP is locked forever in the venue. The creator earns a fee on every trade, paid into the launch's split vault." };
    else if (t.lpMode === "burn") lp = { ...lp, state: "burned", venue: "v3", note: "LP sits at the dead address. Its fees can never be collected." };
    else {
      const h = held.get(t.address);
      if (h === "unread" || h === undefined) {
        lp = { ...lp, state: "unread", usd: { creator: null, platform: null, holders: null } };
        unread.push("lock position");
      } else if (h === "none") {
        lp = { ...lp, state: "none", note: "No position for this token in this chain's lockers." };
      } else if (h.withdrawn) {
        lp = { ...lp, state: "withdrawn", venue: "v3", locker: h.cap.address };
      } else {
        const i = poolIdx.get(t.address)!;
        const core = r2 ? r2.slice(i, i + 7) : [];
        if (!r2 || core.some((x) => !ok(x)) || h.cap.creatorFeeBps < 0 || qDec === null) {
          lp = { ...lp, state: "unread", venue: "v3", locker: h.cap.address, usd: { creator: null, platform: null, holders: null } };
          unread.push("pool fee state");
        } else {
          const pos = core[0].result as readonly [bigint, bigint, bigint, bigint, bigint];
          const s0 = core[1].result as readonly [bigint, number];
          const lo = core[4].result as readonly [bigint, bigint, bigint, bigint];
          const hi = core[5].result as readonly [bigint, bigint, bigint, bigint];
          const token0 = String(core[6].result);
          const { owed0, owed1 } = v3OwedFees(
            { liquidity: pos[0], feeGrowthInside0LastX128: pos[1], feeGrowthInside1LastX128: pos[2], tokensOwed0: pos[3], tokensOwed1: pos[4] },
            { tick: Number(s0[1]), feeGrowthGlobal0X128: core[2].result as bigint, feeGrowthGlobal1X128: core[3].result as bigint, lowerOutside0: lo[2], lowerOutside1: lo[3], upperOutside0: hi[2], upperOutside1: hi[3] },
            h.tl, h.tu,
          );
          const a0 = token0, a1 = same(token0, t.address) ? t.quote : t.address;
          // receiverOf: community mode sends the creator share to holders; absent = the creator
          const mode = h.recv ? Number(h.recv[1]) : 0;
          const creatorTo = mode === 2 ? "community" : mode === 1 ? "reassigned" : "creator";
          let cUsd: number | null = 0, pUsd: number | null = 0;
          const amounts: FeeAmount[] = [], creatorAmounts: FeeAmount[] = [];
          if (h.recv) for (const r of [h.recv[0], h.recv[2]]) if (isAddr(r)) payees.push(r);
          for (const [asset, raw] of [[a0, owed0], [a1, owed1]] as const) {
            const d = decOf(asset) ?? 18;
            amounts.push(amount(asset, symOf(asset), d, raw, unitUsd(asset)));
            const sp = evmLockerSplit(raw, h.cap.creatorFeeBps, h.cap.platformShareBps);
            creatorAmounts.push(amount(asset, symOf(asset), d, creatorTo === "community" ? 0n : sp.creator, unitUsd(asset)));
            cUsd = sumUsd([cUsd, rawUsd(sp.creator, d, unitUsd(asset))]);
            pUsd = sumUsd([pUsd, rawUsd(sp.platform, d, unitUsd(asset))]);
          }
          if (cUsd === null || pUsd === null) unread.push(`USD price of ${amounts.filter((a) => a.usd === null).map((a) => a.symbol).join(", ")}`);
          const cPct = (h.cap.creatorFeeBps * (10_000 - h.cap.platformShareBps)) / 1e6;
          lp = {
            state: "ok", venue: "v3", locker: h.cap.address, amounts,
            usd: creatorTo === "community" ? { creator: 0, platform: pUsd, holders: cUsd } : { creator: cUsd, platform: pUsd, holders: 0 },
            splitNote: `${+cPct.toFixed(2)}% creator, ${+(100 - cPct).toFixed(2)}% platform`,
            creatorTo,
            collect: { kind: "evm", chainId: cfg.chainId, to: h.cap.address, fn: "collectFees", args: [getAddress(t.address)] },
            creatorAmounts,
          };
        }
      }
    }

    // ── vault: creator tax not distributed, holder rewards not claimed ──
    const creator: CreatorHeld = { vault: null, holdersUnclaimed: null, escrow: null };
    const vi = vaultIdx.get(t.address);
    if (vi !== undefined) {
      const v = r1.slice(vi, vi + 9);
      if (!ok(v[0]) || !ok(v[1]) || !ok(v[2]) || qDec === null) {
        creator.vault = { address: t.vault, amounts: [], usd: null, creatorUsd: null, distribute: false };
        unread.push("rewards vault");
      } else {
        const tokBal = v[0].result as bigint, quoBal = v[1].result as bigint, resQ = v[2].result as bigint;
        // the reward bucket arrived after the first vaults: absent = empty
        const resR = ok(v[3]) ? (v[3].result as bigint) : 0n;
        const ra = ok(v[4]) ? String(v[4].result) : ZERO;
        const rt = ok(v[5]) ? String(v[5].result) : ZERO;
        const toHolders = ok(v[6]) ? Boolean(v[6].result) : false;
        const hBps = ok(v[7]) ? Number(v[7].result) : 0, mBps = ok(v[8]) ? Number(v[8].result) : 0;
        const tok = tokBal - (same(ra, t.address) ? resR : 0n);
        const quo = quoBal - resQ - (same(ra, t.quote) ? resR : 0n);
        const tokCreator = tok - (tok * BigInt(mBps)) / 10_000n - (isAddr(rt) && toHolders ? (tok * BigInt(hBps)) / 10_000n : 0n);
        const quoCreator = quo - (quo * BigInt(mBps + hBps)) / 10_000n;
        const amounts = [amount(t.address, t.symbol, 18, tok, tUsd), amount(t.quote, qSym, qDec, quo, qUsd)];
        creator.vault = {
          address: t.vault, amounts,
          usd: sumUsd(amounts.map((a) => a.usd)),
          creatorUsd: sumUsd([rawUsd(tokCreator, 18, tUsd), rawUsd(quoCreator, qDec, qUsd)]),
          distribute: tok > 0n || quo > 0n,
          creatorAmounts: [amount(t.address, t.symbol, 18, tokCreator > 0n ? tokCreator : 0n, tUsd), amount(t.quote, qSym, qDec, quoCreator > 0n ? quoCreator : 0n, qUsd)],
        };
        if (creator.vault.usd === null) unread.push("USD price of the vault's tokens");
        const hold: FeeAmount[] = [amount(t.quote, qSym, qDec, resQ, qUsd)];
        if (resR > 0n) {
          const d = decOf(ra);
          hold.push(amount(ra, symOf(ra), d ?? 18, resR, d === null ? null : unitUsd(ra)));
        }
        creator.holdersUnclaimed = { amounts: hold, usd: sumUsd(hold.map((a) => a.usd)) };
      }
    }

    // ── Arc hook launch: the creator's trade-fee cut not paid out of the split vault yet ──
    const hi = hookIdx.get(t.address);
    const si = splitIdx.get(t.address);
    if (hi !== undefined) {
      const f = ok(r1[hi]) ? (r1[hi].result as readonly bigint[]) : null;
      const v = si && r2 ? r2.slice(si.i, si.i + 12) : null;
      if (!f || !si || !v || v.slice(0, 9).some((x) => !ok(x)) || qDec === null) {
        creator.vault = { address: si?.vault ?? "", amounts: [], usd: null, creatorUsd: null, distribute: false };
        unread.push("split vault");
      } else {
        const n = (k: number) => v[k].result as bigint;
        const hBps = BigInt(Number(v[6].result)), mBps = BigInt(Number(v[7].result));
        const holdersAccrue = n(8) >= SPLIT_MIN_ACCRUE_SHARES;
        const payee = ok(v[10]) ? String(v[10].result) : ZERO;
        const to = isAddr(payee) ? payee : String(v[9].result);
        const mktToCreator = ok(v[11]) && same(String(v[11].result), to);
        // what distribute() would split now: the vault's free balance + the hook's escrow for the vault
        const fresh = (bal: bigint, reservedRaw: bigint, owedRaw: bigint, pending: bigint) => (bal > reservedRaw + owedRaw ? bal - reservedRaw - owedRaw : 0n) + pending;
        const quo = fresh(n(1), n(2), n(4), f[7]);
        const tok = fresh(n(0), n(3), n(5), f[5]);
        const creatorPart = (amt: bigint) => {
          const mkt = (amt * mBps) / 10_000n;
          const hol = holdersAccrue ? (amt * hBps) / 10_000n : 0n;
          return amt - mkt - hol + (mktToCreator ? mkt : 0n);
        };
        const amounts = [amount(t.address, t.symbol, 18, tok, tUsd), amount(t.quote, qSym, qDec, quo, qUsd)];
        creator.vault = {
          address: si.vault, amounts,
          usd: sumUsd(amounts.map((a) => a.usd)),
          creatorUsd: sumUsd([rawUsd(creatorPart(tok), 18, tUsd), rawUsd(creatorPart(quo), qDec, qUsd)]),
          distribute: tok > 0n || quo > 0n,
          creatorAmounts: [amount(t.address, t.symbol, 18, creatorPart(tok), tUsd), amount(t.quote, qSym, qDec, creatorPart(quo), qUsd)],
        };
        payees.push(to);
        if (creator.vault.usd === null) unread.push("USD price of the vault's tokens");
        const hold = [amount(t.quote, qSym, qDec, n(2), qUsd), amount(t.address, t.symbol, 18, n(3), tUsd)];
        creator.holdersUnclaimed = { amounts: hold, usd: sumUsd(hold.map((a) => a.usd)) };
        // lifetime: the hook's own cumulative creator-side cut (before the vault's holder / marketing split)
        const earned = [amount(t.quote, qSym, qDec, f[3], qUsd), amount(t.address, t.symbol, 18, f[1], tUsd)];
        hookEarned.set(t.address, { amounts: earned, usd: sumUsd(earned.map((a) => a.usd)) });
      }
    }

    // ── F-1 escrow entries ──
    let platEscrow: FeeRow["platform"]["escrow"] = null;
    const ei = escIdx.get(t.address);
    if (ei) {
      const cAmts: FeeAmount[] = [], pAmts: FeeAmount[] = [];
      const cEntries: EscrowEntry[] = [];
      let bad = !r2;
      for (let k = 0; k < ei.n && r2; k++) {
        const x = r2[ei.i + k];
        if (!ok(x)) { bad = true; continue; }
        const raw = x.result as bigint;
        if (raw === 0n) continue;
        const a = ei.assets[k];
        const d = decOf(a) ?? 18;
        (ei.who[k] === "creator" ? cAmts : pAmts).push(amount(a, symOf(a), d, raw, unitUsd(a)));
        if (ei.who[k] === "creator") cEntries.push({ ...amount(a, symOf(a), d, raw, unitUsd(a)), contract: ei.contracts[k], holder: ei.holders[k], kind: ei.kinds[k] });
      }
      if (bad) unread.push("fee escrow");
      creator.escrow = { amounts: cAmts, usd: bad ? null : sumUsd(cAmts.map((a) => a.usd)), entries: cEntries };
      platEscrow = { amounts: pAmts, usd: bad ? null : sumUsd(pAmts.map((a) => a.usd)) };
    }

    const creatorUsd = sumUsd([lp.usd.creator, creator.vault?.creatorUsd ?? 0, creator.escrow?.usd ?? 0]);
    const platformUsd = sumUsd([lp.usd.platform, platEscrow?.usd ?? 0]);
    const totalUsd = sumUsd([lp.usd.creator, lp.usd.platform, lp.usd.holders, creator.vault?.usd ?? 0, creator.holdersUnclaimed?.usd ?? 0, creator.escrow?.usd ?? 0, platEscrow?.usd ?? 0]);
    return {
      chain: key, token: t.address, symbol: t.symbol, name: t.name, href: `/token/${t.address}?chain=${key}`,
      lp, creator, platform: { lpUsd: lp.usd.platform, escrow: platEscrow }, creatorUsd, platformUsd, totalUsd, unread,
      creatorAddress: t.creator, paid: PAID_PENDING, payees,
    };
  });

  // ── paid to date: the incremental log indexer (lib/server/feeHistory.ts) ──
  const watch: EvmWatch = {
    lockers, routers: routerList,
    tokens: tokens.map((t) => {
      const tre = treasuryIdx.get(t.address)!;
      return { token: t.address, pool: !onCurve(t) && isAddr(t.pool) ? t.pool : "", quote: t.quote, treasury: ok(r1[tre]) ? String(r1[tre].result) : "", vault: isAddr(t.vault) ? t.vault : "" };
    }),
  };
  let hv: HistView | null = null;
  try {
    hv = HISTORY_ON ? await evmHistory(c, watch) : null;
  } catch {
    hv = null;
  }
  for (const row of rows) {
    const e = hookEarned.get(row.token);
    if (e) row.paid = { state: "synced", progress: 1, creator: e.amounts, creatorUsd: e.usd, platformLp: [], platformLpUsd: 0, note: "Creator's cut of the trade fee to date, before the vault's holder / marketing split. Valued at today's prices." };
  }
  for (const row of HISTORY_ON ? rows : []) {
    if (hookIdx.has(row.token)) continue;
    const t = tokens.find((x) => x.address === row.token)!;
    const watched = isAddr(watch.tokens.find((w) => w.token === t.address)?.pool) || isAddr(t.vault);
    if (!watched) { row.paid = { ...PAID_NONE, note: "Nothing to pay out yet: no LP and no vault." }; continue; }
    if (!hv) { row.paid = { ...PAID_PENDING, state: "unread" }; continue; }
    if (!hv.synced || !hv.state) { row.paid = { ...PAID_PENDING, progress: hv.progress }; continue; }
    const h = held.get(t.address);
    const cap = h && typeof h !== "string" ? h.cap : caps[0];
    const qMeta = quoteMeta.get(t.quote.toLowerCase());
    const qDec = qMeta?.decimals ?? null;
    const qUsd = quoteUsdMemo.get(t.quote.toLowerCase()) ?? null;
    const tUsd = t.priceUsd > 0 && !t.unread.includes(UNREAD_QUOTE_USD) ? t.priceUsd : null;
    if (qDec === null || !cap || cap.creatorFeeBps < 0) { row.paid = { ...PAID_PENDING, state: "unread" }; continue; }
    const p = evmPaidOf(hv.state, t.address, t.quote, (a) => evmLockerSplit(a, cap.creatorFeeBps, cap.platformShareBps));
    const creatorAmts = [amount(t.quote, qMeta?.symbol ?? t.quoteSymbol, qDec, p.creatorQuote, qUsd), amount(t.address, t.symbol, 18, p.creatorToken, tUsd)];
    const platAmts = [amount(t.quote, qMeta?.symbol ?? t.quoteSymbol, qDec, p.platformQuote, qUsd), amount(t.address, t.symbol, 18, p.platformToken, tUsd)];
    const parts: string[] = [];
    if (p.parts.lpQuote || p.parts.lpToken) parts.push("LP fee share");
    if (p.parts.vaultQuote || p.parts.vaultToken) parts.push("vault payouts");
    if (p.parts.taxQuote || p.parts.taxToken) parts.push("tax paid to the creator directly");
    row.paid = {
      state: "synced", progress: 1, creator: creatorAmts, creatorUsd: sumUsd(creatorAmts.map((a) => a.usd)), platformLp: platAmts, platformLpUsd: sumUsd(platAmts.map((a) => a.usd)),
      note: `${parts.length ? parts.join(" + ") : "Nothing paid yet"}. Valued at today's prices.`,
    };
  }
  base.history = !HISTORY_ON ? NO_HISTORY : !hv
    ? { state: "unread", progress: 0, note: "History unread" }
    : hv.synced
      ? { state: "synced", progress: 1, note: `History synced to block ${hv.head}` }
      : { state: "syncing", progress: hv.progress, note: `Syncing (${Math.floor(hv.progress * 100)}% of history)${hv.error ? `. Last error: ${hv.error}` : ""}` };
  const totals = chainTotals(rows);
  const status = totals.unreadRows ? (totals.unreadRows === rows.length ? "unread" : "partial") : "ok";
  return { ...base, status, note: totals.unreadRows ? `${totals.unreadRows} of ${rows.length} tokens have a part unread` : `${rows.length} token${rows.length === 1 ? "" : "s"}`, rows, totals };
}

// ── Starknet: STARKPad lockers (v3/v4/v5, fee locker) and the curve pad ──────────────────────────

async function starknetFees(): Promise<ChainFees> {
  const base: Omit<ChainFees, "status" | "note" | "rows" | "totals"> = { chain: "starknet", label: "Starknet", facts: [] as string[], historyEnabled: HISTORY_ON, history: NO_HISTORY, at: Date.now() };
  const empty = EMPTY_TOTALS;
  const [{ listLaunches }, { rewardsInfo }, { quoteUsd }, curveMod, { snCall }, { hexFelt, snAddress, sameAddress }, { EKUBO, LAUNCH_QUOTES, MAX_TICK }] = await Promise.all([
    import("./starknet/launches"), import("./starknet/rewards"), import("./starknet/prices"), import("./starknet/curve"),
    import("./starknet/rpc"), import("../starknet/encode"), import("../starknet/constants"),
  ]);
  let launches: Awaited<ReturnType<typeof listLaunches>>;
  try {
    launches = await listLaunches(500);
  } catch {
    return { ...base, status: "unread", note: "Unread: the launch list did not load", rows: [], totals: UNREAD_TOTALS };
  }
  const curveList = await curveMod.curveIndex().catch(() => null);
  if (curveList === null) base.facts.push("Curve pad launches unread");
  const priceMemo = new Map<string, Promise<number | null>>();
  const price = (asset: string, decimals: number) => {
    const k = snAddress(asset);
    let p = priceMemo.get(k);
    if (!p) { p = quoteUsd(k, decimals).then((u) => (u > 0 ? u : null), () => null); priceMemo.set(k, p); }
    return p;
  };
  const qInfo = (addr: string) => LAUNCH_QUOTES.find((x) => sameAddress(x.address, addr));

  const lockerRows = await mapLimited(launches, 3, async (l): Promise<FeeRow> => {
    const unread: string[] = [];
    const href = starknetTokenHref(l.token);
    const qm = qInfo(l.quote);
    const qDec = qm?.decimals ?? 18;
    const qSym = l.quoteSymbol || qm?.symbol || "quote";
    const row = (lp: LpFees, creator: CreatorHeld): FeeRow => {
      const creatorUsd = sumUsd([lp.usd.creator, creator.vault?.creatorUsd ?? 0]);
      const platformUsd = lp.usd.platform;
      const totalUsd = sumUsd([lp.usd.creator, lp.usd.platform, lp.usd.holders, creator.holdersUnclaimed?.usd ?? 0]);
      return { chain: "starknet", token: l.token, symbol: l.symbol, name: l.name, href, lp, creator, platform: { lpUsd: lp.usd.platform, escrow: null }, creatorUsd, platformUsd, totalUsd, unread, creatorAddress: l.creator, paid: PAID_PENDING };
    };
    const blankCreator: CreatorHeld = { vault: null, holdersUnclaimed: null, escrow: null };
    if (l.version !== 2) {
      // v1: the Ekubo position NFT went to the lock address, which no one can ever call from
      return row({ state: "burned", venue: "ekubo", locker: "", amounts: [], usd: { creator: 0, platform: 0, holders: 0 }, splitNote: "", note: "LP NFT sits at the lock address. Its fees can never be collected." }, blankCreator);
    }
    const info = await rewardsInfo(l.token).catch(() => undefined);
    if (info === undefined) {
      unread.push("locker position");
      return row({ state: "unread", venue: "ekubo", locker: l.locker ?? "", amounts: [], usd: { creator: null, platform: null, holders: null }, splitNote: "" }, blankCreator);
    }
    // The chain answered: this token is not a registered STARKPad v2 launch (a record the chain
    // does not back). A reading, not a failure.
    if (info === null) return row({ state: "none", venue: "ekubo", locker: "", amounts: [], usd: { creator: 0, platform: 0, holders: 0 }, splitNote: "", note: "Not registered in a STARKPad locker on chain." }, blankCreator);
    const [tUsd, qUsd] = await Promise.all([price(l.token, 18), price(info.quote.address, info.quote.decimals)]);
    const poolFee = BigInt(l.pool.fee);
    const fl = !!info.onchainFee;
    // v7: the launch's own split (get_split, fixed at launch): creator / marketing / buyback are no longer "the rest"
    const sp = info.split;
    const v7 = sp.creatorBps !== undefined ? { buybackBps: sp.buybackBps ?? 0, marketingBps: sp.marketingBps ?? 0, creatorBps: sp.creatorBps } : undefined;
    const common = { poolFeeX128: poolFee, taxBps: info.tax.bps, burnBps: info.tax.burnBps, platformBps: info.split.platformBps, holdersBps: info.split.holdersBps, feeLocker: fl, creatorCommunity: info.shares.creatorCommunity, taxCommunity: info.shares.taxCommunity, ...(v7 ? { v7 } : {}) };
    const pq = BigInt(info.pending.quote), pt = BigInt(info.pending.token);
    const sq = starknetSplit(pq, { ...common, side: "quote" });
    const st = starknetSplit(pt, { ...common, side: "token" });
    const d = info.quote.decimals;
    const usd = {
      creator: sumUsd([rawUsd(sq.creator, d, qUsd), rawUsd(st.creator, 18, tUsd)]),
      platform: sumUsd([rawUsd(sq.platform, d, qUsd), rawUsd(st.platform, 18, tUsd)]),
      holders: sumUsd([rawUsd(sq.holders, d, qUsd), rawUsd(st.holders, 18, tUsd)]),
    };
    if (usd.creator === null || usd.platform === null || usd.holders === null) unread.push("USD price");
    const amounts = [amount(info.quote.address, info.quote.symbol || qSym, d, pq, qUsd), amount(l.token, l.symbol, 18, pt, tUsd)];
    const plat = fl ? `${info.split.platformBps / 100}% of the pool fee to the platform` : `${info.split.platformBps / 100}% platform`;
    const lp: LpFees = {
      state: "ok", venue: "ekubo", locker: info.shares.locker, amounts, usd,
      splitNote: v7
        ? `${plat}${info.tax.bps ? `, ${info.tax.bps / 100}% tax to the creator` : ""}; of the rest: ${sp.holdersBps / 100}% holders, ${v7.buybackBps / 100}% buyback-and-burn, ${v7.marketingBps / 100}% marketing${v7.marketingBps && sp.marketingWallet ? ` (${sp.marketingWallet.slice(0, 6)}…${sp.marketingWallet.slice(-4)})` : ""}, ${v7.creatorBps / 100}% creator`
        : `${plat}${info.tax.bps ? `, ${info.tax.bps / 100}% tax to the creator` : ""}, ${info.split.holdersBps / 100}% of the rest to holders`,
      creatorTo: info.shares.creatorCommunity ? "community" : "creator",
      collect: { kind: "starknet", calls: info.calls.collect },
      note: "Ekubo keeps 20% at collection. These are the amounts that arrive.",
      creatorAmounts: [amount(info.quote.address, info.quote.symbol || qSym, d, sq.creator, qUsd), amount(l.token, l.symbol, 18, st.creator, tUsd)],
    };
    // holder rewards deposited in the token and not claimed yet
    const waiting = BigInt(info.totals.deposited) - BigInt(info.totals.claimed);
    const hold = [amount(info.quote.address, info.quote.symbol || qSym, d, waiting > 0n ? waiting : 0n, qUsd)];
    return { ...row(lp, { vault: null, holdersUnclaimed: { amounts: hold, usd: sumUsd(hold.map((a) => a.usd)) }, escrow: null }), payees: [info.shares.creator, info.shares.taxReceiver].filter((a) => !!a && !/^0x0*$/.test(a)) };
  });

  // curve pad launches: on the curve (fees paid per trade, community share accrued) or migrated
  // (a full-range Ekubo position the pad keeps; split lpCreatorShareBps / platform).
  const curveRows = await mapLimited(curveList ?? [], 3, async (e): Promise<FeeRow> => {
    const unread: string[] = [];
    const href = starknetTokenHref(e.token);
    const blank: LpFees = { state: "unread", venue: "curve", locker: "", amounts: [], usd: { creator: null, platform: null, holders: null }, splitNote: "" };
    const done = (lp: LpFees, holdersUnclaimed: CreatorHeld["holdersUnclaimed"]): FeeRow => ({
      chain: "starknet", token: e.token, symbol: e.symbol, name: e.name, href, lp, creator: { vault: null, holdersUnclaimed, escrow: null },
      platform: { lpUsd: lp.usd.platform, escrow: null },
      creatorUsd: lp.usd.creator, platformUsd: lp.usd.platform, totalUsd: sumUsd([lp.usd.creator, lp.usd.platform, lp.usd.holders, holdersUnclaimed?.usd ?? 0]), unread,
      creatorAddress: e.creator, paid: PAID_PENDING,
    });
    const rc = await curveMod.readCurve(e.token).catch(() => undefined);
    if (!rc) { unread.push("curve launch"); return done(blank, null); }
    const qUsd = await price(rc.launch.quote, 18);
    // community share accrued for the current epoch's holders and not claimed
    let hold: CreatorHeld["holdersUnclaimed"] = null;
    if (rc.receivers.epoch > 0) {
      const ep = await snCall(rc.pad, "epoch", [snAddress(e.token), String(rc.receivers.epoch)]).catch(() => null);
      if (!ep) unread.push("community epoch");
      else {
        // Epoch: root, total_weight, accrued u256, claimed u256, ...
        const acc = BigInt(ep[2]) + (BigInt(ep[3]) << 128n), clm = BigInt(ep[4]) + (BigInt(ep[5]) << 128n);
        const a = [amount(rc.launch.quote, "STRK", 18, acc > clm ? acc - clm : 0n, qUsd)];
        hold = { amounts: a, usd: a[0].usd };
      }
    }
    if (!rc.curve.migrated) return done({ ...blank, state: "on-curve", usd: { creator: 0, platform: 0, holders: 0 }, note: "No LP yet. Curve fees are paid on each trade." }, hold);
    try {
      // curve pad v2/v3: the pad's own position in Ekubo Core (lp_position), split by the launch's protocol fee
      const fp = await curveMod.feePadLpFees(e.token, rc.pad, rc.launch.protocolFeeBps);
      if (fp) {
        const tUsd = await price(e.token, 6);
        const cUsd = sumUsd([rawUsd(fp.creatorToken, 6, tUsd), rawUsd(fp.creatorQuote, 18, qUsd)]);
        const pUsd = sumUsd([rawUsd(fp.platformToken, 6, tUsd), rawUsd(fp.platformQuote, 18, qUsd)]);
        if (cUsd === null || pUsd === null) unread.push("USD price");
        const lpCommunity = rc.receivers.lpCommunity;
        return done({
          state: "ok", venue: "ekubo", locker: rc.pad,
          amounts: [amount(rc.launch.quote, "STRK", 18, fp.quoteFees, qUsd), amount(e.token, e.symbol, 6, fp.tokenFees, tUsd)],
          usd: lpCommunity ? { creator: 0, platform: pUsd, holders: cUsd } : { creator: cUsd, platform: pUsd, holders: 0 },
          splitNote: `${rc.launch.protocolFeeBps / 100}% of the volume to the platform, the rest of the pool fee to the creator side`,
          creatorTo: lpCommunity ? "community" : "creator",
          collect: { kind: "starknet", calls: [{ contract_address: hexFelt(BigInt(rc.pad)), entry_point: "collect_lp_fees", calldata: [hexFelt(BigInt(e.token))] }] },
          note: "Collected straight from Ekubo Core: these are the amounts that arrive.",
          creatorAmounts: lpCommunity ? [] : [amount(rc.launch.quote, "STRK", 18, fp.creatorQuote, qUsd), amount(e.token, e.symbol, 6, fp.creatorToken, tUsd)],
        }, hold);
      }
      const k = await snCall(rc.pad, "pool_key", [snAddress(e.token)]);
      const ts = BigInt(k[3]);
      const mag = (BigInt(MAX_TICK) / ts) * ts;
      const ti = await snCall(EKUBO.positions, "get_token_info", [hexFelt(BigInt(rc.launch.lpPositionId)), ...k.slice(0, 5), hexFelt(mag), "0x1", hexFelt(mag), "0x0"]);
      const tokenIs0 = sameAddress(k[0], e.token);
      const { ekuboPayable } = await import("../starknet/lockState"); // Ekubo Positions keeps 20% (audit I-1)
      const f0 = ekuboPayable(BigInt(ti[7])), f1 = ekuboPayable(BigInt(ti[8]));
      const tf = tokenIs0 ? f0 : f1, qf = tokenIs0 ? f1 : f0;
      const tUsd = await price(e.token, 6);
      const sT = curveLpSplit(tf, rc.launch.lpCreatorShareBps), sQ = curveLpSplit(qf, rc.launch.lpCreatorShareBps);
      const cUsd = sumUsd([rawUsd(sT.creator, 6, tUsd), rawUsd(sQ.creator, 18, qUsd)]);
      const pUsd = sumUsd([rawUsd(sT.platform, 6, tUsd), rawUsd(sQ.platform, 18, qUsd)]);
      if (cUsd === null || pUsd === null) unread.push("USD price");
      const lpCommunity = rc.receivers.lpCommunity;
      return done({
        state: "ok", venue: "ekubo", locker: rc.pad,
        amounts: [amount(rc.launch.quote, "STRK", 18, qf, qUsd), amount(e.token, e.symbol, 6, tf, tUsd)],
        usd: lpCommunity ? { creator: 0, platform: pUsd, holders: cUsd } : { creator: cUsd, platform: pUsd, holders: 0 },
        splitNote: `${rc.launch.lpCreatorShareBps / 100}% creator, ${100 - rc.launch.lpCreatorShareBps / 100}% platform`,
        creatorTo: lpCommunity ? "community" : "creator",
        collect: { kind: "starknet", calls: [{ contract_address: hexFelt(BigInt(rc.pad)), entry_point: "collect_lp_fees", calldata: [hexFelt(BigInt(e.token))] }] },
        note: "Ekubo keeps 20% at collection. These are the amounts that arrive.",
        creatorAmounts: lpCommunity ? [] : [amount(rc.launch.quote, "STRK", 18, sQ.creator, qUsd), amount(e.token, e.symbol, 6, sT.creator, tUsd)],
      }, hold);
    } catch {
      unread.push("curve LP fees");
      return done({ ...blank, venue: "ekubo", locker: rc.pad }, hold);
    }
  });

  const rows = [...lockerRows, ...curveRows];

  // ── paid to date: Collected / LpFeesCollected / Trade events, indexed incrementally ──
  const { STARKPAD_LOCKERS, isFeeLocker, isV5Locker } = await import("../starknet/v2");
  const { CURVE, CURVE_V2, CURVE_V3, CURVE_V4 } = await import("../starknet/curvePad");
  const { isV7Locker } = await import("../starknet/v7");
  const contracts: SnContract[] = STARKPAD_LOCKERS.map((a) => ({ address: hexFelt(BigInt(a)), kind: isV7Locker(a) ? "v7" as const : isFeeLocker(a) ? "fee" as const : isV5Locker(a) ? "v5" as const : "v4" as const }));
  if (await curveMod.curveLive().catch(() => false)) contracts.push({ address: hexFelt(BigInt(CURVE.pad)), kind: "curve" });
  if (CURVE_V2 && (await curveMod.curveV2Live().catch(() => false))) contracts.push({ address: hexFelt(BigInt(CURVE_V2.pad)), kind: "curve" });
  if (CURVE_V3 && (await curveMod.curveV3Live().catch(() => false))) contracts.push({ address: hexFelt(BigInt(CURVE_V3.pad)), kind: "curve" });
  if (CURVE_V4 && (await curveMod.curveV4Live().catch(() => false))) contracts.push({ address: hexFelt(BigInt(CURVE_V4.pad)), kind: "curve" });
  const sh = HISTORY_ON ? await starknetHistory(contracts).catch(() => null) : null;
  const canon = (a: string) => "0x" + BigInt(a).toString(16).padStart(64, "0");
  for (const row of HISTORY_ON ? rows : []) {
    if (row.lp.state === "burned" || row.lp.state === "none") { row.paid = PAID_NONE; continue; }
    if (!sh) { row.paid = { ...PAID_PENDING, state: "unread" }; continue; }
    if (!sh.synced || !sh.state) { row.paid = { ...PAID_PENDING, progress: sh.progress }; continue; }
    const k = canon(row.token);
    if (sh.state.undecoded[k]) { row.paid = { ...PAID_PENDING, state: "unread", note: `${sh.state.undecoded[k]} collect events in an unknown layout` }; continue; }
    const [cq, ct, pq, pt] = (sh.state.paid[k] ?? ["0", "0", "0", "0"]).map((x) => BigInt(x));
    const q = row.lp.amounts.find((a) => !sameAddress(a.asset, row.token));
    const tAmt = row.lp.amounts.find((a) => sameAddress(a.asset, row.token));
    const isCurveRow = curveRows.includes(row);
    const qAddr = q?.asset ?? (isCurveRow ? CURVE.quote : launches.find((l) => sameAddress(l.token, row.token))?.quote ?? "");
    const qDec = q?.decimals ?? qInfo(qAddr)?.decimals ?? 18;
    const qUsd = qAddr ? await price(qAddr, qDec) : null;
    const tDec = tAmt?.decimals ?? (isCurveRow ? 6 : 18);
    const tUsd = await price(row.token, tDec);
    const qSym = q?.symbol ?? qInfo(qAddr)?.symbol ?? "quote";
    const creatorAmts = [amount(qAddr, qSym, qDec, cq, qUsd), amount(row.token, row.symbol, tDec, ct, tUsd)];
    const platAmts = [amount(qAddr, qSym, qDec, pq, qUsd), amount(row.token, row.symbol, tDec, pt, tUsd)];
    row.paid = { state: "synced", progress: 1, creator: creatorAmts, creatorUsd: sumUsd(creatorAmts.map((a) => a.usd)), platformLp: platAmts, platformLpUsd: sumUsd(platAmts.map((a) => a.usd)), note: "From the lockers' Collected events. Valued at today's prices." };
  }
  base.history = !HISTORY_ON ? NO_HISTORY : !sh
    ? { state: "unread", progress: 0, note: "History unread" }
    : sh.synced
      ? { state: "synced", progress: 1, note: "History synced" }
      : { state: "syncing", progress: sh.progress, note: `Syncing (${Math.floor(sh.progress * 100)}% of history)${sh.error ? `. Last error: ${sh.error}` : ""}` };
  base.facts.push("Starknet lockers pay out at collect. They hold no creator balance between collections.");
  if (!rows.length) return { ...base, status: curveList === null ? "partial" : "none", note: "No launches yet", rows, totals: empty };
  const totals = chainTotals(rows);
  const status = totals.unreadRows ? (totals.unreadRows === rows.length ? "unread" : "partial") : "ok";
  return { ...base, status, note: totals.unreadRows ? `${totals.unreadRows} of ${rows.length} tokens have a part unread` : `${rows.length} token${rows.length === 1 ? "" : "s"}`, rows, totals };
}

// ── the chain list ─────────────────────────────────────────────────────────────────────────────

export interface FeeChainEntry { key: string; label: string; kind: "evm" | "starknet" | "other"; live: boolean; note?: string }

/** Every chain the fees page lists: live EVM mainnets (Arc first), Starknet, then the rest as
 *  "not live" so the owner sees they were considered rather than forgotten. */
export function feeChains(): FeeChainEntry[] {
  const evm = CHAINS.filter((c) => c.kind !== "move" && c.mainnet === true && isDeployed(c))
    .sort((a, b) => (a.key === "arc-mainnet" ? -1 : b.key === "arc-mainnet" ? 1 : 0))
    .map((c) => ({ key: c.key, label: c.label, kind: "evm" as const, live: true }));
  const sn = STARKNET_LIVE.map((c) => ({ key: c.key, label: c.label, kind: "starknet" as const, live: true }));
  const move = CHAINS.filter((c) => c.kind === "move").map((c) => ({ key: c.key, label: c.label, kind: "other" as const, live: c.mainnet === true, note: c.mainnet === true ? "Market fee balances are not read here yet" : "Testnet only. No mainnet launches." }));
  const near = NEAR_CHAINS.filter((c) => c.network === "mainnet").map((c) => ({ key: c.key, label: c.label, kind: "other" as const, live: nearLive(c), note: nearLive(c) ? "Market fee balances are not read here yet" : "Not live on mainnet" }));
  const stellar = STELLAR_CHAINS.filter((c) => c.network === "mainnet").map((c) => ({ key: c.key, label: c.label, kind: "other" as const, live: stellarLive(c), note: stellarLive(c) ? "Market fee balances are not read here yet" : "Not live on mainnet" }));
  return [...evm, ...sn, ...move, ...near, ...stellar];
}

const compute = async (key: string): Promise<ChainFees> => {
  const entry = feeChains().find((c) => c.key === key);
  if (!entry) throw Object.assign(new Error(`unknown chain: ${key}`), { status: 400, expose: true });
  if (entry.kind === "evm") return evmChainFees(key);
  if (entry.kind === "starknet") return starknetFees();
  const empty = EMPTY_TOTALS;
  return { chain: key, label: entry.label, status: entry.live ? "unread" : "not-live", note: entry.live ? `Unread: ${entry.note}` : "No launches yet", rows: [], totals: entry.live ? UNREAD_TOTALS : empty, facts: entry.note ? [entry.note] : [], historyEnabled: HISTORY_ON, history: NO_HISTORY, at: Date.now() };
};

/** A chain's fees, cached: fresh 45 s, then served stale (and refreshed behind) up to 5 min. */
export const chainFees = swrCache<[], ChainFees>((key) => compute(key), { fresh: 45_000, stale: 300_000, max: 64 });
