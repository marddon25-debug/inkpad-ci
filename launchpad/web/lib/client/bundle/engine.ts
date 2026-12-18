"use client";
// THE BUNDLE DASHBOARD'S ENGINE (owner 2026-11-03: "can use same template, same sizing and everything"): one dashboard
// (components/bundle/BundleDashboard.tsx), one engine per chain. Every chain call the dashboard, its trade desk and its
// auto orders make goes through this object, so Arc and Elysium run the same page. ARC_ENGINE is a pass-through to the
// exact functions (and arguments) Arc used before; ELYSIUM_ENGINE (./elysiumEngine.ts) maps them onto Elysium's adapter.
// What one chain has and the other doesn't is a capability flag: the dashboard hides that control when it is off.
import { erc20Abi, getAddress, type Address, type Hex } from "viem";
import { readContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ensureChain } from "@/lib/client/exec";
import { ARC_MAINNET_CHAIN_ID, ARC_MAINNET_USDC, getChain } from "@/lib/chains";
import { withBase } from "@/lib/basePath";
import { GAS_BUFFER_USDC, bundleOpenCost } from "@/lib/arcWalletBundle";
import {
  readBundlePositions, readBundlePositionsAll, runLegsBulk, buyFromWallet, sellFromWallet, sweepBundle, resolvePastedToken,
  prewarmBundle, warmBundleWallets, warmBundleSell, preSimBundle, parseUsdc, fmtUsdc, OWN_BUY_GAS_RESERVE, LEG_GAS_USDC, type LegState,
} from "@/lib/client/arcWalletBundle";
import { fundSameChain, sameChainPlan, retryPayouts, type FundWallet } from "@/lib/client/bundleFund";
import type { SameChainPlan } from "@/lib/bundleFund";

export type EngineChain = "arc-mainnet" | "elysium-mainnet";
export type EnginePos = Awaited<ReturnType<typeof readBundlePositions>>[number];
export type EngineMeta = { name: string; symbol: string; priceUsd: number; pool: string; supply?: number };

export interface BundleEngine {
  chain: EngineChain;
  /** "Arc" / "Elysium" (copy), the explorer's name ("Arcscan") and links. */
  label: string;
  explorerName: string;
  explorerTx(hash: string): string;
  explorerAddress(address: string): string;
  chainId: number;
  /** A flat bundle fee for this chain's trades (bps), instead of the shared bundleFeeBps(walletCount). Elysium: 1%. */
  bundleFeeBps?: number;
  /** The coin buys spend and sells return ("USDC" / "HYPE") and its decimals. */
  quote: string;
  decimals: number;
  /** What a wallet keeps for its own gas on a buy, the least it needs to sell, and the gas each funded wallet gets. */
  ownGasReserve: bigint;
  legGas: bigint;
  gasBuffer: bigint;
  /** "Top up gas": the token amount a low wallet is funded with (the gas buffer comes on top). */
  gasTopUp: bigint;
  /** Kept back when the budget's % buttons size a bundle to the wallet's balance. */
  budgetSlack: bigint;
  /** The form's starting amounts, in whole quote units (Arc's are dollars; 50 HYPE would be ~85x that). */
  defaults: { budget: string; rangeMin: string; rangeMax: string; fundEach: string; fundMin: string; fundMax: string; deskRange: [string, string] };
  caps: {
    /** Uni-stock pair tokens (fundAndBuyPair / sweepQuote / mirror instant buy + sell, "Cash out to USDC"). */
    pair: boolean;
    /** ArcBundleBuyRouter one-tx fund & buy and ArcBundleFunder one-tx funding. */
    routerOneTx: boolean;
    funder: boolean;
    /** "One transaction" for the desk's bulk trades (the trade router batching every wallet's leg). */
    oneTxTrade: boolean;
    /** Approve all + per-row approval badges + priming the trade router's approvals. */
    approvals: boolean;
    /** Funding from another chain through Relay (RELAY_ORIGINS, quoted first). */
    relayFund: boolean;
    /** The impact-aware price walk on the live v4 pool in the trade desk's preview. */
    poolWalk: boolean;
    /** Tokens from other launchpads read through /api/terminal. */
    terminal: boolean;
  };
  parse(s: string): bigint | null;
  fmt(v: bigint): string;
  /** A typed amount (the desk's range inputs) in quote units, never negative. */
  toUnits(v: string): bigint;
  /** A quote amount as the budget input shows it. */
  budgetText(v: bigint): string;
  ensureChain(): Promise<unknown>;
  ownerBalance(owner: Address): Promise<bigint>;
  openCost(buys: readonly bigint[]): { funding: bigint; fee: bigint; total: bigint };
  readPositions(token: Address, wallets: readonly Address[]): Promise<EnginePos[]>;
  readPositionsAll(token: Address, wallets: readonly Address[]): Promise<EnginePos[]>;
  runLegsBulk(p: Parameters<typeof runLegsBulk>[0]): Promise<{ states: LegState[]; ok: number }>;
  buyFromWallet: typeof buyFromWallet;
  sellFromWallet: typeof sellFromWallet;
  sweep(p: Parameters<typeof sweepBundle>[0]): Promise<{ states: LegState[]; swept: number }>;
  sameChainPlan(wallets: FundWallet[], feeBps?: number): SameChainPlan;
  fundSameChain(p: Parameters<typeof fundSameChain>[0]): Promise<{ states: LegState[]; ok: number; plan: SameChainPlan }>;
  retryPayouts(hub: FundWallet, legs: { to: Address; amount: bigint; note?: string }[], onLeg?: (s: LegState[]) => void): Promise<{ states: LegState[]; ok: number }>;
  /** Elysium: pay what the hub (the first wallet) holds on to every still-empty wallet, in one transaction. */
  resumeFromHub?(hub: FundWallet, wallets: { address: Address; balance: bigint }[], onLeg?: (s: LegState[]) => void): Promise<{ states: LegState[]; ok: number; each: bigint; count: number }>;
  resolvePastedToken: typeof resolvePastedToken;
  /** The token's USD price now (auto orders), 0 when unread. */
  priceUsd(token: Address): Promise<number>;
  prewarm(token: Address): void;
  warmWallets(addresses: readonly Address[]): void;
  warmSell(token: Address, wallets: readonly { address: Address; secret: Hex }[]): void;
  preSim(p: Parameters<typeof preSimBundle>[0]): void;
  /** Chains off Arc: the token's name, price and the quote coin's USD price in one read (Arc reads its own API inline). */
  loadMeta?(token: Address): Promise<{ meta: EngineMeta; quoteUsd: number } | null>;
  /** Your wallet pays every wallet's buy in ONE transaction (Elysium's LaunchBundler). */
  canOwnerOneTx?(token: Address): Promise<boolean>;
  ownerOneTxBuy?(p: { token: Address; owner: Address; legs: { address: string; amount: bigint }[]; feeBps: number; onLeg?: (s: LegState[]) => void }): Promise<LegState[]>;
  /** Funding from the chain this one bridges from (Elysium: HyperEVM), the cross-chain 1%. */
  cross?: { from: string; note: string; fund(p: { owner: Address; wallets: FundWallet[]; referrer?: Address | null; onLeg?: (s: LegState[]) => void }): Promise<{ states: LegState[]; ok: number }> };
}

const USDC = getAddress(ARC_MAINNET_USDC);
const ARC_EXPLORER = (() => { try { return getChain("arc-mainnet").explorer; } catch { return ""; } })();

export const ARC_ENGINE: BundleEngine = {
  chain: "arc-mainnet",
  label: "Arc",
  explorerName: "Arcscan",
  explorerTx: (h) => `${ARC_EXPLORER}/tx/${h}`,
  explorerAddress: (a) => `${ARC_EXPLORER}/address/${a}`,
  chainId: ARC_MAINNET_CHAIN_ID,
  quote: "USDC",
  decimals: 6,
  ownGasReserve: OWN_BUY_GAS_RESERVE,
  legGas: LEG_GAS_USDC,
  gasBuffer: GAS_BUFFER_USDC,
  gasTopUp: 1_000n,
  budgetSlack: 20_000n,
  defaults: { budget: "50", rangeMin: "1", rangeMax: "5", fundEach: "1", fundMin: "1", fundMax: "3", deskRange: ["1", "3"] },
  caps: { pair: true, routerOneTx: true, funder: true, oneTxTrade: true, approvals: true, relayFund: true, poolWalk: true, terminal: true },
  parse: parseUsdc,
  fmt: fmtUsdc,
  toUnits: (v) => BigInt(Math.max(0, Math.round((Number(v) || 0) * 1e6))),
  budgetText: (v) => (Number(v) / 1e6).toFixed(2),
  ensureChain: () => ensureChain(ARC_MAINNET_CHAIN_ID),
  ownerBalance: (owner) => readContract(wagmiConfig, { chainId: ARC_MAINNET_CHAIN_ID, address: USDC, abi: erc20Abi, functionName: "balanceOf", args: [owner] }) as Promise<bigint>,
  openCost: bundleOpenCost,
  readPositions: readBundlePositions,
  readPositionsAll: (token, wallets) => readBundlePositionsAll(token, wallets),
  runLegsBulk,
  buyFromWallet,
  sellFromWallet,
  sweep: sweepBundle,
  sameChainPlan,
  fundSameChain,
  retryPayouts,
  resolvePastedToken,
  async priceUsd(token) {
    const d = await (await fetch(withBase(`/api/token/${token}?chain=arc-mainnet`), { cache: "no-store" })).json();
    let px = Number(d?.token?.priceUsd) || 0;
    if (!px) { // a token from another launchpad: the terminal's price
      const x = await (await fetch(withBase(`/api/terminal/${token}?chain=arc-mainnet`), { cache: "no-store" })).json();
      px = Number(x?.stats?.priceUsd) || 0;
    }
    return px;
  },
  prewarm: prewarmBundle,
  warmWallets: warmBundleWallets,
  warmSell: warmBundleSell,
  preSim: preSimBundle,
};

export type { FundWallet, LegState };
