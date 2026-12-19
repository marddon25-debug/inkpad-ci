// STARKStock instant buy ("mint-first", docs/STOCK_MINT_FIRST_DESIGN.md): the PURE half (no network, no env read at
// import, no store). Quote math with the 3% buffer, the per-order income/shortfall figure, the order id the vault
// keys an early mint by, and the exact Starknet calls to InstantVault (contracts/starknet/stock_mint_first).
// Used by the page and the server; tested in scripts/stock-mint-first.test.mjs. Nothing here is wired anywhere until
// the patch plan (docs/STOCK_MINT_FIRST_PATCH_PLAN.md) is applied; both flags stay unset until the go-live sheet.

export const MF = {
  /** The firm price the buyer signs: live + 3% (owner decision 2026-12-15). The owner covers anything past it. */
  bufferBps: 300,
  /** Dollar caps (USDC 6 dp): per order and total unbacked across every vault (owner decision 2026-12-19). */
  orderCapUsd6: 200_000_000n,
  totalCapUsd6: 2_000_000_000n,
  /** Smallest instant order: under it the normal path is as good. */
  minOrderUsd6: 5_000_000n,
  /** An early mint whose backing has not landed after this pages, and stops new early mints. */
  maxEarlyAgeMs: 600_000,
  /** The vault's own on-chain age stop (InstantVault MAX_UNBACKED_AGE). The server stops 60 s before it. */
  vaultMaxAgeS: 600,
  serverAgeMarginS: 60,
  /** How long a firm quote may be signed. */
  quoteTtlMs: 30_000,
  /** A live price older than this: no instant quote. */
  priceMaxAgeMs: 60_000,
  /** The backing order's slippage tolerance: the widest route B allows (MAX_SLIPPAGE_BPS), so most buys fill. */
  backingSlippageBps: 300,
  /** Watchdog warns at this share of a cap. */
  nearCapBps: 8_000,
  /** Paid, but not minted within this: pages (the buyer is waiting). */
  owedPageMs: 120_000,
} as const;

/** Both flags must be exactly "1", and there must be a vault for the stock: anything else is the normal path. */
export const serverFlagOn = (env: Record<string, string | undefined>) => env.STARKNET_STOCK_MINT_FIRST === "1";
export const pageFlagOn = (v: string | undefined) => v === "1";

/** The one wording change mint-first needs on the stocks page (replaces "Each one is a real tokenized stock, locked 1:1."). */
export const BACKED_WORDING = "Each one is backed 1:1 by a real tokenized stock. An instant buy is backed within minutes, and STARKStock covers it until then.";
export const INSTANT_LABEL = "Instant";
export const INSTANT_NOTE = "Instant buys arrive in seconds at a firm price that includes a 3% instant margin. The standard buy takes about a minute at the market price.";

export interface MintFirstVault { ticker: string; vault: string; sToken: string; decimals: number }
export interface MintFirstConfig { vaults: MintFirstVault[]; minter: string }

const HEX_FELT = /^0x[0-9a-fA-F]{1,64}$/;
const FELT_MAX = 2n ** 251n;
const okFelt = (x: unknown): x is string => typeof x === "string" && HEX_FELT.test(x) && BigInt(x) !== 0n && BigInt(x) < FELT_MAX;

/** stockMintFirst.json: every vault must name a real address, an S- token and decimals; else nothing is instant. */
export function parseMintFirstConfig(j: unknown): { config: MintFirstConfig } | { missing: string[] } {
  const missing: string[] = [];
  const o = (j ?? {}) as { vaults?: unknown; minter?: unknown };
  if (!okFelt(o.minter)) missing.push("minter");
  const vaults: MintFirstVault[] = [];
  if (!Array.isArray(o.vaults) || o.vaults.length === 0) missing.push("vaults");
  else for (const [i, v] of (o.vaults as Record<string, unknown>[]).entries()) {
    if (typeof v?.ticker !== "string" || !/^[A-Z0-9.]{1,10}$/.test(v.ticker)) { missing.push(`vaults[${i}].ticker`); continue; }
    if (!okFelt(v.vault)) { missing.push(`vaults[${i}].vault`); continue; }
    if (!okFelt(v.sToken)) { missing.push(`vaults[${i}].sToken`); continue; }
    if (!Number.isInteger(v.decimals) || (v.decimals as number) < 0 || (v.decimals as number) > 18) { missing.push(`vaults[${i}].decimals`); continue; }
    if (BigInt(v.vault as string) === BigInt(v.sToken as string)) { missing.push(`vaults[${i}].vault`); continue; }
    vaults.push({ ticker: v.ticker, vault: v.vault as string, sToken: v.sToken as string, decimals: v.decimals as number });
  }
  if (new Set(vaults.map((v) => v.ticker)).size !== vaults.length) missing.push("vaults (duplicate ticker)");
  return missing.length ? { missing } : { config: { vaults, minter: o.minter as string } };
}

// ───────────────────────────── the firm quote ─────────────────────────────

const BPS = 10_000n;
const pow10 = (n: number) => 10n ** BigInt(n);

export interface FirmQuote {
  usdcIn6: bigint;
  fee6: bigint;
  net6: bigint;
  /** the live price per whole share (6 dp) the quote is based on */
  livePx6: bigint;
  /** the firm price the buyer signs: live + buffer, rounded up */
  firmPx6: bigint;
  /** raw S- units the buyer receives (rounded down) */
  shares: bigint;
  /** what the standard path would give at the live price for the same net (before its slippage) */
  standardShares: bigint;
  /** the margin at the live price (net less the shares' live value), 6 dp */
  marginUsd6: bigint;
}

/** usdcIn6 is everything the buyer pays; feeBps the platform fee (0.5% today) charged as on the standard path. */
export function firmQuote(p: { usdcIn6: bigint; feeBps: number; livePx6: bigint; decimals: number; bufferBps?: number }): FirmQuote {
  const buffer = BigInt(p.bufferBps ?? MF.bufferBps);
  if (p.livePx6 <= 0n) throw new Error("No price for this stock right now.");
  if (p.usdcIn6 <= 0n) throw new Error("Enter an amount.");
  if (!Number.isInteger(p.feeBps) || p.feeBps < 0 || p.feeBps > 100) throw new Error("Fee out of range.");
  const fee6 = (p.usdcIn6 * BigInt(p.feeBps)) / BPS;
  const net6 = p.usdcIn6 - fee6;
  const firmPx6 = (p.livePx6 * (BPS + buffer) + BPS - 1n) / BPS;
  const unit = pow10(p.decimals);
  const shares = (net6 * unit) / firmPx6;
  const standardShares = (net6 * unit) / p.livePx6;
  const marginUsd6 = net6 - (shares * p.livePx6) / unit;
  return { usdcIn6: p.usdcIn6, fee6, net6, livePx6: p.livePx6, firmPx6, shares, standardShares, marginUsd6 };
}

/** What an order earned (positive) or cost the owner (negative), in shares and in USDC at `px6`. */
export function orderIncome(p: { shares: bigint; delivered: bigint; px6: bigint; decimals: number }) {
  const diff = p.delivered - p.shares;
  return { shares: diff, usd6: (diff * p.px6) / pow10(p.decimals), shortfall: diff < 0n };
}

/** The dollar value of raw shares at px6 (rounded up: caps are checked on the high side). */
export const sharesUsd6 = (shares: bigint, px6: bigint, decimals: number) => (shares * px6 + pow10(decimals) - 1n) / pow10(decimals);

// ───────────────────────────── order id and calls ─────────────────────────────

/** The vault's order id: the route B buy hash (bytes32) as a felt (top 5 bits dropped), never 0. */
export function earlyOrderId(buyHash: string): string {
  if (!/^0x[0-9a-fA-F]{64}$/.test(buyHash)) throw new Error("bad buy hash");
  const v = BigInt(buyHash) >> 5n;
  if (v === 0n) throw new Error("bad buy hash");
  return `0x${v.toString(16)}`;
}

export interface SnCall { contractAddress: string; entrypoint: string; calldata: string[] }
const u256 = (x: bigint): [string, string] => {
  if (x < 0n || x >= 2n ** 256n) throw new Error("u256 out of range");
  return [`0x${(x & (2n ** 128n - 1n)).toString(16)}`, `0x${(x >> 128n).toString(16)}`];
};
const felt = (x: string) => {
  if (!okFelt(x)) throw new Error("bad address");
  return `0x${BigInt(x).toString(16)}`;
};

export const mintEarlyCall = (vault: string, orderId: string, to: string, shares: bigint): SnCall => {
  if (shares <= 0n) throw new Error("nothing to mint");
  return { contractAddress: felt(vault), entrypoint: "mint_early", calldata: [felt(orderId), felt(to), ...u256(shares)] };
};
export const convertCall = (vault: string, orderId: string, shares: bigint): SnCall =>
  ({ contractAddress: felt(vault), entrypoint: "convert", calldata: [felt(orderId), ...u256(shares)] });
/** A holder's sale of instant shares starts with this call, then the standard sale calls in the same multicall. */
export const unwrapCall = (vault: string, shares: bigint): SnCall =>
  ({ contractAddress: felt(vault), entrypoint: "unwrap", calldata: [...u256(shares)] });

/** Decoders for the vault's views (felts as returned by starknet_call). */
export const decodeU256 = (r: string[], i = 0) => BigInt(r[i]) + (BigInt(r[i + 1]) << 128n);
export interface VaultView { paused: boolean; minter: string; perOrderCap: bigint; totalCap: bigint; hardMaxOrder: bigint; hardMaxTotal: bigint; supply: bigint; held: bigint; unbacked: bigint; room: bigint; unbackedSince: number }
/** config() is: s_token, treasury, hard_max_order(2), hard_max_total(2), per_order_cap(2), total_cap(2), owner,
 *  pending_owner, guardian, minter, paused. */
export function decodeVault(config: string[], backing: string[], room: string[], since: string[]): VaultView {
  if (config.length !== 15 || backing.length !== 4 || room.length !== 2 || since.length !== 1) throw new Error("unexpected vault read");
  const supply = decodeU256(backing, 0), held = decodeU256(backing, 2);
  return {
    hardMaxOrder: decodeU256(config, 2), hardMaxTotal: decodeU256(config, 4), perOrderCap: decodeU256(config, 6), totalCap: decodeU256(config, 8),
    minter: config[13], paused: BigInt(config[14]) !== 0n, supply, held, unbacked: supply > held ? supply - held : 0n,
    room: decodeU256(room, 0), unbackedSince: Number(BigInt(since[0])),
  };
}

// ───────────────────────────── the payment check ─────────────────────────────

/** A Cairo 1 account's __execute__ calldata: [n, (to, selector, len, ...data) x n]. null = not that shape. */
export function decodeMulticall(calldata: string[]): { to: bigint; selector: bigint; data: bigint[] }[] | null {
  try {
    const v = calldata.map((x) => BigInt(x));
    const n = Number(v[0]);
    if (!Number.isSafeInteger(n) || n < 1 || n > 64) return null;
    const out: { to: bigint; selector: bigint; data: bigint[] }[] = [];
    let i = 1;
    for (let k = 0; k < n; k++) {
      if (i + 3 > v.length) return null;
      const len = Number(v[i + 2]);
      if (!Number.isSafeInteger(len) || len < 0 || i + 3 + len > v.length) return null;
      out.push({ to: v[i], selector: v[i + 1], data: v.slice(i + 3, i + 3 + len) });
      i += 3 + len;
    }
    return i === v.length ? out : null;
  } catch {
    return null;
  }
}

/** Does the buyer's own successful tx carry the calls they were quoted, in order and back to back (same targets,
 *  selectors, calldata)? Calls before or after them are allowed (a coin swap in front): the quoted calls ran, so the
 *  payment happened. A tx sent by anyone else (a relayer, an outside execution) never matches: that order is paged and
 *  minted by hand. `selectorOf` maps an entrypoint name to its selector (starknet.js hash.getSelectorFromName). */
export function paymentMatches(p: { sender: string; buyer: string; calldata: string[]; expected: SnCall[]; selectorOf(name: string): string }): boolean {
  if (BigInt(p.sender) !== BigInt(p.buyer) || p.expected.length === 0) return false;
  const got = decodeMulticall(p.calldata);
  if (!got || got.length < p.expected.length) return false;
  const want = p.expected.map((e) => ({ to: BigInt(e.contractAddress), selector: BigInt(p.selectorOf(e.entrypoint)), data: e.calldata.map((x) => BigInt(x)) }));
  const eq = (g: { to: bigint; selector: bigint; data: bigint[] }, w: (typeof want)[number]) => g.to === w.to && g.selector === w.selector && g.data.length === w.data.length && g.data.every((x, j) => x === w.data[j]);
  for (let i = 0; i + want.length <= got.length; i++) if (want.every((w, k) => eq(got[i + k], w))) return true;
  return false;
}
