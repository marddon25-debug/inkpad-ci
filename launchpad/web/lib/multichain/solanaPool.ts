// PARKED 2026-10-29 (owner: every chain trades against UniPad's oracle-anchored, home-priced pool instead; designed by
// the keeper session). Not used by the app; kept with its litesvm rehearsal as measured reference.
//
// The Solana copy's OWN pool: Raydium CPMM (constant product), the copy against wrapped SOL, opened by the creator at
// the home price with tokens moved from home plus SOL, LP tokens to the creator. Pure: no wallet, no fetch. Replayed
// against Raydium's real program in contracts/solana/hyperlane_warp (litesvm).
//
// Why CPMM: one instruction opens and seeds the pool, the LP is a plain SPL token in the creator's wallet, and it
// accepts Token-2022 mints whose only extensions are MetadataPointer + TokenMetadata (the synthetic copy's).
// The pool is the PDA of (config, mints), so anyone finds it without an index. If someone opened that PDA first (they
// would need copies on Solana before the creator's seed lands), the next fee tier's PDA is used instead; a pool that
// already exists is never seeded into.
import { AccountRole, getProgramDerivedAddress, address, type Address, type Instruction } from "@solana/kit";
import type { HubNet } from "./core";
import { ATA_PROGRAM, RENT_SYSVAR, SYSTEM, TOKEN_2022, computeIx, keyBytes, keyFromBytes, systemIx } from "./solana";

export const SPL_TOKEN = address("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
export const WSOL = address("So11111111111111111111111111111111111111112");

export interface CpmmNet {
  program: Address;
  feeReceiver: Address;
  /** Fee tiers to try in order, by config index, with their trade fee (1e-6) and creation fee (lamports), read on chain. */
  configs: { index: number; address: Address; tradeFee: number; createFee: bigint }[];
}

/** Read on chain 2026-10-29 (AmmConfig accounts; raydium-cp-swap lib.rs ids). Preferred tier 0.25%, then 0.3% / 0.5%. */
export const CPMM: Record<HubNet, CpmmNet> = {
  mainnet: {
    program: address("CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C"),
    feeReceiver: address("DNXgeM9EiiaAbaWvwjHj9fQQLAX5ZsfHyvmYUNRAdNC8"),
    configs: [
      { index: 0, address: address("D4FPEruKEHrG5TenZ2mpDGEfu1iUvTiqBxvpU8HLBvC2"), tradeFee: 2500, createFee: 150_000_000n },
      { index: 5, address: address("BgxH5ifebqHDuiADWKhLjXGP5hWZeZLoCdmeWJLkRqLP"), tradeFee: 3000, createFee: 150_000_000n },
      { index: 4, address: address("BhH6HphjBKXu2PkUc2aw3xEMdUvK14NXxE5LbNWZNZAA"), tradeFee: 5000, createFee: 150_000_000n },
    ],
  },
  testnet: {
    program: address("DRaycpLY18LhpbydsBWbVJtxpNv9oXPgjRSfpF2bWpYb"),
    feeReceiver: address("3oE58BKVt8KuYkGxx8zBojugnymWmBiyafWgMrnb6eYy"),
    configs: [
      { index: 0, address: address("5MxLgy9oPdTC3YgkiePHqr3EoCRD9uLVYRQS2ANAs7wy"), tradeFee: 2500, createFee: 150_000_000n },
      { index: 1, address: address("HTVWgp8CbUsRNmRE1p9RBYqopxe2qiyApSkiTFLrfxaW"), tradeFee: 3000, createFee: 150_000_000n },
      { index: 2, address: address("A9qBhPy4k5UYW72hSgAkh1Epr2do69P54yzzcMV3yv6b"), tradeFee: 5000, createFee: 150_000_000n },
    ],
  },
};

const utf8 = new TextEncoder();
const pda = async (program: Address, seeds: Uint8Array[]) => (await getProgramDerivedAddress({ programAddress: program, seeds }))[0];
const cmp = (a: Address, b: Address) => { const x = keyBytes(a), y = keyBytes(b); for (let i = 0; i < 32; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };
export const ataOf = (owner: Address, mint: Address, tokenProgram: Address) => pda(ATA_PROGRAM, [keyBytes(owner), keyBytes(tokenProgram), keyBytes(mint)]);

export interface CpmmPoolKeys {
  config: Address; pool: Address; authority: Address; lpMint: Address; observation: Address;
  /** token0 < token1 by bytes, as the program requires */
  mint0: Address; mint1: Address; vault0: Address; vault1: Address; program0: Address; program1: Address;
  /** which side is the copy */
  copyIs0: boolean;
}

export async function cpmmPoolKeys(n: CpmmNet, config: Address, copyMint: Address): Promise<CpmmPoolKeys> {
  const copyIs0 = cmp(copyMint, WSOL) < 0;
  const [mint0, mint1] = copyIs0 ? [copyMint, WSOL] : [WSOL, copyMint];
  const pool = await pda(n.program, [utf8.encode("pool"), keyBytes(config), keyBytes(mint0), keyBytes(mint1)]);
  const [authority, lpMint, observation, vault0, vault1] = await Promise.all([
    pda(n.program, [utf8.encode("vault_and_lp_mint_auth_seed")]),
    pda(n.program, [utf8.encode("pool_lp_mint"), keyBytes(pool)]),
    pda(n.program, [utf8.encode("observation"), keyBytes(pool)]),
    pda(n.program, [utf8.encode("pool_vault"), keyBytes(pool), keyBytes(mint0)]),
    pda(n.program, [utf8.encode("pool_vault"), keyBytes(pool), keyBytes(mint1)]),
  ]);
  return {
    config, pool, authority, lpMint, observation, mint0, mint1, vault0, vault1, copyIs0,
    program0: copyIs0 ? TOKEN_2022 : SPL_TOKEN, program1: copyIs0 ? SPL_TOKEN : TOKEN_2022,
  };
}

const le64 = (v: bigint) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, v, true); return b; };
const cat = (...p: Uint8Array[]) => { const o = new Uint8Array(p.reduce((s, x) => s + x.length, 0)); let i = 0; for (const x of p) { o.set(x, i); i += x.length; } return o; };
const R = { RO: AccountRole.READONLY, W: AccountRole.WRITABLE, ROS: AccountRole.READONLY_SIGNER, WS: AccountRole.WRITABLE_SIGNER } as const;
const acc = (a: Address, role: AccountRole) => ({ address: a, role });
const DISC_INITIALIZE = Uint8Array.from([175, 175, 109, 31, 13, 152, 155, 237]); // sha256("global:initialize")[..8]

/** The whole seeding in one transaction: wrap `lamports` of SOL, open + seed the pool with `tokens` of the copy, close
 *  the (empty) wrapped-SOL account. LP tokens land in the creator's LP account (created by the program). */
export async function cpmmSeedIxs(p: { net: CpmmNet; config: Address; creator: Address; copyMint: Address; tokens: bigint; lamports: bigint }): Promise<{ keys: CpmmPoolKeys; instructions: Instruction[]; creatorLp: Address }> {
  if (p.tokens <= 0n || p.lamports <= 0n) throw new Error("A pool needs both sides.");
  const k = await cpmmPoolKeys(p.net, p.config, p.copyMint);
  const [copyAta, wsolAta, creatorLp] = await Promise.all([ataOf(p.creator, p.copyMint, TOKEN_2022), ataOf(p.creator, WSOL, SPL_TOKEN), ataOf(p.creator, k.lpMint, SPL_TOKEN)]);
  const [creator0, creator1] = k.copyIs0 ? [copyAta, wsolAta] : [wsolAta, copyAta];
  const [amount0, amount1] = k.copyIs0 ? [p.tokens, p.lamports] : [p.lamports, p.tokens];
  const ixs: Instruction[] = [
    computeIx.limit(400_000),
    // wrapped SOL: create (idempotent), fund, sync
    { programAddress: ATA_PROGRAM, accounts: [acc(p.creator, R.WS), acc(wsolAta, R.W), acc(p.creator, R.RO), acc(WSOL, R.RO), acc(SYSTEM, R.RO), acc(SPL_TOKEN, R.RO)], data: Uint8Array.from([1]) },
    systemIx.transfer(p.creator, wsolAta, p.lamports),
    { programAddress: SPL_TOKEN, accounts: [acc(wsolAta, R.W)], data: Uint8Array.from([17]) },
    {
      programAddress: p.net.program,
      accounts: [
        acc(p.creator, R.WS), acc(p.config, R.RO), acc(k.authority, R.RO), acc(k.pool, R.W), acc(k.mint0, R.RO), acc(k.mint1, R.RO),
        acc(k.lpMint, R.W), acc(creator0, R.W), acc(creator1, R.W), acc(creatorLp, R.W), acc(k.vault0, R.W), acc(k.vault1, R.W),
        acc(p.net.feeReceiver, R.W), acc(k.observation, R.W), acc(SPL_TOKEN, R.RO), acc(k.program0, R.RO), acc(k.program1, R.RO),
        acc(ATA_PROGRAM, R.RO), acc(SYSTEM, R.RO), acc(RENT_SYSVAR, R.RO),
      ],
      data: cat(DISC_INITIALIZE, le64(amount0), le64(amount1), le64(0n)),
    },
    // the wrapped-SOL account is empty now (the exact amount went in): close it for its rent
    { programAddress: SPL_TOKEN, accounts: [acc(wsolAta, R.W), acc(p.creator, R.W), acc(p.creator, R.ROS)], data: Uint8Array.from([9]) },
  ];
  return { keys: k, instructions: ixs, creatorLp };
}

/** Seed amounts for `usd` a side at the home price: copies (Solana units) and lamports. Null without prices. */
export function seedAmounts(usd: number, homeUsd: number, solUsd: number, localDecimals: number): { tokens: bigint; lamports: bigint } | null {
  if (!(usd > 0) || !(homeUsd > 0) || !(solUsd > 0)) return null;
  const tokens = BigInt(Math.floor((usd / homeUsd) * 10 ** localDecimals));
  const lamports = BigInt(Math.floor((usd / solUsd) * 1e9));
  return tokens > 0n && lamports > 0n ? { tokens, lamports } : null;
}
/** Lamports matching `tokens` at the home price (so the pool opens exactly at it). */
export const lamportsFor = (tokens: bigint, localDecimals: number, homeUsd: number, solUsd: number) =>
  BigInt(Math.floor((Number(tokens) / 10 ** localDecimals) * (homeUsd / solUsd) * 1e9));

/** A pool's price in USD of the copy, from its vault balances (token-account amounts at offset 64). */
export function cpmmPriceUsd(copyReserve: bigint, lamportReserve: bigint, localDecimals: number, solUsd: number | null): number | null {
  if (!solUsd || copyReserve <= 0n || lamportReserve <= 0n) return null;
  return (Number(lamportReserve) / 1e9 / (Number(copyReserve) / 10 ** localDecimals)) * solUsd;
}
export const tokenAmount = (data: Uint8Array) => (data.length >= 72 ? new DataView(data.buffer, data.byteOffset).getBigUint64(64, true) : 0n);
/** PoolState.pool_creator (after the 8-byte discriminator and amm_config). */
export const poolCreator = (data: Uint8Array) => keyFromBytes(data.subarray(40, 72));

/** What seeding costs beyond the two sides and Raydium's creation fee (0.15 SOL): the accounts it opens (pool, LP mint,
 *  vaults, observation, LP account), measured in the litesvm rehearsal against Raydium's devnet program at today's
 *  rent (5080 lamports/byte): 30,764,560 (42,151,720 at the old 6960). */
export const CPMM_ACCOUNTS_RENT = 31_000_000n;
