// THE BUNDLE CHAIN ADAPTER (owner 2026-10-29: "bundles needs to be for all tokens launchpads").
// /bundle runs on any chain through ONE contract, in two parts:
//
//   ChainSpec      PURE (no network, no wallet libs): which addresses belong to the chain, how to normalise them, the
//                  chain's limits, explorer links. Lives in lib/bundle/specs/<chain>.ts and is checked in node by
//                  scripts/bundle-adapter.test.mjs (conformance: every registered spec must pass it).
//   BundleAdapter  CLIENT: everything that touches the chain - balances, token resolution, per-wallet trades (each
//                  wallet its OWN transaction, never one batched tx), funding, sweep. Lives in
//                  lib/client/bundle/<chain>Adapter.ts and is held to this interface by tsc. Reference: arcAdapter.ts.
//
// The shared rules every adapter keeps (owner 2026-10-29):
//   - each wallet signs and sends its own transaction (outside indexers must see each wallet as its own trader);
//     fire them pre-signed and together so they land in the same block or the next where the chain allows
//   - the bundle fee is bundleFeeBps(walletCount) on buys and sells; 20% of it to the owner's bound referrer, paid in
//     the SAME fee transaction where the chain can (referralSplit, lib/bundleDesk.ts), never to the owner or a bundle wallet
//   - funding: 0.5% same chain, 1% from another chain (lib/bundleFund.ts)
//   - every leg ends in a named state with its hash (and block where known); nothing is skipped silently
//   - what a chain can't do is said in `limits.notes` (shown in the UI), never silently degraded
import type { Hex } from "viem";

export type ChainFamily = "evm" | "svm" | "sui" | "aptos" | "starknet" | "ton";

export interface ChainLimits {
  /** Most wallets one run should drive (RPC budgets, per-sender pools, signing cost). */
  maxWallets: number;
  /** The chain's per-transaction cap, if any (e.g. Arc 2^24 gas), in the chain's own unit. */
  perTxCap?: { amount: bigint; unit: string };
  /** The coin that pays gas, and the quote asset trades settle in. */
  gasSymbol: string;
  quoteSymbol: string;
  quoteDecimals: number;
  /** Whether simultaneous sends from many wallets usually land in one block. */
  sameBlockLikely: boolean;
  /** Plain-language limits shown on the page ("pump.fun curve: one buy per wallet per slot", …). */
  notes: string[];
}

export interface ChainSpec {
  /** lib/chains.ts key (e.g. "arc-mainnet", "base", "solana", "sui", "aptos", "starknet", "ton"). */
  chain: string;
  family: ChainFamily;
  label: string;
  limits: ChainLimits;
  /** True when `input` is an address of this chain's format (token, pool or wallet). Several chains may claim the
   *  same format (all EVM chains): detection then narrows to the family and the picker decides. */
  detect(input: string): boolean;
  /** Canonical form (checksummed EVM, base58 as is, 0x-padded Move/Starknet, raw TON …). Throws on a bad address. */
  normalize(input: string): string;
  explorerTx(hash: string): string;
  explorerAddress(address: string): string;
}

export interface BundleWallet { address: string; secret: string }
export interface WalletBalances { address: string; native: bigint; quote: bigint; tokens: bigint; ok: boolean }
export type LegPhase = "queued" | "sent" | "done" | "failed" | "skipped";
/** A run's measured phases in ms: click to review, then approval to last send and to last receipt. */
export interface RunTiming { plannedMs: number; sentMs: number; confirmedMs: number }
export interface LegResult { address: string; phase: LegPhase; note?: string; hash?: string; block?: number; /** accepted, not landed: the expected balance change (estimate from the live price; the dashboard shows it at once, the receipt replaces it) */ delta?: { quote: bigint; tokens: bigint };
  /** A LANDED trade's money, in the chain's gas coin (wei): what it cost or paid, for the run summary. Set by adapters
   *  that know it (Elysium's burst trade), only on "done". */
  cost?: LegCost;
  /** A landed SWEEP's transfers: the native coin and each token (lower-case address → wei) it sent to the owner. */
  moved?: { native: bigint; tokens: Record<string, bigint> };
  /** A LANDED trade's exact amounts from its receipt (adapters that read them: Starknet): `quote` spent on a buy (fee
   *  included) or received from a sell (after the fee), `tokens` received (buy) or sold (sell). Only on "done". */
  fill?: { quote: bigint; tokens: bigint };
  /** A SENT trade's planned money (Starknet): the STRK a buy spends (fee included) and the bundle fee, so a page can
   *  book the trade from its receipt after a reload. A status detail only: never shown as a balance change. */
  plan?: { quote: bigint; fee: bigint; tokens: bigint; /** the nonce it was signed with (Starknet: a send is reconciled by it) */ nonce?: bigint } }
/** A run's money before anything is sent (adapters with a confirm step: Starknet). Raw units of the quote coin. */
export interface RunCostView { wallets: number; spend: bigint; fee: bigint; gasEst: bigint; gasMax: bigint; total: bigint; totalMax: bigint; /** the least the run receives in all, from the minimums the chain enforces (tokens on a buy, STRK on a sell) */ receiveMin?: bigint; /** the whole run's price impact (bps): its average rate against the best solo rate */ impactBps?: number; /** one wallet of the run landing first vs last (pool tokens): its amount in, what it gets first and last, and whether last is under half of first */ spread?: { amountIn: bigint; firstOut: bigint; lastOut: bigint; halfOrWorse: boolean } }
/** `quote`: a buy's spend INCLUDING the bundle fee / a sell's proceeds BEFORE it. `fee`: the bundle fee paid (in-swap router
 *  fee included). `gas`: the gas its own transactions burned (gasUsed × effective price, from the receipts). */
export interface LegCost { quote: bigint; fee: bigint; gas: bigint }
export type TradeSide = "buy" | "sell";

export interface BundleAdapter extends ChainSpec {
  /** The chain-native wallets #from..#to-1 for `token`, derived from the owner's bundle seed (one signature; the same
   *  seed yields the same wallets forever). Must not block the page: derive in slices. */
  deriveWallets(seed: Hex, token: string, from: number, to: number): Promise<BundleWallet[]>;
  /** A pasted address → the token to trade (a pool/pair/market address resolves to its non-quote token, said in `note`). */
  resolveToken(input: string): Promise<{ token: string; symbol: string; decimals: number; note?: string } | { error: string }>;
  /** Balances for many wallets in as few reads as the chain allows. `ok: false` = unread, never a fake 0. */
  readBalances(token: string, wallets: string[]): Promise<WalletBalances[]>;
  /** Buy (amount = quote to spend) or sell (amount = tokens) from each wallet in ITS OWN transaction. */
  /** `all` on a sell leg: sell the wallet's exact on-chain balance, read right before planning. `confirm` (optional):
   *  called once every leg is planned and dry-run, before any is sent; false (or a stale answer) sends nothing. */
  trade(p: { token: string; side: TradeSide; legs: { wallet: BundleWallet; amount: bigint; all?: boolean }[]; feeBps: number; referrer?: string | null; slipBps?: number; /** (INK Launcher) what the last of the group gets for how much, as played at the press: no wallet accepts much less */ worst?: { out: bigint; amount: bigint } | null; onLeg?: (s: LegResult[]) => void; confirm?: (c: RunCostView) => Promise<boolean>; /** send one wallet at a time, this many ms apart (default: all at once) */ staggerMs?: number; /** quote coin each buying wallet keeps for gas (never below the adapter's own reserve) */ keepQuote?: bigint; /** measured phases of this run (ms), once it ends: planning (click to review), sending and confirming (both from the approval) */ onTiming?: (t: RunTiming) => void }): Promise<LegResult[]>;
  /** Read and quote a trade ahead of its click (hovering the button), so `trade` with the same token, side, fee, slippage
   *  and legs goes straight to signing. Optional; a no-op where the adapter has nothing to prepare. */
  prepare?(p: { token: string; side: TradeSide; legs: { wallet: BundleWallet; amount: bigint }[]; feeBps: number; referrer?: string | null; slipBps?: number }): void | Promise<void>;
  /** Resolves when the fees and approvals still in flight for these wallets (all when none are named) have settled. */
  settled?(wallets?: string[]): Promise<void>;
  /** Fund wallets from the connected wallet on this chain (0.5%), referrer share included. */
  fund(p: { owner: string; legs: { wallet: BundleWallet; amount: bigint }[]; referrer?: string | null; onLeg?: (s: LegResult[]) => void; feeBps?: number }): Promise<LegResult[]>;
  /** Move every wallet's token and quote back to `to` (no fee: the owner's own funds), each wallet its own tx.
   *  `tokens`: more tokens to move in the same go (every bundle's token, WHYPE). `exact`: each transfer's gas is
   *  estimated and the wallet keeps only that gas, nothing more (Collect everything); default keeps a small gas reserve.
   *  Both are honoured by burst adapters (Elysium); others move `token` only. */
  sweep(p: { token: string; to: string; wallets: BundleWallet[]; onLeg?: (s: LegResult[]) => void; tokens?: string[]; exact?: boolean;
    /** Starknet desk: what to collect. "all" (default) = the token and the native coin, "native" = the native coin only, "tokens" = the token only. Other chains ignore it. */
    what?: "all" | "native" | "tokens" }): Promise<LegResult[]>;
}

// ── registry ─────────────────────────────────────────────────────────────────────────────────────────────────────
const specs = new Map<string, ChainSpec>();
/** Register a chain's PURE spec (lib/bundle/specs/index.ts registers them all). */
export function registerSpec(s: ChainSpec): void { specs.set(s.chain, s); }
export function specFor(chain: string): ChainSpec | undefined { return specs.get(chain); }
export function allSpecs(): ChainSpec[] { return [...specs.values()]; }
/** The chains whose address format matches `input` (the picker pre-selects when there is exactly one). */
export function detectChains(input: string): ChainSpec[] { return allSpecs().filter((s) => { try { return s.detect(input.trim()); } catch { return false; } }); }

// ── shared address shapes (pure) ─────────────────────────────────────────────────────────────────────────────────
export const isEvmAddress = (s: string) => /^0x[0-9a-fA-F]{40}$/.test(s);
export const isSolanaAddress = (s: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
/** Sui / Aptos object or account ids (0x + up to 64 hex), and Move coin types (0x…::module::Name). */
export const isMoveId = (s: string) => /^0x[0-9a-fA-F]{1,64}(::[A-Za-z_][A-Za-z0-9_]*::[A-Za-z_][A-Za-z0-9_]*)?$/.test(s) && !isEvmAddress(s);
/** Starknet felts (0x + up to 64 hex). */
export const isStarknetAddress = (s: string) => /^0x[0-9a-fA-F]{50,64}$/.test(s);
/** TON user-friendly (48 base64url chars) or raw (workchain:hex). */
export const isTonAddress = (s: string) => /^[A-Za-z0-9_-]{48}$/.test(s) || /^-?\d+:[0-9a-fA-F]{64}$/.test(s);
