// The UniPad Tron (TVM) pad: per-network venue addresses and our deployment, plus the env
// overrides that let a deploy switch a network on without a code change.
//
// Deliberately NOT part of lib/chains.ts's CHAINS: every consumer of CHAINS treats a non-Move
// chain as EVM (viem/wagmi transports, server log scans), and Tron has its own address format,
// its own reads (lib/tron/grid.ts over TronGrid's HTTP API) and its own wallet (TronLink). The
// Tron surfaces (the /dev Tron tab and /token/<T-address>?chain=<key>) show a network only when
// `tronLive` holds: deployed AND a well-formed pad address. chains.ts re-exports this module.
//
// HOW A DEPLOY FLIPS A NETWORK ON
//   NEXT_PUBLIC_TRON_NILE_PAD=T…          (required; a valid T-address, else ignored)
//   NEXT_PUBLIC_TRON_NILE_GRADUATOR=T…    (optional, informational: the pad pins its own)
//   NEXT_PUBLIC_TRON_NILE_ROUTER=T…       (optional: LaunchRouter)
//   NEXT_PUBLIC_TRON_NILE_BUNDLER=T…      (optional: LaunchBundler)
//   NEXT_PUBLIC_TRON_NILE_FEE_ROUTER=T…   (optional: TronFeeRouter - the ATOMIC app fee; without it
//                                          trades keep the post-trade fee transfer)
//   NEXT_PUBLIC_TRON_NILE_FROM_BLOCK=123  (optional: the pad's deploy block, bounds event scans)
// and the same with NEXT_PUBLIC_TRON_MAINNET_*. Or write the addresses into STATIC below and set
// `deployed: true`. NEXT_PUBLIC_* values are inlined at build time, so a redeploy is needed.
import { isTronAddress } from "./address";

export type TronNetwork = "nile" | "mainnet";

export interface TronConfig {
  key: "tron-nile" | "tron-mainnet";
  label: string;
  network: TronNetwork;
  /** TronGrid full node (HTTP API: /wallet/*, /v1/*), CORS-enabled, keyless = 3 req/s. */
  fullHost: string;
  /** What TVM's CHAINID opcode returns (measured): the last 4 bytes of the genesis block id. */
  chainId: number;
  /** The same as TronLink reports it ("0xcd8690dc"). */
  chainIdHex: string;
  /** Tronscan base, e.g. "https://nile.tronscan.org/#" (no trailing slash). */
  explorer: string;
  nativeSymbol: "TRX";
  /** TRX: 6 (1 TRX = 1e6 sun). */
  nativeDecimals: 6;
  /** Launched tokens: 18. */
  tokenDecimals: 18;
  wtrx: string;
  sunswapV2Factory: string;
  sunswapV2Router: string;
  sunswapV3Factory: string;
  /** SunSwap v2 pair init code hash: it DIFFERS between networks (measured 2026-10-12). Prefer
   *  the pad's poolOf(token) / getLaunch(token).pool over recomputing a pair address. */
  sunswapV2InitCodeHash: `0x${string}`;
  /** Our TronLaunchpad ("" = not deployed). */
  pad: string;
  graduator: string;
  launchRouter: string;
  bundler: string;
  /** TronFeeRouter: curve + SunSwap v2 trades with the app fee taken in the SAME tx ("" = none). */
  feeRouter: string;
  /** The pad's deploy block (0 = scan from the beginning of TronGrid's event history). */
  fromBlock: number;
  mainnet: boolean;
  deployed: boolean;
  color: string;
  accent2: string;
}

const META = { nativeSymbol: "TRX" as const, nativeDecimals: 6 as const, tokenDecimals: 18 as const, color: "#ff060a", accent2: "#ff7a7c" };

// Venue addresses: official, verified on chain via Router02.factory()/WETH() and docs.sun.io
// on 2026-10-12. NOTHING of ours is deployed yet: Nile's faucet needs a captcha and mainnet
// waits on funding, so both networks are `deployed: false` with empty pad addresses.
export const TRON_STATIC: TronConfig[] = [
  {
    ...META,
    key: "tron-nile",
    label: "Tron Nile",
    network: "nile",
    fullHost: "https://nile.trongrid.io",
    chainId: 3448148188,
    chainIdHex: "0xcd8690dc",
    explorer: "https://nile.tronscan.org/#",
    wtrx: "TYsbWxNnyTgsZaTFaue9hqpxkU3Fkco94a",
    sunswapV2Factory: "THomLGMLhAjMecQf9FQjbZ8a1RtwsZLrGE",
    sunswapV2Router: "TYMjxCXfqLpMWW1QToP6hbcjpion7EE25p",
    sunswapV3Factory: "TLJWAScHZ4Qmk1axyKMzrnoYuu2pSLer1F",
    // Proven: allPairs(0) = TQY61Qahwvmc3BVit5n6q9MQAraSDxgyKn (TF17Bg…oLX3 / TLjjsD…GD8).
    sunswapV2InitCodeHash: "0x9dd9bfc2f6c1103a6c01d9c6a4044e4b8a9361f92df2728cdc3729922d56748e",
    pad: "",
    graduator: "",
    launchRouter: "",
    bundler: "",
    feeRouter: "",
    fromBlock: 0,
    mainnet: false,
    deployed: false,
  },
  {
    ...META,
    key: "tron-mainnet",
    label: "Tron",
    network: "mainnet",
    fullHost: "https://api.trongrid.io",
    chainId: 728126428,
    chainIdHex: "0x2b6653dc",
    explorer: "https://tronscan.org/#",
    wtrx: "TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR",
    sunswapV2Factory: "TKWJdrQkqHisa1X8HUdHEfREvTzw4pMAaY",
    sunswapV2Router: "TNJVzGqKBWkJxJB5XYSqGAwUTV15U24pPq",
    sunswapV3Factory: "TThJt8zaJzJMhCEScH7zWKnp5buVZqys9x",
    // Proven: WTRX/USDT -> TFGDbUyP8xez44C76fin3bn3Ss6jugoUwJ.
    sunswapV2InitCodeHash: "0x6d3f89421f83e4b62e628de8fc7ff2b014a79bf8fd8e8b0ea46e4a1d9409b67d",
    pad: "",
    graduator: "",
    launchRouter: "",
    bundler: "",
    feeRouter: "",
    fromBlock: 0,
    mainnet: true,
    deployed: false,
  },
];

/** The env overrides, by name. Read with LITERAL `process.env.NEXT_PUBLIC_…` accesses: Next
 *  inlines only those into the client bundle. */
export type TronEnv = Partial<Record<
  | "NEXT_PUBLIC_TRON_NILE_PAD" | "NEXT_PUBLIC_TRON_NILE_GRADUATOR" | "NEXT_PUBLIC_TRON_NILE_ROUTER" | "NEXT_PUBLIC_TRON_NILE_BUNDLER" | "NEXT_PUBLIC_TRON_NILE_FEE_ROUTER" | "NEXT_PUBLIC_TRON_NILE_FROM_BLOCK"
  | "NEXT_PUBLIC_TRON_MAINNET_PAD" | "NEXT_PUBLIC_TRON_MAINNET_GRADUATOR" | "NEXT_PUBLIC_TRON_MAINNET_ROUTER" | "NEXT_PUBLIC_TRON_MAINNET_BUNDLER" | "NEXT_PUBLIC_TRON_MAINNET_FEE_ROUTER" | "NEXT_PUBLIC_TRON_MAINNET_FROM_BLOCK",
  string | undefined
>>;

const PROCESS_ENV: TronEnv = typeof process === "undefined" ? {} : {
  NEXT_PUBLIC_TRON_NILE_PAD: process.env.NEXT_PUBLIC_TRON_NILE_PAD,
  NEXT_PUBLIC_TRON_NILE_GRADUATOR: process.env.NEXT_PUBLIC_TRON_NILE_GRADUATOR,
  NEXT_PUBLIC_TRON_NILE_ROUTER: process.env.NEXT_PUBLIC_TRON_NILE_ROUTER,
  NEXT_PUBLIC_TRON_NILE_BUNDLER: process.env.NEXT_PUBLIC_TRON_NILE_BUNDLER,
  NEXT_PUBLIC_TRON_NILE_FEE_ROUTER: process.env.NEXT_PUBLIC_TRON_NILE_FEE_ROUTER,
  NEXT_PUBLIC_TRON_NILE_FROM_BLOCK: process.env.NEXT_PUBLIC_TRON_NILE_FROM_BLOCK,
  NEXT_PUBLIC_TRON_MAINNET_PAD: process.env.NEXT_PUBLIC_TRON_MAINNET_PAD,
  NEXT_PUBLIC_TRON_MAINNET_GRADUATOR: process.env.NEXT_PUBLIC_TRON_MAINNET_GRADUATOR,
  NEXT_PUBLIC_TRON_MAINNET_ROUTER: process.env.NEXT_PUBLIC_TRON_MAINNET_ROUTER,
  NEXT_PUBLIC_TRON_MAINNET_BUNDLER: process.env.NEXT_PUBLIC_TRON_MAINNET_BUNDLER,
  NEXT_PUBLIC_TRON_MAINNET_FEE_ROUTER: process.env.NEXT_PUBLIC_TRON_MAINNET_FEE_ROUTER,
  NEXT_PUBLIC_TRON_MAINNET_FROM_BLOCK: process.env.NEXT_PUBLIC_TRON_MAINNET_FROM_BLOCK,
};

const addr = (v: string | undefined): string | null => {
  const s = (v ?? "").trim();
  return isTronAddress(s) ? s : null;
};

/** The configured networks after env overrides. A malformed env value reads as absent; a valid
 *  `…_PAD` turns that network on (`deployed: true`). Pure, so tests pass their own env. */
export function tronChainsFrom(env: TronEnv, base: TronConfig[] = TRON_STATIC): TronConfig[] {
  return base.map((c) => {
    const p = c.network === "nile" ? "NEXT_PUBLIC_TRON_NILE_" : "NEXT_PUBLIC_TRON_MAINNET_";
    const get = (k: string) => env[`${p}${k}` as keyof TronEnv];
    const pad = addr(get("PAD"));
    const fb = (get("FROM_BLOCK") ?? "").trim();
    const fromBlock = /^\d{1,12}$/.test(fb) ? Number(fb) : c.fromBlock;
    return {
      ...c,
      pad: pad ?? c.pad,
      graduator: addr(get("GRADUATOR")) ?? c.graduator,
      launchRouter: addr(get("ROUTER")) ?? c.launchRouter,
      bundler: addr(get("BUNDLER")) ?? c.bundler,
      feeRouter: addr(get("FEE_ROUTER")) ?? c.feeRouter,
      fromBlock,
      deployed: pad ? true : c.deployed,
    };
  });
}

/** Deployed and has a pad address: the only condition under which any Tron surface is offered. */
export function tronLive(c: TronConfig | undefined | null): boolean {
  return !!c && c.deployed === true && isTronAddress(c.pad);
}

export const TRON_CHAINS: TronConfig[] = tronChainsFrom(PROCESS_ENV);

/** Every configured Tron network by key, live or not (pages say "being deployed" for the latter). */
export function tronChain(key: string | null | undefined): TronConfig | undefined {
  return TRON_CHAINS.find((c) => c.key === key);
}

/** The Tron networks the app offers right now. */
export const TRON_LIVE: TronConfig[] = TRON_CHAINS.filter((c) => tronLive(c));

/** Tronscan link. `token20` is the TRC-20 token page. */
export function tronExplorerUrl(c: Pick<TronConfig, "explorer">, kind: "address" | "transaction" | "token20", id: string): string {
  return `${c.explorer}/${kind}/${id}`;
}
