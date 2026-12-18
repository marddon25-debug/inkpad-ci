import { getAddress, zeroAddress, type Address } from "viem";

/** Shared by preflight's checks and writes. An invalid explicit override must not
 * silently appoint the global owner instead. No implicit development authority. */
export function resolvePreflightOwner(chainKey: string, env: Record<string, string | undefined>): Address | null {
  const suffix = chainKey.toUpperCase().replace(/-/g, "_");
  const raw = env[`PLATFORM_OWNER_${suffix}`]?.trim() || env.PLATFORM_OWNER?.trim();
  if (!raw) return null;
  try {
    const owner = getAddress(raw);
    return owner === zeroAddress ? null : owner;
  } catch {
    return null;
  }
}

/** Only a catalog-resolved, activated target may select the verification endpoint.
 * This does not widen generic user authentication to frontend-excluded chains. */
export async function authorizePreflightAttestation<T extends { key: string; chainId: number }>(input: {
  chainKey: string;
  target: T | undefined;
  unactivated: boolean;
  env: Record<string, string | undefined>;
  signatureShaped: boolean;
  /** Must verify actual endpoint identity before checking this owner's signature. */
  verify: (target: T, owner: Address) => Promise<boolean>;
}): Promise<Address> {
  if (input.unactivated) throw Object.assign(new Error("this deployment target is not activated for attestations"), { status: 400 });
  const target = input.target;
  if (!target || target.key !== input.chainKey || !Number.isSafeInteger(target.chainId) || target.chainId <= 0) {
    throw Object.assign(new Error("unknown or invalid deployment target"), { status: 400 });
  }
  const owner = resolvePreflightOwner(target.key, input.env);
  if (!owner) throw Object.assign(new Error("no valid platform owner is configured for this deployment target"), { status: 403 });
  if (!input.signatureShaped || !(await input.verify(target, owner))) {
    throw Object.assign(new Error("signature is not from this deployment target's platform owner"), { status: 403 });
  }
  return owner;
}

/** A Safe address is insufficient if one of its actual signers is a throwaway key. */
export function knownTestnetSignerFindings(owners: readonly string[], forbidden: ReadonlySet<string>): string[] {
  return owners.filter((owner) => forbidden.has(owner.toLowerCase()))
    .map((owner) => `multisig signer ${owner} is a known testnet-only address`);
}

/** Stored statements survive rotation, but only the current authority can satisfy a
 * current release check. This comparison never changes the record or its sequence. */
export function attestationMatchesOwner(recordedBy: unknown, currentOwner: Address | null): boolean {
  if (!currentOwner || typeof recordedBy !== "string") return false;
  try {
    return getAddress(recordedBy) === currentOwner;
  } catch {
    return false;
  }
}
