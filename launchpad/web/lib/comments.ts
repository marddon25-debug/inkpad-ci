// Token comments: a wallet signs a message to prove it posted (SIWE-style, no transaction, no
// gas). Shared by the client (what the wallet signs) and the server (what it verifies). Mirrors
// the community-join signing in lib/community.ts, scoped to a single off-chain comment.
//
// EVM only: Arc is EVM, and the comment compose box is gated to a connected EVM wallet. The
// message binds the wallet, the (chain, token) it is about, the time, and the exact text, so a
// signature cannot be replayed onto a different token, a different comment, or much later.
import { getAddress, isAddress, recoverMessageAddress } from "viem";

/** How far a signed comment's `at` may be from the server's clock (ms). Bounds replay. */
export const COMMENT_CLOCK_SKEW = 10 * 60_000;
/** Longest comment we sign/accept. Matches the compose box's maxLength. */
export const MAX_COMMENT = 280;

export interface CommentFields {
  /** The token address (as the page holds it). */
  token: string;
  /** The terminal chain key the token is on (e.g. "arc-mainnet"). */
  chain: string;
  /** The comment text, trimmed. BOTH sides pass the same value. */
  text: string;
  /** unix ms when the wallet signed. */
  at: number;
  /** The signer's EVM address. */
  wallet: string;
}

/** The exact text a wallet signs to post a comment. Mirrored nowhere else: both sides call this. */
export function commentMessage(f: CommentFields): string {
  const wallet = isAddress(f.wallet) ? getAddress(f.wallet) : String(f.wallet ?? "");
  return [
    "Pad comment",
    `wallet: ${wallet}`,
    `chain: ${f.chain}`,
    `token: ${f.token}`,
    `at: ${f.at}`,
    "---",
    String(f.text ?? ""),
  ].join("\n");
}

// A 65-byte ECDSA signature as hex. Comment signing is EOA personal_sign; a smart-account
// (ERC-1271) blob is out of scope here and is simply refused rather than handed to an RPC.
const EOA_SIG = /^0x[0-9a-fA-F]{130}$/;

/**
 * True when `signature` is `wallet`'s EOA personal_sign over `commentMessage(fields)` and the
 * `at` is within the clock window. Pure (no RPC): ECDSA recovery only. Fails CLOSED - a
 * malformed blob, a stale timestamp or a mismatch all return false.
 */
export async function verifyCommentSignature(
  signature: unknown,
  fields: CommentFields,
  now = Date.now(),
): Promise<boolean> {
  if (typeof signature !== "string" || !EOA_SIG.test(signature)) return false;
  if (!isAddress(fields.wallet)) return false;
  if (!Number.isFinite(fields.at) || Math.abs(now - fields.at) > COMMENT_CLOCK_SKEW) return false;
  try {
    const recovered = await recoverMessageAddress({ message: commentMessage(fields), signature: signature as `0x${string}` });
    return getAddress(recovered) === getAddress(fields.wallet);
  } catch {
    return false;
  }
}
