// The oracle pool's pricing, as the contract computes it (contracts/src/crosschain/UniOraclePool.sol): x*y=k on the
// signed home reserves adjusted by local fills since `mirrored`; the fee comes off the input on buys and off the output
// on sells. Pure; the client previews with it and sets its minimum from it.
export interface OracleQuote { taker: `0x${string}`; tokenReserve: bigint; quoteReserve: bigint; mirrored: bigint; issuedAt: bigint; expiry: bigint; feeBps: number; side: number; maxIn: bigint; nonce: bigint }

export function oracleBuyOut(T: bigint, Q: bigint, valueIn: bigint, feeBps: number): bigint {
  const inNet = valueIn - (valueIn * BigInt(feeBps)) / 10_000n;
  return (T * inNet) / (Q + inNet);
}
export function oracleSellOut(T: bigint, Q: bigint, tokensIn: bigint, feeBps: number): bigint {
  const gross = (Q * tokensIn) / (T + tokensIn);
  return gross - (gross * BigInt(feeBps)) / 10_000n;
}
/** Share of the token reserve a fill moves (the pool refuses fills above its maxImpactBps: those go to home). */
export function oracleImpactBps(T: bigint, tokens: bigint): number {
  return T > 0n ? Number((tokens * 10_000n) / T) : Infinity;
}
export const parseOracleQuote = (q: Record<string, string | number>): OracleQuote => ({
  taker: q.taker as `0x${string}`, tokenReserve: BigInt(q.tokenReserve), quoteReserve: BigInt(q.quoteReserve), mirrored: BigInt(q.mirrored),
  issuedAt: BigInt(q.issuedAt), expiry: BigInt(q.expiry), feeBps: Number(q.feeBps), side: Number(q.side), maxIn: BigInt(q.maxIn), nonce: BigInt(q.nonce),
});
