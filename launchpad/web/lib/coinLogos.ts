// Local coin and chain logos (owner 2026-12-07: "put all the coins logos ... when crosschain swapping and everywhere
// else"). Files live in /public/logos, so the core coins never depend on a third-party CDN or our /api/logo proxy.
//
// Tokens are keyed by ADDRESS (per chain kind), never by symbol: the Starknet list carries a lookalike "STRK"
// (0x0538…), and a launch named "USDC" must not borrow Circle's mark (same rule as lib/tokenLogos.tsx). A native coin
// (zero address / Solana System Program) needs its chain to resolve. Anything not here falls back to the caller's
// token-list logo, then the generated letter avatar (components/TokenAvatar.tsx): never a broken image.
// Pure: scripts/coin-logos.test.mjs.

const T = "/logos/tokens";
export const LOCAL_TOKEN = {
  SOL: `${T}/sol.svg`, ETH: `${T}/eth.svg`, BNB: `${T}/bnb.svg`, USDC: `${T}/usdc.svg`, USDT: `${T}/usdt.svg`, DAI: `${T}/dai.svg`,
  USDG: `${T}/usdg.svg`, WBTC: `${T}/wbtc.svg`, STRK: `${T}/strk.png`, STRKBTC: `${T}/strkbtc.svg`, TBTC: `${T}/tbtc.png`,
  SOLVBTC: `${T}/solvbtc.png`, ZEC: `${T}/zec.png`, WSTETH: `${T}/wsteth.png`, XSTRK: `${T}/xstrk.svg`, EKUBO: `${T}/ekubo.png`,
  STARKPAD: "/starkpad-512.png",
} as const;
type Sym = keyof typeof LOCAL_TOKEN;

const C = "/logos/chains";
export const LOCAL_CHAIN = {
  solana: `${C}/solana.svg`, ethereum: `${C}/ethereum.svg`, bnb: `${C}/bsc.svg`, base: `${C}/base.svg`, arbitrum: `${C}/arbitrum.svg`,
  robinhood: `${C}/robinhood.svg`, arc: `${C}/arc.svg`, starknet: `${C}/starknet.svg`,
} as const;
export type LogoChain = keyof typeof LOCAL_CHAIN;

/** Starknet: 64-hex padded lowercase address -> symbol. */
const SN: Record<string, Sym> = {
  "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d": "STRK",
  "0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7": "ETH",
  "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb": "USDC",
  "0x053c91253bc9682c04929ca02ed00b3e423f6710d2ee7e0d5ebb06f3ecf368a8": "USDC", // USDC.e (bridged, legacy)
  "0x068f5c6a61780768455de69077e07e89787839bf8166decfbf92b645209c0fb8": "USDT",
  "0x03fe2b97c1fd336e750087d68b9b867997fd64a2661ff3ca5a7c771641e8e7ac": "WBTC",
  "0x0787150e306e6eae6e3f79dea881770e8bbff2c1b8eb490f969669ee945b3135": "STRKBTC",
  "0x04daa17763b286d1e59b97c283c0b8c949994c361e426a28f743c67bdfe9a32f": "TBTC",
  "0x0593e034dda23eea82d2ba9a30960ed42cf4a01502cc2351dc9b9881f9931a68": "SOLVBTC",
  "0x05ce53b9b68fb8e9ecab9283a96d97948914733fd6ed8d9a53a276a419497841": "ZEC",
  "0x05574eb6b8789a91466f902c380d978e472db68170ff82a5b650b95a58ddf4ad": "DAI",
  // the last three launch pair coins (owner 2026-12-08: "make sure all are with their logos"); marks as the AVNU verified list gives them
  "0x0057912720381af14b0e5c87aa4718ed5e527eab60b3801ebf702ab09139e38b": "WSTETH",
  "0x028d709c875c0ceac3dce7065bec5328186dc89fe254527084d1689910954b0a": "XSTRK",
  "0x075afe6402ad5a5c20dd25e10ec3b3986acaa647b77e4ae24b0cbc9a54a27a87": "EKUBO",
  "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779": "STARKPAD",
};
/** EVM (lowercase 20-byte) and Solana (exact base58) contracts of the coins the cross-chain flows offer. */
const EXT: Record<string, Sym> = {
  // Ethereum
  "0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48": "USDC", "0xdac17f958d2ee523a2206206994597c13d831ec7": "USDT",
  "0x6b175474e89094c44da98b954eedeac495271d0f": "DAI", "0x2260fac5e5542a773aa44fbcfedf7c193bc2c599": "WBTC",
  "0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2": "ETH", // WETH
  // Base
  "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913": "USDC", "0xfde4c96c8593536e31f229ea8f37b2ada2699bb2": "USDT",
  "0x50c5725949a6f0c72e6c4a641f24049a917db0cb": "DAI", "0x4200000000000000000000000000000000000006": "ETH", // WETH (OP stack)
  // Arbitrum
  "0xaf88d065e77c8cc2239327c5edb3a432268e5831": "USDC", "0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9": "USDT",
  "0xda10009cbd5d07dd0cecc66161fc93d7c9000da1": "DAI", "0x82af49447d8a07e3bd95bd0d56f35241523fbab1": "ETH", // WETH
  // BNB Chain
  "0x55d398326f99059ff775485246999027b3197955": "USDT", "0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d": "USDC",
  "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c": "BNB", // WBNB
  // Robinhood Chain
  "0x5fc5360d0400a0fd4f2af552add042d716f1d168": "USDG",
  // Arc: USDC is the gas token and the base asset
  "0x3600000000000000000000000000000000000000": "USDC",
  // Solana
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: "USDC", Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: "USDT",
  So11111111111111111111111111111111111111112: "SOL", // wSOL
};
const NATIVE: Partial<Record<LogoChain, Sym>> = { solana: "SOL", ethereum: "ETH", base: "ETH", arbitrum: "ETH", robinhood: "ETH", bnb: "BNB", starknet: "STRK" };
const NATIVE_ADDR = new Set(["0x0000000000000000000000000000000000000000", "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee", "11111111111111111111111111111111", "native"]);

const CHAIN_IDS: Record<number, LogoChain> = { 1: "ethereum", 8453: "base", 42161: "arbitrum", 56: "bnb", 4663: "robinhood", 5042: "arc", 5042002: "arc" };

/** A chain key in any of the app's spellings ("BASE_MAINNET", "base", "base-sepolia", "BSC", "bnb", "STARKNET",
 *  "lifi:8453") or a chain id -> the local logo family, or undefined. */
export function logoChain(key?: string | null, chainId?: number | string | null): LogoChain | undefined {
  const id = Number(chainId ?? (/^(?:lifi|relay):(\d+)$/.exec(key ?? "")?.[1] ?? NaN));
  if (Number.isFinite(id) && CHAIN_IDS[id]) return CHAIN_IDS[id];
  const k = String(key ?? "").toLowerCase().replace(/_mainnet$/, "");
  if (!k) return undefined;
  if (k.startsWith("starknet")) return "starknet";
  if (k.startsWith("solana")) return "solana";
  if (k === "ethereum" || k === "eth" || k.startsWith("ethereum-") || k.startsWith("ethereum_")) return "ethereum";
  if (k === "bsc" || k === "bnb" || k.startsWith("bsc-") || k.startsWith("bsc_") || k === "binance") return "bnb";
  if (k === "base" || k.startsWith("base-") || k.startsWith("base_")) return "base";
  if (k === "arbitrum" || k === "arb" || k.startsWith("arbitrum-") || k.startsWith("arbitrum_")) return "arbitrum";
  if (k === "robinhood" || k.startsWith("robinhood")) return "robinhood";
  if (k === "arc" || k.startsWith("arc-") || k.startsWith("arc_")) return "arc";
  return undefined;
}

export function localChainLogo(key?: string | null, chainId?: number | string | null): string | undefined {
  const c = logoChain(key, chainId);
  return c ? LOCAL_CHAIN[c] : undefined;
}

const pad64 = (a: string) => { try { return "0x" + BigInt(a).toString(16).padStart(64, "0"); } catch { return ""; } };

/** The local logo of a canonical coin by its address (and chain, for a native coin), else undefined. */
export function localTokenLogo(address?: string | null, chain?: string | null): string | undefined {
  const a = String(address ?? "").trim();
  if (!a) return undefined; // no address: never guess (an unknown coin must not borrow a native mark)
  const c = logoChain(chain);
  if (NATIVE_ADDR.has(a.toLowerCase())) { const n = c ? NATIVE[c] : undefined; return n ? LOCAL_TOKEN[n] : undefined; }
  if (/^0x[0-9a-fA-F]{40}$/.test(a)) { const s = EXT[a.toLowerCase()]; return s ? LOCAL_TOKEN[s] : undefined; }
  if (/^0x[0-9a-fA-F]{1,64}$/.test(a)) { const s = SN[pad64(a)]; return s ? LOCAL_TOKEN[s] : undefined; }
  const s = EXT[a]; // Solana base58 is case-sensitive
  return s ? LOCAL_TOKEN[s] : undefined;
}
