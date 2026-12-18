// The allowance after a confirmed approval, read until it shows the approved amount.
//
// A public RPC behind a load balancer can answer a read from a node that has not yet imported the block the receipt
// came from (seen on Ink, 2026-12-18: the read right after the receipt still returned the old allowance, and the
// trade stopped with "allowance does not match"). So the read is repeated for a few seconds before a mismatch is
// believed; a read that fails outright is retried the same way. It returns the last value read and the caller still
// compares it, so a real mismatch is still refused. Pure: no imports. Tested in scripts/inkpad-settled-allowance.test.mjs.
export async function settledAllowance(
  read: () => Promise<bigint>,
  want: bigint,
  tries = 12,
  gapMs = 500,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<bigint> {
  let last: bigint | null = null;
  for (let i = 0; i < tries; i++) {
    if (i > 0) await sleep(gapMs);
    try {
      last = await read();
      if (last === want) return last;
    } catch { /* a node that cannot answer yet: read again */ }
  }
  if (last === null) throw new Error("Could not read the token's allowance after the approval. Check it before retrying.");
  return last;
}
