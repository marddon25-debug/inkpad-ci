// One person's buy with several wallets, and what it means for the token: said before the buy, never after it.
//
// Checkers such as Codex look at who first paid a token's holders. Where one wallet paid many of them the token can be flagged, and
// pump.fun then hides it and stops buys there, for everybody. Measured on Ink on 2026-12-23: six of the eight tokens that Codex had
// flagged had such a group, with 31% to 84% of the supply; another one was flagged with a group of 1.7%. So no share is known to be
// safe, and none is named here.
//
// This part only tells. It changes nothing about how, when or from where the wallets are paid or buy: who buys with many wallets
// holds that much of the token, and the site does not help to make it look otherwise.
// Tested in scripts/inkpad-group-buy.test.mjs.
import { withBase } from "@/lib/basePath";
import { fmtPct } from "@/lib/format";

export const INK_GROUP_NOTICE = "Checkers such as Codex can flag a token that one person buys with many wallets. pump.fun then hides it and stops buys there.";
/** Under the airdrop of a launch: its wallets are other people's or the creator's own, and nobody but the creator knows which. */
export const INK_DROP_NOTICE = "If these wallets are your own, checkers such as Codex can flag the token. pump.fun then hides it and stops buys there.";
/** Where new wallets are made for one person. */
export const INK_MADE_NOTICE = "Checkers such as Codex can flag a token that one person holds in many wallets. pump.fun then hides it and stops buys there.";

/** What part of the supply one person's wallets would have after their buy, in percent. The price is that of this moment and the buy
 *  itself drives it up, so it is at most this much. null: the supply or the price is not known. */
export function inkGroupShare(p: { /** what the wallets hold already, raw */ held: bigint; /** what they are to spend, raw */ spend: bigint; /** of one whole token, in whole coins */ price: number; supply: bigint | null; decimals: number; coinDecimals: number }): number | null {
  if (!p.supply || p.supply <= 0n || !Number.isFinite(p.price) || p.price <= 0) return null;
  const whole = (n: bigint, d: number) => Number(n) / 10 ** d;
  return Math.min(100, ((whole(p.held, p.decimals) + whole(p.spend, p.coinDecimals) / p.price) / whole(p.supply, p.decimals)) * 100);
}

/** What stands under the Buy button before several wallets of one person buy a token for the first time. */
export const inkGroupAsk = (wallets: number, share: number | null): string =>
  `${share === null ? `These ${wallets} wallets are all yours.` : `Your wallets would hold up to ${fmtPct(share)} of the supply.`} ${INK_GROUP_NOTICE}`;

/** A token's supply, as this site's own public answer has it. null: not a launch of this site, or not to be had just now. */
export async function inkSupplyOf(token: string): Promise<bigint | null> {
  try {
    const r = await fetch(withBase(`/api/ink-token/${token}`), { signal: AbortSignal.timeout(4_000) });
    const n = r.ok ? ((await r.json()) as { totalSupply?: unknown }).totalSupply : null;
    return typeof n === "string" && /^\d{1,78}$/.test(n) ? BigInt(n) : null;
  } catch { return null; }
}
