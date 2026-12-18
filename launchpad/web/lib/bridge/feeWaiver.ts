// No UniPad bridge fee for the owner's own wallets (owner 2026-11-09: "make it free for 44444 wallet .. zero fee for
// the bridge"): the "4444" fee wallet and the rest of lib/bulk/feeFree.ts's list. Third-party costs (Relay / LI.FI
// solver fees, Circle's forwarding fee, gas) still apply. Kept out of lib/bridge/fee.ts so that file stays import-free
// for the tests that load it bare.
import { isFeeFree } from "@/lib/bulk/feeFree";

/**
 * `senderProven` (the request carries a valid sign-in session for the sender, lib/server/account/session.ts) => free to
 * ANY recipient (owner 2026-11-09: "Only 4444, any destination"): the session is the wallet's own signature, so nobody
 * else can claim it. Without it, `recipient` given => BOTH ends must be owner wallets. The server builds Relay's appFees and LI.FI's integrator fee
 * from a sender address nobody proved (the quote is a plain request), and those routes can be paid from any wallet:
 * keyed on the sender alone, anyone could quote "as 4444" and bridge to themselves free. Requiring the owner as the
 * recipient too means a spoofed quote can only deliver to the owner. `recipient` omitted => the sender alone, only for
 * fees the sender signs itself (the CCTP fee transfer: a client that skips it could skip it anyway).
 */
export function bridgeFeeWaived(sender: string | null | undefined, recipient?: string | null, senderProven = false): boolean {
  if (!isFeeFree(sender)) return false;
  return senderProven || recipient === undefined || isFeeFree(recipient);
}

/** Does a verified session wallet (or null) prove this sender? EVM addresses compare case-insensitively. */
export const sessionProves = (sessionWallet: string | null | undefined, sender: string | null | undefined): boolean =>
  !!sessionWallet && !!sender && sessionWallet.toLowerCase() === sender.toLowerCase();
