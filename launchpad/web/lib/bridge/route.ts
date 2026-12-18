// The unified bridge's ROUTER: one From (chain+token) and one To (chain+token) in, and the
// cheapest engine that can actually carry it out. The user never picks CCTP / Relay / LI.FI -
// this decides, from the same chain/token lists the three engines publish for themselves, so a
// pair the picker can offer is always a pair some engine fills.
//
// Rules (in priority order), straight from the three engines' real capabilities:
//   1. CCTP   - native USDC between Arc and an EVM chain Circle has a verified Arc lane with
//               (CCTP_SOURCE_CHAINS), either direction. Cheapest for that one case.
//   2. Relay  - Arc is one side and the other (chain, token) is a verified Relay origin
//               (RELAY_ORIGINS): Solana, native coins, every curated token. Either direction.
//   3. LI.FI  - any other EVM->EVM route (non-Arc lanes, cross-asset, the broad token universe
//               neither CCTP nor Relay carries), as long as the source is a chain this app's
//               wallet can sign on. OFFERED whenever an engine can fill it - coverage comes
//               first. The platform fee still rides LI.FI's integrator fee once the owner registers one at
//               portal.li.fi; until then a LI.FI route simply doesn't collect it, which is fine -
//               a route is never hidden for lack of a fee.
// Nothing matches -> no route (the picker can still show it, the card says it plainly).
//
// PURE: data + predicates only, no React, no wallet, no network - so the node test loads it and
// the browser shares the exact rules the UI routes by.
import { RELAY_ORIGINS, ARC_CHAIN_ID, RELAY_SOLANA, NATIVE_EVM, SOL_NATIVE } from "@/lib/relayBuy";
import { ELYSIUM_ID, ELYSIUM_TOKENS, HYPEREVM_ID, elysiumPlan } from "@/lib/bridge/elysium";
import { CCTP_SOURCE_CHAINS } from "@/lib/generated/cctpChains";
import { canSendFrom, isEvmChain, SOURCE_CHAINS, ASSET_CHAINS } from "@/lib/assets";

export const ARC_ID = ARC_CHAIN_ID;
export { RELAY_SOLANA };

export type Engine = "cctp" | "relay" | "lifi" | "elysium";

/** One selectable (chain, token) in the unified picker. */
export interface BridgeToken {
  chainId: number;
  chainName: string;
  vm: "evm" | "svm";
  symbol: string;
  /** The token's address / native sentinel / Solana mint (as RELAY_ORIGINS or CCTP records it). */
  currency: string;
  decimals: number;
  isArc: boolean;
  /** Full token name, when known (by-address tokens carry it; curated ones may omit it). */
  name?: string;
  /** A token logo, when known (by-address tokens resolve one from LI.FI). */
  logoURI?: string;
  /** True for a token the user added by pasting its address (not in the curated catalog). It
   *  routes through the engines like any other, but the UI marks it as custom. */
  custom?: boolean;
}

/** A side of a route: just what the decision needs. */
export interface RouteSide {
  chainId: number;
  symbol: string;
  vm: "evm" | "svm";
  isArc: boolean;
}

export interface RouteResult {
  engine: Engine | null;
  /** Present only when engine is null, to explain why. */
  reason?: "same" | "no-route";
  /** Why this engine was chosen, for an honest one-word hint ("cheapest" / "fastest" / only route). */
  why?: "cheapest" | "fastest" | "only";
}

// ── capability sets, read from the engines' own published lists ──
/** Non-Arc EVM chains Circle has a verified native-USDC Arc lane with. */
const CCTP_IDS = new Set<number>(CCTP_SOURCE_CHAINS.map((c) => c.id));
const relayKey = (chainId: number, symbol: string) => `${chainId}:${symbol.toUpperCase()}`;
const RELAY_SET = new Set<string>(RELAY_ORIGINS.map((o) => relayKey(o.chainId, o.symbol)));

export const isArcId = (chainId: number): boolean => chainId === ARC_ID;
/** True for an EVM chain Circle bridges native USDC to/from Arc on. */
export const isCctpLane = (chainId: number): boolean => CCTP_IDS.has(chainId);
/** True when Relay publishes this exact (chain, token) as a verified Arc-bridge origin. */
export const isRelayOrigin = (chainId: number, symbol: string): boolean => RELAY_SET.has(relayKey(chainId, symbol));

/**
 * The engine that will carry `from -> to`, or null when nothing can. Symmetric in direction:
 * Arc on either side is treated the same, so the ⇅ swap never changes which engine is chosen,
 * only its direction.
 */
export function pickRoute(from: RouteSide, to: RouteSide): RouteResult {
  if (from.chainId === to.chainId && from.symbol.toUpperCase() === to.symbol.toUpperCase()) return { engine: null, reason: "same" };

  // 0. Elysium (99901): its canonical Orbit bridge from HyperEVM (no CCTP there; Relay's instant exits are picked
  //    inside the Elysium card, UnifiedBridge). HYPE / USDC only; any other chain goes through HyperEVM on a normal engine
  //    first (in) or after (out) - see lib/bridge/elysium.ts. Exits wait the rollup's challenge period (read at runtime).
  if (from.chainId === ELYSIUM_ID || to.chainId === ELYSIUM_ID) {
    const plan = elysiumPlan(from, to);
    if (!plan) return { engine: null, reason: "no-route" };
    if (!plan.twoStep) return { engine: "elysium", why: "only" };
    // The other end must itself route to/from HyperEVM's HYPE or USDC.
    const hop: RouteSide = { chainId: HYPEREVM_ID, symbol: plan.hop.symbol, vm: "evm", isArc: false };
    const outer = plan.leg.dir === "in" ? pickRoute(from, hop) : pickRoute(hop, to);
    return outer.engine ? { engine: "elysium", why: "only" } : { engine: null, reason: "no-route" };
  }

  const fromArc = isArcId(from.chainId);
  const toArc = isArcId(to.chainId);
  const oneArc = fromArc !== toArc; // exactly one side is Arc
  const other = fromArc ? to : toArc ? from : null;

  // 1. CCTP: native USDC, Arc on one side, the other a verified CCTP Arc lane. Relay can carry
  //    this same pair, but CCTP is CHEAPEST (Circle takes no bridge margin — only our platform fee + gas —
  //    whereas Relay adds a solver margin), so for USDC EVM <-> Arc CCTP always wins on net received.
  if (oneArc && other && from.symbol.toUpperCase() === "USDC" && to.symbol.toUpperCase() === "USDC" && isCctpLane(other.chainId)) {
    return { engine: "cctp", why: "cheapest" };
  }

  // 2. Relay: Arc on one side, the other a verified Relay origin (covers Solana, native, every
  //    curated token). Relay as wired here is Arc-anchored, so it never carries non-Arc lanes.
  //    Reached only when CCTP can't (non-USDC, Solana, a native coin…), where Relay is the fast
  //    (~seconds) and usually only path — so it is the best available for the pair.
  if (oneArc && other && isRelayOrigin(other.chainId, other.symbol)) {
    return { engine: "relay", why: "fastest" };
  }

  // 2b. Relay, CROSS-VM: a curated (chain, token) on each side where the two sides are different
  //     VMs - i.e. Solana <-> an EVM chain (e.g. Solana -> Base), in either direction. This is the
  //     piece that makes the bridge truly any-chain-to-any-chain: CCTP is Arc-USDC only, LI.FI
  //     signs EVM sources only, so nothing else here carries a Solana<->non-Arc lane. Relay fills
  //     both ways and the user signs one origin deposit (EVM via wagmi, or the Solana wallet).
  //     EVM<->EVM stays on LI.FI below (broad token universe, and it collects the fee once the
  //     integrator is registered); same-VM Solana<->Solana isn't a thing here.
  if (from.vm !== to.vm && isRelayOrigin(from.chainId, from.symbol) && isRelayOrigin(to.chainId, to.symbol)) {
    return { engine: "relay", why: "only" };
  }

  // 3. LI.FI: the breadth engine — any remaining EVM -> EVM route (non-Arc lanes, cross-asset,
  //    and the whole long tail of tokens neither CCTP nor Relay lists), source signable by this
  //    app's wallet. OFFERED whenever LI.FI can fill it: coverage comes first, so a pair is never
  //    hidden for lack of a configured fee integrator. The platform fee rides LI.FI's integrator fee once
  //    the owner registers one at portal.li.fi; until then the route still works, it just doesn't
  //    collect the fee (the proxy retries fee-free on a 1011). CCTP/Relay are preferred above
  //    because they're cheaper/faster AND they collect the fee today.
  if (from.vm === "evm" && to.vm === "evm" && canSendFrom(from.chainId) && isEvmChain(to.chainId)) {
    return { engine: "lifi", why: "only" };
  }

  // 3b. LI.FI to Solana: an EVM source Relay doesn't list (Cronos, Sei, Plasma, Sonic…) or a token
  //     beyond Relay's curated pair. LI.FI delivers to Solana (measured 2026-10-28: /connections
  //     carries those chains to Solana USDC); the user signs only the EVM source. The reverse
  //     (Solana -> such a chain) stays unrouted: it would need a Solana signature through LI.FI.
  if (from.vm === "evm" && to.vm === "svm" && canSendFrom(from.chainId)) {
    return { engine: "lifi", why: "only" };
  }

  return { engine: null, reason: "no-route" };
}

// ── the unified catalog ──────────────────────────────────────────────────────────────────
const NAME: Record<number, string> = Object.fromEntries(CCTP_SOURCE_CHAINS.map((c) => [c.id, c.name]));
// Relay's labels fill in the rest (Arc, Solana, chains not in the CCTP set).
for (const o of RELAY_ORIGINS) NAME[o.chainId] ??= o.chain;

function relayToken(o: (typeof RELAY_ORIGINS)[number]): BridgeToken {
  return {
    chainId: o.chainId,
    chainName: o.chain,
    vm: o.vm,
    symbol: o.symbol,
    currency: o.currency,
    decimals: o.decimals,
    isArc: isArcId(o.chainId),
  };
}

/**
 * Every (chain, token) the unified bridge can offer, de-duplicated: every verified Relay origin,
 * plus native USDC on each CCTP lane Relay doesn't already list (so a CCTP-only chain like Sei
 * is still selectable and routes through Circle). Ordered Arc first, then by a popularity rank,
 * then alphabetically - the picker groups by chain.
 */
export const BRIDGE_TOKENS: BridgeToken[] = (() => {
  const out: BridgeToken[] = [];
  const seen = new Set<string>();
  const add = (t: BridgeToken) => { const k = `${t.chainId}:${t.symbol.toUpperCase()}`; if (!seen.has(k)) { seen.add(k); out.push(t); } };
  for (const o of RELAY_ORIGINS) add(relayToken(o));
  // Elysium: its canonical bridge's two tokens (lib/bridge/elysium.ts).
  for (const t of Object.values(ELYSIUM_TOKENS)) add({ chainId: ELYSIUM_ID, chainName: "Elysium", vm: "evm", symbol: t.symbol, currency: t.l2, decimals: t.decimals, isArc: false });
  for (const c of CCTP_SOURCE_CHAINS) {
    add({ chainId: c.id, chainName: c.name, vm: "evm", symbol: "USDC", currency: c.usdc, decimals: 6, isArc: false });
  }
  return out;
})();

/** Chains in the catalog, ordered for the picker (Arc first, then popular, then the rest). */
const POPULAR = [8453, 1, 42161, 10, 56, 137, 43114, RELAY_SOLANA, 59144, 130, 480, 146];
const rank = (id: number) => (id === ARC_ID ? -1 : POPULAR.indexOf(id) === -1 ? 999 : POPULAR.indexOf(id));

export interface BridgeChain { chainId: number; name: string; vm: "evm" | "svm"; isArc: boolean; tokens: BridgeToken[]; logoURI?: string }

export const BRIDGE_CHAINS: BridgeChain[] = (() => {
  const by = new Map<number, BridgeChain>();
  for (const t of BRIDGE_TOKENS) {
    let c = by.get(t.chainId);
    if (!c) { c = { chainId: t.chainId, name: t.chainName, vm: t.vm, isArc: t.isArc, tokens: [] }; by.set(t.chainId, c); }
    c.tokens.push(t);
  }
  return [...by.values()].sort((a, b) => rank(a.chainId) - rank(b.chainId) || a.name.localeCompare(b.name));
})();

// Logos for the curated tokens, which carry no logoURI of their own (URLs as LI.FI's token
// registry lists them, all on /api/logo's allowlist). Keyed by symbol.
const MAJOR_LOGO: Record<string, string> = {
  USDC: "https://assets.coingecko.com/coins/images/6319/small/usdc.png",
  USDT: "https://assets.coingecko.com/coins/images/325/small/Tether.png",
  "USDC.E": "https://assets.coingecko.com/coins/images/6319/small/usdc.png", // bridged USDC (Soneium)
  ETH: "https://assets.coingecko.com/coins/images/279/small/ethereum.png",
  WETH: "https://assets.coingecko.com/coins/images/2518/small/weth.png",
  SOL: "https://assets.coingecko.com/coins/images/4128/small/solana.png",
  DAI: "https://assets.coingecko.com/coins/images/9956/small/Badge_Dai.png",
  WBTC: "https://assets.coingecko.com/coins/images/7598/small/wrapped_bitcoin_wbtc.png",
  BNB: "https://assets.coingecko.com/coins/images/825/small/binance-coin-logo.png",
  XDAI: "https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/ethereum/assets/0x6B175474E89094C44Da98b954EedeAC495271d0F/logo.png",
  HYPE: "https://static.debank.com/image/hyper_token/logo_url/hyper/0b3e288cfe418e9ce69eef4c96374583.png",
  APE: "https://static.debank.com/image/ape_token/logo_url/ape/2357165eac1453c46f526704b51a801b.png",
  POL: "https://static.debank.com/image/matic_token/logo_url/matic/6f5a6b6f0732a7a235131bd7804d357c.png",
  AVAX: "https://static.debank.com/image/avax_token/logo_url/avax/0b9c84359c84d6bdd5bfda9c2d4c4a82.png",
  MON: "https://static.debank.com/image/monad_token/logo_url/monad/9df1611d238781f78045fba9101359a3.png",
};

// Every chain the unified picker offers: the curated catalog chains (Arc first, then popular), then
// EVERY other EVM chain LI.FI can send from - those carry no curated tokens, only their live LI.FI
// token universe. Each carries LI.FI's chain logo when it has one. Shared by the card and the
// pair-coverage check (scripts/bridge-pair-matrix.mjs), so the check walks exactly what users see.
const CHAIN_LOGO = new Map<number, string>(ASSET_CHAINS.filter((c) => c.logoURI).map((c) => [c.id, c.logoURI]));
// Solana is keyed under Relay's id in the catalog and LI.FI's id in its chain list.
const SOLANA_LOGO = ASSET_CHAINS.find((c) => c.type === "SVM")?.logoURI;
if (SOLANA_LOGO) CHAIN_LOGO.set(RELAY_SOLANA, SOLANA_LOGO);

/** A chain's logo URL (LI.FI's chain icon; Solana under Relay's id too), or undefined. */
export const bridgeChainLogo = (chainId: number): string | undefined => CHAIN_LOGO.get(chainId);

/** A token's logo URL: the curated-major logo for its symbol (USDC always shows USDC, including
 *  Arc's gas-coin USDC), else its own logoURI, else - for a chain's native coin - the chain's logo.
 *  Undefined only for a long-tail token with no logo anywhere; the avatar then draws a lettered disc. */
export function bridgeTokenLogo(t: Pick<BridgeToken, "chainId" | "symbol" | "currency" | "logoURI">): string | undefined {
  return MAJOR_LOGO[t.symbol.toUpperCase()] || t.logoURI || (t.currency.toLowerCase() === NATIVE_EVM || t.currency === SOL_NATIVE ? CHAIN_LOGO.get(t.chainId) : undefined);
}
export const PICKER_CHAINS: BridgeChain[] = (() => {
  const out: BridgeChain[] = BRIDGE_CHAINS.map((c) => ({ ...c, logoURI: c.logoURI ?? CHAIN_LOGO.get(c.chainId) }));
  const have = new Set(out.map((c) => c.chainId));
  for (const c of SOURCE_CHAINS) {
    if (have.has(c.id)) continue;
    have.add(c.id);
    out.push({ chainId: c.id, name: c.name, vm: "evm", isArc: c.id === ARC_ID, tokens: [], logoURI: c.logoURI });
  }
  return out;
})();

export const findBridgeToken = (chainId: number, symbol: string): BridgeToken | undefined =>
  BRIDGE_TOKENS.find((t) => t.chainId === chainId && t.symbol.toUpperCase() === symbol.toUpperCase());

/** Arc USDC's 6-dp ERC-20 interface (the same balance as the 18-dp native gas coin). */
export const ARC_USDC_ERC20 = "0x3600000000000000000000000000000000000000";

/**
 * The token as LI.FI knows it. LI.FI keys Arc's USDC as the 6-dp ERC-20 at 0x3600… (it maps the
 * native sentinel there too), while the catalog carries Arc USDC as the 18-dp native coin that
 * Relay uses. Handing LI.FI the native entry sent amounts 10^12 too large out of Arc (no quote)
 * and read its 6-dp answers into Arc as 18-dp (a near-zero "You receive"). Every other token is
 * passed through unchanged.
 */
export function lifiSide<T extends Pick<BridgeToken, "chainId" | "currency" | "decimals" | "symbol">>(t: T): T {
  if (t.chainId === ARC_ID && t.symbol.toUpperCase() === "USDC" && t.currency.toLowerCase() === NATIVE_EVM) return { ...t, currency: ARC_USDC_ERC20, decimals: 6 };
  return t;
}

export const toRouteSide = (t: BridgeToken): RouteSide => ({ chainId: t.chainId, symbol: t.symbol, vm: t.vm, isArc: t.isArc });

/** A one-word, honest label for the chosen engine - shown subtly, never as a choice. */
export const engineHint = (e: Engine): string => (e === "cctp" ? "via Circle" : e === "relay" ? "via Relay" : e === "elysium" ? "via Elysium's bridge" : "via LI.FI");

/** The honest reason this engine was picked, shown next to the hint ("cheapest"/"fastest"/only). */
export const whyLabel = (w: NonNullable<RouteResult["why"]>): string => (w === "cheapest" ? "cheapest route" : w === "fastest" ? "fastest route" : "only route");

export { NATIVE_EVM, SOL_NATIVE };
