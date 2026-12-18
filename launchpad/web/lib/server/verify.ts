import "server-only";
import { claimOwnerDecision, decisionIssued } from "./ownerDecision";
import { getAddress, zeroAddress, verifyMessage as verifyEoaMessage } from "viem";
import { clientsFor } from "./client";
import { kvRead, kvMutate } from "./kv";
import { UNREAD_KYC } from "../unread";
import { resolvePlatformAuthority, hasPlatformAuthority } from "../platformAuthority";
import { withVerifiedRpcChain } from "../rpcIdentity";

// The platform owner is the KYC/verification authority. Writes are gated by a signature
// from this wallet (the deployer), so nobody else can mark a creator "verified".
// NOTE: this is an OWNER ATTESTATION, not on-chain identity. Production KYC plugs a
// provider (Persona/Sumsub/etc.) into the same registry - the badge + gate stay the same.
/** An explicit production authority is mandatory. Missing or malformed configuration
 * disables owner-signed actions instead of granting them to a historical testnet key.
 * Read endpoints remain available; /owner explains the configuration blocker. */
export const PLATFORM_OWNER = resolvePlatformAuthority(process.env.PLATFORM_OWNER);
const OWNER = PLATFORM_OWNER.toLowerCase();
const KEY = "verified"; // creator(lowercase) -> verified-at (absent = not verified)

// Signature blobs we are willing to hand to viem. 65 bytes is only the EOA case: a Safe's
// ERC-1271 payload - and an ERC-6492 wrapper around a still-undeployed smart account - is
// arbitrary length, so the fixed 130-hex guard this codebase used everywhere rejected every
// smart account BEFORE verification could even run. Bound it instead: even-length hex with
// a cap, so a caller still can't push megabytes of calldata into the verifying eth_call.
const MAX_SIG_BYTES = 8192;

/** Cheap shape check. Deliberately NOT an authenticity check - it only decides what is
 *  worth spending a verification on. */
export function isSignatureShaped(sig: unknown): sig is `0x${string}` {
  if (typeof sig !== "string" || !sig.startsWith("0x")) return false;
  const body = sig.slice(2);
  // linear scan, anchored, no nested quantifier - safe to run on attacker-sized input
  return body.length >= 2 && body.length <= MAX_SIG_BYTES * 2 && body.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(body);
}

/**
 * Verify a personal_sign message against an address - EOA **or** smart account.
 *
 * The bare `verifyMessage` util from viem is ECDSA-only, which quietly excluded every
 * Gnosis Safe / 4337 account from governance, KYC and prelaunch ownership. The client
 * ACTION recovers first (no RPC in the common EOA case, `mode: "eoa"`) and otherwise falls
 * through to ERC-1271 / ERC-6492 via an eth_call on the given chain.
 *
 * Fails CLOSED by construction: a malformed blob, an unknown chain or a dead RPC all end
 * up as `false`, i.e. a 403 - never as an accidental pass.
 */
export async function verifySignature(
  address: string,
  message: string,
  signature: unknown,
  chain?: string | null,
): Promise<boolean> {
  if (!hasPlatformAuthority(address) || !isSignatureShaped(signature)) return false;
  try {
    // Unknown chains must not silently use another network's smart-account authority.
    const clients = clientsFor(chain ?? null);
    const signer = getAddress(address);
    // Preserve offline EOA verification, but resolve the served chain before even this
    // branch. Smart-account authority, unlike ECDSA recovery, is network-specific.
    try {
      if (await verifyEoaMessage({ address: signer, message, signature })) return true;
    } catch { /* A smart-account payload need not have an ECDSA signature's shape. */ }
    return await withVerifiedRpcChain(clients.publicClient, clients.cfg.chainId, () =>
      clients.publicClient.verifyMessage({ address: signer, message, signature, mode: "eoa" }),
    );
  } catch {
    return false;
  }
}

// Durable (KV when provisioned, else fs). The platform owner is always seeded verified.
type Registry = Record<string, number>;
const empty = (): Registry => ({});

/**
 * THE REGISTRY, OR A THROW. Never an empty registry that the store did not actually answer.
 *
 * This used to call `kvLoad`, which serves the caller's fallback for EVERY failure - a 5xx
 * from Upstash, a socket reset, an unreadable file. The fallback here is `{}`, and `{}` is
 * not a missing answer: it is the sentence "no creator on this platform is verified",
 * published about every creator on the feed, out of a network error.
 *
 * `read.ts` was already written for the other outcome. Both of its paths wrap this in a
 * `.catch` that sets `kycUnread`, `verifiedSet()` returns `null` for it, `UNREAD_KYC` is
 * carried to `/api/token-info`, the board and `SafetyPanel`, and every one of those branches
 * was UNREACHABLE, because the throw they are written for could not happen. A shipped signal
 * with three consumers and no producer.
 *
 * So the failure is raised, and the difference `kv.ts` now draws is what makes that safe: a
 * store that answers "no such key" (a first run, nothing attested yet) is a READ, and still
 * returns the empty registry. Only a store that did not answer throws.
 *
 * CALLERS THAT DO NOT CATCH IT GET AN ERROR, deliberately. `lib/server/badges.ts` builds the
 * owner's review queue off `verifiedCreators()`, and an error there is strictly better than
 * a queue that marks every applicant un-attested while the registry is unreachable. The one
 * cost is that `setBadge`'s post-write read can report a completed write as failed; the write
 * is owner-signed and idempotent, so a retry is safe.
 */
async function load(): Promise<Registry> {
  const { v: s, read } = await kvRead<Registry>(KEY, empty());
  if (!read) throw new Error(`${UNREAD_KYC} did not answer`);
  if (PLATFORM_OWNER !== zeroAddress && !s[OWNER]) s[OWNER] = 1;
  return s;
}

/** True when this creator is attested. THROWS if the registry did not read - "we could not
 *  check" is not "they are anonymous", and only the caller knows how to say so. */
export async function isVerified(creator: string): Promise<boolean> {
  if (!creator) return false;
  return !!(await load())[creator.toLowerCase()];
}

/** Every attested creator. Throws if the registry did not read - see `isVerified`. */
export async function verifiedCreators(): Promise<string[]> {
  return Object.keys(await load());
}

/** The canonical message the platform owner signs to attest a creator. `issued` (ms) makes each decision
 *  single-use and ordered (lib/server/ownerDecision.ts). */
export function verificationMessage(creator: string, verified: boolean, issued: number): string {
  return `0xvault.fun creator verification\ncreator: ${getAddress(creator)}\nverified: ${verified}\nissued: ${issued}`;
}

/** Set a creator's verified status - requires a valid signature from the platform owner.
 *  `chain` only picks which node answers the ERC-1271 call for a smart-account owner; an
 *  EOA owner verifies identically everywhere. */
export async function setVerified(
  creator: string,
  verified: boolean,
  signature: `0x${string}`,
  chain: string | null | undefined,
  issuedRaw: unknown,
): Promise<void> {
  const c = getAddress(creator);
  const issued = decisionIssued(issuedRaw);
  const ok = await verifySignature(PLATFORM_OWNER, verificationMessage(c, verified, issued), signature, chain);
  if (!ok) throw Object.assign(new Error("signature is not from the platform owner"), { status: 403 });
  await claimOwnerDecision("kyc", c, issued);
  const lc = c.toLowerCase();
  // Atomic, because the registry is ONE blob for every creator: attesting two creators at
  // once through kvLoad/kvSave silently drops whichever badge was written first.
  // Deliberately built from the raw store, not load(): the OWNER seed is a read-time
  // convenience, and persisting it would leave a stale entry behind if PLATFORM_OWNER moves.
  await kvMutate<Registry, void>(KEY, empty, (s) => {
    if (verified) s[lc] = Date.now();
    else delete s[lc];
    return { next: s, result: undefined };
  });
}
