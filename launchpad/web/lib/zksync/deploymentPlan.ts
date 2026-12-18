import { encodeDeployData, encodeFunctionData, getContractAddress, parseAbi, type Abi, type Address, type Hex } from "viem";
import { ZKSYNC, nonzeroAddress, uintString } from "./profile";

export type ZkSyncArtifact = { abi: Abi; bytecode: Hex; runtime: Hex };
export type ZkSyncArtifacts = Record<"VaultFactory" | "Launchpad" | "LaunchRouter" | "PresaleVault", ZkSyncArtifact>;
const setters = parseAbi(["function setRouter(address router)"]);

/** Unsigned EOA transactions for the EVM interpreter. Never use these as EraVM/EIP-712
 * factoryDeps deployments; CREATE address derivation and compiler outputs differ there. */
export function zkSyncDeploymentPlan(input: {
  sender: string; nonce: number; feeRecipient: string; minCurveVirtualBase: string;
  tradeFeeBps: number; creationFee: string; creatorLpFeeBps: number;
}, artifacts: ZkSyncArtifacts) {
  const sender = nonzeroAddress(input.sender, "sender");
  const treasury = nonzeroAddress(input.feeRecipient, "feeRecipient");
  if (!Number.isSafeInteger(input.nonce) || input.nonce < 0 || input.nonce > Number.MAX_SAFE_INTEGER - 5) throw new Error("Invalid nonce");
  if (!Number.isInteger(input.tradeFeeBps) || input.tradeFeeBps < 0 || input.tradeFeeBps > 100) throw new Error("Invalid tradeFeeBps");
  if (!Number.isInteger(input.creatorLpFeeBps) || input.creatorLpFeeBps < 0 || input.creatorLpFeeBps > 10000) throw new Error("Invalid creatorLpFeeBps");
  const floor = BigInt(uintString(input.minCurveVirtualBase, "minCurveVirtualBase"));
  if (floor < 10n ** 9n || floor > 200_000_000n * 10n ** 18n || floor % 10n ** 9n !== 0n) throw new Error("Invalid custom curve floor");
  const creationFee = BigInt(uintString(input.creationFee, "creationFee"));
  for (const [name, artifact] of Object.entries(artifacts)) {
    if (!/^0x(?:[0-9a-fA-F]{2})+$/.test(artifact.bytecode) || !/^0x(?:[0-9a-fA-F]{2})+$/.test(artifact.runtime)) throw new Error(`${name}: invalid or unlinked EVM artifact`);
    if ((artifact.runtime.length - 2) / 2 > 24576) throw new Error(`${name}: EIP-170 runtime size exceeded`);
  }
  const predict = (offset: number) => getContractAddress({ from: sender, nonce: BigInt(input.nonce + offset) });
  const addresses = { vaultFactory: predict(0), launchpad: predict(1), router: predict(2), presaleVault: predict(4) };
  type Tx = { label: string; chainId: 324; from: Address; nonce: number; to?: Address; data: Hex; value: "0x0"; expectedContract?: Address };
  const transactions: Tx[] = [];
  function deploy(name: keyof ZkSyncArtifacts, args: readonly unknown[], expectedContract: Address) {
    const a = artifacts[name];
    const data = encodeDeployData({ abi: a.abi, bytecode: a.bytecode, args });
    if ((data.length - 2) / 2 > 49152) throw new Error(`${name}: initcode exceeds EIP-3860 size limit`);
    transactions.push({ label: `Deploy ${name}`, chainId: 324, from: sender, nonce: input.nonce + transactions.length, data, value: "0x0", expectedContract });
  }
  deploy("VaultFactory", [], addresses.vaultFactory);
  deploy("Launchpad", [ZKSYNC.factory, ZKSYNC.weth, treasury, input.tradeFeeBps, creationFee, input.creatorLpFeeBps, addresses.vaultFactory, floor], addresses.launchpad);
  deploy("LaunchRouter", [ZKSYNC.factory, ZKSYNC.weth, 3000, addresses.launchpad], addresses.router);
  transactions.push({ label: "Wire launch router", chainId: 324, from: sender, nonce: input.nonce + 3, to: addresses.launchpad, data: encodeFunctionData({ abi: setters, functionName: "setRouter", args: [addresses.router] }), value: "0x0" });
  deploy("PresaleVault", [addresses.launchpad], addresses.presaleVault);
  return { chainId: ZKSYNC.chainId, key: ZKSYNC.key, execution: "evm-interpreter", activated: false, addresses, transactions };
}
