// UniPad TON pad networks. Dependency-free so the nav and pickers can import it without @ton/core.
// TON testnet deployment (contracts/ton/deployments/testnet.json), inlined so the build never
// depends on a generated file.
const tonTestnet = { factory: "kQAQjoAq8oKMnfQA2qsS32e9qNkTlK-b6SebkLpQzVf1GOP0", stonfi: { router: "kQALh-JBBIKK7gr0o4AVf9JZnEsFndqO0qTCyT-D-yBsWk0v" } } as const;

export interface TonConfig {
  key: "ton-testnet" | "ton-mainnet";
  label: string;
  network: "testnet" | "mainnet";
  /** TonConnect CHAIN id: "-239" mainnet, "-3" testnet. */
  tonConnectChain: "-239" | "-3";
  factory: string; // "" = not deployed
  toncenter: string; // v2 jsonRPC
  toncenterV3: string;
  explorer: string; // tonviewer, no trailing slash
  stonfiRouter: string;
  /** 1 = curves hold the platform share until graduation (old testnet factory kQDgX…, superseded);
   *  2 = 0.5% to the treasury at launch, counted as sold (contracts/ton since 2026-10-29). */
  curveVersion: 1 | 2;
  /** False on testnet today: STON.fi's testnet router is broken (see contracts/ton/MAINNET_PLAN.md). */
  graduationLive: boolean;
  deployed: boolean;
}

export const TON_CHAINS: TonConfig[] = [
  {
    key: "ton-testnet",
    label: "TON Testnet",
    network: "testnet",
    tonConnectChain: "-3",
    factory: tonTestnet.factory,
    toncenter: "https://testnet.toncenter.com/api/v2/jsonRPC",
    toncenterV3: "https://testnet.toncenter.com/api/v3",
    explorer: "https://testnet.tonviewer.com",
    stonfiRouter: tonTestnet.stonfi.router,
    curveVersion: 2,
    graduationLive: false,
    deployed: true,
  },
  {
    key: "ton-mainnet",
    label: "TON",
    network: "mainnet",
    tonConnectChain: "-239",
    // Deterministic: UniPadFactory(owner UQBnFNkz…ne4F, 90-day floor, Jetton 2.0 codes), checked by
    // contracts/ton/tests/mainnet-rehearsal.test.ts. Flip `deployed` once scripts/deploy.ts mainnet ran.
    factory: "EQCnHCVngtYb_n80k2Xm23nFiTTSIAT06nYk1KDB9nFvprg8",
    toncenter: "https://toncenter.com/api/v2/jsonRPC",
    toncenterV3: "https://toncenter.com/api/v3",
    explorer: "https://tonviewer.com",
    stonfiRouter: "EQCS4UEa5UaJLzOyyKieqQOQ2P9M-7kXpkO5HnP3Bv250cN3",
    curveVersion: 2,
    graduationLive: true,
    deployed: false,
  },
];

export const tonLive = (c: TonConfig | null | undefined): boolean => !!c && c.deployed && c.factory !== "";
export const TON_LIVE: TonConfig[] = TON_CHAINS.filter(tonLive);
export const tonChain = (key: string | null | undefined): TonConfig | undefined => TON_CHAINS.find((c) => c.key === key);
export const tonExplorer = (c: TonConfig, address: string) => `${c.explorer}/${address}`;

