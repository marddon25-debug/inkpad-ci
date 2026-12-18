// Which brand mark a chain gets. Plain TS (no JSX) so the node test runner can import it.
//
// Our own keys ("base-sepolia", "sui-mainnet", "tron-nile", terminal "sonic", ...) resolve by
// prefix/substring in `familyOf`. Bridge-provider networks (Layerswap "ZKSYNCERA_MAINNET",
// LI.FI "lifi:56", Relay "relay:8453") carry their own logo URL; `providerFamily` only maps them
// to one of our marks by EXACT chainId / network name, as the fallback when that image fails.
// Substring matching provider names would hand "Arcadia" the Arc mark and "Coinbase" Base's.
export type Family =
  | "ethereum" | "base" | "robinhood" | "arc" | "optimism" | "arbitrum" | "unichain"
  | "bnb" | "avalanche" | "scroll" | "blast" | "mode" | "zora" | "linea" | "polygon"
  | "monad" | "plasma" | "stable" | "hyperliquid" | "sui" | "aptos" | "generic"
  | "starknet"
  | "near" | "stellar" | "tron" | "solana" | "zksync" | "ink" | "world" | "xlayer" | "mantle"
  | "berachain" | "flare" | "sei"
  // Terminal-indexed and bridge-only networks.
  | "sonic" | "celo" | "abstract" | "apechain" | "soneium" | "gnosis" | "ton" | "bitcoin"
  // Elysium (Kinetiq's Hyperliquid L2, 99901): its own family, not HyperEVM's (other chain, other wallet network).
  | "elysium"
  // GIWA (Upbit/Dunamu OP Stack L2; testnet 91342 since 2026-11-07).
  | "giwa"
  // LitVM (Litecoin's EVM L2; testnet 4441 since 2026-11-08).
  | "litvm"
  // NVNM Chain (Inveniam's L1; testnet 787111) and Rome Protocol (Ostia DevNet 770101, Canton zk-EVM), since 2026-11-11.
  | "nvnm" | "rome";

export function familyOf(key: string): Family {
  const k = (key || "").toLowerCase();
  if (k.startsWith("starknet")) return "starknet";
  // Prefix matches (keys are "<network>-<net>"): substrings like "near" or "ink" occur inside others.
  if (k.startsWith("near")) return "near";
  if (k.startsWith("stellar")) return "stellar";
  if (k.startsWith("tron")) return "tron";
  if (k.startsWith("solana")) return "solana";
  if (k.startsWith("zksync")) return "zksync";
  if (k.startsWith("ink-") || k === "ink") return "ink";
  if (k.startsWith("worldchain")) return "world";
  if (k.startsWith("xlayer")) return "xlayer";
  if (k.startsWith("mantle")) return "mantle";
  if (k.startsWith("bera")) return "berachain";
  if (k.startsWith("flare")) return "flare";
  if (k.startsWith("sei-") || k === "sei") return "sei";
  if (k.startsWith("ton-") || k === "ton") return "ton";
  if (k.startsWith("sonic")) return "sonic";
  if (k.startsWith("celo")) return "celo";
  if (k.startsWith("abstract")) return "abstract";
  if (k.startsWith("apechain")) return "apechain";
  if (k.startsWith("soneium")) return "soneium";
  if (k.startsWith("gnosis") || k === "xdai") return "gnosis";
  if (k.startsWith("bitcoin") || k === "btc") return "bitcoin";
  if (k.startsWith("elysium")) return "elysium";
  if (k.startsWith("giwa")) return "giwa";
  if (k.startsWith("litvm")) return "litvm";
  if (k.startsWith("nvnm")) return "nvnm";
  if (k.startsWith("ostia") || k.startsWith("rome-")) return "rome";
  // Specific L2s FIRST - many are "*-sepolia", so match them before the eth/sepolia fallback.
  if (k.includes("monad")) return "monad";
  if (k.includes("plasma")) return "plasma";
  if (k.includes("hyper")) return "hyperliquid";
  if (k.includes("stable")) return "stable";
  if (k.includes("base")) return "base";
  if (k.includes("unichain")) return "unichain";
  if (k.includes("arbitrum")) return "arbitrum";
  if (k.includes("optimism") || k.startsWith("op-") || k.includes("op-sepolia")) return "optimism";
  if (k.includes("robinhood")) return "robinhood";
  // "bsc" is the key we actually ship (bsc-mainnet); without it BNB Chain fell through every
  // branch to the generic mark while carrying a correct BNB mark it could never reach.
  if (k.includes("bnb") || k.includes("binance") || k.includes("bsc")) return "bnb";
  if (k.includes("avalanche") || k.includes("fuji")) return "avalanche";
  if (k.includes("scroll")) return "scroll";
  if (k.includes("blast")) return "blast";
  if (k.includes("mode")) return "mode";
  if (k.includes("zora")) return "zora";
  if (k.includes("linea")) return "linea";
  if (k.includes("polygon") || k.includes("matic")) return "polygon";
  if (k.includes("arc")) return "arc";
  // Move-VM chains (Sui, Aptos) - match before the eth/sepolia fallback.
  if (k.includes("sui")) return "sui";
  if (k.includes("aptos")) return "aptos";
  if (k.includes("eth") || k.includes("sepolia")) return "ethereum";
  return "generic";
}

/** EVM chainId -> family, exact. Used for provider networks (LI.FI / Relay / Layerswap). */
const BY_CHAIN_ID: Record<number, Family> = {
  1: "ethereum", 10: "optimism", 14: "flare", 56: "bnb", 100: "gnosis", 130: "unichain", 137: "polygon",
  143: "monad", 146: "sonic", 196: "xlayer", 324: "zksync", 480: "world", 988: "stable", 999: "hyperliquid",
  1329: "sei", 1868: "soneium", 2741: "abstract", 5000: "mantle", 5042: "arc", 8453: "base", 9745: "plasma",
  33139: "apechain", 34443: "mode", 42161: "arbitrum", 42220: "celo", 43114: "avalanche", 57073: "ink",
  59144: "linea", 80094: "berachain", 81457: "blast", 534352: "scroll", 7777777: "zora", 99901: "elysium", 91342: "giwa", 4441: "litvm", 1105: "bnb", 787111: "nvnm", 770101: "rome",
  // LI.FI's ids for its non-EVM chains.
  1151111081099710: "solana", 9270000000000000: "sui", 20000000000001: "bitcoin",
};

/** Layerswap network names that are not "<FAMILY>_MAINNET" for one of our keys. */
const LAYERSWAP_NAMES: Record<string, Family> = {
  ETHEREUM_MAINNET: "ethereum", ARBITRUM_MAINNET: "arbitrum", OPTIMISM_MAINNET: "optimism", BASE_MAINNET: "base",
  BSC_MAINNET: "bnb", POLYGON_MAINNET: "polygon", AVAX_MAINNET: "avalanche", ZKSYNCERA_MAINNET: "zksync",
  LINEA_MAINNET: "linea", SCROLL_MAINNET: "scroll", BLAST_MAINNET: "blast", MODE_MAINNET: "mode", ZORA_MAINNET: "zora",
  SOLANA_MAINNET: "solana", TRON_MAINNET: "tron", TON_MAINNET: "ton", BITCOIN_MAINNET: "bitcoin", STARKNET_MAINNET: "starknet",
  UNICHAIN_MAINNET: "unichain", INK_MAINNET: "ink", WORLDCHAIN_MAINNET: "world", MANTLE_MAINNET: "mantle",
  BERACHAIN_MAINNET: "berachain", SEI_MAINNET: "sei", SONIC_MAINNET: "sonic", CELO_MAINNET: "celo",
  ABSTRACT_MAINNET: "abstract", APECHAIN_MAINNET: "apechain", SONEIUM_MAINNET: "soneium", GNOSIS_MAINNET: "gnosis",
  HYPEREVM_MAINNET: "hyperliquid", PLASMA_MAINNET: "plasma", MONAD_MAINNET: "monad", SUI_MAINNET: "sui", APTOS_MAINNET: "aptos",
  STELLAR_MAINNET: "stellar", NEAR_MAINNET: "near", STARKNET: "starknet",
};

/** A provider network (Layerswap name, "lifi:<id>", "relay:<id>", or a bare chainId) -> one of
 *  our marks, or "generic" when we hold no mark for it. Exact matches only. */
export function providerFamily(key: string, chainId?: number | string | null): Family {
  const id = Number(chainId ?? (/^(?:lifi|relay):(\d+)$/.exec(key || "")?.[1] ?? NaN));
  if (Number.isFinite(id) && BY_CHAIN_ID[id]) return BY_CHAIN_ID[id];
  return LAYERSWAP_NAMES[(key || "").toUpperCase()] ?? "generic";
}

/** Brand color per family, for callers that do not carry one (chip tint). */
export const FAMILY_COLOR: Record<Family, string> = {
  ethereum: "#627EEA", base: "#0052FF", robinhood: "#CCFF00", arc: "#9F8CFF", optimism: "#FF0420", arbitrum: "#28A0F0",
  unichain: "#F50DB4", bnb: "#F0B90B", avalanche: "#E84142", scroll: "#EBC28E", blast: "#FCFC03", mode: "#DFFE00",
  zora: "#4281D3", linea: "#E9ECF3", polygon: "#8247E5", monad: "#836EF9", plasma: "#00E58A", stable: "#26A17B",
  hyperliquid: "#97FCE4", sui: "#4DA2FF", aptos: "#06B6A4", generic: "#8B90A0", starknet: "#EC796B", near: "#00EC97",
  stellar: "#E9ECF3", tron: "#FF060A", solana: "#9945FF", zksync: "#E9ECF3", ink: "#7757E2", world: "#E9ECF3",
  xlayer: "#E9ECF3", mantle: "#E9ECF3", berachain: "#FB9942", flare: "#E62058", sei: "#DF3C41", sonic: "#FE9A4C",
  celo: "#FCFF52", abstract: "#00DE73", apechain: "#0054FA", soneium: "#E9ECF3", gnosis: "#04795B", ton: "#0098EA",
  bitcoin: "#F7931A", elysium: "#34B7DD", giwa: "#0A3CFF", litvm: "#345D9D", nvnm: "#7C5CFF", rome: "#E0533D",
};

/** Families whose official mark is black/white: drawn as a light glyph on a dark disc so they
 *  read on light AND dark surfaces (a bare light glyph vanished on a light card). */
export const MONO_FAMILIES: ReadonlySet<Family> = new Set<Family>(["stellar", "zksync", "world", "xlayer", "mantle", "linea", "soneium"]);

/** A readable name for a key, when the caller passes no label (alt text, monogram letter). */
export function chainDisplayName(key: string): string {
  const k = (key || "").replace(/^(lifi|relay):/, "");
  const first = k.split(/[-_:]/)[0] || k;
  return first ? first.charAt(0).toUpperCase() + first.slice(1).toLowerCase() : "Chain";
}
