// How much wrapped ETH to unwrap: all of it, unless it is dust not worth a transaction (under 0.000001 WETH).
// Pure; tested in scripts/inkpad-site.test.mjs.
export const INK_UNWRAP_DUST = 10n ** 12n;
export function inkUnwrapAmount(held: bigint): bigint {
  return held >= INK_UNWRAP_DUST ? held : 0n;
}
