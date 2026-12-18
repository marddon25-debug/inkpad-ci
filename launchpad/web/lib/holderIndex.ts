// HOLDER COUNTS THAT WAIT ON AN EXPLORER KEY (2026-11-12, listing Robinhood Chain + BNB Chain on the launchpad).
//
// Measured, not assumed: robinhoodchain.blockscout.com answers its keyless /api/v2 with a Cloudflare challenge (HTTP 403),
// and BNB Chain has no public Blockscout at all (lib/chains.ts) - only a Transfer-log sweep through a capped keyless
// getLogs endpoint, which is a partial read on any token with history. Neither is a holder index. Until an explorer API
// key is wired in for the chain, every holder figure there is "-" (lib/unread.ts UNREAD_HOLDERS: not read, never 0),
// with this note beside it. Remove a chain from this map in the same change that wires its keyed reader.
// Client-safe: no server imports (the note is shown by components/HoldersPanel.tsx through MarketData.holdersNote).
export const HOLDER_INDEX_PENDING: Readonly<Record<string, string>> = {
  robinhood: "Holder counts on Robinhood Chain need an explorer API key; until one is set they show -.",
  "bsc-mainnet": "Holder counts on BNB Chain need an explorer API key; until one is set they show -.",
};

/** The note to show beside "-" when this chain's holder index waits on a key, else null. */
export function holderIndexPending(chainKey: string | null | undefined): string | null {
  return (chainKey && HOLDER_INDEX_PENDING[chainKey]) || null;
}
