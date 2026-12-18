// Starknet as one of the launchpad's chains. Its launchpad is STARKPad (/starknet): its own name,
// mark and navy + coral theme, its own Cairo contracts (cairo/starkpad, LIVE on mainnet), its own
// wallets (lib/client/starknetWallet.ts), reads (lib/server/starknet/*) and pages.
//
// Deliberately NOT part of lib/chains.ts's CHAINS (like Solana, NEAR, Stellar and Tron): every
// consumer of CHAINS treats a non-Move chain as EVM (viem/wagmi, server log scans). The chain
// pickers, /chains, /dev, the terminal and the portfolio list Starknet from STARKNET_LIVE as a link
// into STARKPad. chains.ts re-exports this module. Dependency-free: it is in the client bundle.

export interface StarknetConfig {
  key: "starknet";
  label: string;
  /** The launchpad product that serves this chain. */
  product: "STARKPad";
  network: "mainnet";
  /** starknet_chainId (SN_MAIN). */
  chainIdHex: "0x534e5f4d41494e";
  nativeSymbol: "STRK";
  /** Launched tokens: 18. */
  tokenDecimals: 18;
  /** One line for pickers: gas token + venue. */
  note: string;
  dex: string;
  /** In-app routes (no basePath: next/link adds it). */
  href: string;
  launchHref: string;
  boardHref: string;
  portfolioHref: string;
  /** The terminal's Starknet landing (STRK). */
  terminalHref: string;
  explorer: string;
  /** Starknet navy + coral. */
  color: string;
  accent2: string;
  mainnet: true;
  /** STARKPad v2 contracts are live on mainnet (lib/starknet/v2.json). */
  deployed: boolean;
}

const STRK_TOKEN = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";

export const STARKNET_CHAINS: StarknetConfig[] = [
  {
    key: "starknet",
    label: "Starknet",
    product: "STARKPad",
    network: "mainnet",
    chainIdHex: "0x534e5f4d41494e",
    nativeSymbol: "STRK",
    tokenDecimals: 18,
    note: "STRK · Ekubo · on STARKPad",
    dex: "Ekubo + AVNU",
    href: "/starknet",
    launchHref: "/starknet#launch",
    boardHref: "/starknet#board",
    portfolioHref: "/starknet#portfolio",
    terminalHref: `/terminal/${STRK_TOKEN}?chain=starknet`,
    explorer: "https://voyager.online",
    color: "#EC796B",
    accent2: "#0C0C4F",
    mainnet: true,
    deployed: true,
  },
];

/** Deployed: the only condition under which a Starknet entry is offered outside STARKPad. */
export function starknetLive(c: StarknetConfig | undefined | null): boolean {
  return !!c && c.deployed === true && c.href.startsWith("/starknet");
}

export function starknetChain(key: string | null | undefined): StarknetConfig | undefined {
  return STARKNET_CHAINS.find((c) => c.key === key);
}

/** The Starknet networks the launchpad lists right now. */
export const STARKNET_LIVE: StarknetConfig[] = STARKNET_CHAINS.filter((c) => starknetLive(c));

/** A STARKPad token's page (the terminal, Starknet branch). */
export function starknetTokenHref(token: string): string {
  return `/terminal/${token}?chain=starknet`;
}
