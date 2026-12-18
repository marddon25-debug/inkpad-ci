// Early-buy permits for StarkPadTokenV7 (cairo/starkpad/src/token_v7.cairo `early_register`). Pure: no chain reads,
// no env. The token verifies a secp256k1 signature (verify_eth_signature) by its early signer over
//   poseidon('STARKPAD_EARLY_V1', chain id, token, buyer, max.low, max.high, deadline)
// signed as a RAW hash (no EIP-191 prefix). Cairo tests pin the same hash and signature bytes.
import { hash, shortString } from "starknet";
import { privateKeyToAccount } from "viem/accounts";

export const EARLY_TAG = shortString.encodeShortString("STARKPAD_EARLY_V1");
export const SN_MAIN = shortString.encodeShortString("SN_MAIN");
const M128 = (1n << 128n) - 1n;
const hx = (v: bigint | number | string) => "0x" + BigInt(v).toString(16);

export function earlyHash(token: string, buyer: string, maxAmount: bigint, deadline: number, chainId: string = SN_MAIN): string {
  return hash.computePoseidonHashOnElements([EARLY_TAG, chainId, token, buyer, hx(maxAmount & M128), hx(maxAmount >> 128n), hx(deadline)]);
}

/** Eligible only when the wallet held the minimum BOTH at the snapshot (the block before the launch) and now:
 *  $STARKPAD moved in after the launch earns nothing, and $STARKPAD moved out since loses it. */
export function earlyEligible(snapshotBal: bigint, latestBal: bigint, minHold: bigint): boolean {
  return minHold > 0n && snapshotBal >= minHold && latestBal >= minHold;
}

export type EarlyPermit = { token: string; buyer: string; maxAmount: string; deadline: number; hash: string; r: string; s: string; yParity: 0 | 1; call: { contractAddress: string; entrypoint: "early_register"; calldata: string[] } };

export async function signEarlyPermit(key: `0x${string}`, token: string, buyer: string, maxAmount: bigint, deadline: number, chainId: string = SN_MAIN): Promise<EarlyPermit> {
  const h = earlyHash(token, buyer, maxAmount, deadline, chainId);
  const sig = await privateKeyToAccount(key).sign({ hash: ("0x" + BigInt(h).toString(16).padStart(64, "0")) as `0x${string}` });
  const r = BigInt(sig.slice(0, 66)), s = BigInt("0x" + sig.slice(66, 130)), v = parseInt(sig.slice(130, 132), 16);
  const yParity = (v >= 27 ? v - 27 : v) as 0 | 1;
  const calldata = [hx(maxAmount & M128), hx(maxAmount >> 128n), hx(deadline), hx(r & M128), hx(r >> 128n), hx(s & M128), hx(s >> 128n), hx(yParity)];
  return { token, buyer, maxAmount: maxAmount.toString(), deadline, hash: h, r: hx(r), s: hx(s), yParity, call: { contractAddress: token, entrypoint: "early_register", calldata } };
}

/** The signer's EVM address for a key (to check it matches the locker's configured early signer). */
export function earlySignerAddress(key: `0x${string}`): string {
  return privateKeyToAccount(key).address;
}
