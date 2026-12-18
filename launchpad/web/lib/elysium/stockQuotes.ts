// Uni stocks as pairing assets on the Elysium pad (owner 2026-11-03: "bring tokenized stocks to Elysium .. make sure we
// can add it as a pair too .. start with 10 stocks"). Each is the Arc v2 Uni stock, mirrored Arc -> HyperEVM (the token's
// UniWarpMember route) -> Elysium (the standard gateway): an Orbit StandardArbERC20, 18 dp, no transfer hook. Its
// address is the L2 token of its HyperEVM member, L1GatewayRouter.calculateL2TokenAddress(hyR), computed by the
// Uni-stock session (side-session-notes/…/elysium-uni-stocks.json) - it EXISTS only after its first deposit.
// A pad v3.2 launch paired with one is a direct v4 pool through the venue (Launchpad V3LP mode -> PadV4Venue.openDirect).
// The cap unit is static (no oracle on Elysium): web/scripts/cap-units.mjs's rule at the price below.

export type StockQuote = { symbol: string; address: `0x${string}`; decimals: number; priceUsd: number };

/** read 2026-11-03: CNBC price x the Robinhood token's uiMultiplier, per whole raw token */
export const ELYSIUM_STOCK_QUOTES: readonly StockQuote[] = [
  { symbol: "UniTSLA", address: "0x9B87f84c2b3efF93B0868C0A0A1ceA2C2694C227", decimals: 18, priceUsd: 397.39 },
  { symbol: "UniNVDA", address: "0xACCb92Da7dC535A1af8eA742A83a505eA5Cf1eEd", decimals: 18, priceUsd: 208.3514 },
  { symbol: "UniAAPL", address: "0x0635655281458C3Ea89a5a2a6d0C8E5bAB43C81F", decimals: 18, priceUsd: 331.8678 },
  { symbol: "UniMSFT", address: "0xf412e5A2AA0286eB116e0E72860B7532E3CAf239", decimals: 18, priceUsd: 518.2339 },
  { symbol: "UniGOOGL", address: "0xf3c8B343DF32df715D82C19aeE843481b0344446", decimals: 18, priceUsd: 280.4544 },
  { symbol: "UniMETA", address: "0x189E4E3ea44d537FABdcd55cd32B024D939b3B1B", decimals: 18, priceUsd: 623.0372 },
  { symbol: "UniMSTR", address: "0xaF67b3Ff3D2EF352951CFB7A8745c656932f65e6", decimals: 18, priceUsd: 136.12 },
  { symbol: "UniSPY", address: "0xE687202A953a1756D98c90ae3E6AcB42E2d4CD0e", decimals: 18, priceUsd: 756.0667 },
  { symbol: "UniQQQ", address: "0x0594247D97a738d15821526D78006c86Bd8c6883", decimals: 18, priceUsd: 686.7109 },
  { symbol: "UniMU", address: "0xa67b65CD4BCB068Cf7a053F30fDF00b502caEa74", decimals: 18, priceUsd: 852.0963 },
];

/** Stablecoins as pairing assets (owner 2026-11-03: "add that option"): Elysium's canonical-gateway USDC (the L2 token of
 *  HyperEVM's Circle USDC 0xb883…630f, 6 dp; read on chain). A $1 asset opens in whole units (cap unit 0). Like the
 *  stocks, a USDC pair is a direct v4 launch: curves are WHYPE-only by design (Launchpad reverts BaseOnly). */
export const ELYSIUM_STABLE_QUOTES: readonly StockQuote[] = [
  { symbol: "USDC", address: "0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65", decimals: 6, priceUsd: 1 },
];

/** web/scripts/cap-units.mjs's rule: the smallest {1,2,5}x10^k raw units >= 0.95 x raw units per US dollar
 *  (0 = one whole token, which setQuotes reads as "whole units"). */
export function capUnit(decimals: number, priceUsd: number): bigint {
  const whole = 10n ** BigInt(decimals);
  const pUsd = BigInt(Math.round(priceUsd * 1e9));
  if (pUsd <= 0n) throw new Error("non-positive price");
  const target = (whole * 95n * 10n ** 9n) / (100n * pUsd);
  for (let pow = 1n; ; pow *= 10n) {
    for (const m of [1n, 2n, 5n]) {
      const u = m * pow;
      if (u >= target && u > 0n) return u === whole ? 0n : u;
    }
  }
}
