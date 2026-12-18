// Raw balances out of one Starknet balances read, keyed by the address as a number, so a padded
// holding (0x039db4...) and an unpadded pick (0x39db4...) find the same entry. Framework-free so
// node --test can load it (scripts/starknet-tape-health.test.mjs).

const key = (a: string | null | undefined): string => {
  if (!a) return "";
  try { return "0x" + BigInt(a).toString(16); } catch { return ""; }
};

export function rawMap(holdings: readonly { address: string; raw: string }[] | null | undefined): Record<string, bigint> {
  const out: Record<string, bigint> = {};
  for (const h of holdings ?? []) {
    const k = key(h.address);
    if (!k) continue;
    try { out[k] = BigInt(h.raw); } catch { /* not a number: leave it unknown */ }
  }
  return out;
}

/** undefined = not read yet (shown as "-"), never 0 for an unknown. */
export function rawFor(map: Record<string, bigint>, token: string | null | undefined): bigint | undefined {
  const k = key(token);
  return k ? map[k] : undefined;
}
