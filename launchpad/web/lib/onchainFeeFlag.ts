// Whether the app SKIPS its 0.3% app fee for pad v3.2 tokens whose platform fee is charged on-chain (their v2
// pair / v4 pool). DEFAULT: OFF - the app charges its fee on every swap, on top of the on-chain fee (user,
// 2026-10-16: "charge 0.3% from each swap .. and even the bundle and other stuff").
// NEXT_PUBLIC_SKIP_APP_FEE_ONCHAIN=1 turns the skip on. A literal process.env read so Next inlines it; the
// try keeps a sandbox with no `process` (the offline tests) on the default.
function readFlag(): boolean {
  try {
    return process.env.NEXT_PUBLIC_SKIP_APP_FEE_ONCHAIN === "1";
  } catch {
    return false;
  }
}
export const SKIP_APP_FEE_ONCHAIN = readFlag();
