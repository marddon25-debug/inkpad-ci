/** Shared, testable boundary: production voting must never substitute a live balance. */
export async function readSnapshotBalance(input: {
  mainnet: boolean;
  historical: () => Promise<bigint>;
  live: () => Promise<bigint>;
}): Promise<{ balance: bigint; historical: boolean }> {
  try {
    return { balance: await input.historical(), historical: true };
  } catch (error) {
    if (input.mainnet) {
      throw Object.assign(new Error("snapshot balance unavailable; mainnet voting requires a working archive RPC"), { status: 503 });
    }
    const e = error as { details?: string; shortMessage?: string; message?: string };
    const message = String(e?.details ?? e?.shortMessage ?? e?.message ?? "");
    if (!/archive|missing trie node|state.*(unavailable|not available|pruned)|older than|-32602/i.test(message)) {
      throw Object.assign(new Error("could not read your balance at the snapshot block - try again"), { status: 503 });
    }
    return { balance: await input.live(), historical: false };
  }
}
