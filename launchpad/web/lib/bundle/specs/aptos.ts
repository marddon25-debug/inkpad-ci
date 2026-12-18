// Aptos's bundle spec (pure), for the UniPad Aptos launchpad (lib/chains.ts "aptos", devnet v3 today). A token is its
// fungible-asset metadata address (0x + 64 hex). Also exports the pure per-wallet planning the Aptos adapter signs.
import { isMoveId, type ChainSpec } from "@/lib/bundle/adapter";
import { moveFeeLegs, type FeeLeg } from "@/lib/bundle/specs/sui";

const EXPLORER = "https://explorer.aptoslabs.com";
const NETWORK = "?network=devnet"; // lib/chains.ts APTOS_DEPLOYMENTS.devnet.explorerSuffix

export function aptosNormalize(input: string): string {
  const s = input.trim();
  if (!isMoveId(s) || /::/.test(s)) throw new Error("That is not an Aptos address.");
  return `0x${s.slice(2).toLowerCase().padStart(64, "0")}`;
}

/** The fee transfers of one leg on Aptos (platform + referrer), ONE `0x1::aptos_account::batch_transfer` call. */
export const aptosFeeLegs = (fee: bigint, recipient: string, referrer: string | null | undefined, exclude: readonly string[] = []): FeeLeg[] =>
  moveFeeLegs(fee, recipient, referrer, exclude, aptosNormalize);

/** The batch_transfer payload paying `legs` in one transaction (null when there is nothing to pay). */
export function aptosBatchTransferCall(legs: readonly FeeLeg[]): { function: `${string}::${string}::${string}`; functionArguments: [string[], string[]] } | null {
  const pay = legs.filter((l) => l.amount > 0n);
  if (!pay.length) return null;
  return { function: "0x1::aptos_account::batch_transfer", functionArguments: [pay.map((l) => aptosNormalize(l.to)), pay.map((l) => l.amount.toString())] };
}

/** A wallet's transactions in sequence-number order: the trade at its next sequence number, the fee right after it.
 *  The fee is only SUBMITTED once the trade committed with success (a failed trade pays no fee; the unused number is
 *  simply reused by the wallet's next transaction). */
export function aptosLegSequence(next: bigint): { trade: bigint; fee: bigint } {
  if (next < 0n) throw new Error("bad sequence number");
  return { trade: next, fee: next + 1n };
}

/** APT each bundle wallet keeps for its own gas: 0.05 APT. The prologue wants balance >= max_gas_amount x price for
 *  EVERY transaction, and a transfer that creates an account needs a 30,000-unit bound (it runs out of gas at 10,000
 *  although it uses about 5,400 - storage is charged before the refund; measured on devnet 2026-10-29). */
export const APTOS_WALLET_GAS = 5_000_000n;
/** max_gas_amount for a fee batch_transfer or a sweep transfer (see APTOS_WALLET_GAS). */
export const APTOS_TRANSFER_GAS = 30_000;

export const aptosSpec: ChainSpec = {
  chain: "aptos",
  family: "aptos",
  label: "Aptos Devnet",
  limits: {
    maxWallets: 100,
    gasSymbol: "APT",
    quoteSymbol: "APT",
    quoteDecimals: 8,
    sameBlockLikely: true,
    notes: [
      "Each wallet signs its own entry-function transaction. One transaction calls one entry function, so the bundle fee (platform and referrer together, one batch_transfer) is that wallet's next transaction, sent only after its trade succeeds.",
      "Sequence numbers are per account: a wallet's trade and fee are pre-signed with consecutive numbers, and wallets run in parallel because each has its own sequence.",
      "Gas is bought at the network floor (100 octas per unit). Every transaction must hold max_gas_amount x price up front, and a transfer that creates an account needs a 30,000-unit bound, so funding leaves 0.05 APT per wallet (most of it is never spent).",
      "Public Aptos nodes meter by IP, so large bundles may be rate-limited: reads run 8 wallets at a time.",
      "Paste the token's fungible-asset address. The bundle fee goes to the launchpad treasury (config view) unless an Aptos fee wallet is configured.",
    ],
  },
  detect: (s) => /^0x[0-9a-fA-F]{60,64}$/.test(s.trim()),
  normalize: aptosNormalize,
  // The explorer picks the network from the query; the trailing #hash only keeps the link ending in the hash (the
  // conformance test's shape) and is ignored by the page.
  explorerTx: (h) => `${EXPLORER}/txn/${h}${NETWORK}#${h}`,
  explorerAddress: (a) => `${EXPLORER}/account/${a}${NETWORK}`,
};
