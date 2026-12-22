// The coins a token can be paired with on Ink: each one's logo and how its dollar price is read. Keyed by the
// coin's ADDRESS on Ink (lib/chains.ts lists them), never by symbol: a token that calls itself USDC must not borrow
// the mark or the price. Pure: tested in scripts/inkpad-launch.test.mjs.
const T = "/logos/tokens";
const CG = "https://assets.coingecko.com/coins/images";

interface InkCoinInfo {
  /** a file in this site's own /public, or the icon the Ink explorer itself shows for the coin (loaded through this
   *  site's own logo proxy, never straight from the visitor's browser) */
  logo: string;
  /** 1 = a dollar coin (shown as about $1 each); a ticker = the asset whose live dollar price is used;
   *  null = no dollar price is read, so amounts stay in the coin itself */
  usd: 1 | string | null;
}

const COINS: Record<string, InkCoinInfo> = {
  "0x4200000000000000000000000000000000000006": { logo: `${T}/eth.svg`, usd: "ETH" }, // WETH
  "0x2d270e6886d130d724215a266106e6832161eaed": { logo: `${T}/usdc.svg`, usd: 1 }, // USDC
  "0xf1815bd50389c46847f0bda824ec8da914045d14": { logo: `${T}/usdc.svg`, usd: 1 }, // USDC.e
  "0x0200c29006150606b650577bbe7b6248f58470c1": { logo: `${T}/usdt.svg`, usd: 1 }, // USDT0
  "0x1217bfe6c773eec6cc4a38b5dc45b92292b6e189": { logo: `${T}/usdt.svg`, usd: 1 }, // oUSDT
  "0xe343167631d89b6ffc58b88d6b7fb0228795491d": { logo: `${T}/usdg.svg`, usd: 1 }, // USDG
  "0xfc421ad3c883bf9e7c4f42de845c4e4405799e73": { logo: `${CG}/30663/small/gho-token-logo.png`, usd: 1 }, // GHO
  "0x73e0c0d45e048d25fc26fa3159b0aa04bfa4db98": { logo: `${CG}/50879/small/kBTC.png`, usd: "BTC" }, // kBTC (backed 1:1 by BTC)
  "0xad09cd20e513e4d8cb78036f77ab9afde8555929": { logo: `${CG}/102176672/small/kHYPE.png`, usd: null }, // kHYPE (staked: not 1:1 with HYPE)
};

const of = (address?: string | null): InkCoinInfo | undefined => COINS[String(address ?? "").toLowerCase()];
export const inkCoinLogo = (address?: string | null): string | undefined => of(address)?.logo;
export const inkCoinUsdRef = (address?: string | null): 1 | string | null => of(address)?.usd ?? null;

/** A dollar amount as an amount of the coin, as plain decimal text the form's own parser takes. "" when the dollar
 *  text is not a positive number or no price is known. Never more decimals than the coin has, and at most 8. */
export function inkUsdToCoinText(usdText: string, coinUsd: number, decimals: number): string {
  const usd = Number(usdText);
  if (!/^\d*\.?\d*$/.test(usdText) || !(usd > 0) || !(coinUsd > 0) || !Number.isFinite(usd / coinUsd)) return "";
  const out = (usd / coinUsd).toFixed(Math.max(0, Math.min(decimals, 8)));
  return out.includes(".") ? out.replace(/0+$/, "").replace(/\.$/, "") : out;
}

/** The other way round: an amount typed in the coin, in dollars (whole ones from $100 up). "" when it does not read. */
export function inkCoinToUsdText(coinText: string, coinUsd: number): string {
  const usd = Number(coinText) * coinUsd;
  if (!/^\d*\.?\d*$/.test(coinText) || !(usd > 0) || !(coinUsd > 0) || usd > 1e14) return "";
  return usd >= 100 ? String(Math.round(usd)) : String(Number(usd.toFixed(2)));
}

/** The name a coin is shown under: wrapped ETH is shown as ETH (the site wraps and unwraps for the person; they hold ETH). */
export const inkCoinName = (symbol: string | null | undefined): string => (symbol && symbol.toUpperCase() === "WETH" ? "ETH" : symbol ?? "");
