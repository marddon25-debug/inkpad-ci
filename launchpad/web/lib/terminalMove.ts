// Sui and Aptos for the terminal (mainnet, ANY token): pure helpers. The app's own "sui"/"aptos"
// chain keys are the TESTNET launchpads, so the terminal uses its own keys for mainnet.

export type MoveTerminalChain = "sui-mainnet" | "aptos-mainnet";

export const MOVE_TERMINAL: Record<MoveTerminalChain, { label: string; ds: string; gt: string }> = {
  "sui-mainnet": { label: "Sui", ds: "sui", gt: "sui-network" },
  "aptos-mainnet": { label: "Aptos", ds: "aptos", gt: "aptos" },
};

export const isMoveTerminalChain = (v: unknown): v is MoveTerminalChain => v === "sui-mainnet" || v === "aptos-mainnet";

const HEX_ADDR = /^0x[0-9a-fA-F]{1,64}$/;
const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/** A Move address as 0x + 64 lowercase hex, or "". */
export function moveAddr(v: unknown): string {
  const s = String(v ?? "").trim();
  return HEX_ADDR.test(s) ? "0x" + s.slice(2).toLowerCase().padStart(64, "0") : "";
}

/** A coin type `0x…::module::Name` with its address in full form (indexers write 0x2::sui::SUI
 *  and 0x000…0002::sui::SUI for the same coin), or "". Generic coin types are not tokens here. */
export function moveCoinType(v: unknown): string {
  const parts = String(v ?? "").trim().split("::");
  if (parts.length !== 3) return "";
  const a = moveAddr(parts[0]);
  if (!a || !IDENT.test(parts[1]) || !IDENT.test(parts[2])) return "";
  return `${a}::${parts[1]}::${parts[2]}`;
}

/** The SHORT form indexers look tokens up by: Dexscreener finds 30 APT pairs for
 *  `0x1::aptos_coin::AptosCoin` and none for the zero-padded form. Addresses that are only an
 *  FA object stay full-length. */
export function moveShort(token: string): string {
  const parts = token.split("::");
  if (parts.length !== 3) return token;
  const hex = parts[0].slice(2).replace(/^0+/, "") || "0";
  return `0x${hex}::${parts[1]}::${parts[2]}`;
}

/** A Move token id: a coin type, or (Aptos fungible assets) a bare metadata-object address. */
export const moveTokenId = (v: unknown): string => moveCoinType(v) || moveAddr(v);

export const isMoveCoinType = (v: string): boolean => moveCoinType(v) !== "";

/** Explorer links per chain. */
export function moveExplorer(chain: MoveTerminalChain) {
  return chain === "sui-mainnet"
    ? { token: (t: string) => `https://suivision.xyz/coin/${moveShort(t)}`, address: (a: string) => `https://suivision.xyz/account/${a}`, tx: (h: string) => `https://suivision.xyz/txblock/${h}` }
    : {
        token: (t: string) => (t.includes("::") ? `https://explorer.aptoslabs.com/coin/${moveShort(t)}?network=mainnet` : `https://explorer.aptoslabs.com/fungible_asset/${t}?network=mainnet`),
        address: (a: string) => `https://explorer.aptoslabs.com/account/${a}?network=mainnet`,
        tx: (h: string) => `https://explorer.aptoslabs.com/txn/${h}?network=mainnet`,
      };
}

/** Trader / tx ids as indexers give them on Move chains: hex addresses and hashes, or Sui's
 *  base58 transaction digests. Anything else is blanked (never rendered into a link). */
export const moveTrader = (v: unknown): string => moveAddr(v);
export function moveTxId(v: unknown): string {
  const s = String(v ?? "").trim();
  if (/^0x[0-9a-fA-F]{64}$/.test(s)) return s.toLowerCase();
  return /^[1-9A-HJ-NP-Za-km-z]{32,64}$/.test(s) ? s : "";
}

/** Sui suix_getTotalSupply / Aptos view results: a decimal string (or number) of base units. */
export function baseUnits(v: unknown): bigint | null {
  const s = typeof v === "number" && Number.isSafeInteger(v) ? String(v) : String(v ?? "");
  return /^\d{1,40}$/.test(s) ? BigInt(s) : null;
}
