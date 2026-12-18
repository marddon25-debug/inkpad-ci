// LAYERZERO V2 CHAIN TABLE for the UniPad LayerZero route (contracts/src/crosschain/lz/UniLzChains.sol holds the same
// numbers; scripts/lz.test.mjs pins the two together). Pure: no wagmi.
//
// SOURCE: metadata.layerzero-api.com/v1/metadata/deployments (downloaded 2026-11-11): `deployments[v2,mainnet]` for the
// endpoint / SendUln302 / ReceiveUln302 / executor, and the `dvns` map (canonicalName "LayerZero Labs", "Twinstake"
// [id "nethermind"], non-deprecated, NOT the lzReadCompatible copies). Every address was re-read on chain with
// eth_getCode + eid() + isRegisteredLibrary() + DVN.getFee() by scripts/lz-verify-chain.mjs (2026-11-12, all live).
//
// Canary is deliberately absent (≈$1.00 flat per message, and not needed for a 2-of-2 of independent operators).
// Confirmations are the ones LayerZero's own default configs use on the real lanes of each chain (probe 2026-11-11).

export interface LzChain {
  key: "arc" | "base" | "bsc" | "robinhood" | "monad" | "hyperevm";
  name: string;
  chainId: number;
  eid: number;
  endpoint: `0x${string}`;
  sendLib: `0x${string}`;
  receiveLib: `0x${string}`;
  executor: `0x${string}`;
  dvnLzLabs: `0x${string}`;
  dvnTwinstake: `0x${string}`;
  confirmations: number;
  native: string;
  /** offered in the web (batch 1 = Arc, Base, BNB Chain; batch 2 = Robinhood, Monad, HyperEVM; re-verified 2026-12-05) */
  live: boolean;
}

export const LZ_CHAINS: readonly LzChain[] = [
  { key: "bsc", name: "BNB Chain", chainId: 56, eid: 30102, endpoint: "0x1a44076050125825900e736c501f859c50fe728c", sendLib: "0x9f8c645f2d0b2159767bd6e0839de4be49e823de", receiveLib: "0xb217266c3a98c8b2709ee26836c98cf12f6ccec1", executor: "0x3ebd570ed38b1b3b4bc886999fcf507e9d584859", dvnLzLabs: "0xfd6865c841c2d64565562fcc7e05e619a30615f0", dvnTwinstake: "0x31f748a368a893bdb5abb67ec95f232507601a73", confirmations: 20, native: "BNB", live: true },
  { key: "monad", name: "Monad", chainId: 143, eid: 30390, endpoint: "0x6f475642a6e85809b1c36fa62763669b1b48dd5b", sendLib: "0xc39161c743d0307eb9bcc9fef03eeb9dc4802de7", receiveLib: "0xe1844c5d63a9543023008d332bd3d2e6f1fe1043", executor: "0x4208d6e27538189bb48e603d6123a94b8abe0a0b", dvnLzLabs: "0x282b3386571f7f794450d5789911a9804fa346b4", dvnTwinstake: "0xacde1f22eeab249d3ca6ba8805c8fee9f52a16e7", confirmations: 4, native: "MON", live: true },
  { key: "hyperevm", name: "HyperEVM", chainId: 999, eid: 30367, endpoint: "0x3a73033c0b1407574c76bdbac67f126f6b4a9aa9", sendLib: "0xfd76d9cb0bac839725ab79127e7411fe71b1e3ca", receiveLib: "0x7cacbe439ead55fa1c22790330b12835c6884a91", executor: "0x41bdb4aa4a63a5b2efc531858d3118392b1a1c3d", dvnLzLabs: "0xc097ab8cd7b053326dfe9fb3e3a31a0cce3b526f", dvnTwinstake: "0x8e49ef1dfae17e547ca0e7526ffda81fbaca810a", confirmations: 1, native: "HYPE", live: true },
  { key: "robinhood", name: "Robinhood Chain", chainId: 4663, eid: 30416, endpoint: "0x6f475642a6e85809b1c36fa62763669b1b48dd5b", sendLib: "0xc39161c743d0307eb9bcc9fef03eeb9dc4802de7", receiveLib: "0xe1844c5d63a9543023008d332bd3d2e6f1fe1043", executor: "0x4208d6e27538189bb48e603d6123a94b8abe0a0b", dvnLzLabs: "0xd01ae6905d48315f7be10c7330aecf8360ef5b12", dvnTwinstake: "0x0ffe02df012299a370d5dd69298a5826eacafdf8", confirmations: 5, native: "ETH", live: true },
  { key: "arc", name: "Arc", chainId: 5042, eid: 30417, endpoint: "0x6f475642a6e85809b1c36fa62763669b1b48dd5b", sendLib: "0xc39161c743d0307eb9bcc9fef03eeb9dc4802de7", receiveLib: "0xe1844c5d63a9543023008d332bd3d2e6f1fe1043", executor: "0x4208d6e27538189bb48e603d6123a94b8abe0a0b", dvnLzLabs: "0xa2447e5b58d357c49bf74b50b14421e6a100e525", dvnTwinstake: "0x9e0e95ede70f680f74480b510ff9f45c70e3da80", confirmations: 5, native: "USDC", live: true },
  { key: "base", name: "Base", chainId: 8453, eid: 30184, endpoint: "0x1a44076050125825900e736c501f859c50fe728c", sendLib: "0xb5320b0b3a13cc860893e2bd79fcd7e13484dda2", receiveLib: "0xc70ab6f32772f59fbfc23889caf4ba3376c84baf", executor: "0x2cca08ae69e0c44b18a57ab2a87644234daebae4", dvnLzLabs: "0x9e059a54699a285714207b43b055483e78faac25", dvnTwinstake: "0xcd37ca043f8479064e10635020c65ffc005d36f6", confirmations: 10, native: "ETH", live: true },
];

/** Public RPCs the scripts and the owner page read through (the app's own wallet transport is used to send). */
export const LZ_RPC: Record<number, string> = {
  5042: "https://rpc.mainnet.arc.io",
  8453: "https://base-rpc.publicnode.com",
  56: "https://bsc-rpc.publicnode.com",
  4663: "https://rpc.mainnet.chain.robinhood.com",
  143: "https://rpc.monad.xyz",
  999: "https://rpc.hypurrscan.io", // rpc.hyperliquid.xyz/evm refused connections from here 2026-12-05
};

/** Arachnid's deterministic deployment proxy (CREATE2 with a caller-chosen salt; same address on every chain). */
/** HyperEVM: small blocks carry at most 3,000,000 gas (latest block read 2026-12-05; documented as 2M) and come every ~1 s;
 *  "big blocks" (30M gas, ~1 per minute) are opt-in PER ACCOUNT through Hyperliquid's evmUserModify action
 *  (usingBigBlocks: true). The factory deploy (8.8M gas) and every UniLzFactory.create (3.4-3.7M) need big blocks there;
 *  a send (~0.2M) does not. eth_usingBigBlocks(address) / eth_bigBlockGasPrice on the HyperEVM RPC report both. */
export const HYPEREVM_CHAIN_ID = 999;
export const HYPEREVM_SMALL_BLOCK_GAS = 3_000_000n;

export const DETERMINISTIC_DEPLOYER = "0x4e59b44847b379578588920cA78FbF26c0B4956C" as const;

export const lzChainById = (chainId: number): LzChain | undefined => LZ_CHAINS.find((c) => c.chainId === chainId);
export const lzChainByEid = (eid: number): LzChain | undefined => LZ_CHAINS.find((c) => c.eid === eid);
export const LZ_LIVE_CHAIN_IDS: readonly number[] = LZ_CHAINS.filter((c) => c.live).map((c) => c.chainId);
