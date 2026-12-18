/** Recovery guards do not sign, broadcast, or retry transactions. */
export function hasContractWalletCode(code: string | undefined): boolean {
  if (!code || code === "0x") return false;
  // EIP-7702 installs exactly this delegation marker on an EOA. It does not
  // make its address dependent on deploying a contract on the destination.
  return !/^0xef0100[0-9a-f]{40}$/i.test(code);
}

export function assertMintWallet(
  current: { address?: string; chainId?: number; connector?: { uid: string } },
  expected: { address: string; connectorUid?: string },
): void {
  if (current.chainId !== 5042) throw new Error("Select Arc Mainnet (5042) in your wallet before finalizing. No mint was submitted.");
  if (current.address?.toLowerCase() !== expected.address.toLowerCase() || current.connector?.uid !== expected.connectorUid) {
    throw new Error("Your connected wallet changed. Reconnect the intended wallet and review the mint again. No mint was submitted.");
  }
}

export function mintFailureState(hash: `0x${string}` | undefined, reason: string) {
  return hash
    ? { phase: "minting" as const, arcTx: hash, reason: `Mint submitted; confirmation is not yet verified. Do not submit another mint. ${reason}` }
    : { phase: "attested" as const, reason };
}

export function bridgeErrorText(error: unknown): string {
  const visited = new Set<unknown>();
  let current = error;
  let unsupported = false, unavailable = false, cancelled = false;
  while (current && typeof current === "object" && !visited.has(current) && visited.size < 10) {
    visited.add(current);
    const e = current as { code?: number; status?: number; statusCode?: number; message?: string; shortMessage?: string; cause?: unknown };
    const text = `${e.shortMessage ?? ""} ${e.message ?? ""}`;
    unsupported ||= e.code === 4200 || /provider does not support the requested method/i.test(text);
    unavailable ||= e.status === 503 || e.statusCode === 503 || /HTTP Status code: 503/i.test(text);
    cancelled ||= e.code === 4001;
    current = e.cause;
  }
  if (cancelled) return "Wallet request cancelled. Your existing transfer is still tracked below.";
  if (unsupported) return "The wallet connection does not support this action. Select Arc Mainnet (5042) in your wallet and reconnect the same account with its named wallet connector. Do not start another bridge transfer.";
  if (unavailable) return "An RPC service is temporarily unavailable (503). Your transfer is still tracked; check its status before retrying the mint. Do not bridge again.";
  const e = error as { shortMessage?: string; message?: string } | null;
  return String(e?.shortMessage ?? e?.message ?? error ?? "Bridge request failed");
}
