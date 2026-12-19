// When an Ink token was created: the time of the transaction that created its contract, from the explorer's API
// (Blockscout v2). Pure apart from the `get` it is handed; tested in scripts/inkpad-site.test.mjs.
const HASH = /^0x[0-9a-fA-F]{64}$/;

/** Unix seconds, or null when the explorer does not say. */
export async function inkLaunchTime(token: string, get: (path: string) => Promise<unknown>): Promise<number | null> {
  const a = (await get(`/api/v2/addresses/${token}`)) as { creation_transaction_hash?: unknown; creation_tx_hash?: unknown } | null;
  const h = [a?.creation_transaction_hash, a?.creation_tx_hash].find((x): x is string => typeof x === "string" && HASH.test(x));
  if (!h) return null;
  const tx = (await get(`/api/v2/transactions/${h}`)) as { timestamp?: unknown } | null;
  const ms = typeof tx?.timestamp === "string" ? Date.parse(tx.timestamp) : NaN;
  return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : null;
}
