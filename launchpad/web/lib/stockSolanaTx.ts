// One Solana transaction for a stock trade: Jupiter's swap instructions plus the app fee as a plain
// transfer to the platform's Solana wallet, paid in the SOL/USDC side of the trade (never in the
// stock). Jupiter's own platform fee is not used: on an exact-in swap it charges the OUTPUT mint,
// which on a buy is the stock - a fee account per stock token the platform would have to create.
//
// Buy: the user's input is split first (lib/appFee splitAppFee): the swap trades `net`, the fee
// transfer moves `fee` of the same SOL/USDC. Sell: the fee is taken from the proceeds, on the
// swap's MINIMUM out (so it is never more than the stated rate of what actually arrives, and the
// proceeds always cover it).
//
// No "use client": pure over @solana/kit, so scripts/stock-solana-fee.mjs simulates it in node.
import {
  AccountRole, address, appendTransactionMessageInstructions, compileTransaction,
  compressTransactionMessageUsingAddressLookupTables, createTransactionMessage, getAddressEncoder, getBase58Decoder,
  getProgramDerivedAddress, getTransactionEncoder, pipe, setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash, type Address, type Instruction,
} from "@solana/kit";

export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
export const WSOL = "So11111111111111111111111111111111111111112";
/** Compute units the fee transfer needs on top of Jupiter's measured limit (a transfer is ~150-4.5k). */
const FEE_CU = 10_000;

export interface JupIx { programId: string; accounts: { pubkey: string; isSigner: boolean; isWritable: boolean }[]; data: string }
export interface JupSwapIxs {
  computeBudgetInstructions?: JupIx[];
  setupInstructions?: JupIx[];
  swapInstruction: JupIx;
  cleanupInstruction?: JupIx | null;
  otherInstructions?: JupIx[];
  addressLookupTableAddresses?: string[];
}

/** The fee leg: `amount` raw units of `mint` (WSOL = native SOL lamports) to `to`. */
export interface SolFee { mint: string; decimals: number; amount: bigint; to: string }

const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const u64le = (v: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, v, true); return b; };

export async function associatedTokenAddress(owner: string, mint: string): Promise<string> {
  const enc = getAddressEncoder();
  const [a] = await getProgramDerivedAddress({ programAddress: address(ATA_PROGRAM), seeds: [enc.encode(address(owner)), enc.encode(address(TOKEN_PROGRAM)), enc.encode(address(mint))] });
  return a;
}

function toIx(j: JupIx): Instruction {
  return {
    programAddress: address(j.programId),
    accounts: j.accounts.map((a) => ({
      address: address(a.pubkey),
      role: a.isSigner ? (a.isWritable ? AccountRole.WRITABLE_SIGNER : AccountRole.READONLY_SIGNER) : a.isWritable ? AccountRole.WRITABLE : AccountRole.READONLY,
    })),
    data: b64(j.data),
  };
}

/** The fee transfer instruction: a System transfer for SOL, a TransferChecked of the SPL token
 *  from the user's account to the fee wallet's associated account otherwise. */
export async function feeInstruction(user: string, fee: SolFee): Promise<Instruction> {
  if (fee.mint === WSOL) {
    const data = new Uint8Array(12);
    new DataView(data.buffer).setUint32(0, 2, true); // SystemInstruction::Transfer
    data.set(u64le(fee.amount), 4);
    return { programAddress: address(SYSTEM_PROGRAM), accounts: [{ address: address(user), role: AccountRole.WRITABLE_SIGNER }, { address: address(fee.to), role: AccountRole.WRITABLE }], data };
  }
  const [src, dst] = await Promise.all([associatedTokenAddress(user, fee.mint), associatedTokenAddress(fee.to, fee.mint)]);
  const data = new Uint8Array(10);
  data[0] = 12; // TokenInstruction::TransferChecked
  data.set(u64le(fee.amount), 1);
  data[9] = fee.decimals;
  return {
    programAddress: address(TOKEN_PROGRAM),
    accounts: [
      { address: address(src), role: AccountRole.WRITABLE },
      { address: address(fee.mint), role: AccountRole.READONLY },
      { address: address(dst), role: AccountRole.WRITABLE },
      { address: address(user), role: AccountRole.READONLY_SIGNER },
    ],
    data,
  };
}

/** Raise Jupiter's SetComputeUnitLimit by what the fee transfer needs (other budget ixs untouched). */
function withFeeUnits(ix: JupIx): JupIx {
  const d = b64(ix.data);
  if (ix.programId !== COMPUTE_BUDGET || d[0] !== 2 || d.length < 5) return ix;
  const units = new DataView(d.buffer).getUint32(1, true);
  const out = new Uint8Array(d);
  new DataView(out.buffer).setUint32(1, Math.min(1_400_000, units + FEE_CU), true);
  return { ...ix, data: btoa(String.fromCharCode(...out)) };
}

/**
 * Wire bytes of a v0 transaction, ready for the wallet. Refuses Jupiter instructions that name any
 * signer other than the user (the user's wallet is the only key that should be asked to sign).
 */
export async function buildSwapWithFee(p: {
  user: string;
  ixs: JupSwapIxs;
  fee: SolFee | null;
  blockhash: { blockhash: string; lastValidBlockHeight: bigint };
  lookupTables: Record<string, string[]>;
}): Promise<Uint8Array> {
  const all = [...(p.ixs.computeBudgetInstructions ?? []), ...(p.ixs.setupInstructions ?? []), p.ixs.swapInstruction, ...(p.ixs.cleanupInstruction ? [p.ixs.cleanupInstruction] : []), ...(p.ixs.otherInstructions ?? [])];
  for (const ix of all) for (const a of ix.accounts) if (a.isSigner && a.pubkey !== p.user) throw new Error("The route asks another key to sign. Nothing was sent.");
  const budget = (p.ixs.computeBudgetInstructions ?? []).map((i) => (p.fee ? withFeeUnits(i) : i)).map(toIx);
  const rest = [...(p.ixs.setupInstructions ?? []), p.ixs.swapInstruction, ...(p.ixs.cleanupInstruction ? [p.ixs.cleanupInstruction] : []), ...(p.ixs.otherInstructions ?? [])].map(toIx);
  // The fee goes LAST: after the swap and Jupiter's unwrap, so a sell pays it from the proceeds
  // and a buy from what is left of its input after the swap took `net`.
  const instructions = [...budget, ...rest, ...(p.fee && p.fee.amount > 0n ? [await feeInstruction(p.user, p.fee)] : [])];
  const tables = Object.fromEntries(Object.entries(p.lookupTables).map(([k, v]) => [address(k), v.map((x) => address(x))])) as Record<Address, Address[]>;
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(p.user), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: p.blockhash.blockhash as never, lastValidBlockHeight: p.blockhash.lastValidBlockHeight }, m),
    (m) => appendTransactionMessageInstructions(instructions, m),
    (m) => compressTransactionMessageUsingAddressLookupTables(m, tables),
  );
  return new Uint8Array(getTransactionEncoder().encode(compileTransaction(msg)));
}

/** Lookup-table contents from raw account data (base64): a 56-byte header, then 32-byte keys. */
export function parseLookupTable(dataB64: string): string[] {
  const d = b64(dataB64);
  const dec = getBase58Decoder();
  const out: string[] = [];
  for (let o = 56; o + 32 <= d.length; o += 32) out.push(dec.decode(d.subarray(o, o + 32)));
  return out;
}
