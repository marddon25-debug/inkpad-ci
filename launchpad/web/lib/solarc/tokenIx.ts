// Solana token instructions for ANY mint (SPL Token or Token-2022): the associated token account, an idempotent
// create, and transferChecked. Pure: no network.
import { AccountRole, address, getAddressEncoder, getProgramDerivedAddress, type Address as SolAddress, type Instruction } from "@solana/kit";

export const SPL_TOKEN = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const TOKEN_2022 = address("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
const ATA_PROGRAM = address("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const SYSTEM_PROGRAM = address("11111111111111111111111111111111");
const enc = getAddressEncoder();
const bytes = (a: string) => new Uint8Array(enc.encode(address(a)));
const u64le = (v: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, v, true); return b; };

/** The token account of `owner` for `mint` under `program` (associated token account). */
export async function ataOf(owner: string, mint: string, program: string): Promise<SolAddress> {
  return (await getProgramDerivedAddress({ programAddress: ATA_PROGRAM, seeds: [bytes(owner), bytes(program), bytes(mint)] }))[0];
}
/** Create `owner`'s token account for `mint` if it does not exist yet (paid by `payer`; a no-op when it exists). */
export async function createAtaIx(payer: string, owner: string, mint: string, program: string): Promise<Instruction> {
  const R = AccountRole;
  return {
    programAddress: ATA_PROGRAM,
    accounts: [
      { address: address(payer), role: R.WRITABLE_SIGNER }, { address: await ataOf(owner, mint, program), role: R.WRITABLE }, { address: address(owner), role: R.READONLY },
      { address: address(mint), role: R.READONLY }, { address: SYSTEM_PROGRAM, role: R.READONLY }, { address: address(program), role: R.READONLY },
    ],
    data: Uint8Array.from([1]),
  };
}
/** transferChecked (instruction 12): `amount` raw units of `mint` from `from`'s token account to `to`'s. */
export async function tokenTransferIx(from: string, to: string, mint: string, program: string, amount: bigint, decimals: number): Promise<Instruction> {
  const R = AccountRole;
  return {
    programAddress: address(program),
    accounts: [
      { address: await ataOf(from, mint, program), role: R.WRITABLE }, { address: address(mint), role: R.READONLY },
      { address: await ataOf(to, mint, program), role: R.WRITABLE }, { address: address(from), role: R.READONLY_SIGNER },
    ],
    data: new Uint8Array([12, ...u64le(amount), decimals]),
  };
}
