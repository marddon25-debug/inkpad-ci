// The Uni stock staking pool's MAINNET deploy, as data (same engine shape as lib/mirrorsDeploy.ts): CREATE2 from the
// owner wallet through the standard deployer, then list every Uni token already live on Arc. The /owner panel
// (components/owner/OwnerStakingPanel.tsx) reads each step's status from the chain and sends what is left.
// lib/generated/staking-mainnet.json holds the address ahead of time (`pending` until the deploy is on chain);
// scripts/staking.test.mjs checks it matches this initcode.
import { encodeDeployData, encodeFunctionData, getContractAddress, keccak256, toHex, concatHex, type Abi, type Address, type Hex, type PublicClient } from "viem";
import art from "@/lib/generated/stakingArtifact.json";
import mainnet from "@/lib/generated/mirrors-mainnet.json";
import { CREATE2_DEPLOYER, GUARDIAN, OWNER, type Batches, type Step } from "@/lib/mirrorsDeploy";

const USDC_ARC: Address = "0x3600000000000000000000000000000000000000";
const DAY = 86_400n;
/** Lock tiers and their reward weights (bps, 10_000 = 1x). Fixed in the contract at deploy (its address depends on them). */
export const STAKING_TIERS = { locksDays: [30, 90, 365], weightsBps: [10_000, 15_000, 25_000] } as const;
const SALT = keccak256(toHex("unipad.mirrors.v1:staking.v1"));
const ABI = (art as unknown as { abi: Abi }).abi;

export function stakingPlan() {
  const args = [USDC_ARC, OWNER, GUARDIAN, STAKING_TIERS.locksDays.map((d) => BigInt(d) * DAY), STAKING_TIERS.weightsBps.map(BigInt)] as const;
  const initcode = encodeDeployData({ abi: ABI, bytecode: (art as unknown as { bytecode: Hex }).bytecode, args: args as unknown as readonly unknown[] });
  const address = getContractAddress({ from: CREATE2_DEPLOYER, salt: SALT, bytecode: initcode, opcode: "CREATE2" });
  return { address, initcode, salt: SALT, args };
}

/** Uni tokens in the mainnet deploy file, by ticker. */
const ASSETS = Object.entries((mainnet as unknown as { assets: Record<string, { token: Address }> }).assets).map(([symbol, a]) => ({ symbol, token: a.token }));

async function code(c: PublicClient, a: Address): Promise<boolean> {
  for (let i = 0; ; i++) {
    try {
      const x = await c.getCode({ address: a });
      return !!x && x !== "0x";
    } catch (e) {
      if (i >= 2) throw new Error(`couldn't read ${a} from the chain: try again in a moment. ${(e as Error)?.message?.slice(0, 120) ?? ""}`);
      await new Promise((r) => setTimeout(r, 700 * (i + 1)));
    }
  }
}

export function stakingSteps(plan = stakingPlan()): Step[] {
  const at = plan.address;
  const listed = async (c: PublicClient) => {
    const live = await Promise.all(ASSETS.map((a) => code(c, a.token)));
    const want = ASSETS.filter((_, i) => live[i]);
    const on = (await Promise.all(want.map((a) => c.readContract({ address: at, abi: ABI, functionName: "pools", args: [a.token] }) as Promise<readonly unknown[]>))).map((p) => Boolean(p[0]));
    return { want, todo: want.filter((_, i) => !on[i]) };
  };
  return [
    {
      id: "staking-deploy", chainId: 5042, title: "Arc: deploy the staking pool",
      status: async ({ read }) => {
        const done = await code(read(5042), at);
        return { done, note: done ? "deployed" : "not deployed" };
      },
      build: async ({ read }): Promise<Batches> => ((await code(read(5042), at)) ? [] : [[{ to: CREATE2_DEPLOYER, data: concatHex([plan.salt, plan.initcode]) }]]),
    },
    {
      id: "staking-list", chainId: 5042, title: "Arc: list the Uni stocks for staking",
      status: async ({ read }) => {
        const c = read(5042);
        if (!(await code(c, at))) return { done: false, note: "deploy first" };
        const { want, todo } = await listed(c);
        return { done: todo.length === 0, note: `${want.length - todo.length}/${want.length} listed` };
      },
      build: async ({ read }): Promise<Batches> => {
        const c = read(5042);
        const { todo } = await listed(c);
        return todo.length ? [[{ to: at, data: encodeFunctionData({ abi: ABI, functionName: "listTokens", args: [todo.map((a) => a.token)] }) }]] : [];
      },
    },
  ];
}

/** The app file (lib/generated/staking-mainnet.json). */
export function stakingAppFile(plan = stakingPlan(), pending = true) {
  return { pending, chainId: 5042, address: plan.address, usdc: USDC_ARC, locksDays: STAKING_TIERS.locksDays, weightsBps: STAKING_TIERS.weightsBps };
}
