import "server-only";
// The "1:1 backed" page's live reads (app/(site)/starknet/stocks/backed): for each S- token of the deployed route B
// config, its total supply on Starknet and the real token balance of its collateral router on Robinhood Chain.
// Read on the server, kept BACKED_TTL_MS so a busy page costs one read per token per window. A read that fails is
// null (the page shows "-"), never 0. Only the S- stocks in lib/starknet/stockRouteB.json are read (plus S-USDG).
import type { Address } from "viem";
import type { RouteBConfig } from "@/lib/starknet/stockRouteB";
import { USDG, USDG_DECIMALS } from "@/lib/starknet/stockRouteB";
import { erc20ReadAbi } from "@/lib/starknet/stockRouteBAbi";
import { rhClient } from "./stockRouteBRelay";
import { snCall } from "./rpc";
import type { BackingRow } from "@/components/starknet/stocks/backing";

export const BACKED_TTL_MS = 20_000;
const READ_MS = 5_000;

const within = <T>(p: Promise<T>, ms = READ_MS): Promise<T | null> =>
  Promise.race([p.catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), ms))]);

/** An S- token's total supply (Cairo u256: low, high), or null. */
async function snSupply(sToken: string): Promise<string | null> {
  const r = await within(snCall(sToken, "total_supply"));
  if (!r || r.length < 2) return null;
  try {
    return (BigInt(r[0]) + (BigInt(r[1]) << 128n)).toString();
  } catch {
    return null;
  }
}

/** The real token held by its collateral router on Robinhood Chain, or null. */
async function rhLocked(token: Address, router: Address): Promise<string | null> {
  const v = await within(rhClient().readContract({ address: token, abi: erc20ReadAbi, functionName: "balanceOf", args: [router] }) as Promise<bigint>);
  return typeof v === "bigint" ? v.toString() : null;
}

/** Every S- row of the config (stocks by ticker, then S-USDG), read live. */
export async function readBacking(c: RouteBConfig): Promise<BackingRow[]> {
  const list = [
    ...Object.entries(c.stocks).sort(([a], [b]) => a.localeCompare(b)).map(([ticker, s]) => ({ ticker, name: s.name, symbol: s.symbol, decimals: s.decimals, sToken: s.sToken, token: s.token, router: s.router })),
    { ticker: "USDG", name: "S-Global Dollar", symbol: "S-USDG", decimals: USDG_DECIMALS, sToken: c.usdg.sToken, token: USDG, router: c.usdg.router },
  ];
  return Promise.all(list.map(async (s) => {
    const [supply, locked] = await Promise.all([snSupply(s.sToken), rhLocked(s.token as Address, s.router as Address)]);
    return { ...s, supply, locked };
  }));
}

let memo: { at: number; key: string; rows: Promise<BackingRow[]> } | null = null;
/** readBacking, shared for BACKED_TTL_MS (one flight at a time; a failed flight isn't kept). */
export function readBackingCached(c: RouteBConfig, now = Date.now()): Promise<BackingRow[]> {
  const key = `${c.route}:${Object.keys(c.stocks).sort().join(",")}`;
  if (memo && memo.key === key && now - memo.at < BACKED_TTL_MS) return memo.rows;
  const rows = readBacking(c);
  memo = { at: now, key, rows };
  rows.catch(() => { if (memo?.rows === rows) memo = null; });
  return rows;
}
