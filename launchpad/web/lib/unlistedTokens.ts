/** Tokens the owner unlisted (lowercase, Arc mainnet): off every feed, and the token page answers
 *  not found. 0xc2dd… 2026-10-17; the first $UNIPAD launch (replaced by 0xc2ff…6c5c) 2026-11-02. */
export const ARC_UNLISTED: ReadonlySet<string> = new Set([
  "0xc2ddb36c3210d05d00e41216698210b6ca66c439",
  "0x0374e89d05ade791ebda7633ef4a3e55d095f637",
]);
export const isUnlisted = (chain: string, address: string) => chain === "arc-mainnet" && ARC_UNLISTED.has(address.toLowerCase());
