// Any token, bulk-sent WITHIN one chain (/tools "Other token"): find it by address, read balances, build transfers.
//   EVM     any ERC-20: symbol() + decimals() read from the chain; transfer(to, amount) per recipient.
//   Solana  any SPL Token or Token-2022 mint: the owning program and decimals read from the mint account, the symbol
//           from its Metaplex metadata when it has one; each recipient's token account is created when missing
//           (idempotent) and filled with transferChecked.
// Amounts are RAW token units here (10^decimals per token). Between chains only USDC moves (Circle), never these.
import { address, getAddressEncoder, getProgramDerivedAddress, type Address as SolAddress } from "@solana/kit";
import { SPL_TOKEN, TOKEN_2022, ataOf } from "@/lib/solarc/tokenIx";
import { erc20Abi, isAddress, type Address } from "viem";
import type { BulkChain } from "@/lib/bulk/chains";
import { evmClient } from "@/lib/client/bulk";
import { SOL_MULTI_ACCOUNTS_MAX, solana } from "@/lib/client/solarc";

export interface SendToken {
  kind: "usdc" | "native" | "token";
  /** ERC-20 address or Solana mint ("" for the native coin). */
  address: string;
  symbol: string;
  decimals: number;
  /** Solana: the token program that owns the mint (SPL Token or Token-2022). */
  program?: string;
  logo?: string | null;
}

const METADATA_PROGRAM = address("metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s");
const enc = getAddressEncoder();
const bytes = (a: string) => new Uint8Array(enc.encode(address(a)));

/** Metaplex metadata: name and symbol are borsh strings after key(1) + update authority(32) + mint(32). */
function metaplexSymbol(data: Uint8Array): string | null {
  try {
    const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
    let o = 65;
    const str = () => { const n = dv.getUint32(o, true); o += 4; const s = new TextDecoder().decode(data.subarray(o, o + n)); o += n; return s.replace(/\0/g, "").trim(); };
    str(); // name
    const sym = str();
    return sym || null;
  } catch { return null; }
}

/** Find a token by address on `c`: its symbol and decimals, read from the chain itself. Throws a plain sentence. */
export async function readToken(c: BulkChain, addr: string): Promise<SendToken> {
  const a = addr.trim();
  if (c.family === "evm") {
    if (!isAddress(a)) throw new Error("Paste the token's contract address (0x…).");
    const client = evmClient(c);
    const [symbol, decimals] = await Promise.all([
      client.readContract({ address: a as Address, abi: erc20Abi, functionName: "symbol" }).catch(() => null),
      client.readContract({ address: a as Address, abi: erc20Abi, functionName: "decimals" }).catch(() => null),
    ]);
    if (decimals === null) throw new Error(`No token at that address on ${c.name}.`);
    return { kind: "token", address: a, symbol: String(symbol ?? `${a.slice(0, 6)}…`), decimals: Number(decimals) };
  }
  let mint: SolAddress;
  try { mint = address(a); } catch { throw new Error("Paste the token's mint address."); }
  const rpc = solana();
  const acct = await rpc.getAccount(mint);
  if (!acct) throw new Error("No token at that address on Solana.");
  const program = String(acct.owner);
  if (program !== SPL_TOKEN && program !== TOKEN_2022) throw new Error("That address is not a token mint.");
  if (acct.data.length < 45) throw new Error("That mint could not be read.");
  const decimals = acct.data[44];
  const metaPda = (await getProgramDerivedAddress({ programAddress: METADATA_PROGRAM, seeds: [new TextEncoder().encode("metadata"), bytes(METADATA_PROGRAM), bytes(mint)] }))[0];
  const meta = await rpc.getAccount(metaPda).catch(() => null);
  return { kind: "token", address: mint, symbol: (meta && metaplexSymbol(meta.data)) || `${mint.slice(0, 4)}…${mint.slice(-4)}`, decimals, program };
}

/** Raw token balance per wallet (absent = unread). EVM: one multicall per 100; Solana: token accounts, batched. */
export async function tokenBalances(c: BulkChain, t: SendToken, owners: readonly string[]): Promise<Map<string, bigint>> {
  const out = new Map<string, bigint>();
  if (c.family === "evm") {
    const client = evmClient(c);
    for (let i = 0; i < owners.length; i += 100) {
      const chunk = owners.slice(i, i + 100);
      const res = await client.multicall({ allowFailure: true, contracts: chunk.map((o) => ({ address: t.address as Address, abi: erc20Abi, functionName: "balanceOf", args: [o as Address] }) as const) }).catch(() => null);
      chunk.forEach((o, j) => { const r = res?.[j]; if (r?.status === "success") out.set(o.toLowerCase(), r.result as bigint); });
    }
    return out;
  }
  const rpc = solana();
  for (let i = 0; i < owners.length; i += SOL_MULTI_ACCOUNTS_MAX) {
    const chunk = owners.slice(i, i + SOL_MULTI_ACCOUNTS_MAX);
    const atas = await Promise.all(chunk.map((o) => ataOf(o, t.address, t.program ?? SPL_TOKEN)));
    const accts = await rpc.getAccounts(atas).catch(() => null);
    if (!accts) continue;
    chunk.forEach((o, j) => { const a = accts[j]; out.set(o, a && a.data.length >= 72 ? new DataView(a.data.buffer, a.data.byteOffset + 64, 8).getBigUint64(0, true) : 0n); });
  }
  return out;
}

/** "1.5" → raw units for `decimals`; throws a plain sentence on bad input. */
export function toRaw(v: string, decimals: number, label = "Amount"): bigint {
  const t = v.trim();
  if (!/^\d*\.?\d*$/.test(t) || !t || t === ".") throw new Error(`${label}: enter a number.`);
  const [i, f = ""] = t.split(".");
  if (f.length > decimals) throw new Error(`${label}: at most ${decimals} decimals for this token.`);
  return BigInt(i || "0") * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}
/** Raw units → the EXACT decimal text (no rounding, no separators): what a "Max" button fills. `fromRaw` rounds to 4-6
 *  decimals, so 1.99999 showed "2" and Max asked for more than the wallet held (audit r5-ops-3). */
export function exactRaw(v: bigint, decimals: number): string {
  if (v <= 0n) return "0";
  const s = v.toString().padStart(decimals + 1, "0");
  const frac = s.slice(s.length - decimals).replace(/0+$/, "");
  return frac ? `${s.slice(0, s.length - decimals)}.${frac}` : s.slice(0, s.length - decimals);
}
/** Raw units → text, up to 6 decimals. */
export function fromRaw(v: bigint, decimals: number): string {
  const n = Number(v) / 10 ** decimals;
  return n.toLocaleString("en-US", { maximumFractionDigits: n < 1 ? 6 : 4 });
}
