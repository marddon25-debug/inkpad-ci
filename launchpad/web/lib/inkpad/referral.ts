// INK Launcher referrals: the pure part. Tested in scripts/inkpad-site.test.mjs.

const ADDR = /^0x[0-9a-fA-F]{40}$/;

/** A referral link that lands on INK Launcher itself (the app's shared /r/<code> route lands on another site's home).
 *  `home` is INK Launcher's home with the base path ("/launchpad/ink"). "" for anything that is not a wallet address. */
export function inkReferralLink(origin: string, home: string, wallet: string): string {
  if (!ADDR.test(wallet) || !/^https?:\/\/[^/]+$/.test(origin)) return "";
  return `${origin}${home}?ref=${wallet.toLowerCase()}`;
}

/** What is owed, per asset, as short text ("0.0012 ETH"), largest first; amounts that are not positive are left out. */
export function inkOwedLines(owed: Record<string, number> | null | undefined): string[] {
  return Object.entries(owed ?? {})
    .filter(([, v]) => typeof v === "number" && Number.isFinite(v) && v > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([asset, v]) => `${v.toLocaleString("en-US", { maximumFractionDigits: 6 })} ${asset}`);
}
