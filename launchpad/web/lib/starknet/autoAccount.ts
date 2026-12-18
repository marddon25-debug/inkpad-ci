// AUTOMATIC STARKPAD ACCOUNT FOR CROSS-CHAIN BUYS (pure: runs in the browser and in node tests).
//
// Owner 2026-12-09: "when doing the buy thing from other chains, i shouldn't even have a starknet wallet, you need to
// make the artificial one yourself". A visitor who pays from an EVM or Solana wallet and has NO Starknet wallet gets
// their STARKPad account (lib/starknet/virtualAccount.ts: the key ground from one fixed, starkpad.fun-bound signature
// of the wallet they pay with) opened by the Buy button itself; the bought tokens land there and the page uses it as
// their Starknet wallet. ON by default; NEXT_PUBLIC_STARKNET_AUTO_ACCOUNT=0 at build time turns it off.
//
// Never chosen when a Starknet wallet is connected or remembered (Ready, Braavos, a linked account, an open STARKPad
// account): those keep today's behaviour.

export const STARKNET_AUTO_ACCOUNT = process.env.NEXT_PUBLIC_STARKNET_AUTO_ACCOUNT !== "0";

export type AutoKind = "evm" | "solana";

/** Which wallet opens the account for this buy, or null when the automatic account doesn't apply. */
export function autoAccountKind(o: {
  on?: boolean;
  /** a Starknet wallet is connected, or this browser remembers one that is reconnecting */
  hasStarknetWallet: boolean;
  /** this page may open a STARKPad account (starkpad.fun or local dev: lib/starknet/virtualHost.ts) */
  hostAllowed: boolean;
  chainKind: string | undefined;
  evmAddress?: string | null;
  solanaAddress?: string | null;
}): AutoKind | null {
  if (!(o.on ?? STARKNET_AUTO_ACCOUNT) || o.hasStarknetWallet || !o.hostAllowed) return null;
  if (o.chainKind === "evm" && o.evmAddress) return "evm";
  if (o.chainKind === "solana" && o.solanaAddress) return "solana";
  return null; // a deposit-address chain, or the paying wallet isn't connected yet
}

/** How far the quote for the new account may fall below the one the user pressed Buy on before we stop and ask. */
export const AUTO_REQUOTE_TOLERANCE_BPS = 100;

/** The route quoted again for the freshly opened account still gives at least 99% of what the user saw. */
export function requoteAcceptable(seen: string | bigint, now: string | bigint, toleranceBps: number = AUTO_REQUOTE_TOLERANCE_BPS): boolean {
  let a: bigint, b: bigint;
  try { a = BigInt(seen); b = BigInt(now); } catch { return false; }
  if (a <= 0n || b <= 0n) return false;
  return b * 10_000n >= a * BigInt(10_000 - toleranceBps);
}

export const AUTO_PRICE_MOVED = "The price moved while your STARKPad account opened. Check the new amount and press Buy again: nothing was sent.";

/** The line under the Buy button while the account isn't open yet. */
export function autoAccountNote(kind: AutoKind, walletName?: string): string {
  const w = walletName || (kind === "solana" ? "your Solana wallet" : "your EVM wallet");
  return `No Starknet wallet needed: Buy opens your STARKPad account with ${w} (one free signature that sends nothing; the very first time, one more confirms it before anything is sent to it), and what you buy lands there.`;
}

// ── the wallet that opened a STARKPad account went away: lock the account (lib/client/virtualStarknet.ts) ──
/** Silent reconnects on page load get this long to bring the source wallet back (the wallet store gives up after 5 s). */
export const SOURCE_SETTLE_MS = 6_000;
/** Lock when the source wallet is gone or switched. `connected`: the source network's connected address now (null =
 *  none); `waiting`: still inside the reconnect window, or the wallet is reconnecting. */
export function sourceGone(kind: AutoKind, source: string, connected: string | null | undefined, waiting: boolean): boolean {
  // (EVM hex compares case-blind; a Solana base58 address is case-sensitive)
  if (connected) return kind === "evm" ? connected.toLowerCase() !== source.toLowerCase() : connected !== source;
  return !waiting;
}
