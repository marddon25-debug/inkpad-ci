/** SUI ⇄ ARC / EVM over Circle CCTP V2 (pure PTB builders; node tests import it). Sui is CCTP domain 8.
 *  Circle's Sui V2 packages (mainnet, from developers.circle.com/cctp/references/sui-packages, verified on chain
 *  2026-10-27) use hot potatoes, so a burn and a mint are each one PTB of 3-4 calls. The call shapes below are
 *  copied from live mainnet transactions (burn HaMWTfiJ…, mint 6v4b2GTq…):
 *
 *    burn:  token_messenger_minter::deposit_for_burn::deposit_for_burn<USDC>(coin, dest, recipient, caller, max_fee, finality, hook, &tmm)
 *           → stablecoin_handler::handler::burn(&sh, receipt, coin, &deny_list, &mut treasury)
 *           → deposit_for_burn::complete_burn<USDC, Auth>(ticket, &tmm, &mt)
 *    mint:  message_transmitter::receive_message::receive_message(message, attestation, &mut mt)
 *           → handle_receive_message::prepare_mint<USDC>(receipt, &tmm, &clock)
 *           → handler::mint(&sh, mint_receipt, &tmm, &mut treasury, &deny_list)
 *           → handle_receive_message::complete_mint<USDC, Auth>(ticket, &tmm, &mt)
 *
 *  Sui → Arc / EVM: the burn carries Circle's Forwarding hook, so Circle mints on the destination (its fee comes
 *    out of the amount; measured 2026-10-27 Sui→Arc 0.0167-0.0173 USDC) and the recipient needs no gas there.
 *  Arc / EVM → Sui: a plain depositForBurn to the 32-byte Sui address. Circle does NOT forward to Sui
 *    ("Destination domain not supported for forwarding"), so the mint is a Sui PTB signed by any wallet with a
 *    little SUI: the attested message fixes the recipient, the signer only pays gas. Many mints share one PTB.
 */
import { Transaction, coinWithBalance, type TransactionObjectArgument } from "@mysten/sui/transactions";
import { normalizeSuiAddress } from "@mysten/sui/utils";

export const SUI_CCTP_DOMAIN = 8;
export const SUI_USDC = "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC";
const shared = (objectId: string, initialSharedVersion: number) => ({ objectId, initialSharedVersion: String(initialSharedVersion) });
export const SUI_CCTP = {
  messageTransmitter: "0x16bcfcfc465f96281663a344641c017de84529370e11aa3879d0dce43ad6db87",
  tokenMessengerMinter: "0xeb14978abfe93a37c5d5bf86a0623b923553a5f0e794daac7724f1e2fdbfb830",
  stablecoinHandler: "0x185ed207c4d64fc594882ab927f9f3c6ff957aad03df8a731ba64378faeeb2bf",
  mtState: shared("0x0c067f7d325e5b60e3179712e7783534ba1556cbb3d359d8161497e37689230c", 824760979),
  tmmState: shared("0x06fb166941cd7bc095edc019d054a753ec3f1e4c25f28f2ecc4a6cfa0a9b1167", 824760982),
  shState: shared("0xa32de8a6dd0178fb05f662929d55cddb69a25c26bde4b83f89e36d17ead94c41", 824760983),
  treasury: shared("0x57d6725e7a8b49a7b2a612f6bd66ab5f39fc95332ca48be421c3229d514a6de7", 313333795),
  denyList: shared("0x0000000000000000000000000000000000000000000000000000000000000403", 65624845),
  clock: shared("0x0000000000000000000000000000000000000000000000000000000000000006", 1),
} as const;
const AUTH = `${SUI_CCTP.stablecoinHandler}::handler::Auth`;
const FORWARD_HOOK = "636374702d666f72776172640000000000000000000000000000000000000000";
/** Mints per PTB: 4 calls each, well under Sui's command and size limits. */
export const SUI_MINTS_PER_TX = 50;

export const hexBytes = (h: string): Uint8Array => Uint8Array.from((h.replace(/^0x/, "").match(/../g) ?? []).map((b) => parseInt(b, 16)));

/** A 20-byte EVM address as the 32-byte CCTP mint recipient; a Sui address as itself. */
export function suiCctpRecipient(addr: string): string {
  const a = addr.trim().toLowerCase();
  if (/^0x[0-9a-f]{40}$/.test(a) || /^0x[0-9a-f]{64}$/.test(a)) return "0x" + a.slice(2).padStart(64, "0");
  throw new Error(`not an address: ${addr}`);
}

/** Split a Sui-out amount: the platform fee (bps; 0 without a fee wallet), the Forwarding budget (Circle's high
 *  quote + 10%, the burn's max_fee, plus any fast-transfer fee), and what the recipient gets at least. */
export function suiOutSplit(amount: bigint, platformBps: number, forwardHigh: bigint, minFeeBps = 0) {
  const fee = platformBps > 0 ? (amount * BigInt(platformBps) + 9_999n) / 10_000n : 0n;
  const burn = amount - fee;
  const fast = (burn * BigInt(Math.round(minFeeBps * 100)) + 999_999n) / 1_000_000n;
  const maxFee = forwardHigh + (forwardHigh + 9n) / 10n + fast;
  if (maxFee >= burn) throw new Error("Too small: Circle's fees would take all of it.");
  return { fee, burn, maxFee, receivesAtLeast: burn - maxFee };
}

/** The three burn calls on a USDC coin holding exactly the burn amount. */
export function addSuiBurn(tx: Transaction, coin: TransactionObjectArgument, p: { destDomain: number; recipient: string; maxFee: bigint; finality: number; forward: boolean }): void {
  if (p.destDomain === SUI_CCTP_DOMAIN) throw new Error("Sui to Sui is not a bridge.");
  const tmm = tx.sharedObjectRef({ ...SUI_CCTP.tmmState, mutable: false });
  const [receipt, burnCoin] = tx.moveCall({
    target: `${SUI_CCTP.tokenMessengerMinter}::deposit_for_burn::deposit_for_burn`,
    typeArguments: [SUI_USDC],
    arguments: [
      coin, tx.pure.u32(p.destDomain), tx.pure.address(suiCctpRecipient(p.recipient)), tx.pure.address("0x0"),
      tx.pure.u256(p.maxFee), tx.pure.u32(p.finality), tx.pure.vector("u8", p.forward ? hexBytes(FORWARD_HOOK) : []), tmm,
    ],
  });
  const [ticket] = tx.moveCall({
    target: `${SUI_CCTP.stablecoinHandler}::handler::burn`,
    arguments: [
      tx.sharedObjectRef({ ...SUI_CCTP.shState, mutable: false }), receipt, burnCoin,
      tx.sharedObjectRef({ ...SUI_CCTP.denyList, mutable: false }), tx.sharedObjectRef({ ...SUI_CCTP.treasury, mutable: true }),
    ],
  });
  tx.moveCall({
    target: `${SUI_CCTP.tokenMessengerMinter}::deposit_for_burn::complete_burn`,
    typeArguments: [SUI_USDC, AUTH],
    arguments: [ticket, tmm, tx.sharedObjectRef({ ...SUI_CCTP.mtState, mutable: false })],
  });
}

/** The four mint calls for one attested message (anyone may submit it; the message fixes the recipient). */
export function addSuiMint(tx: Transaction, message: string, attestation: string): void {
  if (!/^0x[0-9a-fA-F]+$/.test(message) || !/^0x[0-9a-fA-F]+$/.test(attestation)) throw new Error("bad attestation");
  const mt = tx.sharedObjectRef({ ...SUI_CCTP.mtState, mutable: true });
  const tmm = tx.sharedObjectRef({ ...SUI_CCTP.tmmState, mutable: false });
  const [receipt] = tx.moveCall({
    target: `${SUI_CCTP.messageTransmitter}::receive_message::receive_message`,
    arguments: [tx.pure.vector("u8", hexBytes(message)), tx.pure.vector("u8", hexBytes(attestation)), mt],
  });
  const [mintReceipt] = tx.moveCall({
    target: `${SUI_CCTP.tokenMessengerMinter}::handle_receive_message::prepare_mint`,
    typeArguments: [SUI_USDC],
    arguments: [receipt, tmm, tx.sharedObjectRef({ ...SUI_CCTP.clock, mutable: false })],
  });
  const [ticket] = tx.moveCall({
    target: `${SUI_CCTP.stablecoinHandler}::handler::mint`,
    arguments: [
      tx.sharedObjectRef({ ...SUI_CCTP.shState, mutable: false }), mintReceipt, tmm,
      tx.sharedObjectRef({ ...SUI_CCTP.treasury, mutable: true }), tx.sharedObjectRef({ ...SUI_CCTP.denyList, mutable: false }),
    ],
  });
  tx.moveCall({
    target: `${SUI_CCTP.tokenMessengerMinter}::handle_receive_message::complete_mint`,
    typeArguments: [SUI_USDC, AUTH],
    arguments: [ticket, tmm, mt],
  });
}

/** One sender's Sui-out PTB: the USDC drawn once (coin objects or address balance, whichever the wallet holds),
 *  the platform fee paid in the same transaction, then one burn per leg: one signature for all of its transfers. */
export function buildSuiBurnTx(p: {
  sender: string; legs: { burn: bigint; maxFee: bigint; recipient: string }[];
  fee: bigint; feeRecipient: string | null; destDomain: number; finality: number; forward: boolean;
}): Transaction {
  if (!p.legs.length) throw new Error("Nothing to send.");
  if (p.fee > 0n && !p.feeRecipient) throw new Error("A fee without a fee wallet.");
  const tx = new Transaction();
  tx.setSender(normalizeSuiAddress(p.sender));
  const amounts = [...(p.fee > 0n ? [p.fee] : []), ...p.legs.map((l) => l.burn)];
  const parts = amounts.map((balance) => tx.add(coinWithBalance({ type: SUI_USDC, balance })));
  let k = 0;
  if (p.fee > 0n) tx.transferObjects([parts[k++]], tx.pure.address(normalizeSuiAddress(p.feeRecipient!)));
  for (const l of p.legs) addSuiBurn(tx, parts[k++], { destDomain: p.destDomain, recipient: l.recipient, maxFee: l.maxFee, finality: p.finality, forward: p.forward });
  return tx;
}

/** Up to SUI_MINTS_PER_TX attested messages minted in one PTB. */
export function buildSuiMintTx(sender: string, msgs: { message: string; attestation: string }[]): Transaction {
  if (!msgs.length || msgs.length > SUI_MINTS_PER_TX) throw new Error(`1-${SUI_MINTS_PER_TX} mints per transaction`);
  const tx = new Transaction();
  tx.setSender(normalizeSuiAddress(sender));
  for (const m of msgs) addSuiMint(tx, m.message, m.attestation);
  return tx;
}

/** Destination domain + 32-byte mint recipient of a V2 burn message (header 148 bytes; body recipient at +36). */
export function cctpMessageTarget(message: string): { destDomain: number; recipient: string } {
  const h = message.replace(/^0x/, "");
  if (h.length < (148 + 68) * 2) throw new Error("short CCTP message");
  return { destDomain: parseInt(h.slice(16, 24), 16), recipient: "0x" + h.slice((148 + 36) * 2, (148 + 68) * 2) };
}
