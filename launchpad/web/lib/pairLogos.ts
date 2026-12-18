// The logo of a launch's LP pair asset (what the pool trades the token against).
//
// Two sources, in order:
//  1. BY ADDRESS, per chain (lib/generated/pairLogos.json, written by scripts/pair-logos.mjs from
//     CoinGecko's per-chain token lists). This is the one the pairing picker uses: it covers every
//     listed quote, the tokenized stocks included, and an address cannot be borrowed by a lookalike.
//  2. BY SYMBOL, for callers that only hold a symbol. Safe here, unlike a launch logo: the quote
//     symbol comes from each chain's pad configuration (lib/chains.ts quotes, Starknet
//     LAUNCH_QUOTES, the Move/NEAR/Stellar native coin), never from a creator. A launch NAMED
//     "USDC" is the token, not its pair.
//
// Arc's equity-named tokens get NO brand mark (the avatar draws its generated one): nothing on
// chain ties them to the company (lib/chains.ts says what is and is not known), so a company logo
// beside them would claim what the create page is careful not to.
//
// All URLs are on the /api/logo proxy allowlist (lib/logoSrc.ts); every one answered 200 on
// 2026-10-16.
import generated from "./generated/pairLogos.json";
import STARKPAD_PAIR_CFG from "./starknet/starkpadPair.json";
import { mirrorByAddress } from "./mirrors";

const CG = "https://coin-images.coingecko.com/coins/images";
const BY_SYMBOL: Record<string, string> = {
  ETH: `${CG}/279/large/ethereum.png`,
  WETH: `${CG}/279/large/ethereum.png`,
  USDC: `${CG}/6319/large/usdc.png`,
  "USDC.E": `${CG}/6319/large/usdc.png`,
  USDT: `${CG}/325/large/Tether.png`,
  USDT0: `${CG}/53705/large/usdt0.jpg`,
  BNB: `${CG}/825/large/bnb-icon2_2x.png`,
  WBNB: `${CG}/825/large/bnb-icon2_2x.png`,
  TBNB: `${CG}/825/large/bnb-icon2_2x.png`,
  STRK: `${CG}/26433/large/starknet.png`,
  SUI: `${CG}/26375/large/sui-ocean-square.png`,
  APT: `${CG}/26455/large/Aptos-Network-Profile-Picture_%281%29.png`,
  NEAR: `${CG}/10365/large/near.jpg`,
  XLM: `${CG}/100/large/fmpFRHHQ_400x400.jpg`,
  MON: `${CG}/38927/large/mon.png`,
  WMON: `${CG}/38927/large/mon.png`,
  XPL: `${CG}/66489/large/Plasma-symbol-green-1.png`,
  WXPL: `${CG}/66489/large/Plasma-symbol-green-1.png`,
  // Bitcoin wrappers and staked ETH
  WBTC: `${CG}/7598/large/WBTCLOGO.png`,
  BTCB: `${CG}/1/large/bitcoin.png`,
  CBBTC: `${CG}/40143/large/cbbtc.webp`,
  LBTC: `${CG}/39969/large/lbtc-token-circle-200.png`,
  TBTC: `${CG}/11224/large/0x18084fba666a33d37592fa2633fd49a74dd93a88.png`,
  SOLVBTC: `${CG}/36800/large/solvBTC.png`,
  CIRBTC: `${CG}/102172745/large/cirbtc.jpg`,
  WSTETH: `${CG}/18834/large/wstETH.png`,
  WEETH: `${CG}/33033/large/weETH.png`,
  CBETH: `${CG}/27008/large/cbeth.png`,
  RETH: `${CG}/20764/large/reth.png`,
  // Stables
  EURC: `${CG}/26045/large/EURC.png`,
  DAI: `${CG}/9956/large/Badge_Dai.png`,
  USDE: `${CG}/33613/large/usde.png`,
  USD1: `${CG}/54977/large/USD1_1000x1000_transparent.png`,
  USDG: `${CG}/51281/large/GDN_USDG_Token_200x200.png`,
  AUSD: `${CG}/39284/large/AUSD_1024px.png`,
  BUSD: `${CG}/9576/large/busd.png`,
  // Chain and DeFi tokens
  // Hyperliquid's HYPE (Elysium's gas and launch quote; its wrapper reads as HYPE on the launch page)
  HYPE: `${CG}/50882/large/hyperliquid.jpg`,
  WHYPE: `${CG}/50882/large/hyperliquid.jpg`,
  AERO: `${CG}/31745/large/token.png`,
  CAKE: `${CG}/12632/large/pancakeswap-cake-logo_%281%29.png`,
  XVS: `${CG}/12677/large/XVS_Token.jpg`,
  ZK: `${CG}/38043/large/ZKTokenBlack.png`,
  APR: `${CG}/70220/large/capricorn.jpg`,
  VIRTUAL: `${CG}/34057/large/LOGOMARK.png`,
  EKUBO: `${CG}/37715/large/135474885.png`,
  XSTRK: `${CG}/54172/large/logo200x200.png`,
  UNI: `${CG}/12504/large/uniswap-logo.png`,
  MORPHO: `${CG}/29837/large/Morpho-token-icon.png`,
  ASTER: `${CG}/69040/large/_ASTER.png`,
  WLFI: `${CG}/50767/large/wlfi.png`,
  TWT: `${CG}/11085/large/Trust.png`,
  // Majors bridged in
  XRP: `${CG}/44/large/xrp-symbol-white-128.png`,
  CBXRP: `${CG}/66267/large/Coinbase_Wrapped_XPR_%28cbXRP%29.png`,
  LINK: `${CG}/877/large/Chainlink_Logo_500.png`,
  ADA: `${CG}/975/large/cardano.png`,
  DOT: `${CG}/12171/large/polkadot.jpg`,
  LTC: `${CG}/2/large/litecoin.png`,
  MATIC: `${CG}/4713/large/polygon.png`,
  SOL: `${CG}/4128/large/solana.png`,
  DOGE: `${CG}/5/large/dogecoin.png`,
  TRX: `${CG}/1094/large/photo_2026-04-13_09-59-16.png`,
  ZEC: `${CG}/486/large/Brandmark-Yellow_%281%29.png`,
  SKI: `${CG}/37195/large/32992128-F52F-4346-84CA-8E0C48F43606.jpeg`,
};

/** Quotes that deliberately carry no brand mark, by chain: Arc's equity-named tokens. */
export const NO_BRAND_MARK: Readonly<Record<string, ReadonlySet<string>>> = {
  "arc-mainnet": new Set(["NVDA", "AAPL", "TSLA", "GME", "AMC", "SPY", "CRCL", "SPCX", "OPENAI", "ANTHROPIC"]),
};

type Row = { symbol: string; logo: string };
const BY_ADDRESS = (generated as { chains: Record<string, Record<string, Row>> }).chains;

/** Starknet felts compare by value: "0x4718..." and "0x04718..." are one address. */
function addrKey(chain: string, address: string): string {
  const a = String(address ?? "").trim();
  if (chain === "starknet") {
    try {
      return "0x" + BigInt(a).toString(16).padStart(64, "0");
    } catch {
      return a.toLowerCase();
    }
  }
  return a.toLowerCase();
}

/** A logo URL for a pair asset, or "" (the avatar then draws its generated mark). Pass the chain
 *  and address when known: the address map is exact, the symbol map is the fallback. */
export function pairLogo(symbol: string | null | undefined, at?: { chain: string; address: string }): string {
  const sym = String(symbol ?? "").trim();
  if (at?.chain) {
    if (NO_BRAND_MARK[at.chain]?.has(sym)) return "";
    const hit = BY_ADDRESS[at.chain]?.[addrKey(at.chain, at.address)];
    if (hit?.logo) return hit.logo;
    // $STARKPAD, the launch pair (lib/starknet/starkpadPair.json `token`, open since 2026-12-14): STARKPad's own mark.
    if (at.chain === "starknet" && STARKPAD_PAIR_CFG.token && addrKey("starknet", STARKPAD_PAIR_CFG.token) === addrKey("starknet", at.address)) return "/starkpad-512.png";
    // A Uni mirror wears the real asset's mark (its catalog icon): it IS that asset, 1:1.
    const m = /^0x[0-9a-fA-F]{40}$/.test(at.address) ? mirrorByAddress(at.address) : null;
    if (m?.icon) return m.icon;
  }
  return BY_SYMBOL[sym.toUpperCase()] ?? "";
}
