// Copy trades on pump.fun, built locally from what a TradeEvent / BuyEvent / SellEvent says - no
// SDK, no route API in the hot path, so a copy is compiled the moment the followed wallet's trade
// is seen.
//
// The instructions are the program's own lean variants, every account derivable from the mint
// (or pool) and the copy wallet (layouts: @pump-fun/pump-sdk 4.3.1, checked against mainnet
// transactions and by simulating these builds on mainnet - scripts/copytrade-mainnet.mjs):
//   bonding curve   buy_exact_quote_in_v3 / sell_v3   17 accounts, SOL paid natively (no WSOL)
//   PumpSwap        buy_exact_quote_in_v2 / sell_v2   17 accounts, SOL wrapped to WSOL around it
// v3/v2 refuse cashback coins (6094); those are skipped upstream with the reason shown.
//
// THE APP FEE (lib/appFee.ts, the same live 0.3% every UniPad trade pays) is a System transfer to
// the platform's Solana wallet in the SAME transaction, always in SOL: a buy spends its size less
// the fee, a sell pays it from the swap's MINIMUM proceeds (so it can never exceed the rate of what
// arrives, and the proceeds always cover it) - the rule lib/stockSolanaTx.ts uses on /stocks.
//
// Pure over @solana/kit (no "use client"): the node tests and the mainnet simulation run it as is.
import {
  AccountRole, address, getBase58Decoder, appendTransactionMessageInstructions, compileTransaction, compressTransactionMessageUsingAddressLookupTables, createTransactionMessage,
  getAddressEncoder, getProgramDerivedAddress, pipe, setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash, type Address, type Instruction,
} from "@solana/kit";
import { PUMP_AMM_PROGRAM, PUMP_PROGRAM, TOKEN_2022_PROGRAM, WSOL_MINT } from "./pumpEvents";

export const SYSTEM_PROGRAM = "11111111111111111111111111111111";
export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
export const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
export const PUMP_FEE_PROGRAM = "pfeeUxB6jkeY1Hxd7CsFCAjcbHA9rWtchMGdZ6VojVZ";
// Fixed PDAs, as they appear in every mainnet trade (and re-derived by the node test).
export const PUMP_GLOBAL = "4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf"; // ["global"]
export const PUMP_EVENT_AUTHORITY = "Ce6TQqeHC9p8KetsN6JsjHK7UTZk7nasjjnr7XxXp9F1"; // ["__event_authority"]
export const PUMP_FEE_CONFIG = "8Wf5TiAheLUqBrKXeYg2JtAFFMWtKdG2BSFgqUcPVwTt"; // fee program ["fee_config", pump]
export const AMM_GLOBAL_CONFIG = "ADyA8hdefvWN2dbGGWFotbzWxrAvLW83WG6QCVXvJKqw"; // ["global_config"]
export const AMM_EVENT_AUTHORITY = "GS4CU59F31iL7aR2Q8zVS8DRrcRnXX1yjQ66TqNVQnaR";
export const AMM_FEE_CONFIG = "5PHirr8joyTMp9JMm6nW7hNDVyEYdkzDqazxPD7RaTjx"; // fee program ["fee_config", amm]

/** pump's Global.buybackFeeRecipients (mainnet, same order); a SOL curve's v3 trade pays any
 *  listed wallet directly. Re-read from Global by the engine when it can (readBuybackWallets). */
export const CURVE_BUYBACK_WALLETS = [
  "5YxQFdt3Tr9zJLvkFccqXVUwhdTWJQc1fFg2YPbxvxeD", "9M4giFFMxmFGXtc3feFzRai56WbBqehoSeRE5GK7gf7",
  "GXPFM2caqTtQYC2cJ5yJRi9VDkpsYZXzYdwYpGnLmtDL", "3BpXnfJaUTiwXnJNe7Ej1rcbzqTTQUvLShZaWazebsVR",
  "5cjcW9wExnJJiqgLjq7DEG75Pm6JBgE1hNv4B2vHXUW6", "EHAAiTxcdDwQ3U4bU6YcMsQGaekdzLS3B5SmYo46kJtL",
  "5eHhjP8JaYkz83CWwvGU2uMUXefd3AazWGx4gpcuEEYD",
];
/** Helius Sender's tip accounts (Sender requires a tip to one of these; it also forwards to Jito). */
export const SENDER_TIP_ACCOUNTS = [
  "4ACfpUFoaSD9bfPdeu6DBt89gB6ENTeHBXCAi87NhDEE", "D2L6yPZ2FmmmTKPgzaMKdhu6EWZcTpLy1Vhx8uvZe7NZ",
  "9bnz4RShgq1hAnLnZbP8kbgBg1kEmcJBYQq3gQbmnSta", "5VY91ws6B2hMmBFRsXkoAAdsPHBJwRfBht4DXox3xkwn",
  "2nyhqdwKcJZR2vcqCyrYsaPVdAnFoJjiksCXJ7hfEYgD", "2q5pghRs6arqVjRvT5gfgWfWcHWmw1ZuCzphgd5KfWGJ",
  "wyvPkWjVZz1M8fHQnMMCDTQDbkManefNNhweYk5WkcF", "3KCKozbAaF75qEU33jtzozcJ29yJuaLJTy2jFdzUY8bT",
  "4vieeGHPYPG2MmyPRcYjdiDmmhN3ww7hsFNap8pVN3Ey", "4TQLFNWK8AovT1gFvda5jfw2oJeRMKEmw7aH6MGBJ3or",
];

const DISC = {
  curveBuy: [225, 247, 80, 30, 213, 179, 132, 136], // buy_exact_quote_in_v3(spendable_quote_in, min_tokens_out, partial_fill)
  curveSell: [28, 146, 222, 119, 38, 196, 105, 213], // sell_v3(amount, min_sol_output)
  ammBuy: [194, 171, 28, 70, 104, 77, 91, 47], // buy_exact_quote_in_v2(spendable_quote_in, min_base_amount_out)
  ammSell: [93, 246, 130, 60, 231, 233, 64, 178], // sell_v2(base_amount_in, min_quote_amount_out)
  initUva: [94, 6, 202, 115, 255, 96, 232, 183], // init_user_volume_accumulator (both programs)
};

const R = AccountRole.READONLY, W = AccountRole.WRITABLE, WS = AccountRole.WRITABLE_SIGNER;
const meta = (a: string, role: AccountRole) => ({ address: address(a), role });
const u64le = (v: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, v, true); return b; };
const enc = getAddressEncoder();
const utf8 = (s: string) => new TextEncoder().encode(s);

// PDAs are SHA-256 loops: cached, since the same mint / wallet recurs on every copy.
const pdaCache = new Map<string, Promise<string>>();
function pda(program: string, seeds: (string | Uint8Array)[], key: string): Promise<string> {
  let p = pdaCache.get(key);
  if (!p) {
    p = getProgramDerivedAddress({ programAddress: address(program), seeds: seeds.map((s) => (typeof s === "string" ? enc.encode(address(s)) : s)) }).then(([a]) => a as string);
    if (pdaCache.size > 5000) pdaCache.clear();
    pdaCache.set(key, p);
  }
  return p;
}
export const ata = (owner: string, mint: string, tokenProgram: string) => pda(ATA_PROGRAM, [owner, tokenProgram, mint], `ata:${owner}:${mint}:${tokenProgram}`);
export const bondingCurvePda = (mint: string) => pda(PUMP_PROGRAM, [utf8("bonding-curve"), mint], `bc:${mint}`);
export const userVolumePda = (program: string, user: string) => pda(program, [utf8("user_volume_accumulator"), user], `uva:${program}:${user}`);
/** PumpSwap's canonical pool for a migrated pump coin: ["pool", 0u16, pool-authority(mint), mint, WSOL]. */
/** The pool a pump coin's curve migrates to (quoted in SOL, or in the curve's own quote, USDC). */
export async function canonicalPoolPda(mint: string, quoteMint: string = WSOL_MINT): Promise<string> {
  const authority = await pda(PUMP_PROGRAM, [utf8("pool-authority"), mint], `pa:${mint}`);
  return pda(PUMP_AMM_PROGRAM, [utf8("pool"), new Uint8Array([0, 0]), authority, mint, quoteMint], `pool:${mint}:${quoteMint}`);
}

// ── Small instructions ───────────────────────────────────────────────────────────────────────
export function computeUnitLimit(units: number): Instruction {
  const d = new Uint8Array(5); d[0] = 2; new DataView(d.buffer).setUint32(1, units, true);
  return { programAddress: address(COMPUTE_BUDGET), accounts: [], data: d };
}
export function computeUnitPrice(microLamports: bigint): Instruction {
  const d = new Uint8Array(9); d[0] = 3; d.set(u64le(microLamports), 1);
  return { programAddress: address(COMPUTE_BUDGET), accounts: [], data: d };
}
export function transferSol(from: string, to: string, lamports: bigint): Instruction {
  const d = new Uint8Array(12); new DataView(d.buffer).setUint32(0, 2, true); d.set(u64le(lamports), 4);
  return { programAddress: address(SYSTEM_PROGRAM), accounts: [meta(from, WS), meta(to, W)], data: d };
}
export function createAtaIdempotent(payer: string, ataAddr: string, owner: string, mint: string, tokenProgram: string): Instruction {
  return {
    programAddress: address(ATA_PROGRAM),
    accounts: [meta(payer, WS), meta(ataAddr, W), meta(owner, R), meta(mint, R), meta(SYSTEM_PROGRAM, R), meta(tokenProgram, R)],
    data: new Uint8Array([1]),
  };
}
const syncNative = (acct: string): Instruction => ({ programAddress: address(TOKEN_PROGRAM), accounts: [meta(acct, W)], data: new Uint8Array([17]) });
export const closeAccount = (acct: string, owner: string, tokenProgram: string): Instruction => ({
  programAddress: address(tokenProgram), accounts: [meta(acct, W), meta(owner, W), meta(owner, AccountRole.READONLY_SIGNER)], data: new Uint8Array([9]),
});
async function initUserVolume(program: string, user: string): Promise<Instruction> {
  const uva = await userVolumePda(program, user);
  const ev = program === PUMP_PROGRAM ? PUMP_EVENT_AUTHORITY : AMM_EVENT_AUTHORITY;
  return {
    programAddress: address(program),
    accounts: [meta(user, WS), meta(user, R), meta(uva, W), meta(SYSTEM_PROGRAM, R), meta(ev, R), meta(program, R)],
    data: new Uint8Array(DISC.initUva),
  };
}
const ixData = (disc: number[], a: bigint, b: bigint, optionBool = false) => {
  const d = new Uint8Array(8 + 16 + (optionBool ? 1 : 0));
  d.set(disc); d.set(u64le(a), 8); d.set(u64le(b), 16);
  return d;
};

// ── Venues ───────────────────────────────────────────────────────────────────────────────────
/** `quoteMint` / `quoteTokenProgram`: the side the coin is priced in. Absent = SOL (WSOL). A
 *  stable-quoted venue (USDC) is traded from a USDC account and never wraps or unwraps SOL; the
 *  copier pairs it with a SOL⇄USDC leg on PumpSwap's USDC/SOL pool in the same transaction. */
export interface CurveVenue { kind: "curve"; mint: string; tokenProgram: string; quoteMint?: string; quoteTokenProgram?: string }
/** A PumpSwap pool, as read from its account (readPool). */
export interface AmmVenue { kind: "amm"; pool: string; mint: string; tokenProgram: string; poolBase: string; poolQuote: string; quoteMint?: string; quoteTokenProgram?: string }
export type Venue = CurveVenue | AmmVenue;

export interface TradeLeg {
  user: string;
  venue: Venue;
  side: "buy" | "sell";
  /** buy: lamports spent on the swap (after the app fee); sell: base tokens sold. */
  amountIn: bigint;
  /** buy: minimum tokens; sell: minimum lamports out (before the app fee). */
  minOut: bigint;
  /** Close the base token account after the sell (the whole balance is being sold). */
  closeBase?: boolean;
  /** The copy wallet's user_volume_accumulator for this program does not exist yet. */
  initVolume?: boolean;
  /** PumpSwap: the buyback recipient's WSOL account (readAmmBuybackAtas); curve: a listed wallet. */
  buyback: string;
}

/** The swap instructions for one copy leg (no compute budget, fee or tip). */
export async function legInstructions(l: TradeLeg): Promise<Instruction[]> {
  const v = l.venue;
  if (v.kind === "curve") {
    const bc = await bondingCurvePda(v.mint);
    const qm = v.quoteMint ?? WSOL_MINT, qtp = v.quoteTokenProgram ?? TOKEN_PROGRAM;
    const [bcBase, bcQuote, userBase, userQuote, uva] = await Promise.all([
      ata(bc, v.mint, v.tokenProgram), ata(bc, qm, qtp), ata(l.user, v.mint, v.tokenProgram), ata(l.user, qm, qtp), userVolumePda(PUMP_PROGRAM, l.user),
    ]);
    const accounts = [
      meta(PUMP_GLOBAL, R), meta(v.mint, R), meta(qm, R), meta(v.tokenProgram, R), meta(qtp, R),
      meta(bc, W), meta(bcBase, W), meta(bcQuote, W), meta(l.user, WS), meta(userBase, W), meta(userQuote, W), meta(uva, W),
      meta(PUMP_FEE_CONFIG, R), meta(l.buyback, W), meta(SYSTEM_PROGRAM, R), meta(PUMP_EVENT_AUTHORITY, R), meta(PUMP_PROGRAM, R),
    ];
    const out: Instruction[] = [];
    if (l.initVolume) out.push(await initUserVolume(PUMP_PROGRAM, l.user));
    if (qm !== WSOL_MINT) out.push(createAtaIdempotent(l.user, userQuote, l.user, qm, qtp));
    if (l.side === "buy") {
      out.push(createAtaIdempotent(l.user, userBase, l.user, v.mint, v.tokenProgram));
      out.push({ programAddress: address(PUMP_PROGRAM), accounts, data: ixData(DISC.curveBuy, l.amountIn, l.minOut, true) });
    } else {
      out.push({ programAddress: address(PUMP_PROGRAM), accounts, data: ixData(DISC.curveSell, l.amountIn, l.minOut) });
      if (l.closeBase) out.push(closeAccount(userBase, l.user, v.tokenProgram));
    }
    return out;
  }
  const qm = v.quoteMint ?? WSOL_MINT, qtp = v.quoteTokenProgram ?? TOKEN_PROGRAM, sol = qm === WSOL_MINT;
  const [userBase, userQuote, uva] = await Promise.all([ata(l.user, v.mint, v.tokenProgram), ata(l.user, qm, qtp), userVolumePda(PUMP_AMM_PROGRAM, l.user)]);
  const accounts = [
    meta(v.pool, W), meta(l.user, WS), meta(AMM_GLOBAL_CONFIG, R), meta(v.mint, R), meta(qm, R),
    meta(userBase, W), meta(userQuote, W), meta(v.poolBase, W), meta(v.poolQuote, W), meta(v.tokenProgram, R), meta(qtp, R),
    meta(SYSTEM_PROGRAM, R), meta(uva, W), meta(AMM_FEE_CONFIG, R), meta(l.buyback, W), meta(AMM_EVENT_AUTHORITY, R), meta(PUMP_AMM_PROGRAM, R),
  ];
  const out: Instruction[] = [];
  if (l.initVolume) out.push(await initUserVolume(PUMP_AMM_PROGRAM, l.user));
  out.push(createAtaIdempotent(l.user, userQuote, l.user, qm, qtp));
  if (l.side === "buy") {
    if (sol) out.push(transferSol(l.user, userQuote, l.amountIn), syncNative(userQuote));
    out.push(createAtaIdempotent(l.user, userBase, l.user, v.mint, v.tokenProgram));
    out.push({ programAddress: address(PUMP_AMM_PROGRAM), accounts, data: ixData(DISC.ammBuy, l.amountIn, l.minOut) });
  } else {
    out.push({ programAddress: address(PUMP_AMM_PROGRAM), accounts, data: ixData(DISC.ammSell, l.amountIn, l.minOut) });
    if (l.closeBase) out.push(closeAccount(userBase, l.user, v.tokenProgram));
  }
  // Unwrap: whatever WSOL is left (a buy's unspent input, a sell's proceeds) back to native SOL.
  // A stable quote account stays open: the paired SOL⇄USDC leg reads or fills it.
  if (sol) out.push(closeAccount(userQuote, l.user, TOKEN_PROGRAM));
  return out;
}

export interface CopyTxParams {
  leg: TradeLeg;
  /** Fee payer when there is no pump leg at all (a plain Jupiter swap: legs = []). */
  payer?: string;
  /** Legs run in order in the same transaction (a stable-quoted coin: SOL→USDC then USDC→coin, or
   *  coin→USDC then USDC→SOL). Absent = just `leg`. */
  legs?: TradeLeg[];
  /** Foreign instructions (a Jupiter SOL⇄quote leg) before / after the legs, and the lookup tables
   *  they need (table → addresses). */
  pre?: Instruction[];
  post?: Instruction[];
  alts?: Record<string, Address[]>;
  blockhash: { blockhash: string; lastValidBlockHeight: bigint };
  computeUnits: number;
  /** Priority fee for the whole transaction, in lamports (spread over computeUnits). */
  priorityLamports: bigint;
  tip: { to: string; lamports: bigint } | null;
  appFee: { to: string; lamports: bigint } | null;
  /** The referrer's share of the fee (copytrade referrals), its own transfer. */
  refFee?: { to: string; lamports: bigint } | null;
}

/** Compute units a leg is given: measured on mainnet simulations plus headroom. */
export function unitsFor(l: Pick<TradeLeg, "venue" | "side" | "initVolume">): number {
  const base = l.venue.kind === "curve" ? (l.side === "buy" ? 110_000 : 90_000) : l.side === "buy" ? 190_000 : 160_000;
  return base + (l.initVolume ? 30_000 : 0);
}

/** The compiled (unsigned) copy transaction: budget, the leg, the app fee, the tip. */
export async function buildCopyTx(p: CopyTxParams) {
  const price = p.priorityLamports > 0n ? (p.priorityLamports * 1_000_000n) / BigInt(p.computeUnits) : 0n;
  const legIxs: Instruction[] = [];
  for (const l of p.legs ?? [p.leg]) legIxs.push(...(await legInstructions(l)));
  const ixs: Instruction[] = [computeUnitLimit(p.computeUnits), ...(price > 0n ? [computeUnitPrice(price)] : []), ...(p.pre ?? []), ...legIxs, ...(p.post ?? [])];
  const payer = p.payer ?? p.leg.user;
  if (p.appFee && p.appFee.lamports > 0n) ixs.push(transferSol(payer, p.appFee.to, p.appFee.lamports));
  if (p.refFee && p.refFee.lamports > 0n) ixs.push(transferSol(payer, p.refFee.to, p.refFee.lamports));
  if (p.tip && p.tip.lamports > 0n) ixs.push(transferSol(payer, p.tip.to, p.tip.lamports));
  const msg = pipe(
    createTransactionMessage({ version: 0 }),
    (m) => setTransactionMessageFeePayer(address(payer), m),
    (m) => setTransactionMessageLifetimeUsingBlockhash({ blockhash: p.blockhash.blockhash as never, lastValidBlockHeight: p.blockhash.lastValidBlockHeight }, m),
    (m) => appendTransactionMessageInstructions(ixs, m),
  );
  return compileTransaction(p.alts && Object.keys(p.alts).length ? compressTransactionMessageUsingAddressLookupTables(msg, p.alts as never) : msg);
}

// ── Speed table (an address lookup table per copy wallet) ──────────────────────────────────────
// Program ids must stay in the transaction itself, but every other fixed account a copy touches
// (configs, event authorities, buyback and tip accounts, the fee wallet, the wallet's own volume
// accounts) can come from a lookup table: 31 bytes saved per account. Measured 2026-10-27: a copy
// routed through a quote coin's own pump pool (two pump legs) was ~80 bytes over 1232 without it.
export const ALT_PROGRAM = "AddressLookupTab1e1111111111111111111111111";
/** The table's address for (authority, recent slot), and its bump. */
export async function speedTablePda(authority: string, slot: bigint): Promise<{ address: string; bump: number }> {
  const [a, bump] = await getProgramDerivedAddress({ programAddress: address(ALT_PROGRAM), seeds: [enc.encode(address(authority)), u64le(slot)] });
  return { address: a as string, bump };
}
/** create_lookup_table (authority = payer = the copy wallet). */
export function createAltIx(table: string, authority: string, slot: bigint, bump: number): Instruction {
  const d = new Uint8Array(4 + 8 + 1); d.set(u64le(slot), 4); d[12] = bump; // index 0
  return { programAddress: address(ALT_PROGRAM), accounts: [meta(table, W), meta(authority, R), meta(authority, WS), meta(SYSTEM_PROGRAM, R)], data: d };
}
/** extend_lookup_table with `addrs` (≤ ~20 per transaction). */
export function extendAltIx(table: string, authority: string, addrs: string[]): Instruction {
  const d = new Uint8Array(4 + 8 + 32 * addrs.length);
  d[0] = 2; d.set(u64le(BigInt(addrs.length)), 4);
  addrs.forEach((a, i) => d.set(enc.encode(address(a)), 12 + 32 * i));
  return { programAddress: address(ALT_PROGRAM), accounts: [meta(table, W), meta(authority, AccountRole.READONLY_SIGNER), meta(authority, WS), meta(SYSTEM_PROGRAM, R)], data: d };
}
/** What goes in a copy wallet's speed table. */
export async function speedTableAddresses(user: string, curveBuybacks: string[], ammBuybacks: string[], feeWallet: string | null): Promise<string[]> {
  const uvas = await Promise.all([userVolumePda(PUMP_PROGRAM, user), userVolumePda(PUMP_AMM_PROGRAM, user)]);
  const wsolAta = await ata(user, WSOL_MINT, TOKEN_PROGRAM);
  return [...new Set([PUMP_GLOBAL, PUMP_FEE_CONFIG, PUMP_EVENT_AUTHORITY, AMM_GLOBAL_CONFIG, AMM_FEE_CONFIG, AMM_EVENT_AUTHORITY, WSOL_MINT, wsolAta, ...uvas, ...(feeWallet ? [feeWallet] : []), ...curveBuybacks, ...ammBuybacks, ...SENDER_TIP_ACCOUNTS])];
}

// ── Account readers (raw base64 data → what the builder needs) ──────────────────────────────
const b58 = getBase58Decoder();
const keyAt = (d: Uint8Array, at: number) => b58.decode(d.subarray(at, at + 32));
const u64At = (d: Uint8Array, at: number) => new DataView(d.buffer, d.byteOffset + at, 8).getBigUint64(0, true);

export interface PoolInfo { pool: string; baseMint: string; quoteMint: string; poolBase: string; poolQuote: string; coinCreator: string; cashback: boolean; virtualQuote: bigint }
/** A PumpSwap Pool account (disc 8, bump 1, index 2, creator, base, quote, lp mint, vaults…). */
export function parsePool(pool: string, d: Uint8Array): PoolInfo | null {
  if (d.length < 245) return null;
  return {
    pool, baseMint: keyAt(d, 43), quoteMint: keyAt(d, 75), poolBase: keyAt(d, 139), poolQuote: keyAt(d, 171),
    coinCreator: keyAt(d, 211), cashback: d[244] === 1,
    // i128 virtual quote reserves (newer pools): priced as vault + this.
    virtualQuote: d.length >= 261 ? (() => { const lo = u64At(d, 245), hi = new DataView(d.buffer, d.byteOffset + 253, 8).getBigInt64(0, true); const v = (hi << 64n) + lo; return v > 0n ? v : 0n; })() : 0n,
  };
}

export interface CurveInfo { virtualToken: bigint; virtualQuote: bigint; complete: boolean; creator: string; mayhem: boolean; cashback: boolean; quoteMint: string }
/** A pump BondingCurve account (disc 8, five u64 reserves/supply, complete, creator, flags, quote mint). */
export function parseCurve(d: Uint8Array): CurveInfo | null {
  if (d.length < 83) return null;
  const q = d.length >= 115 ? keyAt(d, 83) : SYSTEM_PROGRAM;
  return {
    virtualToken: u64At(d, 8), virtualQuote: u64At(d, 16), complete: d[48] === 1, creator: keyAt(d, 49),
    mayhem: d[81] === 1, cashback: d[82] === 1, quoteMint: q === SYSTEM_PROGRAM ? WSOL_MINT : q,
  };
}

/** pump Global.buybackFeeRecipients (8 keys at offset 741), zero keys dropped. */
export function parseCurveBuybacks(d: Uint8Array): string[] {
  const out: string[] = [];
  for (let i = 0; i < 8 && 741 + (i + 1) * 32 <= d.length; i++) { const k = keyAt(d, 741 + i * 32); if (k !== SYSTEM_PROGRAM) out.push(k); }
  return out;
}
/** PumpSwap GlobalConfig.buybackFeeRecipients (8 keys at offset 643), zero keys dropped. */
export function parseAmmBuybacks(d: Uint8Array): string[] {
  const out: string[] = [];
  for (let i = 0; i < 8 && 643 + (i + 1) * 32 <= d.length; i++) { const k = keyAt(d, 643 + i * 32); if (k !== SYSTEM_PROGRAM) out.push(k); }
  return out;
}
/** The WSOL accounts a PumpSwap v2 trade pays its buyback slice into. */
/** PumpSwap buyback recipients' token accounts IN THE POOL'S QUOTE (WSOL for a SOL pool; a pool
 *  quoted in wXRP takes the recipient's wXRP account, else the trade fails InvalidQuoteMint). */
export const ammBuybackAtas = (wallets: string[], quoteMint: string = WSOL_MINT, quoteTokenProgram: string = TOKEN_PROGRAM) => Promise.all(wallets.map((w) => ata(w, quoteMint, quoteTokenProgram)));

/** The base token program for a mint, from the owner of its account. */
export const tokenProgramOf = (owner: string) => (owner === TOKEN_2022_PROGRAM ? TOKEN_2022_PROGRAM : TOKEN_PROGRAM);
export type { Address };
