import { isAddress, zeroAddress } from "viem";

export function multisigFindings(owners: readonly string[], threshold: bigint): string[] {
  const normalized = owners.map((owner) => owner.toLowerCase());
  const issues: string[] = [];
  if (owners.length < 2 || owners.some((owner) => !isAddress(owner) || owner.toLowerCase() === zeroAddress)) issues.push("at least two nonzero owners are required");
  if (new Set(normalized).size !== owners.length) issues.push("owner list contains duplicates");
  if (threshold < 2n || threshold > BigInt(owners.length)) issues.push("threshold must require at least two owners and not exceed owner count");
  return issues;
}

export function coreAuthorityFindings(input: {
  expectedOwner: string;
  expectedTreasury: string;
  admin: string;
  lockerOwner: string;
  feeRecipient: string;
  lockerFeeRecipient: string;
}): string[] {
  const checks = [
    ["launcher admin", input.admin, input.expectedOwner],
    ["locker owner", input.lockerOwner, input.expectedOwner],
    ["immutable launcher treasury", input.feeRecipient, input.expectedTreasury],
    ["immutable locker treasury", input.lockerFeeRecipient, input.expectedTreasury],
  ];
  return checks.flatMap(([label, actual, expected]) =>
    actual.toLowerCase() === expected.toLowerCase() ? [] : [`${label} is ${actual}, expected ${expected}`],
  );
}
