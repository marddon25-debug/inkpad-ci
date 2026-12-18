// PAY WITH / RECEIVE IN on a token page (pure: browser and node tests).
//
// One selector for every way to pay: Starknet tokens (a swap) and other chains (a bridge that lands the token in the
// user's Starknet wallet, their own STARKPad account included). The default is always STRK; the rest is a pick.
// A STRK reserve (5 STRK by default: 6 to 12 swaps at 2026-12-08 fees) stays in the Starknet wallet for future fees: paying with STRK never spends
// it (Max leaves it), and a buy from another chain, or with too little STRK, turns a small part of the input into it.

export type PaySource =
  | { key: string; label: string; symbol: string; where: "starknet"; token: string }
  | { key: string; label: string; symbol: string; where: "chain"; chain: string; chainId?: number; tokenSymbol: string; wallet: "evm" | "solana"; address: string; decimals: number; logo: string };

const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const ETH = "0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7";
const USDC = "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb";

import { LOCAL_CHAIN, LOCAL_TOKEN } from "@/lib/coinLogos";

/** Source chains, in the selector's order (logos: local files, lib/coinLogos.ts). */
export const PAY_CHAINS: { key: string; name: string; chainId?: number; wallet: "evm" | "solana"; logo: string }[] = [
  { key: "ETHEREUM_MAINNET", name: "Ethereum", chainId: 1, wallet: "evm", logo: LOCAL_CHAIN.ethereum },
  { key: "BASE_MAINNET", name: "Base", chainId: 8453, wallet: "evm", logo: LOCAL_CHAIN.base },
  { key: "ARBITRUM_MAINNET", name: "Arbitrum", chainId: 42161, wallet: "evm", logo: LOCAL_CHAIN.arbitrum },
  { key: "BSC_MAINNET", name: "BNB Chain", chainId: 56, wallet: "evm", logo: LOCAL_CHAIN.bnb },
  { key: "SOLANA_MAINNET", name: "Solana", wallet: "solana", logo: LOCAL_CHAIN.solana },
  { key: "ROBINHOOD_MAINNET", name: "Robinhood", chainId: 4663, wallet: "evm", logo: LOCAL_CHAIN.robinhood },
];
const Z = "0x0000000000000000000000000000000000000000";
const logo = { ETH: LOCAL_TOKEN.ETH, USDC: LOCAL_TOKEN.USDC, USDT: LOCAL_TOKEN.USDT, DAI: LOCAL_TOKEN.DAI, BNB: LOCAL_TOKEN.BNB, SOL: LOCAL_TOKEN.SOL, USDG: LOCAL_TOKEN.USDG } as const;
/** Every source token, measured routable into a Starknet token on 2026-12-07 (quotes at $50 and $500, both sizes).
 *  [chain, symbol, address (native = zero address / System Program), decimals]. */
const X: [string, keyof typeof logo, string, number][] = [
  ["ETHEREUM_MAINNET", "ETH", Z, 18], ["ETHEREUM_MAINNET", "USDC", "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48", 6], ["ETHEREUM_MAINNET", "USDT", "0xdac17f958d2ee523a2206206994597c13d831ec7", 6], ["ETHEREUM_MAINNET", "DAI", "0x6b175474e89094c44da98b954eedeac495271d0f", 18],
  ["BASE_MAINNET", "ETH", Z, 18], ["BASE_MAINNET", "USDC", "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", 6],
  ["ARBITRUM_MAINNET", "ETH", Z, 18], ["ARBITRUM_MAINNET", "USDC", "0xaf88d065e77c8cc2239327c5edb3a432268e5831", 6],
  ["BSC_MAINNET", "BNB", Z, 18], ["BSC_MAINNET", "USDT", "0x55d398326f99059ff775485246999027b3197955", 18], ["BSC_MAINNET", "USDC", "0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d", 18],
  ["SOLANA_MAINNET", "SOL", "11111111111111111111111111111111", 9], ["SOLANA_MAINNET", "USDC", "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", 6], ["SOLANA_MAINNET", "USDT", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", 6],
  ["ROBINHOOD_MAINNET", "USDG", "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", 6],
];

export const PAY_SOURCES: PaySource[] = [
  { key: "sn:STRK", label: "STRK", symbol: "STRK", where: "starknet", token: STRK },
  { key: "sn:ETH", label: "ETH", symbol: "ETH", where: "starknet", token: ETH },
  { key: "sn:USDC", label: "USDC", symbol: "USDC", where: "starknet", token: USDC },
  ...X.map(([chain, sym, address, decimals]): PaySource => {
    const c = PAY_CHAINS.find((x) => x.key === chain)!;
    return { key: `x:${chain}:${sym}`, label: `${sym} · ${c.name}`, symbol: sym, where: "chain", chain, chainId: c.chainId, tokenSymbol: sym, wallet: c.wallet, address, decimals, logo: logo[sym] };
  }),
];
/** Coins shown in "Pay with" only when the wallet holds them, with no measured route yet: the route planner's answer
 *  (PayPicker's probe) decides whether they are available. Arc pays gas in USDC (its native balance IS the USDC, at
 *  18 decimals), so only the 6-decimal ERC-20 view is read there. */
export const HELD_ONLY_CHAINS: typeof PAY_CHAINS = [
  { key: "ARC_MAINNET", name: "Arc", chainId: 5042, wallet: "evm", logo: LOCAL_CHAIN.arc },
];
export const HELD_ONLY_SOURCES: Extract<PaySource, { where: "chain" }>[] = [
  { key: "x:ARC_MAINNET:USDC", label: "USDC · Arc", symbol: "USDC", where: "chain", chain: "ARC_MAINNET", chainId: 5042, tokenSymbol: "USDC", wallet: "evm", address: "0x3600000000000000000000000000000000000000", decimals: 6, logo: LOCAL_TOKEN.USDC },
  { key: "x:ARC_MAINNET:EURC", label: "EURC · Arc", symbol: "EURC", where: "chain", chain: "ARC_MAINNET", chainId: 5042, tokenSymbol: "EURC", wallet: "evm", address: "0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1", decimals: 6, logo: "" },
];
/** Every chain a held balance is read on, and every other-chain coin read there (the measured ones first). */
export const ALL_PAY_CHAINS = [...PAY_CHAINS, ...HELD_ONLY_CHAINS];
export const ALL_CHAIN_SOURCES: Extract<PaySource, { where: "chain" }>[] = [...PAY_SOURCES.filter((s): s is Extract<PaySource, { where: "chain" }> => s.where === "chain"), ...HELD_ONLY_SOURCES];
/** True when the source's route into Starknet was measured (quotes at $50 and $500); the rest wait on the planner. */
export const isMeasuredSource = (key: string) => PAY_SOURCES.some((s) => s.key === key);

/** True for a source chain's native coin (ETH, BNB, SOL): its balance also pays the source chain's gas. */
export const isNativeSource = (s: PaySource) => s.where === "chain" && (s.address === Z || s.address === "11111111111111111111111111111111");
export const paySource = (key: string): PaySource | undefined => PAY_SOURCES.find((s) => s.key === key) ?? HELD_ONLY_SOURCES.find((s) => s.key === key) ?? SEARCHED.get(key);

/** Coins found by the picker's live search on a source chain (any coin the chain's routers know): "x:CHAIN:ADDRESS".
 *  Kept in memory for this page; the bridge planner quotes each one live before anything is offered for signing. */
const SEARCHED = new Map<string, Extract<PaySource, { where: "chain" }>>();
export function searchedSource(chain: string, t: { address: string; symbol: string; decimals: number; logo?: string }): Extract<PaySource, { where: "chain" }> | undefined {
  const c = PAY_CHAINS.find((x) => x.key === chain);
  if (!c || !t.address || !t.symbol || !Number.isInteger(t.decimals)) return undefined;
  const known = ALL_CHAIN_SOURCES.find((s) => s.chain === chain && s.address.toLowerCase() === t.address.toLowerCase());
  if (known) return known;
  const key = `x:${chain}:${t.address}`;
  const s = { key, label: `${t.symbol} · ${c.name}`, symbol: t.symbol, where: "chain" as const, chain, chainId: c.chainId, tokenSymbol: t.symbol, wallet: c.wallet, address: t.address, decimals: t.decimals, logo: t.logo ?? "" };
  SEARCHED.set(key, s);
  return s;
}
/** The Starknet token a "sn:" key pays with (core symbol or any "sn:0x…" address); undefined for other chains. */
export const snTokenOf = (key: string): string | undefined => (/^sn:0x[0-9a-fA-F]+$/.test(key) ? key.slice(3) : (() => { const s = paySource(key); return s?.where === "starknet" ? s.token : undefined; })());

/** Every Starknet token terminal and buy box starts on STRK (owner 2026-12-08). Other coins (another Starknet
 *  token, or a coin on another chain) are only ever a pick the user makes in "Pay with"; nothing switches it for them. */
export const DEFAULT_PAY_KEY = "sn:STRK";
export function defaultPaySource(): string {
  return DEFAULT_PAY_KEY;
}

/** Where a payment from another chain lands: ONE input, so a linked Starknet address (an EVM / Solana user's own
 *  STARKPad account) or a pasted one plugs in without touching the picker or the bridge. First valid one wins. */
export function payReceiver(o: { connected?: string | null; linked?: string | null; pasted?: string | null }): string | undefined {
  for (const a of [o.connected, o.linked, o.pasted]) if (a && /^0x[0-9a-fA-F]{1,64}$/.test(a.trim()) && BigInt(a.trim()) > 0n) return a.trim();
  return undefined;
}

/** The other-chain sources the selector shows: those the connected wallets hold (balance > 0) and the selected one,
 *  or every one with "Show all". With no wallet on that side, each chain's native coin stands in. */
export function visibleSources(o: { held: Record<string, bigint | null | undefined>; selected: string; showAll: boolean; evm: boolean; solana: boolean }): PaySource[] {
  return PAY_SOURCES.filter((s) => {
    if (s.where !== "chain") return false;
    if (o.showAll || s.key === o.selected) return true;
    const mine = s.wallet === "evm" ? o.evm : o.solana;
    if (!mine) return isNativeSource(s) || s.key === "x:ROBINHOOD_MAINNET:USDG";
    const b = o.held[s.key];
    return b !== null && b !== undefined && b > 0n;
  });
}

// ── the STRK reserve (exact bigint math, 18 decimals) ───────────────────────────────────────────
export const STRK_DECIMALS = 18;
export const STRK_RESERVE_RAW = 5n * 10n ** 18n;

/** STRK still to add so the wallet holds `target` (0 when it already does). Unknown balance = the whole target. */
export function reserveTopUp(strkBal: bigint | null | undefined, target: bigint = STRK_RESERVE_RAW): bigint {
  if (target <= 0n) return 0n;
  if (strkBal === null || strkBal === undefined) return target;
  return strkBal >= target ? 0n : target - strkBal;
}

/** Paying with STRK: the most that can be spent and still leave `reserve` (and never below zero). Max uses this. */
export function maxStrkSpend(strkBal: bigint, reserve: bigint = STRK_RESERVE_RAW): bigint {
  return strkBal > reserve ? strkBal - reserve : 0n;
}

/**
 * Split an input of another token between the buy and the STRK top-up. `costOfNeed` is what `need` STRK costs in
 * that token (from a quote); 3% on top covers the move between the quote and the swap. The top-up never takes more
 * than a quarter of the input (a tiny buy still buys), and nothing when no STRK is needed.
 */
export function reserveSplit(input: bigint, need: bigint, costOfNeed: bigint): { reserve: bigint; rest: bigint } {
  if (input <= 0n || need <= 0n || costOfNeed <= 0n) return { reserve: 0n, rest: input > 0n ? input : 0n };
  const want = (costOfNeed * 103n + 99n) / 100n;
  const cap = input / 4n;
  const reserve = want < cap ? want : cap;
  return { reserve, rest: input - reserve };
}

/** "5 STRK" from a raw reserve (whole or 2-decimal STRK). */
export const reserveLabel = (raw: bigint) => {
  const cents = (raw * 100n) / 10n ** 18n;
  return `${cents / 100n}${cents % 100n ? "." + String(cents % 100n).padStart(2, "0").replace(/0$/, "") : ""} STRK`;
};

// ── receive in (selling) ───────────────────────────────────────────────────────────────────────
export type ReceiveIn =
  | { key: string; label: string; where: "starknet"; token: string; symbol: string }
  | { key: string; label: string; where: "chain"; network: string; destToken: string; symbol: string };

/** Where a sell can be received: Starknet tokens, or the bridge-out networks' tokens (lib/server/starknet/bridge out list,
 *  2026-12-07: Arbitrum's USDT is USDT0 there; BNB Chain receives USDT / USDC, Robinhood ETH). */
const OUT: [string, string, string][] = [
  ["ETHEREUM_MAINNET", "ETH", "ETH"], ["ETHEREUM_MAINNET", "USDC", "USDC"], ["ETHEREUM_MAINNET", "USDT", "USDT"],
  ["BASE_MAINNET", "ETH", "ETH"], ["BASE_MAINNET", "USDC", "USDC"],
  ["ARBITRUM_MAINNET", "ETH", "ETH"], ["ARBITRUM_MAINNET", "USDC", "USDC"], ["ARBITRUM_MAINNET", "USDT", "USDT0"],
  ["BSC_MAINNET", "USDT", "USDT"], ["BSC_MAINNET", "USDC", "USDC"],
  ["SOLANA_MAINNET", "USDC", "USDC"], ["SOLANA_MAINNET", "USDT", "USDT"],
  ["ROBINHOOD_MAINNET", "ETH", "ETH"],
];
export const RECEIVE_IN: ReceiveIn[] = [
  { key: "sn:STRK", label: "STRK", where: "starknet", token: STRK, symbol: "STRK" },
  { key: "sn:ETH", label: "ETH", where: "starknet", token: ETH, symbol: "ETH" },
  { key: "sn:USDC", label: "USDC", where: "starknet", token: USDC, symbol: "USDC" },
  ...OUT.map(([network, sym, dest]): ReceiveIn => ({ key: `x:${network}:${dest}`, label: `${sym} · ${PAY_CHAINS.find((c) => c.key === network)!.name}`, where: "chain", network, destToken: dest, symbol: sym })),
];

/** Where a sell's proceeds go: a Starknet swap into a token, or the bridge-out to a network in a token. */
export function receiveRoute(key: string): { kind: "swap"; buy: string } | { kind: "out"; network: string; destToken: string } {
  if (/^sn:0x[0-9a-fA-F]+$/.test(key)) return { kind: "swap", buy: key.slice(3) }; // any other Starknet token (the picker's search)
  const r = RECEIVE_IN.find((x) => x.key === key) ?? RECEIVE_IN[0];
  return r.where === "starknet" ? { kind: "swap", buy: r.token } : { kind: "out", network: r.network, destToken: r.destToken };
}
