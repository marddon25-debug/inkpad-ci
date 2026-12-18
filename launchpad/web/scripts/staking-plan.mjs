// The staking pool's CREATE2 address from its artifact: the same inputs as lib/stakingDeploy.ts stakingPlan().
import { encodeDeployData, getContractAddress, keccak256, toHex } from "viem";

export const OWNER = "0xa6274c9b22C127143B201294EDdc51C344444444";
export const GUARDIAN = "0x9b5353970960A6092A5654CAb52502E30a1a1F80";
export const USDC = "0x3600000000000000000000000000000000000000";
export const LOCKS_DAYS = [30, 90, 365];
export const WEIGHTS_BPS = [10_000, 15_000, 25_000];
const CREATE2 = "0x4e59b44847b379578588920cA78FbF26c0B4956C";

export function stakingAddress(art) {
  const args = [USDC, OWNER, GUARDIAN, LOCKS_DAYS.map((d) => BigInt(d) * 86_400n), WEIGHTS_BPS.map(BigInt)];
  const initcode = encodeDeployData({ abi: art.abi, bytecode: art.bytecode, args });
  const address = getContractAddress({ from: CREATE2, salt: keccak256(toHex("unipad.mirrors.v1:staking.v1")), bytecode: initcode, opcode: "CREATE2" });
  return { chainId: 5042, address, usdc: USDC, locksDays: LOCKS_DAYS, weightsBps: WEIGHTS_BPS };
}
