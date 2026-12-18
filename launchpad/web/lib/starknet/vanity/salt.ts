// A launch salt from the StarkTools vanity grinder (lib/starknet/vanity): optional; when present, hex below 2^248
// (the grinder's range; any felt would deploy, the bound keeps it well inside the field). Pure: used by the server's
// launch plan (lib/server/starknet/curve.ts) and the tests.
export function checkVanitySalt(v: unknown): { salt: string | null; error?: undefined } | { salt?: undefined; error: string } {
  if (v === undefined || v === null || v === "") return { salt: null };
  const t = String(v).trim();
  if (!/^0x[0-9a-fA-F]{1,62}$/.test(t) || BigInt(t) >= 1n << 248n) return { error: "salt: hex, below 2^248" };
  return { salt: "0x" + BigInt(t).toString(16) };
}
