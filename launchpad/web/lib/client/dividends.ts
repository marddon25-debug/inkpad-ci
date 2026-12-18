"use client";
// Holder dividends on Arc v4 launcher tokens. Each launch's creator tax lands in its ArcSplitVault;
// `holdersBps` of every distribution is paid pro-rata to holders, claimable in USDC and in the token
// itself. Everything here reads the chain directly (batched through Multicall3) — no app index.
import { createPublicClient, fallback, http, getAddress, parseAbi, erc20Abi, type Address, type Chain } from "viem";
import { ARC_MAINNET_CHAIN_ID, ARC_MAINNET_USDC, arcLaunchersFor, getChain } from "@/lib/chains";
import { RPC_ALTERNATES } from "@/lib/cctp";
import { withBase } from "@/lib/basePath";

/** The Dyn launcher (the configured NEXT_PUBLIC_ARC_V4_LAUNCHER_MAINNET, else the known live address). */
export const ARC_LAUNCHER = getAddress("0x99c09120D75A822B5dCdf1341D2400Bc3EA5dB34");
/** Every Arc launcher whose tokens pay dividends: [AS (flag on)?, Dyn]. Each launcher's hook is read from itself. */
export const ARC_LAUNCHERS: Address[] = (() => {
  try {
    const l = arcLaunchersFor(getChain("arc-mainnet")).map((a) => getAddress(a));
    return l.length ? l : [ARC_LAUNCHER];
  } catch {
    return [ARC_LAUNCHER];
  }
})();
export const USDC = getAddress(ARC_MAINNET_USDC);
export const TOTAL_SUPPLY = 1_000_000_000; // every launcher token: fixed 1B supply

const RPC = getChain("arc-mainnet").rpcUrl;
// Blockdaemon first: rpc.mainnet.arc.io answers 429 to browsers (2026-10-24), which cost ~1 s per read round.
const RPCS = [...new Set([...(RPC_ALTERNATES[ARC_MAINNET_CHAIN_ID] ?? []), RPC].filter(Boolean))];
const arc: Chain = {
  id: ARC_MAINNET_CHAIN_ID,
  name: "Arc",
  nativeCurrency: { name: "USD Coin", symbol: "USDC", decimals: 18 },
  rpcUrls: { default: { http: RPCS } },
  contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } },
};
export const pub = createPublicClient({
  chain: arc,
  transport: fallback(RPCS.map((u) => http(u, { retryCount: 2, retryDelay: 400, timeout: 12_000 }))),
  batch: { multicall: { batchSize: 65_536, wait: 16 } },
});

const LAUNCHER_ABI = parseAbi([
  "function tokenCount() view returns (uint256)",
  "function allTokens(uint256) view returns (address)",
  "function vaultOf(address) view returns (address)",
  "function hook() view returns (address)",
]);
export const VAULT_ABI = parseAbi([
  "function holdersBps() view returns (uint16)",
  "function claimableOf(address) view returns (uint256 quoteAmt, uint256 tokenAmt)",
  "function claim() returns (uint256, uint256)",
  "function claimFor(address holder) returns (uint256, uint256)",
  "function expiresAt(address holder) view returns (uint256)",
  "function sweepExpired(address holder) returns (uint256, uint256)",
  "function distribute()",
]);
const HOOK_ABI = parseAbi([
  "function buyFeeBps(address) view returns (uint256 platformBps, uint256 creatorBps)",
  "function sellFeeBps(address) view returns (uint256 platformBps, uint256 creatorBps)",
]);

export interface DivToken {
  /** "rewards" = an older pad's vault (USDC dividends only, its own ABI); else a launcher split vault. */
  kind?: "split" | "rewards";
  token: Address;
  vault: Address;
  holdersBps: number;
  creatorBuyBps: number;
  creatorSellBps: number;
  vaultUsdc: bigint; // USDC sitting in the vault (fees may be waiting for a distribute)
  symbol: string;
  name: string;
  logo?: string;
  priceUsd: number;
  /** Live totals from /api/arc/dividends (absent on the direct on-chain fallback). null = not read. */
  stats?: DivStats;
  /** 90-day launches: days a holder has to claim (0 = no rule). */
  claimWindowDays?: number;
  /** Every holder with shares or dividends (null = not read; absent on the on-chain fallback). */
  holders?: DivHolder[] | null;
  activity?: DivActivity[];
}

export interface DivHolder {
  holder: Address; shares: bigint; sharePct: number;
  claimUsdc: bigint; claimToken: bigint;
  claimedUsdc: bigint; claimedToken: bigint; claims: number; lastClaimAt: number | null;
  expiresAt: number;
}
export interface DivActivity { kind: "distributed" | "claimed"; holder?: Address; usdc: bigint; token: bigint; at: number | null; tx: string; by: string | null }
export interface KeeperInfo {
  enabled: boolean; address: string | null; gasUsdc: number | null; minUsdc: number; everyMin: number; poolMinUsd?: number;
  lastRunAt: number | null; lastPaid: number; lastError: string | null; paidSinceBoot: number;
}

export interface DivStats {
  taxedUsdc: bigint | null; taxedToken: bigint | null; // creator tax collected by the hook (null: not recorded)
  toHoldersUsdc: bigint | null; toHoldersToken: bigint | null; // paid into holder dividends (Distributed)
  claimedUsdc: bigint | null; claimedToken: bigint | null; // claimed by holders (Claimed)
  unclaimedUsdc: bigint; unclaimedToken: bigint; // owed to holders, not yet claimed
  waitingUsdc: bigint; waitingToken: bigint; // in the vault, waiting for the next distribute
  claimers: number | null; payouts: number | null;
  /** The pool's quote every "Usdc" field is in: USDC (6 dp) or a Uni stock (18 dp) on a pair. */
  quoteSymbol: string; quoteDecimals: number; quoteUsd: number;
}

export interface DivPosition {
  holder: Address;
  token: Address;
  balance: bigint; // 18 dp
  claimUsdc: bigint; // 6 dp
  claimToken: bigint; // 18 dp
  /** Unix seconds after which unclaimed dividends may be swept to the platform (90-day launches); 0 = no rule. */
  expiresAt: number;
}

const big = (v: unknown) => (v == null ? null : BigInt(v as string));

/** Every dividend-paying launch, from the server's ONE cached answer (fast); the direct on-chain read
 *  below is the fallback when that route is unreachable. */
export async function loadDividendTokens(): Promise<DivToken[]> {
  return (await loadDividends()).tokens;
}

/** The route's whole answer: tokens (with holders + activity) and the auto-payout keeper. `token`
 *  narrows it to one launch (the token page). Falls back to the direct chain read. */
export async function loadDividends(token?: string): Promise<{ tokens: DivToken[]; keeper: KeeperInfo | null }> {
  try {
    const r = await fetch(withBase(`/api/arc/dividends${token ? `?token=${token}` : ""}`), { cache: "no-store" });
    if (r.ok) {
      const d = await r.json();
      const tokens = (d.tokens ?? []).map((t: any) => ({
        kind: t.kind,
        token: getAddress(t.token), vault: getAddress(t.vault), holdersBps: t.holdersBps,
        creatorBuyBps: t.creatorBuyBps, creatorSellBps: t.creatorSellBps, vaultUsdc: BigInt(t.vaultUsdc),
        symbol: t.symbol, name: t.name, logo: t.logo, priceUsd: t.priceUsd,
        stats: {
          taxedUsdc: big(t.taxedUsdc), taxedToken: big(t.taxedToken),
          quoteSymbol: t.quoteSymbol ?? "USDC", quoteDecimals: t.quoteDecimals ?? 6, quoteUsd: t.quoteUsd ?? 1,
          toHoldersUsdc: big(t.toHoldersUsdc), toHoldersToken: big(t.toHoldersToken),
          claimedUsdc: big(t.claimedUsdc), claimedToken: big(t.claimedToken),
          unclaimedUsdc: BigInt(t.unclaimedUsdc), unclaimedToken: BigInt(t.unclaimedToken),
          waitingUsdc: BigInt(t.waitingUsdc), waitingToken: BigInt(t.waitingToken),
          claimers: t.claimers, payouts: t.payouts,
        },
        claimWindowDays: t.claimWindowDays ?? 0,
        holders: t.holders == null ? null : t.holders.map((h: any) => ({
          holder: getAddress(h.holder), shares: BigInt(h.shares), sharePct: h.sharePct,
          claimUsdc: BigInt(h.claimUsdc), claimToken: BigInt(h.claimToken),
          claimedUsdc: BigInt(h.claimedUsdc), claimedToken: BigInt(h.claimedToken), claims: h.claims, lastClaimAt: h.lastClaimAt,
          expiresAt: h.expiresAt,
        })),
        activity: (t.activity ?? []).map((a: any) => ({ ...a, holder: a.holder ? getAddress(a.holder) : undefined, usdc: BigInt(a.usdc), token: BigInt(a.token) })),
      }));
      return { tokens, keeper: d.keeper ?? null };
    }
  } catch { /* fall through to the direct read */ }
  const all = await loadDividendTokensOnChain();
  return { tokens: token ? all.filter((t) => t.token.toLowerCase() === token.toLowerCase()) : all, keeper: null };
}

/** Every launcher token, its vault + holder share + live creator tax (all batched). */
async function loadDividendTokensOnChain(): Promise<DivToken[]> {
  // Every launcher (AS + Dyn), each with its OWN hook; a launcher whose reads fail drops only its tokens.
  const perLauncher = await Promise.all(ARC_LAUNCHERS.map(async (launcher) => {
    try {
      const [n, hook] = await Promise.all([
        pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "tokenCount" }),
        pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "hook" }),
      ]);
      const list = await Promise.all(
        Array.from({ length: Number(n > 500n ? 500n : n) }, (_, i) =>
          pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "allTokens", args: [BigInt(i)] }),
        ),
      );
      return list.map((token) => ({ token, launcher, hook }));
    } catch {
      return [];
    }
  }));
  const tokens = perLauncher.flat();
  const rows = await Promise.all(
    tokens.map(async ({ token, launcher, hook }) => {
      const vault = await pub.readContract({ address: launcher, abi: LAUNCHER_ABI, functionName: "vaultOf", args: [token] });
      const [hb, buy, sell, vaultUsdc] = await Promise.all([
        pub.readContract({ address: vault, abi: VAULT_ABI, functionName: "holdersBps" }).catch(() => 0),
        pub.readContract({ address: hook, abi: HOOK_ABI, functionName: "buyFeeBps", args: [token] }).catch(() => [0n, 0n] as const),
        pub.readContract({ address: hook, abi: HOOK_ABI, functionName: "sellFeeBps", args: [token] }).catch(() => [0n, 0n] as const),
        pub.readContract({ address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [vault] }).catch(() => 0n),
      ]);
      return { token: getAddress(token), vault: getAddress(vault), holdersBps: Number(hb), creatorBuyBps: Number(buy[1]), creatorSellBps: Number(sell[1]), vaultUsdc };
    }),
  );
  const live = rows.filter((r) => r.holdersBps > 0);
  const metas = await Promise.all(live.map((r) => tokenMeta(r.token)));
  return live.map((r, i) => ({ ...r, ...metas[i] }));
}

async function tokenMeta(token: Address): Promise<{ symbol: string; name: string; logo?: string; priceUsd: number }> {
  try {
    const d = await (await fetch(withBase(`/api/token/${token}?chain=arc-mainnet`))).json();
    const t = d?.token ?? {};
    return { symbol: t.symbol ?? "TOKEN", name: t.name ?? "", logo: t.logo || undefined, priceUsd: Number(t.priceUsd) || 0 };
  } catch {
    return { symbol: "TOKEN", name: "", priceUsd: 0 };
  }
}

/** Balance + claimable for every (holder, token) pair — one batched pass. */
export async function readDividendPositions(tokens: DivToken[], holders: Address[]): Promise<DivPosition[]> {
  const pairs = holders.flatMap((holder) => tokens.map((t) => ({ holder, t })));
  return Promise.all(
    pairs.map(async ({ holder, t }) => {
      const [balance, claim, exp] = await Promise.all([
        pub.readContract({ address: t.token, abi: erc20Abi, functionName: "balanceOf", args: [holder] }).catch(() => 0n),
        pub.readContract({ address: t.vault, abi: VAULT_ABI, functionName: "claimableOf", args: [holder] }).catch(() => [0n, 0n] as const),
        pub.readContract({ address: t.vault, abi: VAULT_ABI, functionName: "expiresAt", args: [holder] }).catch(() => 0n), // older vaults: no rule
      ]);
      return { holder, token: t.token, balance, claimUsdc: claim[0], claimToken: claim[1], expiresAt: Number(exp) };
    }),
  );
}

/** Estimated dividends in USD per day for a holder, from daily volume and their share of supply. */
export function estimateDailyUsd(volumeUsd: number, creatorTaxBps: number, holdersBps: number, sharePct: number): number {
  if (!(volumeUsd > 0) || !(sharePct > 0)) return 0;
  return volumeUsd * (creatorTaxBps / 10_000) * (holdersBps / 10_000) * (sharePct / 100);
}
