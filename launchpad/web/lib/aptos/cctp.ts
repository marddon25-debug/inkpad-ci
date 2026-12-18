/** APTOS ⇄ CCTP V2 (pure; node tests import it). Aptos is CCTP domain 9. Circle's Aptos packages take a
 * FungibleAsset, so a burn and a mint are Move SCRIPTS: Circle's own precompiled mainnet scripts
 * (lib/generated/aptos-cctp.json; they reference Circle's TokenMessengerMinterV2 / MessageTransmitterV2 packages).
 *
 *   Aptos → Arc / EVM: deposit_for_burn_with_hook with Circle's Forwarding hook: Circle mints on the destination
 *     itself (its forward fee comes out of the amount), so the recipient needs no gas there. Measured 2026-10-27:
 *     Aptos→Arc forward fee 0.0177 USDC, Aptos→Ethereum ~0.97 USDC.
 *   Arc / EVM → Aptos: a plain depositForBurn to the 32-byte Aptos address; Circle does NOT forward to Aptos
 *     ("Destination domain not supported for forwarding"), so the mint is the receive_message script, signed by any
 *     Aptos wallet with a little APT: the attested message fixes the recipient, the signer only pays gas.
 */
import { AccountAddress, MoveVector, U32, U64 } from "@aptos-labs/ts-sdk";
import scripts from "../generated/aptos-cctp.json";

export const APTOS_CCTP_DOMAIN = 9;
export const APTOS_USDC = scripts.usdc;
export const APTOS_CCTP = scripts;
const FORWARD_HOOK = "636374702d666f72776172640000000000000000000000000000000000000000";

const hexBytes = (h: string) => Uint8Array.from((h.replace(/^0x/, "").match(/../g) ?? []).map((b) => parseInt(b, 16)));

/** A 20-byte EVM address as the 32-byte CCTP mint recipient; an Aptos address as itself. */
export function cctpRecipient32(addr: string): string {
  const a = addr.trim().toLowerCase();
  if (/^0x[0-9a-f]{40}$/.test(a)) return "0x" + a.slice(2).padStart(64, "0");
  if (/^0x[0-9a-f]{1,64}$/.test(a)) return "0x" + a.slice(2).padStart(64, "0");
  throw new Error(`not an address: ${addr}`);
}

/** The Aptos-side burn (Forwarding when `forward`): the script and its typed arguments. */
export function aptosBurnScript(p: { amount: bigint; destDomain: number; recipient: string; maxFee: bigint; finality: number; forward: boolean }) {
  if (p.amount <= 0n) throw new Error("Amount must be above zero.");
  if (p.maxFee < 0n || p.maxFee >= p.amount) throw new Error("The fee would take the whole amount.");
  if (p.destDomain === APTOS_CCTP_DOMAIN) throw new Error("Aptos to Aptos is not a bridge.");
  const args = [
    new U64(p.amount), new U32(p.destDomain), AccountAddress.from(cctpRecipient32(p.recipient)), AccountAddress.from("0x0"),
    AccountAddress.from(APTOS_USDC), new U64(p.maxFee), new U32(p.finality),
  ];
  return p.forward
    ? { bytecode: hexBytes(scripts.depositForBurnWithHook.hex), functionArguments: [...args, MoveVector.U8(hexBytes(FORWARD_HOOK))] }
    : { bytecode: hexBytes(scripts.depositForBurn.hex), functionArguments: args };
}

/** The Aptos-side mint of an attested message (anyone may submit it; the message fixes the recipient). */
export function aptosMintScript(message: string, attestation: string) {
  if (!/^0x[0-9a-fA-F]+$/.test(message) || !/^0x[0-9a-fA-F]+$/.test(attestation)) throw new Error("bad attestation");
  return { bytecode: hexBytes(scripts.receiveMessage.hex), functionArguments: [MoveVector.U8(hexBytes(message)), MoveVector.U8(hexBytes(attestation))] };
}

/** Split an Aptos-out amount: the platform fee (bps; 0 when no Aptos fee recipient is set), the Forwarding budget
 *  (Circle's high quote + 10%, the burn's max_fee), and what the recipient gets at most / at least. */
export function aptosOutSplit(amount: bigint, platformBps: number, forwardHigh: bigint, minFeeBps = 0) {
  const fee = platformBps > 0 ? (amount * BigInt(platformBps) + 9_999n) / 10_000n : 0n;
  const burn = amount - fee;
  const fast = (burn * BigInt(minFeeBps) + 9_999n) / 10_000n;
  const maxFee = forwardHigh + (forwardHigh + 9n) / 10n + fast;
  if (maxFee >= burn) throw new Error("Too small: Circle's fees would take all of it.");
  return { fee, burn, maxFee, receivesAtLeast: burn - maxFee };
}
