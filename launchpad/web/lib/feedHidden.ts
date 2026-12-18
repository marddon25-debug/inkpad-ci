// Tokens HIDDEN FROM FEEDS (owner 2026-11-06: "hide my unipad tokens for now from the launchpad"): off every listing
// (chain page, home, Discover, trending rail + bar, search, terminal/scan/swap feeds), but their token pages stay open so
// holders can still trade and claim. NOT lib/unlistedTokens.ts (that one 404s the page). Arc only: the owner's Elysium
// token ($ELYSPAD, same creator 0xa627…4444) stays featured.
// Reversible: NEXT_PUBLIC_HIDE_OWNER_TOKENS=0 lists them again.
export const FEED_HIDE_ON = (process.env.NEXT_PUBLIC_HIDE_OWNER_TOKENS ?? "1") !== "0";
/** The owner's wallets: every Arc token they created is hidden. */
export const FEED_HIDDEN_CREATORS: ReadonlySet<string> = new Set([
  "0xa6274c9b22c127143b201294eddc51c344444444", // owner / fee wallet
  "0xaca819e57522fff74386f1a8f3b64b0000000000", // owner's launch wallet ($UNIPAD's creator)
]);
/** By address too, whatever the feed knows of the creator: $UNIPAD. */
export const FEED_HIDDEN_TOKENS: ReadonlySet<string> = new Set([
  "0xc2ffbcfb814163d7e237d93449e32a04f6ab6c5c",
]);
const HIDE_CHAINS = new Set(["arc-mainnet"]);
export function hiddenFromFeeds(chain: string | undefined, address: string, creator?: string | null): boolean {
  if (!FEED_HIDE_ON || !HIDE_CHAINS.has(chain ?? "")) return false;
  return FEED_HIDDEN_TOKENS.has(address.toLowerCase()) || (!!creator && FEED_HIDDEN_CREATORS.has(creator.toLowerCase()));
}
