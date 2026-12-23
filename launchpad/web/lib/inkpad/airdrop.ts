// INK Launcher airdrop: a developer sends one token to many wallets in one transaction through PadAirdrop
// (contracts/src/inkpad/PadAirdrop.sol: no owner, no fee, holds nothing). Pure and client-safe: the list a person
// pastes becomes exact on-chain amounts here, or one plain reason why not. Tested in scripts/inkpad-airdrop.test.mjs.

import { isAddress } from "viem";

/** The most wallets one transaction may name (PadAirdrop.MAX_RECIPIENTS). */
export const INK_AIRDROP_MAX = 500;

export interface InkAirdropRow { wallet: string; amount: bigint; line: number }
export interface InkAirdropList { rows: InkAirdropRow[]; total: bigint; problem: string | null }

const ADDR = /^0x[0-9a-fA-F]{40}$/;
const ZERO = /^0x0{40}$/;

/** The capitals in an address are its built-in spell check: one in mixed case that fails it has a typo. */
export const inkAddressTypo = (a: string): boolean => /[A-F]/.test(a.slice(2)) && /[a-f]/.test(a.slice(2)) && !isAddress(a, { strict: true });
export const INK_TYPO = "has a typo (its capital letters do not match). Paste it again.";

/** A typed amount as raw units: digits with at most `decimals` places. Null for anything else (no rounding, no
 *  exponent, no sign), and for zero. */
export function inkAirdropAmount(text: string, decimals: number): bigint | null {
  const t = String(text ?? "").trim().replace(/,/g, "");
  if (!/^\d+(\.\d+)?$/.test(t)) return null;
  const [whole, frac = ""] = t.split(".");
  if (frac.length > decimals) return null;
  const raw = BigInt(whole + frac.padEnd(decimals, "0"));
  return raw > 0n ? raw : null;
}

/** The pasted list, one wallet per line: "0xWallet amount" (space, comma or tab between), or only the wallet when the
 *  same amount goes to everyone (`eachText`). A wallet may appear once. The first bad line stops the read. */
export function inkAirdropParse(text: string, decimals: number, eachText = ""): InkAirdropList {
  const rows: InkAirdropRow[] = [];
  const fail = (problem: string): InkAirdropList => ({ rows: [], total: 0n, problem });
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) return fail("Pick the token first.");
  const each = eachText.trim() ? inkAirdropAmount(eachText, decimals) : null;
  if (eachText.trim() && each === null) return fail("Enter the amount per wallet as a number above zero.");
  const seen = new Set<string>();
  const lines = String(text ?? "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw) continue;
    const parts = raw.split(/[\s,;]+/).filter(Boolean);
    const wallet = parts[0], rest = raw.slice(wallet.length).replace(/^[\s,;]+/, "");
    if (!ADDR.test(wallet) || ZERO.test(wallet)) return fail(`Line ${i + 1}: that is not a wallet address.`);
    if (inkAddressTypo(wallet)) return fail(`Line ${i + 1}: this address has a typo (its capital letters do not match). Paste it again, or write it all in lower case.`);
    const key = wallet.toLowerCase();
    if (seen.has(key)) return fail(`Line ${i + 1}: this wallet is already on the list.`);
    seen.add(key);
    let amount: bigint | null;
    if (parts.length === 1) amount = each;
    else if (parts.length === 2) amount = inkAirdropAmount(parts[1], decimals);
    else return fail(/^\d[\d.]*(,\d[\d.]*)+$/.test(rest) ? `Line ${i + 1}: write the amount without commas.` : `Line ${i + 1}: write the wallet, then the amount.`);
    if (amount === null) return fail(parts.length === 1 ? `Line ${i + 1}: no amount. Add one, or set the amount per wallet.` : `Line ${i + 1}: enter the amount as a number above zero, with at most ${decimals} decimals.`);
    rows.push({ wallet, amount, line: i + 1 });
  }
  if (!rows.length) return fail("Paste at least one wallet.");
  if (rows.length > INK_AIRDROP_MAX) return fail(`One airdrop holds up to ${INK_AIRDROP_MAX} wallets. This list has ${rows.length}; split it.`);
  return { rows, total: rows.reduce((s, r) => s + r.amount, 0n), problem: null };
}

/** The call's arguments: send(token, wallets, amounts, total). */
export function inkAirdropArgs(token: string, list: InkAirdropList): readonly [`0x${string}`, `0x${string}`[], bigint[], bigint] | null {
  if (list.problem || !list.rows.length || !ADDR.test(token)) return null;
  return [token.toLowerCase() as `0x${string}`, list.rows.map((r) => r.wallet.toLowerCase() as `0x${string}`), list.rows.map((r) => r.amount), list.total] as const;
}

/** Why the wallet cannot send this list, or null. `balance` null = not read yet (no claim either way). */
export function inkAirdropBlocker(list: InkAirdropList, balance: bigint | null): string | null {
  if (list.problem) return list.problem;
  if (balance !== null && balance < list.total) return "Your wallet holds less than the list adds up to.";
  return null;
}

export const INK_AIRDROP_ABI = [
  { type: "function", name: "send", stateMutability: "nonpayable", inputs: [{ name: "token", type: "address" }, { name: "to", type: "address[]" }, { name: "amounts", type: "uint256[]" }, { name: "total", type: "uint256" }], outputs: [] },
  { type: "function", name: "MAX_RECIPIENTS", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
] as const;

/** The deployed PadAirdrop on Ink, from the build (NEXT_PUBLIC_INK_AIRDROP). Null until it is deployed and named. */
export function inkAirdropAddress(v: string | undefined = process.env.NEXT_PUBLIC_INK_AIRDROP): `0x${string}` | null {
  const a = String(v ?? "").trim();
  return ADDR.test(a) && !ZERO.test(a) ? (a as `0x${string}`) : null;
}
