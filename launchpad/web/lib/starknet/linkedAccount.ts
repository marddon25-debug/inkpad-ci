// STARKPAD LINKED ACCOUNT FOR EVM WALLETS (pure: runs in the browser and in node tests).
//
// A Starknet account whose OWNER IS THE USER'S EVM ADDRESS. No Stark key exists anywhere: every transaction hash is
// signed by the EVM wallet itself (MetaMask, Rabby, Coinbase Wallet...) with `personal_sign`, and the account contract
// verifies that EIP-191 signature on chain. Nothing is derived, held or stored by STARKPad.
//
//   class        Ready's (Argent X) account v0.4 0x0360…927f: the class every Ready wallet deploys (audited, live on
//                mainnet and Sepolia). Its owner is a `Signer` enum; variant 3 is `Eip191Signer { eth_address }`.
//                OpenZeppelin's EthAccount is NOT usable here: it verifies a raw secp256k1 signature over the tx hash
//                (no EIP-191 prefix), which needs `eth_sign`, and MetaMask / Rabby / Phantom refuse or disable eth_sign.
//   constructor  [3 (Signer::Eip191), eth_address, 1 (guardian: None)]
//   salt         the EVM address itself, so the address is fixed by the EVM address alone and is shown the moment the
//                wallet connects, before any signature and before deployment (counterfactual).
//   signature    Argent's Array<SignerSignature>: [1, 3, eth_address, r.low, r.high, s.low, s.high, y_parity], where
//                (r, s, v) is personal_sign over the 32 big-endian bytes of the Starknet hash (EIP-191 "\x19Ethereum
//                Signed Message:\n32" ‖ hash). The account deploys itself on its first transaction (deploy_account
//                signed the same way), paying from its own STRK.
import { hashMessage, hexToBytes, isAddress, parseSignature, recoverMessageAddress, type Hex } from "viem";
import { hash, Signer, type Signature } from "starknet";

export const LINKED_ACCOUNT_CLASS = "0x036078334509b514626504edc9fb252328d1a240e4e948bef8d0c08dff45927f";
/** Signer::Eip191 variant index in Argent v0.4's `Signer` / `SignerSignature` enums. */
export const EIP191_VARIANT = 3;

const felt = (x: string | bigint) => "0x" + BigInt(x).toString(16).padStart(64, "0");
const U128 = (1n << 128n) - 1n;
const SECP_N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;

/** The EVM address lower-cased, or throws. */
export function normalizeEvm(address: string): Hex {
  const a = String(address).trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(a) || !isAddress(a, { strict: false })) throw new Error("not an EVM address");
  return a.toLowerCase() as Hex;
}

export const linkedCtorCalldata = (evm: string): string[] => [String(EIP191_VARIANT), BigInt(normalizeEvm(evm)).toString(), "1"];
export const linkedSalt = (evm: string): string => felt(normalizeEvm(evm));

/** The linked Starknet address of an EVM address (same on every Starknet network: class, salt and calldata only). */
export function linkedAddressForEvm(evm: string): string {
  return felt(hash.calculateContractAddressFromHash(linkedSalt(evm), LINKED_ACCOUNT_CLASS, linkedCtorCalldata(evm), 0));
}

/** What personal_sign is asked to sign: the Starknet hash as 32 raw big-endian bytes. */
export function hashBytes(starknetHash: string | bigint): Uint8Array {
  return hexToBytes(felt(starknetHash) as Hex);
}

/** The EIP-191 digest the contract recomputes (for tests and the pre-send check). */
export const eip191Digest = (starknetHash: string | bigint): Hex => hashMessage({ raw: hashBytes(starknetHash) });

/** personal_sign result → Argent v0.4 signature felts. Refuses smart-wallet blobs, a signature by another key, and
 *  high-s (malleable) signatures before anything is sent. */
export async function formatEip191Signature(evm: string, starknetHash: string | bigint, sig: Hex): Promise<string[]> {
  const a = normalizeEvm(evm);
  if (!/^0x[0-9a-fA-F]{130}$/.test(sig)) throw new Error("This wallet returned a smart-contract-wallet signature. Use a regular wallet such as MetaMask, Rabby or Coinbase Wallet's extension.");
  const who = (await recoverMessageAddress({ message: { raw: hashBytes(starknetHash) }, signature: sig })).toLowerCase();
  if (who !== a) throw new Error("The signature doesn't come from this wallet's own address.");
  const { r, s, yParity } = parseSignature(sig);
  const R = BigInt(r), S = BigInt(s);
  if (S > SECP_N / 2n) throw new Error("The wallet returned a non-canonical signature.");
  return ["0x1", "0x" + EIP191_VARIANT.toString(16), felt(a), felt(R & U128), felt(R >> 128n), felt(S & U128), felt(S >> 128n), yParity ? "0x1" : "0x0"];
}

/** Asks the EVM wallet to personal_sign 32 raw bytes (MetaMask: personal_sign with 0x-hex data). */
export type PersonalSign = (bytes: Uint8Array) => Promise<Hex>;

/** starknet.js signer for the linked account: every hash (invoke, deploy_account, SNIP-12 typed data) goes to the EVM
 *  wallet. It holds no key. `onHash` lets the UI show what is being signed. */
export class LinkedEvmSigner extends Signer {
  readonly evm: Hex;
  private readonly personalSign: PersonalSign;
  constructor(evm: string, personalSign: PersonalSign) {
    super("0x1"); // the base class wants a key; it is never used (signRaw and getPubKey are overridden)
    this.evm = normalizeEvm(evm);
    this.personalSign = personalSign;
  }
  async getPubKey(): Promise<string> {
    return felt(this.evm);
  }
  protected async signRaw(msgHash: string): Promise<Signature> {
    const sig = await this.personalSign(hashBytes(msgHash));
    return formatEip191Signature(this.evm, msgHash, sig);
  }
}

/** L2 gas the on-chain EIP-191 check costs (measured 2026-12-08 by simulation on Sepolia and mainnet: 23.1-25.7M).
 *  starknet.js estimates fees with SKIP_VALIDATE so the wallet isn't asked to sign just to quote, which leaves the
 *  validation out of the estimate. This margin is added back to the bounds (only the gas actually used is charged). */
export const LINKED_VALIDATE_L2_GAS = 28_000_000n;

type Bound = { max_amount: bigint | string | number; max_price_per_unit: bigint | string | number };
/** Estimate bounds + the validation margin on l2_gas. */
export function withValidateMargin<T extends { l2_gas: Bound }>(bounds: T): T {
  return { ...bounds, l2_gas: { ...bounds.l2_gas, max_amount: BigInt(bounds.l2_gas.max_amount) + LINKED_VALIDATE_L2_GAS } };
}

/** deploy_account payload for starknet.js `Account.deployAccount` / `estimateAccountDeployFee`. */
export function linkedDeployPayload(evm: string) {
  return {
    classHash: LINKED_ACCOUNT_CLASS,
    constructorCalldata: linkedCtorCalldata(evm),
    addressSalt: linkedSalt(evm),
    contractAddress: linkedAddressForEvm(evm),
  };
}

/** Short label for the menu: "0x12ab…cdef" / "So1a…xyz9". */
export function shortSource(addr: string): string {
  const a = String(addr);
  return a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a;
}
