// STARKPad stock route B owner deploy console (/owner/stocks-deploy): DARK unless NEXT_PUBLIC_STOCK_DEPLOY_CONSOLE=1
// at build. Fork rehearsal mode (?fork=1 with custom RPC URLs) exists only in builds with NEXT_PUBLIC_STOCK_DEPLOY_FORK=1
// (staging), never in the production build.
export const STOCK_DEPLOY_CONSOLE = process.env.NEXT_PUBLIC_STOCK_DEPLOY_CONSOLE === "1";
export const STOCK_DEPLOY_FORK = process.env.NEXT_PUBLIC_STOCK_DEPLOY_FORK === "1";
export const STOCK_DEPLOY_PATH = "/owner/stocks-deploy";

/** The route B owner's console wallet (public address, no key): the default allow-list. Owner 2026-12-13: "don't want
 *  env, wanna deploy from my wallet" - the page needs no server setting; it opens in a build that has it and loads only
 *  for this connected wallet. Every transaction is still signed in that wallet. */
export const OWNER_CONSOLE_WALLET = "0xbEb88D9C755A5d97A285FaE067039c2210000000";
/** SERVER ONLY (read per request): the runtime switch. ON in a build that has the page, unless the server sets
 *  STOCK_DEPLOY_CONSOLE_OPEN=0 (an emergency off without a rebuild). */
export const stockDeployOpen = () => process.env.STOCK_DEPLOY_CONSOLE_OPEN !== "0";
/** SERVER ONLY: the EVM wallets the console loads for (STOCK_DEPLOY_CONSOLE_WALLETS, comma separated), lowercased.
 *  Anything that isn't an address is dropped; empty = the console loads for no one. */
export const stockDeployWallets = (): string[] => {
  const raw = (process.env.STOCK_DEPLOY_CONSOLE_WALLETS ?? "").trim() || OWNER_CONSOLE_WALLET;
  return raw.split(",").map((s) => s.trim().toLowerCase()).filter((s) => /^0x[0-9a-f]{40}$/.test(s));
};
/** Pure: may this connected EVM address see the console? (an empty list = no one) */
export const consoleAllowed = (wallets: string[], address: string | undefined | null) =>
  !!address && wallets.length > 0 && wallets.includes(address.toLowerCase());
