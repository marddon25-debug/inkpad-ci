"use client";
// A bundle seed from a STARKNET wallet (STARKPad users may have no EVM wallet): the same idea as lib/client/bundleDerive
// (sign a fixed message once; the signature is the seed every bundle wallet derives from, nothing is stored), with
// one extra guard. Not every Starknet account signs the same message the same way twice (guardian or multisig
// accounts may not), and a seed that changes would lose the wallets it made. So the first unlock signs TWICE and
// refuses a wallet whose signatures differ, and every later unlock must match the fingerprint kept from the first.
import { concatHex, keccak256, toHex, type Hex } from "viem";
import { signCommunity, type Connected } from "@/lib/client/communityWallets";
import { snFelt } from "@/lib/starknet/comments";

const TAG = toHex("unipad-bundle-seed-sn-v1");
const checkKey = (owner: string) => `unipad.sn-bundle-seed-check.${owner}`;
let cache: { owner: string; seed: Hex } | null = null;

function typed(owner: string) {
  return {
    types: {
      StarknetDomain: [
        { name: "name", type: "shortstring" },
        { name: "version", type: "shortstring" },
        { name: "chainId", type: "shortstring" },
        { name: "revision", type: "shortstring" },
      ],
      Unlock: [
        { name: "wallet", type: "ContractAddress" },
        { name: "action", type: "shortstring" },
      ],
    },
    primaryType: "Unlock",
    domain: { name: "UniPad bundle", version: "1", chainId: "SN_MAIN", revision: "1" },
    message: { wallet: owner, action: "unlock my bundle wallets" },
  } as const;
}

async function sign(conn: Connected, owner: string): Promise<Hex> {
  const sig = await signCommunity(conn, "", { typed: typed(owner), nonce: "" });
  const felts = (Array.isArray(sig) ? sig : []).map((x) => toHex(BigInt(String(x)), { size: 32 }));
  if (!felts.length) throw new Error("Your Starknet wallet returned no signature.");
  return keccak256(concatHex([TAG, toHex(BigInt(owner), { size: 32 }), ...felts]));
}

const fingerprint = (seed: Hex) => keccak256(concatHex([TAG, seed])).slice(0, 34);

/** The connected Starknet wallet's bundle seed (cached for the session). Throws, nothing derived, when the wallet's
 *  signature is not stable, or does not match the wallets it unlocked before on this browser. */
export async function getStarknetBundleSeed(conn: Connected, ownerIn: string): Promise<Hex> {
  const owner = snFelt(ownerIn);
  if (!owner) throw new Error("Connect a Starknet wallet first.");
  if (cache?.owner === owner) return cache.seed;
  const seed = await sign(conn, owner);
  let known: string | null = null;
  try { known = localStorage.getItem(checkKey(owner)); } catch { /* private window: verify by signing twice */ }
  if (known) {
    if (known !== fingerprint(seed)) throw new Error("This signature doesn't match the one that made your bundle wallets on this browser, so they can't be unlocked with it. Your wallet may have changed how it signs; nothing was derived.");
  } else {
    const again = await sign(conn, owner);
    if (again !== seed) throw new Error("Your Starknet wallet signs this message differently each time, so it can't hold bundle wallets safely. Use an EVM wallet to unlock bundle wallets instead.");
    try { localStorage.setItem(checkKey(owner), fingerprint(seed)); } catch { /* ignore */ }
  }
  cache = { owner, seed };
  return seed;
}

export const cachedStarknetBundleSeed = (owner: string): Hex | null => (cache && cache.owner === snFelt(owner) ? cache.seed : null);
