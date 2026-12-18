/** Legacy Move panels accept whole tokens only. Never round or rewrite a user's input. */
export function parseWholeMoveAmount(value: string, decimals = 0): number | null {
  if (!/^\d{1,20}$/.test(value) || !Number.isInteger(decimals) || decimals < 0 || decimals > 19) return null;
  const amount = BigInt(value);
  if (amount <= 0n || amount > BigInt(Number.MAX_SAFE_INTEGER) || amount * (10n ** BigInt(decimals)) > (2n ** 64n - 1n)) return null;
  return Number(amount); // Exact by the safe-integer bound above; no fractional tokens.
}
