// What a bridge actually delivered to the receiving Starknet wallet: its balance now less its
// balance before the bridge started, never below zero and never above what the plan expects. The
// arrival swap sells exactly this, so tokens the wallet already held are never converted (it sold
// min(balance, plan) before: a short delivery topped up from the user's own funds).
export function arrivedAmount(now: bigint, before: bigint, planned: bigint): bigint {
  const got = now - before;
  if (got <= 0n) return 0n;
  return got < planned ? got : planned;
}
