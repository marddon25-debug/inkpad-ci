import "server-only";
// /api/live/stream for the chains whose watchers are not Arc's: Sui (sui, sui-mainnet) and Starknet. Their
// watchers (lib/server/sui/conditions.ts, lib/server/starknet/conditions.ts) publish prices and order changes
// on the same bus; this supplies their address shapes, their wallet-ownership check and their quote.
// null = an EVM chain (the route's own Arc rules apply).
import { isSuiOrderChain, suiKey } from "@/lib/sui/conditions";
import { snKey, SN_ORDERS_CHAIN } from "@/lib/starknet/conditions";

export interface StreamChain {
  /** Canonical token / maker ("" = not one). */
  key: (raw: string) => string;
  /** EventSource cannot send headers: the order capability header rides in `auth`. */
  authorized: (url: string, maker: string, auth: string) => Promise<boolean>;
  quote: (token: string) => Promise<{ priceUsd: number; mcapUsd: number } | null>;
}

export function streamChain(chain: string): StreamChain | null {
  if (isSuiOrderChain(chain)) {
    return {
      key: suiKey,
      authorized: async (url, maker, auth) => {
        const m = await import("@/lib/server/sui/conditions");
        if (!m.suiOrdersLive(chain)) return false;
        return m.suiConditionAuthorized(new Request(url, { headers: { "x-sui-cond-auth": auth } }), maker, chain).catch(() => false);
      },
      quote: async (t) => {
        const m = await import("@/lib/server/sui/conditions");
        return m.suiOrdersLive(chain) ? m.suiOrderPrice(chain, t).catch(() => null) : null;
      },
    };
  }
  if (chain === SN_ORDERS_CHAIN) {
    return {
      key: snKey,
      authorized: async (url, maker, auth) => {
        const m = await import("@/lib/server/starknet/conditions");
        return m.snConditionAuthorized(new Request(url, { headers: { "x-sn-cond-auth": auth } }), maker).catch(() => false);
      },
      quote: async (t) => (await import("@/lib/server/starknet/conditions")).snPublicQuote(t).catch(() => null),
    };
  }
  return null;
}
