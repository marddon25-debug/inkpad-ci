// Pasted-token support for the unified bridge: classify a pasted string as an EVM token address
// or a Solana SPL mint, so the picker knows which VM it belongs to and the resolver knows which
// chain id to look it up under. Pure + dependency-free: the node test loads it as-is, and the
// route, the client helper and the picker all share one classifier (so "is this an address?"
// can never mean two different things in two places).

/** LI.FI's own chain id for Solana (its /token + /tokens endpoints key SPL mints under it). */
export const LIFI_SOLANA_ID = 1151111081099710;
/** The unified catalog's Solana id (Relay's). The proxy maps it to LI.FI's id for a lookup. */
export const CATALOG_SOLANA_ID = 792703809;

const EVM_ADDR = /^0x[0-9a-fA-F]{40}$/;
const SOL_MINT = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export type TokenVm = "evm" | "svm";

/** The VM a pasted token address belongs to, or null when it isn't a token address at all. A
 *  0x-40-hex string is EVM; a 32–44 char base58 string is a Solana mint. (The two never collide:
 *  base58 excludes 0/O/I/l and never starts with 0x.) */
export function classifyTokenAddress(raw: string): TokenVm | null {
  const a = (raw || "").trim();
  if (EVM_ADDR.test(a)) return "evm";
  if (SOL_MINT.test(a)) return "svm";
  return null;
}

/** True when a pasted string looks like a token address of either family. */
export const looksLikeTokenAddress = (raw: string): boolean => classifyTokenAddress(raw) !== null;

/** Whether a pasted address is a valid token address for a given catalog chain id (EVM id, or
 *  the catalog's Solana id). Fail closed: an EVM address on the Solana side, or vice versa, is
 *  rejected, so a lookup is never fired against the wrong VM. */
export function isTokenAddressForChain(chainId: number, raw: string): boolean {
  const vm = classifyTokenAddress(raw);
  if (!vm) return false;
  return chainId === CATALOG_SOLANA_ID ? vm === "svm" : vm === "evm";
}
