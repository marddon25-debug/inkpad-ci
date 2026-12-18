// The rule behind lib/client/wallets/adapters.ts checkStillConnected (pure, tested).
/** What one silent answer means for a shown connection: "keep", "drop", or the new address. Pure (tested). */
export function stillConnectedVerdict(shown: string, answer: { ok: true; address: string } | { ok: false; timedOut: boolean }): "keep" | "drop" | { address: string } {
  if (!answer.ok) return answer.timedOut ? "keep" : "drop";
  if (!answer.address) return "drop";
  return answer.address === shown ? "keep" : { address: answer.address };
}
