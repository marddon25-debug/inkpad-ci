import "server-only";
import { V2, V5, V6 } from "../../starknet/v2";
import { snRpc, StarknetRpcError } from "./rpc";

/**
 * Whether STARKPad v2 (StarkPadToken + the fee locker) is live on this chain: the locker deployed
 * at its predicted address with the expected class, and the token class declared. Self-activating:
 * the app switches new launches to v2 the moment cairo/scripts/deploy.mjs has run, with no
 * redeploy. A positive answer is kept 10 minutes, a negative one 60 s.
 */
let memo: { at: number; live: boolean } | null = null;
export async function v2Live(): Promise<boolean> {
  if (memo && Date.now() - memo.at < (memo.live ? 600_000 : 60_000)) return memo.live;
  let live = false;
  try {
    const [cls] = await Promise.all([
      snRpc<string>("starknet_getClassHashAt", { block_id: "latest", contract_address: V2.locker }),
      snRpc("starknet_getClass", { block_id: "latest", class_hash: V2.tokenClass }),
    ]);
    live = BigInt(cls) === BigInt(V2.lockerClass);
  } catch (e) {
    // "not found" is an answer (not live); a node that couldn't be reached is not: keep the last
    // answer, and with none, say so (a launch must never quietly become the other kind).
    if (!(e instanceof StarknetRpcError)) {
      if (memo) return memo.live;
      throw Object.assign(new Error("couldn't reach Starknet to check the launch contracts - try again"), { status: 503, expose: true });
    }
  }
  memo = { at: Date.now(), live };
  return live;
}

/** Whether the tax-pool extension (taxed launches) is live: deployed at its predicted address with
 *  its class. Same memo rules as v2Live. */
const deployedMemo = new Map<string, { at: number; live: boolean }>();
async function deployedWith(address: string, classHash: string): Promise<boolean> {
  const k = `${BigInt(address)}:${BigInt(classHash)}`;
  const m = deployedMemo.get(k);
  if (m && Date.now() - m.at < (m.live ? 600_000 : 60_000)) return m.live;
  let live = false;
  try {
    const cls = await snRpc<string>("starknet_getClassHashAt", { block_id: "latest", contract_address: address });
    live = BigInt(cls) === BigInt(classHash);
  } catch (e) {
    if (!(e instanceof StarknetRpcError)) {
      if (m) return m.live;
      throw Object.assign(new Error("couldn't reach Starknet to check the launch contracts - try again"), { status: 503, expose: true });
    }
  }
  deployedMemo.set(k, { at: Date.now(), live });
  return live;
}

/** The tax-pool extension at `address` (default v4's; locker v5 has its own instance, same class). */
export function taxPoolLive(address: string = V2.taxPool): Promise<boolean> {
  return deployedWith(address, V2.taxPoolClass);
}

/** Whether locker v5 (takeover powers) takes new launches: configured in v2.json (written by
 *  cairo/scripts/deploy-v5.mjs) AND deployed at that address with that class. */
export async function v5Live(): Promise<boolean> {
  if (!V5) return false;
  return deployedWith(V5.locker, V5.lockerClass);
}

/** Whether the fee locker (STARKPad's on-chain platform fee on every trade) takes new launches:
 *  configured in v2.json (written by cairo/scripts/deploy-fee.mjs) AND deployed at that address
 *  with that class. */
export async function v6Live(): Promise<boolean> {
  if (!V6) return false;
  return deployedWith(V6.locker, V6.lockerClass);
}

/** Whether STARKPad v7 (buyback locker + StarkPadTokenV7) takes new launches: NEXT_PUBLIC_STARKPAD_BUYBACK=1, v7.json
 *  names non-zero addresses (lib/starknet/v7.ts V7), AND the locker is deployed there with its class. Otherwise v6. */
export async function v7Live(): Promise<boolean> {
  const { V7 } = await import("../../starknet/v7");
  if (!V7) return false;
  return deployedWith(V7.locker, V7.lockerClass);
}
