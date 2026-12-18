// Generates lib/generated/uniWarpHub.ts (hub init code + address per network set, ABI, member chains) from the forge
// artifact of contracts/src/crosschain/UniWarpHub.sol. Router bytecode is shared with UniWarpFactory
// (lib/generated/hyperlaneCode.ts, Hyperlane 12.2.0). Run after `forge build` whenever UniWarpHub.sol changes:
//   node scripts/gen-uniwarp-hub.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { keccak256, encodeAbiParameters, concat, getContractAddress } = require("viem");

const C = new URL("../../contracts/", import.meta.url);
const art = JSON.parse(readFileSync(new URL("out/UniWarpHub.sol/UniWarpHub.json", C), "utf8"));
const collateral = readFileSync(new URL("crosschain/hyperlane/HypERC20Collateral.hex", C), "utf8").trim();
const synthetic = readFileSync(new URL("crosschain/hyperlane/HypERC20.hex", C), "utf8").trim();

// Served EVM chains, ascending by domain (= chain id). Every mailbox read live 2026-10-28: localDomain() == chain id,
// and the deterministic deployer 0x4e59…956C has code on each. `key` is the lib/chains.ts deployment key.
const MAINNET = [
  { domain: 1, key: "ethereum-mainnet", name: "Ethereum", native: "ETH", mailbox: "0xc005dc82818d67AF737725bD4bf75435d065D239", explorer: "https://etherscan.io" },
  { domain: 10, key: "op-mainnet", name: "OP Mainnet", native: "ETH", mailbox: "0xd4C1905BB1D26BC93DAC913e13CaCC278CdCC80D", explorer: "https://optimistic.etherscan.io" },
  { domain: 56, key: "bsc-mainnet", name: "BNB Chain", native: "BNB", mailbox: "0x2971b9Aec44bE4eb673DF1B88cDB57b96eefe8a4", explorer: "https://bscscan.com" },
  { domain: 137, key: "polygon-mainnet", name: "Polygon", native: "POL", mailbox: "0x5d934f4e2f797775e53561bB72aca21ba36B96BB", explorer: "https://polygonscan.com" },
  { domain: 143, key: "monad-mainnet", name: "Monad", native: "MON", mailbox: "0x3a464f746D23Ab22155710f44dB16dcA53e0775E", explorer: "https://monadscan.com" },
  { domain: 4663, key: "robinhood", name: "Robinhood Chain", native: "ETH", mailbox: "0x3a867fCfFeC2B790970eeBDC9023E75B0a172aa7", explorer: "https://robinhoodchain.blockscout.com" },
  { domain: 5042, key: "arc-mainnet", name: "Arc", native: "USDC", mailbox: "0x7f50C5776722630a0024fAE05fDe8b47571D7B39", explorer: "https://arc.etherscan.io" },
  { domain: 8453, key: "base-mainnet", name: "Base", native: "ETH", mailbox: "0xeA87ae93Fa0019a82A727bfd3eBd1cFCa8f64f1D", explorer: "https://basescan.org" },
  { domain: 42161, key: "arbitrum-one", name: "Arbitrum", native: "ETH", mailbox: "0x979Ca5202784112f4738403dBec5D0F3B9daabB9", explorer: "https://arbiscan.io" },
  { domain: 43114, key: "avalanche-mainnet", name: "Avalanche", native: "AVAX", mailbox: "0xFf06aFcaABaDDd1fb08371f9ccA15D73D51FeBD6", explorer: "https://snowscan.xyz" },
];
// Hyperlane's public testnets (Arc and Robinhood testnet have no Hyperlane mailbox; Monad testnet's was wiped).
const TESTNET = [
  { domain: 97, key: "bnb-testnet", name: "BNB Testnet", native: "tBNB", mailbox: "0xF9F6F5646F478d5ab4e20B0F910C92F1CCC9Cc6D", explorer: "https://testnet.bscscan.com" },
  { domain: 84532, key: "base-sepolia", name: "Base Sepolia", native: "ETH", mailbox: "0x6966b0E55883d49BFB24539356a2f8A673E02039", explorer: "https://sepolia.basescan.org" },
  { domain: 421614, key: "arbitrum-sepolia", name: "Arbitrum Sepolia", native: "ETH", mailbox: "0x598facE78a4302f11E3de0bee1894Da0b2Cb71F8", explorer: "https://sepolia.arbiscan.io" },
  { domain: 11155111, key: "ethereum-sepolia", name: "Sepolia", native: "ETH", mailbox: "0xfFAEF09B3cd11D9b20d1a19bECca54EEC2884766", explorer: "https://sepolia.etherscan.io" },
  { domain: 11155420, key: "op-sepolia", name: "OP Sepolia", native: "ETH", mailbox: "0x6966b0E55883d49BFB24539356a2f8A673E02039", explorer: "https://sepolia-optimism.etherscan.io" },
];
const DETERMINISTIC_DEPLOYER = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
const SALT = keccak256(new TextEncoder().encode("unipad.warphub.v1"));

function hubFor(list) {
  for (let i = 1; i < list.length; i++) if (list[i].domain <= list[i - 1].domain) throw new Error("domains must ascend");
  const args = encodeAbiParameters(
    [{ type: "uint32[]" }, { type: "address[]" }, { type: "bytes32" }, { type: "bytes32" }],
    [list.map((c) => c.domain), list.map((c) => c.mailbox), keccak256(collateral), keccak256(synthetic)],
  );
  const init = concat([art.bytecode.object, args]);
  return { address: getContractAddress({ from: DETERMINISTIC_DEPLOYER, salt: SALT, bytecode: init, opcode: "CREATE2" }), deployData: concat([SALT, init]) };
}
const main = hubFor(MAINNET);
const test = hubFor(TESTNET);
const abi = art.abi.filter((x) => x.type === "function" || x.type === "event" || x.type === "error");

// UniDoorArc: the Arc executor that fills buys sent from any CCTP chain into the ONE Arc pool. Arc only; deployed through
// the deterministic deployer with these fixed arguments (Circle's CCTP V2 on Arc, Arc USDC, the mainnet hub, and the
// Arc launchers whose venues it trades: v4 classic, anti-snipe, anti-snipe X - read live 2026-10-29).
const doorArt = JSON.parse(readFileSync(new URL("out/UniDoorArc.sol/UniDoorArc.json", C), "utf8"));
const DOOR_LAUNCHERS = ["0x99c09120D75A822B5dCdf1341D2400Bc3EA5dB34", "0x39A8F2ca509596e60C10bE200c98a87E4484A52e", "0x9D8dE010ABCeF3D2f5F24170Bfb94995ba28aD40"];
const doorArgs = encodeAbiParameters(
  [{ type: "address" }, { type: "address" }, { type: "address" }, { type: "address" }, { type: "address[3]" }],
  ["0x81D40F21F12A8F0E3252Bccb954D722d4c464B64", "0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d", "0x3600000000000000000000000000000000000000", main.address, DOOR_LAUNCHERS],
);
const doorInit = concat([doorArt.bytecode.object, doorArgs]);
const DOOR_SALT = keccak256(new TextEncoder().encode("unipad.door.arc.v1"));
const door = { address: getContractAddress({ from: DETERMINISTIC_DEPLOYER, salt: DOOR_SALT, bytecode: doorInit, opcode: "CREATE2" }), deployData: concat([DOOR_SALT, doorInit]) };
const doorAbi = doorArt.abi.filter((x) => x.type === "function" || x.type === "event" || x.type === "error");
const withChainId = (l) => l.map((c) => ({ ...c, chainId: c.domain }));

writeFileSync(new URL("../lib/generated/uniWarpHub.ts", import.meta.url), `// GENERATED by scripts/gen-uniwarp-hub.mjs from contracts/out/UniWarpHub.sol. Do not edit.
export const HUB_DEPLOYER = "${DETERMINISTIC_DEPLOYER}" as const;
export const HUB_SALT = "${SALT}" as const;
export const HUB_MAINNET_CHAINS = ${JSON.stringify(withChainId(MAINNET), null, 2)} as const;
export const HUB_TESTNET_CHAINS = ${JSON.stringify(withChainId(TESTNET), null, 2)} as const;
/** The hub's address on every chain of its network set (CREATE2 through the deterministic deployer). */
export const HUB_MAINNET = "${main.address}" as const;
export const HUB_TESTNET = "${test.address}" as const;
/** salt ++ init code: the deterministic deployer's calldata (sent once per chain, by anyone). */
export const HUB_MAINNET_DEPLOY_DATA = "${main.deployData}" as const;
export const HUB_TESTNET_DEPLOY_DATA = "${test.deployData}" as const;
export const HUB_ABI = ${JSON.stringify(abi)} as const;
/** UniDoorArc on Arc mainnet: buys from any CCTP chain fill the one Arc pool (NOT deployed until the owner sends this). */
export const DOOR_ARC = "${door.address}" as const;
export const DOOR_ARC_DEPLOY_DATA = "${door.deployData}" as const;
export const DOOR_ARC_LAUNCHERS = ${JSON.stringify(DOOR_LAUNCHERS)} as const;
export const DOOR_ARC_ABI = ${JSON.stringify(doorAbi)} as const;
`);
console.log("hub mainnet", main.address, "testnet", test.address, "door arc", door.address);
