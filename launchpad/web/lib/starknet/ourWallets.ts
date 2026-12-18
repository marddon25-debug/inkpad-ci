// STARKPad's own platform / owner wallets (the public addresses in lib/starknet/v2.json platformRecipient + deployer and
// curvePad.json owner + feeRecipient; scripts/starknet-desk-holders.test.mjs checks they still match): with the
// desk's own wallets they are "our wallets", hidden together by the desk's "Hide our wallets" / "Hide our trades"
// (owner 2026-12-12: "make sure our wallets can be hidden"). Canonical (lowercase 0x, no leading zeros).

const canon = (a: string) => { try { return "0x" + BigInt(a).toString(16); } catch { return ""; } };
export const PLATFORM_WALLET_LIST = [
  "0x06c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5", // platform recipient, curve pad owner + fee recipient
  "0x6cb62512a709decb3a3112667bc48d7f6b0607348f8670b36b4ba9142a62d1b", // deployer
] as const;
export const PLATFORM_WALLETS: ReadonlySet<string> = new Set(PLATFORM_WALLET_LIST.map(canon).filter(Boolean));
/** Ours: a desk wallet (canonical keys in `mine`) or a platform / owner wallet. */
export const isOurs = (address: string, mine: ReadonlySet<string>): boolean => { const k = canon(address); return !!k && (mine.has(k) || PLATFORM_WALLETS.has(k)); };
