import "server-only";
import { erc20Abi, getAddress, parseAbi, parseAbiItem, type Address, type PublicClient } from "viem";
import { arcLaunchersFor, requireChain, ARC_MAINNET_USDC } from "@/lib/chains";
import { quoteMeta } from "@/lib/arcQuoteFees";
import { mirrorUsd } from "./mirrors";
import { clientsFor } from "@/lib/server/client";
import { arcLauncherSummary } from "@/lib/server/arcLauncherRead";
import { launchBlockOf } from "@/lib/server/launchBlock";
import { discoverAnswer } from "@/lib/server/discover";
import { padTrades } from "@/lib/server/tradeIndexer";
import { historyLogs, ARC_HISTORY_SPAN } from "@/lib/server/arcHistory";
import { kvLoad, kvSave, KV_STORAGE_AVAILABLE } from "@/lib/server/kv";

// Every Arc launch that pays holder dividends, with its live numbers in ONE answer (served by
// /api/arc/dividends, driven by the auto-payout keeper). Per token: the creator tax collected (hook
// feesOf), what went to holders and what they claimed (the vault's Distributed / Claimed events, swept
// incrementally from the launch block), what is unclaimed (reserved) and what waits for the next
// distribute; per HOLDER (every address the token's Transfer events ever paid): shares, claimable,
// everything claimed so far and when, and the claim-by date on 90-day vaults; and the recent payout
// activity with who sent each one. Everything is read from the chain; nothing is estimated.
const USDC = getAddress(ARC_MAINNET_USDC);
const QUOTE_OF = parseAbi(["function quoteOf(address) view returns (address)"]);
const SPAN = 90_000n; // recent windows: the default (Blockdaemon) serves 90k-block getLogs on unpruned blocks
const RECENT = 50_000n; // older than this behind head -> read from the full-history node in ARC_HISTORY_SPAN pages
const LEGACY_LOOKBACK = 40_000n; // older-pad vaults: payout events from recent blocks (the fast node serves them), then forward
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;
const MAX_HOLDERS = 2_000;
const MAX_ACTIVITY = 60;

const LAUNCHER = parseAbi([
  "function tokenCount() view returns (uint256)",
  "function allTokens(uint256) view returns (address)",
  "function vaultOf(address) view returns (address)",
  "function hook() view returns (address)",
]);
const VAULT = parseAbi([
  "function holdersBps() view returns (uint16)",
  "function reserved(uint256) view returns (uint256)",
  "function owedTotal(uint256) view returns (uint256)",
  "function sharesOf(address) view returns (uint256)",
  "function totalShares() view returns (uint256)",
  "function claimableOf(address) view returns (uint256 quoteAmt, uint256 tokenAmt)",
  "function expiresAt(address) view returns (uint256)",
  "function CLAIM_WINDOW() view returns (uint64)",
]);
const HOOK = parseAbi([
  "function buyFeeBps(address) view returns (uint256 platformBps, uint256 creatorBps)",
  "function sellFeeBps(address) view returns (uint256 platformBps, uint256 creatorBps)",
  "function feesOf(address) view returns (uint256,uint256,uint256,uint256,uint256,uint256,uint256,uint256)",
]);
const DISTRIBUTED = parseAbiItem("event Distributed(uint8 indexed asset, uint256 toHolders, uint256 toMarketing, uint256 toCreator)");
const CLAIMED = parseAbiItem("event Claimed(address indexed holder, uint256 quoteAmount, uint256 tokenAmount)");
const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");
// Older pads' dividend vault (RewardsVault, pads v1-v3): USDC-only dividends, a 2-field Claimed event.
const CLAIMED_LEGACY = parseAbiItem("event Claimed(address indexed holder, uint256 quoteAmount)");
const LEGACY_VAULT = parseAbi([
  "function holdersBps() view returns (uint16)",
  "function reservedQuote() view returns (uint256)",
  "function totalShares() view returns (uint256)",
  "function sharesOf(address) view returns (uint256)",
  "function withdrawableOf(address) view returns (uint256)",
]);

type Claim = { usdc: bigint; token: bigint; count: number; lastBlock: bigint };
type Ev = { kind: "distributed" | "claimed"; asset?: 0 | 1; holder?: string; usdc: bigint; token: bigint; block: bigint; tx: string; logIndex: number };
type Sweep = {
  next: bigint;
  toHolders: [bigint, bigint];
  claimed: [bigint, bigint];
  claims: Map<string, Claim>; // holder (lowercase) -> what it claimed
  seen: Set<string>; // every address the token ever paid (holder candidates)
  events: Ev[]; // newest last, capped
};
const sweeps = new Map<string, Sweep>(); // vault -> running totals (events never change once mined)
const blockTime = new Map<string, number>(); // block -> unix seconds
const txFrom = new Map<string, string>(); // tx -> sender

export type HolderRow = {
  holder: string; shares: string; sharePct: number;
  claimUsdc: string; claimToken: string;
  claimedUsdc: string; claimedToken: string; claims: number; lastClaimAt: number | null;
  expiresAt: number; // 0 = no claim window on this vault
};
export type ActivityRow = { kind: "distributed" | "claimed"; holder?: string; usdc: string; token: string; at: number | null; tx: string; by: string | null };
export type DividendToken = {
  /** "split" = a launcher's ArcSplitVault (USDC + token dividends); "rewards" = an older pad's RewardsVault (USDC). */
  kind: "split" | "rewards";
  token: Address; vault: Address; holdersBps: number; creatorBuyBps: number; creatorSellBps: number;
  symbol: string; name: string; logo?: string; priceUsd: number;
  /** The pool's quote: every "Usdc" raw field is in it (USDC 6 dp, or a Uni stock 18 dp on a pair). Absent = USDC. */
  quoteSymbol?: string; quoteDecimals?: number; quoteUsd?: number;
  taxedUsdc: string | null; taxedToken: string | null; // null = not recorded by this vault type
  unclaimedUsdc: string; unclaimedToken: string; waitingUsdc: string; waitingToken: string; vaultUsdc: string;
  toHoldersUsdc: string | null; toHoldersToken: string | null; claimedUsdc: string | null; claimedToken: string | null;
  claimers: number | null; payouts: number | null;
  claimWindowDays: number; // 0 = no 90-day rule on this launch
  holders: HolderRow[] | null; // null = the holder sweep did not complete
  activity: ActivityRow[];
};
export type DividendsBody = { tokens: DividendToken[]; block: string; builtAt: number };

// The sweep is saved after every build, so a restart or deploy resumes from where it stopped instead of
// re-reading a token's whole history (which the default RPC has pruned).
type SavedSweep = { next: string; toHolders: [string, string]; claimed: [string, string]; claims: [string, { usdc: string; token: string; count: number; lastBlock: string }][]; seen: string[]; events: (Omit<Ev, "usdc" | "token" | "block"> & { usdc: string; token: string; block: string })[] };
const sweepKey = (vault: string) => `arc-div-sweep:v1:${vault.toLowerCase()}`;
async function loadSweep(vault: string): Promise<Sweep | null> {
  if (!KV_STORAGE_AVAILABLE) return null;
  const v = await kvLoad<SavedSweep | null>(sweepKey(vault), null).catch(() => null);
  if (!v) return null;
  return {
    next: BigInt(v.next), toHolders: [BigInt(v.toHolders[0]), BigInt(v.toHolders[1])], claimed: [BigInt(v.claimed[0]), BigInt(v.claimed[1])],
    claims: new Map(v.claims.map(([a, c]) => [a, { usdc: BigInt(c.usdc), token: BigInt(c.token), count: c.count, lastBlock: BigInt(c.lastBlock) }])),
    seen: new Set(v.seen), events: v.events.map((e) => ({ ...e, usdc: BigInt(e.usdc), token: BigInt(e.token), block: BigInt(e.block) })),
  };
}
function saveSweep(vault: string, s: Sweep): void {
  if (!KV_STORAGE_AVAILABLE) return;
  const v: SavedSweep = {
    next: s.next.toString(), toHolders: [s.toHolders[0].toString(), s.toHolders[1].toString()], claimed: [s.claimed[0].toString(), s.claimed[1].toString()],
    claims: [...s.claims].map(([a, c]) => [a, { usdc: c.usdc.toString(), token: c.token.toString(), count: c.count, lastBlock: c.lastBlock.toString() }]),
    seen: [...s.seen], events: s.events.map((e) => ({ ...e, usdc: e.usdc.toString(), token: e.token.toString(), block: e.block.toString() })),
  };
  void kvSave(sweepKey(vault), v).catch(() => {});
}

async function sweepVault(pub: PublicClient, vault: Address, token: Address, head: bigint, legacy = false): Promise<Sweep> {
  // Older-pad vaults keep their sweep under their own key (they start recent, never at launch).
  const k = legacy ? `legacy3:${vault.toLowerCase()}` : vault.toLowerCase();
  let s = sweeps.get(k) ?? (await loadSweep(k)) ?? undefined;
  if (!s) {
    // Start at the launch block, never a guess: a guessed start was saved and silently dropped every holder
    // from before it, forever (audit 2026-10-24). No launch block yet = no holder list this round (retried).
    // Older pads' vaults launched millions of blocks ago: their holders come from the trade index (seedHolders)
    // and only recent payout events are read, so a first read never walks months of rate-limited history.
    const lb = legacy ? null : await launchBlockOf("arc-mainnet", token).catch(() => null);
    if (!legacy && !lb) throw new Error("launch block not found yet");
    s = { next: lb ? lb.block : head > LEGACY_LOOKBACK ? head - LEGACY_LOOKBACK : 0n, toHolders: [0n, 0n], claimed: [0n, 0n], claims: new Map(), seen: new Set(), events: [] };
  }
  // Work on a copy: a window that fails leaves the stored totals untouched (retried next time).
  const w: Sweep = {
    ...s, toHolders: [...s.toHolders], claimed: [...s.claimed],
    claims: new Map([...s.claims].map(([a, c]) => [a, { ...c }])), seen: new Set(s.seen), events: [...s.events],
  };
  let pages = 0;
  for (let from = w.next; from <= head;) {
    // Old blocks: the full-history node in small pages. Recent ones: the fast default in big windows.
    const old = head - from > RECENT;
    const span = old ? ARC_HISTORY_SPAN : SPAN;
    const to = from + span - 1n > head ? head : from + span - 1n;
    const logs = <E extends typeof DISTRIBUTED | typeof CLAIMED | typeof CLAIMED_LEGACY | typeof TRANSFER>(address: Address, event: E) =>
      old ? historyLogs({ address, event, fromBlock: from, toBlock: to }) : pub.getLogs({ address, event, fromBlock: from, toBlock: to });
    const [d, c, t] = await Promise.all([
      legacy ? Promise.resolve([]) : logs(vault, DISTRIBUTED),
      legacy ? logs(vault, CLAIMED_LEGACY) : logs(vault, CLAIMED),
      logs(token, TRANSFER),
    ]);
    for (const l of d as Awaited<ReturnType<typeof pub.getLogs<typeof DISTRIBUTED>>>) {
      const i = Number(l.args.asset) === 1 ? 1 : 0;
      const amt = l.args.toHolders ?? 0n;
      w.toHolders[i] += amt;
      if (amt > 0n) w.events.push({ kind: "distributed", asset: i, usdc: i === 0 ? amt : 0n, token: i === 1 ? amt : 0n, block: l.blockNumber, tx: l.transactionHash, logIndex: l.logIndex });
    }
    for (const l of c) {
      const a = l.args as { holder?: Address; quoteAmount?: bigint; tokenAmount?: bigint };
      const q = a.quoteAmount ?? 0n, tk = a.tokenAmount ?? 0n;
      w.claimed[0] += q; w.claimed[1] += tk;
      const h = (a.holder ?? "").toLowerCase();
      if (h) {
        const prev = w.claims.get(h) ?? { usdc: 0n, token: 0n, count: 0, lastBlock: 0n };
        w.claims.set(h, { usdc: prev.usdc + q, token: prev.token + tk, count: prev.count + 1, lastBlock: l.blockNumber > prev.lastBlock ? l.blockNumber : prev.lastBlock });
      }
      w.events.push({ kind: "claimed", holder: a.holder, usdc: q, token: tk, block: l.blockNumber, tx: l.transactionHash, logIndex: l.logIndex });
    }
    for (const l of t) if (l.args.to) w.seen.add(l.args.to.toLowerCase());
    w.events.sort((a, b) => (a.block === b.block ? a.logIndex - b.logIndex : a.block < b.block ? -1 : 1));
    if (w.events.length > MAX_ACTIVITY * 2) w.events = w.events.slice(-MAX_ACTIVITY * 2);
    w.next = to + 1n;
    from = to + 1n;
    if (++pages % 10 === 0) { sweeps.set(k, w); saveSweep(k, w); } // progress survives a restart mid-read
  }
  sweeps.set(k, w);
  saveSweep(k, w);
  return w;
}

/** Unix time of each block (cached forever: a mined block never changes). */
async function timesOf(pub: PublicClient, blocks: bigint[]): Promise<void> {
  const need = [...new Set(blocks.map(String))].filter((b) => !blockTime.has(b));
  await Promise.all(need.map(async (b) => {
    try { blockTime.set(b, Number((await pub.getBlock({ blockNumber: BigInt(b) })).timestamp)); } catch { /* shown without a time */ }
  }));
}
async function sendersOf(pub: PublicClient, txs: string[]): Promise<void> {
  const need = [...new Set(txs)].filter((t) => !txFrom.has(t));
  await Promise.all(need.map(async (t) => {
    try { txFrom.set(t, (await pub.getTransaction({ hash: t as `0x${string}` })).from.toLowerCase()); } catch { /* unknown sender */ }
  }));
}

async function holderRows(pub: PublicClient, vault: Address, sw: Sweep, legacy = false): Promise<HolderRow[]> {
  const cands = [...new Set([...sw.seen, ...sw.claims.keys()])]
    .filter((a) => a !== "0x0000000000000000000000000000000000000000" && a !== vault.toLowerCase())
    .slice(0, MAX_HOLDERS) as Address[];
  if (!cands.length) return [];
  const contracts: unknown[] = cands.flatMap((a): unknown[] => legacy ? [
    { address: vault, abi: LEGACY_VAULT, functionName: "sharesOf", args: [a] },
    { address: vault, abi: LEGACY_VAULT, functionName: "withdrawableOf", args: [a] },
    { address: vault, abi: LEGACY_VAULT, functionName: "sharesOf", args: [a] }, // (no claim window on these vaults)
  ] : [
    { address: vault, abi: VAULT, functionName: "sharesOf", args: [a] },
    { address: vault, abi: VAULT, functionName: "claimableOf", args: [a] },
    { address: vault, abi: VAULT, functionName: "expiresAt", args: [a] },
  ]);
  const [res, total] = await Promise.all([
    pub.multicall({ contracts: contracts as any, allowFailure: true, multicallAddress: MULTICALL3, batchSize: 65_536 }),
    pub.readContract({ address: vault, abi: VAULT, functionName: "totalShares" }).catch(() => 0n),
  ]);
  const rows: HolderRow[] = [];
  cands.forEach((a, i) => {
    const sh = res[i * 3], cl = res[i * 3 + 1], ex = res[i * 3 + 2];
    const shares = sh.status === "success" ? (sh.result as bigint) : 0n;
    const [cu, ct] = cl.status !== "success" ? [0n, 0n] : legacy ? [cl.result as bigint, 0n] : (cl.result as readonly [bigint, bigint]);
    const c = sw.claims.get(a);
    if (shares === 0n && cu === 0n && ct === 0n && !c) return;
    const lb = c ? blockTime.get(String(c.lastBlock)) ?? null : null;
    rows.push({
      holder: getAddress(a), shares: shares.toString(),
      sharePct: total > 0n ? Number((shares * 1_000_000n) / total) / 10_000 : 0,
      claimUsdc: cu.toString(), claimToken: ct.toString(),
      claimedUsdc: (c?.usdc ?? 0n).toString(), claimedToken: (c?.token ?? 0n).toString(), claims: c?.count ?? 0, lastClaimAt: lb,
      expiresAt: !legacy && ex.status === "success" ? Number(ex.result as bigint) : 0,
    });
  });
  rows.sort((x, y) => (BigInt(y.claimUsdc) > BigInt(x.claimUsdc) ? 1 : BigInt(y.claimUsdc) < BigInt(x.claimUsdc) ? -1 : y.sharePct - x.sharePct));
  return rows;
}

async function build(): Promise<DividendsBody> {
  const pub = clientsFor("arc-mainnet").publicClient;
  let launchers: string[] = [];
  try { launchers = arcLaunchersFor(requireChain("arc-mainnet")); } catch { launchers = []; }
  const head = await pub.getBlockNumber();
  const listed = (await Promise.all(launchers.map(async (l) => {
    const launcher = getAddress(l);
    try {
      const [n, hook] = await Promise.all([
        pub.readContract({ address: launcher, abi: LAUNCHER, functionName: "tokenCount" }),
        pub.readContract({ address: launcher, abi: LAUNCHER, functionName: "hook" }),
      ]);
      const tokens = await Promise.all(Array.from({ length: Number(n > 500n ? 500n : n) }, (_, i) =>
        pub.readContract({ address: launcher, abi: LAUNCHER, functionName: "allTokens", args: [BigInt(i)] })));
      const vaults = await Promise.all(tokens.map((t) => pub.readContract({ address: launcher, abi: LAUNCHER, functionName: "vaultOf", args: [t] })));
      return tokens.map((t, i) => ({ token: getAddress(t), vault: getAddress(vaults[i]), hook: getAddress(hook) }));
    } catch {
      return [];
    }
  }))).flat();

  const rows = await Promise.all(listed.map(async ({ token, vault, hook }): Promise<DividendToken | null> => {
    const hb = Number(await pub.readContract({ address: vault, abi: VAULT, functionName: "holdersBps" }).catch(() => 0));
    if (!hb) return null;
    const [buy, sell, fees, r0, r1, o0, o1, vQuote, vTok, win, meta, sw] = await Promise.all([
      pub.readContract({ address: hook, abi: HOOK, functionName: "buyFeeBps", args: [token] }).catch(() => [0n, 0n] as const),
      pub.readContract({ address: hook, abi: HOOK, functionName: "sellFeeBps", args: [token] }).catch(() => [0n, 0n] as const),
      pub.readContract({ address: hook, abi: HOOK, functionName: "feesOf", args: [token] }).catch(() => null),
      pub.readContract({ address: vault, abi: VAULT, functionName: "reserved", args: [0n] }).catch(() => 0n),
      pub.readContract({ address: vault, abi: VAULT, functionName: "reserved", args: [1n] }).catch(() => 0n),
      pub.readContract({ address: vault, abi: VAULT, functionName: "owedTotal", args: [0n] }).catch(() => 0n),
      pub.readContract({ address: vault, abi: VAULT, functionName: "owedTotal", args: [1n] }).catch(() => 0n),
      // the vault's quote balance: USDC, or the Uni stock a pair trades against
      pub.readContract({ address: hook, abi: QUOTE_OF, functionName: "quoteOf", args: [token] })
        .then((q) => pub.readContract({ address: /^0x0{40}$/i.test(q) ? USDC : getAddress(q), abi: erc20Abi, functionName: "balanceOf", args: [vault] }).then((b) => ({ q, b })))
        .catch(() => pub.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [vault] }).then((b) => ({ q: USDC as string, b })).catch(() => ({ q: USDC as string, b: 0n }))),
      pub.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [vault] }).catch(() => 0n),
      pub.readContract({ address: vault, abi: VAULT, functionName: "CLAIM_WINDOW" }).catch(() => 0n), // older vaults: no rule
      arcLauncherSummary(token).catch(() => null),
      sweepVault(pub, vault, token, head).catch(() => null),
    ]);
    const recent = sw ? sw.events.slice(-MAX_ACTIVITY).reverse() : [];
    const lastClaims = sw ? [...sw.claims.values()].map((c) => c.lastBlock) : [];
    await Promise.all([timesOf(pub, [...recent.map((e) => e.block), ...lastClaims]), sendersOf(pub, recent.map((e) => e.tx))]);
    const holders = sw ? await holderRows(pub, vault, sw).catch(() => null) : null;
    const held0 = r0 + o0, held1 = r1 + o1;
    const vUsdc = vQuote.b;
    const qm = quoteMeta(vQuote.q);
    const qUsd = qm.isUsdc ? 1 : await mirrorUsd(requireChain("arc-mainnet").chainId, vQuote.q).then((v) => v ?? 0).catch(() => 0);
    return {
      kind: "split" as const,
      token, vault, holdersBps: hb,
      creatorBuyBps: Number(buy[1]), creatorSellBps: Number(sell[1]),
      symbol: meta?.symbol ?? "TOKEN", name: meta?.name ?? "", logo: meta?.logo || undefined, priceUsd: Number(meta?.priceUsd) || 0,
      quoteSymbol: qm.symbol, quoteDecimals: qm.decimals, quoteUsd: qUsd,
      // feesOf: [platformInToken, creatorInToken, platformInQuote, creatorInQuote, pending…] - the creator tax side
      taxedUsdc: (fees?.[3] ?? 0n).toString(), taxedToken: (fees?.[1] ?? 0n).toString(),
      unclaimedUsdc: r0.toString(), unclaimedToken: r1.toString(),
      waitingUsdc: (vUsdc > held0 ? vUsdc - held0 : 0n).toString(), waitingToken: (vTok > held1 ? vTok - held1 : 0n).toString(),
      vaultUsdc: vUsdc.toString(),
      // null = the event sweep did not complete: the page says "not read", never 0
      toHoldersUsdc: sw ? sw.toHolders[0].toString() : null, toHoldersToken: sw ? sw.toHolders[1].toString() : null,
      claimedUsdc: sw ? sw.claimed[0].toString() : null, claimedToken: sw ? sw.claimed[1].toString() : null,
      claimers: sw ? sw.claims.size : null, payouts: sw ? [...sw.claims.values()].reduce((s, c) => s + c.count, 0) : null,
      claimWindowDays: Math.round(Number(win) / 86_400),
      holders,
      activity: recent.map((e) => ({
        kind: e.kind, holder: e.holder, usdc: e.usdc.toString(), token: e.token.toString(),
        at: blockTime.get(String(e.block)) ?? null, tx: e.tx, by: txFrom.get(e.tx) ?? null,
      })),
    };
  }));
  // Older pads' launches (RewardsVault): every listed Arc token with a holder-dividend vault the launchers don't
  // already cover. Same index, same page, same auto-payouts - so every holder of every launch is served.
  const covered = new Set(listed.map((l) => l.vault.toLowerCase()));
  const legacyList = (await discoverAnswer().catch(() => null))?.tokens
    .filter((t) => t.chain === "arc-mainnet" && t.vault && !/^0x0+$/.test(t.vault) && !covered.has(t.vault.toLowerCase())) ?? [];
  // Their first read walks the whole history (slow on the rate-limited history nodes): run it in the
  // background and never hold the page for it. Until it lands, those launches are simply not listed yet.
  const legacyRun = Promise.all(legacyList.map(async (t): Promise<DividendToken | null> => {
    const token = getAddress(t.address), vault = getAddress(t.vault!);
    const hb = Number(await pub.readContract({ address: vault, abi: LEGACY_VAULT, functionName: "holdersBps" }).catch(() => 0));
    const total = await pub.readContract({ address: vault, abi: LEGACY_VAULT, functionName: "totalShares" }).catch(() => 0n);
    if (!hb && total === 0n) return null;
    const [reserved, vUsdc, sw] = await Promise.all([
      pub.readContract({ address: vault, abi: LEGACY_VAULT, functionName: "reservedQuote" }).catch(() => 0n),
      pub.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [vault] }).catch(() => 0n),
      sweepVault(pub, vault, token, head, true).catch((e) => { console.error(`[dividends] legacy sweep ${vault}:`, e instanceof Error ? e.message.slice(0, 200) : e); return null; }),
    ]);
    const recent = sw ? sw.events.slice(-MAX_ACTIVITY).reverse() : [];
    await Promise.all([timesOf(pub, [...recent.map((e) => e.block), ...(sw ? [...sw.claims.values()].map((c) => c.lastBlock) : [])]), sendersOf(pub, recent.map((e) => e.tx))]);
    if (sw) {
      // Every address that ever traded the token (the trade index has its whole history) + its creator.
      try { for (const tr of padTrades("arc-mainnet", token, null).trades) if (tr.trader) sw.seen.add(String(tr.trader).toLowerCase()); } catch { /* index not ready */ }
      if (t.creator) sw.seen.add(String(t.creator).toLowerCase());
    }
    const holders = sw ? await holderRows(pub, vault, sw, true).catch((e) => { console.error(`[dividends] legacy holders ${vault}:`, e instanceof Error ? e.message.slice(0, 200) : e); return null; }) : null;
    return {
      kind: "rewards", token, vault, holdersBps: hb, creatorBuyBps: Number(t.taxBps) || 0, creatorSellBps: Number(t.taxBps) || 0,
      symbol: t.symbol ?? "TOKEN", name: t.name ?? "", logo: t.logo || undefined, priceUsd: Number(t.priceUsd) || 0,
      taxedUsdc: null, taxedToken: null, // these vaults don't record the tax they were paid from
      unclaimedUsdc: reserved.toString(), unclaimedToken: "0",
      waitingUsdc: (vUsdc > reserved ? vUsdc - reserved : 0n).toString(), waitingToken: "0", vaultUsdc: vUsdc.toString(),
      // paid in to holders = everything claimed + what is still owed
      // Past totals aren't reconstructed for these older vaults (only recent payouts are read): "—", not a wrong 0.
      toHoldersUsdc: null, toHoldersToken: null, claimedUsdc: null, claimedToken: null, claimers: null, payouts: null,
      claimWindowDays: 0, holders,
      activity: recent.map((e) => ({ kind: e.kind, holder: e.holder, usdc: e.usdc.toString(), token: "0", at: blockTime.get(String(e.block)) ?? null, tx: e.tx, by: txFrom.get(e.tx) ?? null })),
    };
  }));
  legacyInflight ??= legacyRun.then((v) => { legacyDone = v; return v; }).finally(() => { legacyInflight = null; });
  const legacy = await Promise.race([legacyInflight, new Promise<null>((r) => setTimeout(() => r(null), 12_000))]) ?? legacyDone ?? [];
  return { tokens: [...rows, ...legacy].filter((r): r is DividendToken => !!r), block: head.toString(), builtAt: Date.now() };
}

const TTL_MS = 20_000;
let legacyInflight: Promise<(DividendToken | null)[]> | null = null;
let legacyDone: (DividendToken | null)[] | null = null;
let cache: DividendsBody | null = null;
let inflight: Promise<DividendsBody> | null = null;

/** The cached answer. A stale one is returned at once while a refresh runs; only the very first call
 *  (or `fresh`) waits for the chain. */
export async function getDividends(opts: { fresh?: boolean } = {}): Promise<DividendsBody> {
  const stale = !cache || Date.now() - cache.builtAt > TTL_MS;
  if (stale || opts.fresh) {
    inflight ??= build().then((b) => { cache = b; return b; }).finally(() => { inflight = null; });
    if (!cache || opts.fresh) return inflight;
    inflight.catch(() => { /* keep serving the last answer; the next request retries */ });
  }
  return cache!;
}
