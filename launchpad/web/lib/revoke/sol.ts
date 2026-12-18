// Solana's version of an approval: an SPL token account can name ONE delegate that may move up to `delegatedAmount`
// of it. Pure parsing of getTokenAccountsByOwner (jsonParsed), so it is unit-tested without a network.
export const SOL_TOKEN_PROGRAMS = ["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"] as const;

export interface SolDelegate {
  /** the token account that carries the delegation */
  account: string;
  mint: string;
  program: string;
  delegate: string;
  /** what the delegate may still move (smallest units) */
  amount: bigint;
  /** what the account holds now */
  balance: bigint;
  decimals: number;
}

interface ParsedAccount { pubkey?: string; account?: { data?: { parsed?: { info?: { mint?: string; delegate?: string; delegatedAmount?: { amount?: string }; tokenAmount?: { amount?: string; decimals?: number } } } } } }

/** The accounts with a live delegation: a delegate set AND a non-zero delegated amount. */
export function delegatesFromAccounts(value: readonly unknown[], program: string): SolDelegate[] {
  const out: SolDelegate[] = [];
  for (const v of value as ParsedAccount[]) {
    const info = v?.account?.data?.parsed?.info;
    if (!v?.pubkey || !info?.mint || !info.delegate) continue;
    let amount: bigint;
    try { amount = BigInt(info.delegatedAmount?.amount ?? "0"); } catch { continue; }
    if (amount <= 0n) continue;
    out.push({ account: v.pubkey, mint: info.mint, program, delegate: info.delegate, amount, balance: BigInt(info.tokenAmount?.amount ?? "0"), decimals: Number(info.tokenAmount?.decimals ?? 0) });
  }
  return out;
}
/** SPL Token `Revoke` (instruction 5): clears the account's delegate. Accounts: the token account, then its owner. */
export const SOL_REVOKE_DATA = new Uint8Array([5]);
