// Pure rules for the direct pool sell fallback (see lib/client/directSell.ts): which failed router sells
// offer it, the error the trade flow throws, and the note shown to the user. No wallet / RPC imports, so
// scripts/direct-sell.test.mjs can load it offline.
import type { Address } from "viem";
import { quoterFor, swapRouterFor, type LaunchpadChain } from "@/lib/chains";

/** Thrown by the trade flow when a router sell failed simulation and a direct pool sell is possible. */
export class RouterSellBlocked extends Error {
  readonly chainKey: string;
  readonly token: Address;
  readonly quote: Address;
  readonly reason: string;
  constructor(chainKey: string, token: Address, quote: Address, reason: string) {
    super(
      `Our router can't complete this sale right now (${reason}). You can sell directly in the pool instead; ` +
        "that route skips the creator's sell tax.",
    );
    this.name = "RouterSellBlocked";
    this.chainKey = chainKey;
    this.token = token;
    this.quote = quote;
    this.reason = reason;
  }
}

/** The plain-language note shown next to the direct-sell button. */
export const DIRECT_SELL_NOTE =
  "Direct pool sell: the trade goes straight to the token's pool through the swap layer, not through the launch router. " +
  "It skips the creator's sell tax (the creator earns nothing on this sale); the swap layer's platform fee still applies.";

/**
 * Whether a failed router sell of a token quoted in `quote` should offer the direct pool route: only where
 * the quote asset can blocklist a recipient (anything but the chain's wrapped native, plus Arc, whose
 * base IS USDC) and the chain has a swap layer to route through.
 */
export function directSellEligible(cfg: LaunchpadChain, quote: string): boolean {
  if (!swapRouterFor(cfg) || !quoterFor(cfg)) return false;
  const arc = cfg.key === "arc" || cfg.key.startsWith("arc-");
  return arc || quote.toLowerCase() !== String(cfg.contracts.weth).toLowerCase();
}

