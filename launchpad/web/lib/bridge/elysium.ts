// Elysium (Kinetiq's Hyperliquid L2, chain 99901, an Arbitrum Orbit chain settling to HyperEVM 999,
// HYPE as gas) on the unified bridge. Its CANONICAL Orbit bridge from HyperEVM is the trustless door (Relay serves
// Elysium HYPE / USDC since 2026-11-09 and LI.FI since ~11-10: the instant exits; costs measured in lib/bridge/elysiumExit.ts):
//   - in  (HyperEVM -> Elysium): HYPE by Inbox.depositEth, USDC through the standard gateway as a
//     retryable. Arrives in minutes.
//   - out (Elysium -> HyperEVM): ArbSys.withdrawEth / the L2 gateway's outboundTransfer, then a CLAIM
//     on HyperEVM's Outbox once an assertion covering it is confirmed: the rollup's challenge period,
//     read from the rollup at runtime (ExitDelay below), never a constant. Always stated before signing.
// Any other chain goes through HyperEVM: the existing fast engines (Circle CCTP for USDC, Relay for
// HYPE/USDC) carry X <-> HyperEVM, the canonical bridge carries HyperEVM <-> Elysium.
// Addresses: lib/multichain/elysium.ts (read on chain 2026-11-03). PURE: no wallet, no network.
import { ELYSIUM } from "@/lib/multichain/elysium";

export const ELYSIUM_ID = 99901;
export const HYPEREVM_ID = 999;
export const NATIVE = "0x0000000000000000000000000000000000000000";
export const NET = ELYSIUM.mainnet;

/** The tokens the canonical bridge carries for us: HYPE (native on both sides) and USDC (Circle's
 *  USDC on HyperEVM <-> the standard-gateway USDC on Elysium, 8.3k in circulation on 2026-11-03). */
export const ELYSIUM_TOKENS = {
  HYPE: { symbol: "HYPE", decimals: 18, l1: NATIVE, l2: NATIVE },
  USDC: { symbol: "USDC", decimals: 6, l1: "0xb88339CB7199b77E23DB6E890353E22632Ba630f", l2: "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65" },
} as const;
export type ElysiumSymbol = keyof typeof ELYSIUM_TOKENS;
export const elysiumToken = (symbol: string) => ELYSIUM_TOKENS[symbol.toUpperCase() as ElysiumSymbol] ?? null;

/**
 * How long an exit started now waits before it can be claimed on HyperEVM. NEVER a constant: it is the rollup's challenge
 * period, which its owner can change in either direction at any time (Kinetiq did on 2026-11-11: confirmPeriodBlocks
 * 483,840 -> 86,400). The server reads it from the rollup (lib/server/elysiumExitDelay.ts -> GET /api/elysium/exit-delay)
 * and pages get it through lib/client/elysiumExitDelay.ts. Unread = null = "-" on screen.
 */
export interface ExitDelay {
  /** seconds from `readAt` until an exit started at `readAt` can be claimed (includes assertions already waiting in line) */
  etaS: number;
  /** the wait once nothing older is in line: the next assertion + the challenge period, in seconds */
  floorS: number;
  /** the rollup's confirmPeriodBlocks at that read (HyperEVM blocks) */
  periodBlocks: number;
  /** when it was read (unix seconds) */
  readAt: number;
}
/** One assertion waiting to be confirmed: created at this HyperEVM block, and how many blocks it must wait. */
export interface WaitingAssertion { createdAt: number; waitBlocks: number }
/**
 * The HyperEVM block at which an exit started at `head` becomes claimable. The rollup confirms assertions in order,
 * each no earlier than its own creation + the challenge period its PARENT was created with. So the exit waits for
 * (a) every assertion already in line, and (b) its own: posted within `gapBlocks`, then `ownWaitBlocks`.
 */
export function exitClaimBlock(head: number, line: WaitingAssertion[], ownWaitBlocks: number, gapBlocks: number): number {
  let backlog = 0;
  for (const w of line) backlog = Math.max(backlog, w.createdAt + w.waitBlocks);
  return Math.max(backlog, head + gapBlocks + ownWaitBlocks);
}
/** Seconds an exit started NOW waits, from a read made earlier (the line ahead shortens as time passes); null when unread. */
export function exitEtaS(d: ExitDelay | null | undefined, nowS: number = Math.floor(Date.now() / 1000)): number | null {
  if (!d || !(d.etaS > 0) || !(d.floorS > 0)) return null;
  return Math.max(d.floorS, d.etaS - Math.max(0, nowS - d.readAt));
}
/** "24 hours" / "4.5 days" for the exit wait; "-" when it hasn't been read (never a guess). */
export function exitDelayText(d: ExitDelay | null | undefined, nowS?: number): string {
  const s = exitEtaS(d, nowS);
  if (s === null) return "-";
  const h = Math.round(s / 3600);
  return s < 47.5 * 3600 ? `${Math.max(1, h)} ${h <= 1 ? "hour" : "hours"}` : `${(s / 86400).toFixed(1)} days`;
}
/** A deposit's usual time (Elysium reads the delayed inbox within seconds to minutes). */
export const DEPOSIT_ETA_S = 5 * 60;

export const isElysium = (chainId: number) => chainId === ELYSIUM_ID;

export type ElysiumLeg = { dir: "in" | "out"; symbol: ElysiumSymbol };

/**
 * The canonical leg a pair needs, or null when the pair doesn't touch Elysium or the token isn't one
 * the canonical bridge carries. `hop` is the HyperEVM side of that leg; `twoStep` says the other end
 * is not HyperEVM, so an ordinary engine carries X <-> HyperEVM first (in) or after (out).
 */
export function elysiumPlan(from: { chainId: number; symbol: string }, to: { chainId: number; symbol: string }):
  { leg: ElysiumLeg; hop: { chainId: number; symbol: ElysiumSymbol }; twoStep: boolean } | null {
  const fromE = isElysium(from.chainId), toE = isElysium(to.chainId);
  if (fromE === toE) return null;
  const eSide = toE ? to : from, other = toE ? from : to;
  const t = elysiumToken(eSide.symbol);
  if (!t) return null;
  const symbol = t.symbol as ElysiumSymbol;
  // HyperEVM itself: the canonical leg alone, same token on both sides (no swap on the way).
  if (other.chainId === HYPEREVM_ID && other.symbol.toUpperCase() !== symbol) return null;
  return { leg: { dir: toE ? "in" : "out", symbol }, hop: { chainId: HYPEREVM_ID, symbol }, twoStep: other.chainId !== HYPEREVM_ID };
}

/** Inbox `InboxMessageDelivered(uint256 indexed messageNum, bytes data)`. */
export const INBOX_MESSAGE_DELIVERED = "0xff64905f73a67fb594e0f940a8075a860db489ad991e032f48c81123eb52d60b";

/** A deposit's delayed-message number, from its HyperEVM receipt logs (null when there is none). */
export function depositMessageNum(logs: { address: string; topics: readonly string[] }[], inbox: string = NET.inbox ?? ""): bigint | null {
  const l = logs.find((x) => x.address.toLowerCase() === inbox.toLowerCase() && x.topics[0]?.toLowerCase() === INBOX_MESSAGE_DELIVERED && x.topics[1]);
  return l ? BigInt(l.topics[1]) : null;
}

/** Whether Elysium has taken in delayed message `msg`: an Arbitrum block header's `nonce` is the count of
 *  delayed messages read so far. A HYPE depositEth is credited the moment it is read (no retryable, nothing
 *  to redeem); a USDC deposit's retryable is created then, and normally auto-redeemed in the same block.
 *  Why (2026-11-03): a 15.7051 HYPE deposit was flagged stuck by the old "balance >= before + amount"
 *  test because the HYPE had already been spent on Elysium; the chain had included it within seconds. */
export const depositIncluded = (msg: bigint, l2DelayedRead: bigint): boolean => l2DelayedRead > msg;
