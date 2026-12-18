// Elysium (Kinetiq's Hyperliquid L2): an Arbitrum Orbit chain settling to HyperEVM, HYPE as gas. An Arc token reaches it
// in two legs, neither with a trusted party of ours:
//   1. Arc <-> HyperEVM: the token's UniWarpHub route over Hyperlane's own validators and relayers (HyperEVM's default
//      ISM routes origin 5042, Arc's routes origin 999: read on chain 2026-11-03). HyperEVM is not one of the hub's
//      served chains (that list fixes the hub's address everywhere); it joins a route as an `ext` member whose router
//      UniWarpMember deploys (contracts/src/crosschain/UniWarpMember.sol: Hyperlane's HypERC20, peers derived from the
//      spec, ownerless).
//   2. HyperEVM <-> Elysium: Elysium's canonical Orbit token bridge (the standard ERC-20 gateway: deposits arrive as a
//      retryable in minutes; withdrawals wait for an assertion to be confirmed on HyperEVM, then are executed on the
//      Outbox).
// No Circle CCTP on Elysium. Hyperlane's own mailbox is live there since ~2026-11 (registry chains/elysium: 0x7f50…7B39), but HyperEVM's
// default ISM has no Elysium route (checked 2026-11-11), so this path stays the canonical bridge. Everything here is keyed by chain id.

export interface ElysiumNet {
  /** Elysium's chain id; null until published */
  chainId: number | null;
  /** the parent: HyperEVM (998 testnet, 999 mainnet) */
  parentChainId: number;
  rpc: string[];
  parentRpc: string[];
  explorer: string | null;
  /** on the parent (HyperEVM) */
  l1GatewayRouter: `0x${string}` | null;
  l1StandardGateway: `0x${string}` | null;
  inbox: `0x${string}` | null;
  bridge: `0x${string}` | null;
  rollup: `0x${string}` | null;
  outbox: `0x${string}` | null;
  /** on Elysium */
  l2GatewayRouter: `0x${string}` | null;
  l2StandardGateway: `0x${string}` | null;
  /** HyperEVM's Hyperlane Mailbox (leg 1) */
  parentMailbox: `0x${string}` | null;
  /** measured on testnet: parent blocks between confirmed assertions (how long a withdrawal waits), and the rollup's
   *  challenge period in parent blocks */
  confirmEveryParentBlocks: number | null;
  confirmPeriodBlocks: number | null;
}

export const ELYSIUM: { testnet: ElysiumNet; mainnet: ElysiumNet } = {
  // read on chain 2026-11-03 (L1GatewayRouter -> inbox -> bridge -> rollup; rollup.outbox; both routers' gateways)
  testnet: {
    chainId: 99801,
    parentChainId: 998,
    rpc: ["https://testnet-rpc.elysium.kinetiq.xyz"],
    parentRpc: ["https://rpc.hyperliquid-testnet.xyz/evm"],
    explorer: "https://elysium.kinetiq.xyz/testnet-explorer",
    l1GatewayRouter: "0x1aAE2caD8B0249905492087EF230FcCEa3707C45",
    l1StandardGateway: "0x792487eF5E423104bec94e8c58E814e5E0450cEA",
    inbox: "0x11178Df40CBf87a4343f4B3F8B09B366ceFA8Ec0",
    bridge: "0x36dAbc3CEE2E1084B7d04c8015Ef68Cac78f4f37",
    rollup: "0xEbf08e34941fd93a0Fc1cD89dbBF7447267039Df",
    outbox: "0x87391D602aaffB3Fe8051EcCDb75d6EEe8C31060",
    l2GatewayRouter: "0x89659883a9d980925733B0A698F117AAb65ac718",
    l2StandardGateway: "0x30545d8b24185DdFe83E75aB6939f867b664e2E1",
    parentMailbox: null, // (HyperEVM testnet: leg 1 is proven on mainnet forks; Arc testnet has no Hyperlane)
    confirmEveryParentBlocks: 915,
    confirmPeriodBlocks: 10,
  },
  // the LIVE chain (99901, parent HyperEVM mainnet; real trading since 2026-10-19, not yet announced by Kinetiq). Read on
  // chain 2026-11-03: rollup -> inbox/bridge/outbox; both gateway routers and their standard gateways point at each
  // other. NO public sequencer: an Elysium tx goes in as Inbox.sendL2Message(0x04 ++ signed raw tx) on HyperEVM (the one
  // public RPC, boxa's, relays eth_sendRawTransaction that way). Exits wait the rollup's challenge period before the
  // Outbox executes them. That period is NOT recorded here: its owner changed it on 2026-11-11 (confirmPeriodBlocks
  // 483,840 -> 86,400) and can again, so it is read from the rollup at runtime (lib/server/elysiumExitDelay.ts).
  mainnet: {
    chainId: 99901,
    parentChainId: 999,
    rpc: ["https://rpc-live.boxa.club"],
    parentRpc: ["https://rpc.hyperliquid.xyz/evm"],
    explorer: null,
    l1GatewayRouter: "0x5D24f760DD7664b4214bDD4B04a3f62B9edd68c0",
    l1StandardGateway: "0xd97B30dE0bA0C2eAeE942afce77530e06c5F122c",
    inbox: "0xce59f8B65ad41C9DAE4c07A0571a39824bD92cff",
    bridge: "0x503D572157113fAaaD4DbeD2647Bb10b949216B6",
    rollup: "0x508C173dFe5F737B3493195Bf785d71fA76fD217",
    outbox: "0xeC6B106DfA14428FE5Eec2a4065a7be599f02728",
    l2GatewayRouter: "0x61EbbC3A29f1970aF2Ce862bA9c5364832E14d17",
    l2StandardGateway: "0x5DC84e4Cb0F9082246E92a5585C5395592B1aF1f",
    parentMailbox: "0x3a464f746D23Ab22155710f44dB16dcA53e0775E",
    confirmEveryParentBlocks: null,
    confirmPeriodBlocks: null, // read rollup.confirmPeriodBlocks() at runtime, never from here
  },
};

/** HyperEVM's Hyperlane domain (= chain id): the route member the Elysium leg starts from. */
export const HYPEREVM_DOMAIN = 999;

/** The net whose Elysium chain id is `chainId`, or null. */
export function elysiumNet(chainId: number): ElysiumNet | null {
  for (const n of [ELYSIUM.testnet, ELYSIUM.mainnet]) if (n.chainId != null && n.chainId === chainId) return n;
  return null;
}

/** Live for users only when the flag is on AND the net is fully known (mainnet: once its addresses are filled in). */
export function elysiumReady(net: ElysiumNet, flag = process.env.NEXT_PUBLIC_MULTICHAIN_ELYSIUM === "1"): boolean {
  return flag && net.chainId != null && net.rpc.length > 0 && !!net.l1GatewayRouter && !!net.l2GatewayRouter && !!net.outbox;
}
