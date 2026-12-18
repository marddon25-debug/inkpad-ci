// Elysium launch-page wording, pure (the node tests import it). On Elysium the pad's base quote is WHYPE, but the creator
// pays HYPE: the launch flow wraps what it needs (owner 2026-11-04: "can pay with hype, doesn't need to be whype"), so
// every label the creator reads says HYPE. Logic (quote address, allowlist, symbols matched by other code) never sees it.

/** Whether `addr` is the chain's wrapped base on Elysium, shown as the native coin. */
export function elysiumHypeLabel(chainKey: string, baseWrapsNative: boolean, addr: string, baseAddrLc: string): boolean {
  return chainKey === "elysium-mainnet" && baseWrapsNative && !!baseAddrLc && addr.toLowerCase() === baseAddrLc;
}
