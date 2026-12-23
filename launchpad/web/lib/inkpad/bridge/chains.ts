// The chains and coins INK's bridge offers, and the only contracts money may be sent to on each of them.
//
// Every address here was read on its own chain on 2026-12-22 (code there, the coin's own symbol and decimals) and compared
// with the provider's published list: Across (github.com/across-protocol/contracts, broadcast/deployed-addresses.json),
// LI.FI (li.quest/v1/chains, github.com/lifinance/contracts, deployments/ink.json), Relay (api.relay.link/chains), Ink's own
// bridge (the superchain registry). An answer that names any other contract is refused, whoever sent it.
// Coins are told apart by address, never by symbol. No imports beyond types: the tests and the proof read this same file.
export type Addr = `0x${string}`;

/** The chain's own coin. */
export const NATIVE: Addr = "0x0000000000000000000000000000000000000000";
export const INK_ID = 57073;
/** Nobody connected: the bridges are asked for an address that belongs to nobody, only to show the figures. */
export const NOBODY: Addr = "0x000000000000000000000000000000000000dEaD";

export interface Coin {
  symbol: string;
  address: Addr;
  decimals: number;
  /** its logo, from this site's own files or through its logo proxy */
  logo: string;
  /** 1 = a dollar coin; "ETH" / "BTC" = follows that price; null = only the provider's own price is used */
  usd: 1 | "ETH" | "BTC" | null;
}

export interface Chain {
  id: number;
  name: string;
  /** its logo, where the site has no mark of its own for it */
  logo?: string;
  /** the coin its fee is paid in */
  gas: string;
  explorer: string;
  /** the wrapped form of its own coin, as the bridges carry it */
  wrapped: Addr;
  coins: readonly Coin[];
  /** Across: where a deposit goes, and the contract that hands coins on when they arrive here */
  across?: { pool: Addr; handler?: Addr };
  /** LI.FI's contract on this chain */
  lifi?: Addr;
  /** Relay's deposit box on this chain */
  relay?: Addr;
  /** what one transfer costs in gas, for "Max" and for the dollar figure until the node has said */
  gasUnits: bigint;
}

const T = "/logos/tokens", CG = "https://assets.coingecko.com/coins/images", DB = "https://static.debank.com/image";
const eth = (address: Addr = NATIVE, symbol = "ETH"): Coin => ({ symbol, address, decimals: 18, logo: `${T}/eth.svg`, usd: "ETH" });
const usdc = (address: Addr, decimals = 6, symbol = "USDC"): Coin => ({ symbol, address, decimals, logo: `${T}/usdc.svg`, usd: 1 });
const usdt = (address: Addr, symbol = "USDT", decimals = 6): Coin => ({ symbol, address, decimals, logo: `${T}/usdt.svg`, usd: 1 });
const own = (symbol: string, logo: string): Coin => ({ symbol, address: NATIVE, decimals: 18, logo, usd: null });

const DIAMOND: Addr = "0x1231DEB6f5749EF6cE6943a275A1D3E7486F4EaE", DIAMOND_2: Addr = "0x864b314D4C5a0399368609581d3E8933a63b9232", DIAMOND_3: Addr = "0x026F252016A7C47CDEf1F05a3Fc9E20C92a49C37";
const BOX: Addr = "0x4cD00E387622C35bDDB9b4c962C136462338BC31";
const HANDLER: Addr = "0x0F7Ae28dE1C8532170AD4ee566B5801485c13a0E";
const OP_WETH: Addr = "0x4200000000000000000000000000000000000006";
const L1_GAS = 500_000n, L2_GAS = 320_000n;

/** Across's own front contract, the one it answers with today and the newer one of its published list. Same on every chain below, zkSync apart. */
export const ACROSS_FRONT: readonly Addr[] = ["0x97CCDBea4632140639aD5eA9b944aa034eb15fD4", "0x4E9eF0a5fe749079Dd11e68AAd5d75FCcfaAf9Af"];
/** On zkSync contracts have other addresses. */
export const ACROSS_FRONT_ZK: readonly Addr[] = ["0x7C99cED6d8011AF8A52488884F7BA2c61b0FA57D", "0x8272d7493232835c920fD3a5c1E12a1BAef7D378"];

export const INK: Chain = {
  id: INK_ID, name: "Ink", gas: "ETH", explorer: "https://explorer.inkonchain.com", wrapped: OP_WETH, gasUnits: L2_GAS,
  coins: [
    eth(), usdc("0x2D270e6886d130D724215A266106e6832161EAEd"), usdt("0x0200C29006150606B650577BBE7B6248F58470c1", "USDT0"),
    { symbol: "kBTC", address: "0x73E0C0d45E048D25Fc26Fa3159b0aA04BfA4Db98", decimals: 8, logo: `${CG}/50879/small/kBTC.png`, usd: "BTC" },
    eth(OP_WETH, "WETH"),
  ],
  across: { pool: "0xeF684C38F94F48775959ECf2012D7E864ffb9dd4", handler: HANDLER }, lifi: DIAMOND_2, relay: BOX,
};

/** Every other chain, the most used first. */
export const OTHERS: readonly Chain[] = [
  { id: 8453, name: "Base", gas: "ETH", explorer: "https://basescan.org", wrapped: OP_WETH, gasUnits: L2_GAS,
    coins: [eth(), usdc("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"), usdt("0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2"), eth(OP_WETH, "WETH")],
    across: { pool: "0x09aea4b2242abC8bb4BB78D537A67a245A7bEC64", handler: HANDLER }, lifi: DIAMOND, relay: BOX },
  { id: 1, name: "Ethereum", gas: "ETH", explorer: "https://etherscan.io", wrapped: "0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", gasUnits: L1_GAS,
    coins: [eth(), usdc("0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48"), usdt("0xdAC17F958D2ee523a2206206994597C13D831ec7"),
      { symbol: "kBTC", address: "0x73E0C0d45E048D25Fc26Fa3159b0aA04BfA4Db98", decimals: 8, logo: `${CG}/50879/small/kBTC.png`, usd: "BTC" }, eth("0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2", "WETH")],
    across: { pool: "0x5c7BCd6E7De5423a257D81B442095A1a6ced35C5", handler: HANDLER }, lifi: DIAMOND, relay: BOX },
  { id: 42161, name: "Arbitrum", gas: "ETH", explorer: "https://arbiscan.io", wrapped: "0x82aF49447D8a07e3bd95BD0d56f35241523fBab1", gasUnits: L2_GAS,
    coins: [eth(), usdc("0xaf88d065e77c8cC2239327C5EDb3A432268e5831"), usdt("0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9", "USDT0"), eth("0x82aF49447D8a07e3bd95BD0d56f35241523fBab1", "WETH")],
    across: { pool: "0xe35e9842fceaCA96570B734083f4a58e8F7C5f2A", handler: HANDLER }, lifi: DIAMOND, relay: BOX },
  { id: 10, name: "OP Mainnet", gas: "ETH", explorer: "https://optimistic.etherscan.io", wrapped: OP_WETH, gasUnits: L2_GAS,
    coins: [eth(), usdc("0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85"), usdt("0x94b008aA00579c1307B0EF2c499aD98a8ce58e58"), eth(OP_WETH, "WETH")],
    across: { pool: "0x6f26Bf09B1C792e3228e5467807a900A503c0281", handler: HANDLER }, lifi: DIAMOND, relay: BOX },
  { id: 130, name: "Unichain", gas: "ETH", explorer: "https://unichain.blockscout.com", wrapped: OP_WETH, gasUnits: L2_GAS,
    coins: [eth(), usdc("0x078D782b760474a361dDA0AF3839290b0EF57AD6"), usdt("0x9151434b16b9763660705744891fA906F660EcC5", "USDT0"), eth(OP_WETH, "WETH")],
    across: { pool: "0x09aea4b2242abC8bb4BB78D537A67a245A7bEC64", handler: HANDLER }, lifi: DIAMOND_2, relay: BOX },
  { id: 137, name: "Polygon", gas: "POL", explorer: "https://polygonscan.com", wrapped: "0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270", gasUnits: L2_GAS,
    coins: [eth("0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619"), usdc("0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359"), usdt("0xc2132D05D31c914a87C6611C10748AEb04B58e8F", "USDT0"), own("POL", `${DB}/matic_token/logo_url/matic/6f5a6b6f0732a7a235131bd7804d357c.png`)],
    across: { pool: "0x9295ee1d8C5b022Be115A2AD3c30C72E34e7F096", handler: HANDLER }, lifi: DIAMOND, relay: BOX },
  { id: 56, name: "BNB Chain", gas: "BNB", explorer: "https://bscscan.com", wrapped: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", gasUnits: L2_GAS,
    coins: [own("BNB", `${CG}/825/small/binance-coin-logo.png`), usdt("0x55d398326f99059fF775485246999027B3197955", "USDT", 18), usdc("0x8AC76a51cc950d9822D68b83fE1Ad97B32Cd580d", 18), eth("0x2170Ed0880ac9A755fd29B2688956BD959F933F8")],
    across: { pool: "0x4e8E101924eDE233C13e2D8622DC8aED2872d505", handler: HANDLER }, lifi: DIAMOND, relay: BOX },
  { id: 4663, name: "Robinhood Chain", logo: "/logos/chains/robinhood.svg", gas: "ETH", explorer: "https://robinhoodchain.blockscout.com", wrapped: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73", gasUnits: L2_GAS,
    coins: [eth(), { symbol: "USDG", address: "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", decimals: 6, logo: `${T}/usdg.svg`, usd: 1 }, eth("0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73", "WETH")],
    across: { pool: "0xD29C85F15DF544bA632C9E25829fd29d767d7978" }, lifi: "0xB477751B76CF82d00a686A1232f5fCD772414Af3", relay: BOX },
  { id: 43114, name: "Avalanche", gas: "AVAX", explorer: "https://snowtrace.io", wrapped: "0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7", gasUnits: L2_GAS,
    coins: [usdc("0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E"), usdt("0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7"), own("AVAX", `${DB}/avax_token/logo_url/avax/0b9c84359c84d6bdd5bfda9c2d4c4a82.png`)],
    across: { pool: "0xFE9D541c92E4e90437C7152A00244886dE37a658", handler: "0x9610954AcDCA5FF7905f051A040ce33fe613c60e" }, lifi: DIAMOND, relay: BOX },
  { id: 480, name: "World Chain", gas: "ETH", explorer: "https://worldscan.org", wrapped: OP_WETH, gasUnits: L2_GAS,
    coins: [eth(), usdc("0x79A02482A880bCE3F13e09Da970dC34db4CD24d1"), eth(OP_WETH, "WETH")],
    across: { pool: "0x09aea4b2242abC8bb4BB78D537A67a245A7bEC64", handler: HANDLER }, lifi: DIAMOND, relay: BOX },
  { id: 59144, name: "Linea", gas: "ETH", explorer: "https://lineascan.build", wrapped: "0xe5D7C2a44FfDDf6b295A15c148167daaAf5Cf34f", gasUnits: L2_GAS,
    coins: [eth(), usdc("0x176211869cA2b568f2A7D4EE941E073a821EE1ff"), usdt("0xA219439258ca9da29E9Cc4cE5596924745e12B93"), eth("0xe5D7C2a44FfDDf6b295A15c148167daaAf5Cf34f", "WETH")],
    across: { pool: "0x7E63A5f1a8F0B4d0934B2f2327DAED3F6bb2ee75", handler: "0xdF1C940487574EEfa79989a79a4936A0F979cDa2" }, lifi: "0xDE1E598b81620773454588B85D6b5D4eEC32573e", relay: "0x59916DA825D2D2eC1BF878D71c88826F6633ecca" },
  { id: 324, name: "zkSync Era", gas: "ETH", explorer: "https://explorer.zksync.io", wrapped: "0x5AEa5775959fBC2557Cc8789bC1bf90A239D9a91", gasUnits: 1_500_000n,
    coins: [eth(), usdt("0x493257fD37EDB34451f62EDf8D2a0C418852bA4C"), eth("0x5AEa5775959fBC2557Cc8789bC1bf90A239D9a91", "WETH")],
    across: { pool: "0xE0B015E54d54fc84a6cB9B666099c46adE9335FF", handler: "0x68d3806E57148D6c6793C78EbDDbc272fE605dbf" }, lifi: "0x341e94069f53234fE6DabeF707aD424830525715", relay: BOX },
  { id: 4326, name: "MegaETH", logo: "https://raw.githubusercontent.com/lifinance/types/main/src/assets/icons/chains/megaeth.svg", gas: "ETH", explorer: "https://megaeth.blockscout.com", wrapped: OP_WETH, gasUnits: L2_GAS,
    coins: [eth(), usdt("0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb", "USDT0"), eth(OP_WETH, "WETH")],
    across: { pool: "0x3Db06DA8F0a24A525f314eeC954fC5c6a973d40E", handler: "0xFfc1285082deAB9bf0ECA5699e4930bb310aFbE4" }, lifi: DIAMOND_3, relay: BOX },
  { id: 143, name: "Monad", gas: "MON", explorer: "https://monadscan.com", wrapped: "0x3bd359C1119dA7Da1D913D1C4D2B7c461115433A", gasUnits: L2_GAS,
    coins: [usdc("0x754704Bc059F8C67012fEd69BC8A327a5aafb603"), usdt("0xe7cd86e13AC4309349F30B3435a9d337750fC82D", "USDT0"), own("MON", `${DB}/monad_token/logo_url/monad/9df1611d238781f78045fba9101359a3.png`)],
    across: { pool: "0xd2ecb3afe598b746F8123CaE365a598DA831A449", handler: "0xeC41F75c686e376Ab2a4F18bde263ab5822c4511" }, lifi: DIAMOND_3, relay: BOX },
  { id: 999, name: "HyperEVM", gas: "HYPE", explorer: "https://hyperevmscan.io", wrapped: "0x5555555555555555555555555555555555555555", gasUnits: L2_GAS,
    coins: [usdc("0xb88339CB7199b77E23DB6E890353E22632Ba630f"), usdt("0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb", "USDT0"), own("HYPE", `${DB}/hyper_token/logo_url/hyper/0b3e288cfe418e9ce69eef4c96374583.png`)],
    across: { pool: "0x35E63eA3eb0fb7A3bc543C71FB66412e1F6B0E04", handler: "0x5E7840E06fAcCb6d1c3b5F5E0d1d3d07F2829bba" }, lifi: "0x0a0758d937d1059c356D4714e57F5df0239bce1A", relay: BOX },
  { id: 9745, name: "Plasma", gas: "XPL", explorer: "https://plasmascan.to", wrapped: "0x6100E367285b01F48D07953803A2d8dCA5D19873", gasUnits: L2_GAS,
    coins: [usdt("0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb", "USDT0")],
    across: { pool: "0x50039fAEfebef707cFD94D6d462fE6D10B39207a", handler: "0x5E7840E06fAcCb6d1c3b5F5E0d1d3d07F2829bba" }, lifi: DIAMOND_3, relay: BOX },
];
export const CHAINS: readonly Chain[] = [INK, ...OTHERS];

const BY_ID = new Map(CHAINS.map((c) => [c.id, c]));
export const chainOf = (id: number | undefined): Chain | undefined => (id === undefined ? undefined : BY_ID.get(id));
export const sameAddr = (a: string | null | undefined, b: string | null | undefined): boolean => !!a && !!b && a.toLowerCase() === b.toLowerCase();
export const isNative = (address: string): boolean => sameAddr(address, NATIVE);
export const coinOf = (chainId: number, address: string): Coin | undefined => chainOf(chainId)?.coins.find((c) => sameAddr(c.address, address));
/** Not offered, but a bridge takes it and a change in front may end in it: zkSync's older USDC. (The only one: Across's list of
 *  2026-12-23, both ways.) */
const BETWEEN: Readonly<Record<string, Pick<Coin, "decimals" | "usd">>> = { "324:0x3355df6d4c9c3035724fd0e3914de96a5a83aaf4": { decimals: 6, usd: 1 } };
const kindOf = (id: number, coin: string | null): Pick<Coin, "decimals" | "usd"> | undefined => (coin ? coinOf(id, coin) ?? BETWEEN[`${id}:${coin.toLowerCase()}`] : undefined);
/** What goes in and what comes out in one measure, where both are the same kind of coin (ETH, dollars, BTC). */
function alike(from: number, coin: string | null, paid: bigint, to: number, get: string | null, out: bigint): { paid: bigint; out: bigint } | null {
  const x = kindOf(from, coin), y = kindOf(to, get);
  return x && y && x.usd !== null && x.usd === y.usd ? { paid: paid * 10n ** BigInt(y.decimals), out: out * 10n ** BigInt(x.decimals) } : null;
}
/** Whether so much of one coin is worth so much of another of the same kind on another chain; one percent is left for a dollar
 *  coin that stands a little under or over the others. */
export function covers(from: number, coin: string | null, paid: bigint, to: number, get: string | null, out: bigint): boolean {
  const m = alike(from, coin, paid, to, get, out);
  return !!m && m.paid * 100n >= m.out * 99n;
}
/** A tenth more comes out than goes in, of the same kind of coin: nobody pays that. Somebody on the way has a wrong price (LI.FI
 *  on 2026-12-23: 1,400 USDC for 100 USDT). */
export function tooGood(from: number, coin: string, paid: bigint, to: number, get: string, out: bigint): boolean {
  const m = alike(from, coin, paid, to, get, out);
  return !!m && m.out * 10n > m.paid * 11n;
}
/** The coin a chain opens with: the first of its list above. */
export const firstCoin = (c: Chain): Coin => c.coins[0];

/** Pairs for which no bridge had a transfer that passes the checks when all of them were asked on 2026-12-22 (the other 507 had
 *  one, and it ran on a node of its chain). They are not offered: links.ts puts the nearest pair in their place. */
export const NOT_CARRIED: ReadonlySet<string> = new Set([
  ...["43114:AVAX", "43114:USDT"].map((c) => `${c}>${INK_ID}:ETH`), // (only an order nobody can read)
  ...["1:WETH", "10:USDT", "10:WETH", "56:ETH", "130:USDT0", "130:WETH", "137:ETH", "137:POL", "324:USDT", "324:WETH", "480:WETH", "4326:WETH", "4663:WETH", "8453:WETH", "42161:WETH", "43114:AVAX", "43114:USDT", "59144:USDT", "59144:WETH"].map((c) => `${c}>${INK_ID}:kBTC`),
  ...["43114:AVAX", "43114:USDT", "324:USDT"].map((c) => `${c}>${INK_ID}:WETH`),
  ...["324:WETH", "480:WETH", "4663:WETH"].map((c) => `${c}>${INK_ID}:USDT0`),
  ...["324:WETH", "4326:WETH"].map((c) => `${c}>${INK_ID}:USDC`),
  ...["1:kBTC", "137:POL", "56:BNB", "143:MON", "999:HYPE", "43114:AVAX", "43114:USDT", "324:ETH", "324:WETH", "324:USDT", "4326:WETH", "4326:USDT0", "4663:WETH", "4663:USDG"].map((c) => `${INK_ID}:WETH>${c}`),
]);
export const carried = (from: number, coin: Addr, to: number, get: Addr): boolean => !NOT_CARRIED.has(`${from}:${coinOf(from, coin)?.symbol}>${to}:${coinOf(to, get)?.symbol}`);
export const acrossFront = (chainId: number): readonly Addr[] => (chainId === 324 ? ACROSS_FRONT_ZK : ACROSS_FRONT);

/** Ink's own bridge on Ethereum, and its other half on Ink. */
export const OWN_BRIDGE: { door: Addr; portal: Addr; inkSide: Addr } = {
  door: "0x88FF1e5b602916615391F55854588EFcBB7663f0", portal: "0x5d66C1782664115999C47c9fA5cd031f495D3e4F", inkSide: "0x4200000000000000000000000000000000000010",
};
