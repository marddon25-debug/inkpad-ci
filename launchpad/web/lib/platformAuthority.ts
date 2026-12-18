import { getAddress, zeroAddress, type Address } from "viem";

/** An omitted/malformed owner disables authority; it never appoints a testnet account. */
export function resolvePlatformAuthority(raw: string | undefined): Address {
  if (!raw?.trim()) return zeroAddress;
  try {
    return getAddress(raw.trim());
  } catch {
    return zeroAddress;
  }
}

export function hasPlatformAuthority(owner: string): boolean {
  return resolvePlatformAuthority(owner) !== zeroAddress;
}
