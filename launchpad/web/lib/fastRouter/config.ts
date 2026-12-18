// UniRouter wiring. DARK until both are set: NEXT_PUBLIC_FAST_ROUTER=1 turns the one-tap bar on, and the chain's
// router address must be configured (UniRouter is not deployed to any mainnet yet; deploys need the owner's OK).
// Literal env refs so Next inlines them.
import { getAddress, type Address } from "viem";

// Literal NEXT_PUBLIC refs so Next inlines them into the client bundle; the `typeof process` guard keeps the
// top-level read from throwing in a non-Next runtime without `process` (the vm sandbox in unit tests).
const ENV: Record<string, string | undefined> = typeof process === "undefined" ? {} : {
  on: process.env.NEXT_PUBLIC_FAST_ROUTER,
  "arc-mainnet": process.env.NEXT_PUBLIC_FAST_ROUTER_ARC_MAINNET,
  "robinhood-mainnet": process.env.NEXT_PUBLIC_FAST_ROUTER_ROBINHOOD_MAINNET,
  "base-mainnet": process.env.NEXT_PUBLIC_FAST_ROUTER_BASE_MAINNET,
  "bsc-mainnet": process.env.NEXT_PUBLIC_FAST_ROUTER_BSC_MAINNET,
  "monad-mainnet": process.env.NEXT_PUBLIC_FAST_ROUTER_MONAD_MAINNET,
};

export const FAST_ROUTER_ON = ENV.on === "1";

const ROUTER_ENV: Record<string, string | undefined> = ENV;

/** The chain's UniRouter from the build env, or null (flag off, unset, or not an address). On Arc the owner can also
 *  register it from /owner without a redeploy: see useFastRouter (components/trade/FastTradeBar.tsx). */
export function fastRouterFor(chainKey: string, env: Record<string, string | undefined> = ROUTER_ENV, on = FAST_ROUTER_ON): Address | null {
  if (!on) return null;
  const v = (env[chainKey] ?? "").trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(v) || /^0x0{40}$/i.test(v)) return null;
  return getAddress(v);
}
