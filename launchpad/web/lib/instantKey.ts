// Instant mode's trading-wallet key, derived from ONE signature of the user's wallet over a fixed message (pure, so it is
// testable; lib/client/instant.ts signs and keeps the result in tab memory only). Same signature, same wallet.
import { keccak256, type Hex } from "viem";

export const INSTANT_MESSAGE =
  "UniPad Instant trading wallet v1\n\nSigning this opens your in-tab trading wallet for Instant orders on unipad.club. " +
  "Its key is derived from this signature and kept only in this browser tab. Sign this message only on unipad.club.";

export function instantSecretOf(signature: Hex): Hex {
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) throw new Error("expected a 65-byte signature");
  return keccak256(keccak256(signature));
}

/** Who may open an Instant trading wallet: a wallet whose signature is a deterministic key signature (so the same
 *  signature, and the same trading wallet, come back after a reload). No code = a plain EOA; code starting 0xef0100 =
 *  an EIP-7702 delegated EOA (it still signs with its own key: the owner's fee wallet is one); any other code = a
 *  smart-contract wallet, whose signature may differ each time, so the next signing could open a different wallet. */
export function instantWalletKind(code: string | null | undefined): "eoa" | "7702" | "contract" {
  const c = (code ?? "0x").toLowerCase();
  if (c === "0x" || c === "") return "eoa";
  if (c.startsWith("0xef0100") && c.length === 48) return "7702";
  return "contract";
}
export const INSTANT_CONTRACT_WALLET_REASON =
  "Instant needs a regular wallet: this one is a smart-contract wallet, whose signature can change between signings, so a reload could open a different trading wallet. Use the alert-and-sign mode instead (each slice or order asks you to sign).";
export const INSTANT_UNSTABLE_SIGNATURE_REASON =
  "Your wallet signed the same message two different ways, so a reload could open a different trading wallet. Instant stays off; use the alert-and-sign mode instead.";
