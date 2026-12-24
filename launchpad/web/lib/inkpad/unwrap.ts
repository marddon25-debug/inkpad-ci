// ETH that a contract has paid out in its token form: how much of it is worth a row on a page. All of it, from a ten-thousandth
// of an ETH on. Pure; tested in scripts/inkpad-site.test.mjs.
export const INK_UNWRAP_DUST = 10n ** 14n;
export function inkUnwrapAmount(held: bigint): bigint {
  return held >= INK_UNWRAP_DUST ? held : 0n;
}
