// Fresh NEAR burner wallets for bundle buys, generated in the browser: an ed25519 key pair and
// its IMPLICIT account (the 64-hex public key). The secret is the standard "ed25519:<base58>"
// string every NEAR wallet imports. The account needs no creation to receive and hold the
// token (the bundle pays its 0.0025 NEAR registration); it needs a little NEAR to sell later.
import { KeyPair } from "@near-js/crypto";
import { implicitAccountId } from "./bundle";

/** Stable (module-level) generator for BundleWallets. */
export function newNearBurner(): { address: string; secret: string } {
  const kp = KeyPair.fromRandom("ed25519");
  return { address: implicitAccountId(kp.getPublicKey().data), secret: kp.toString() };
}
