"use client";
// HyperEVM big blocks for the connected wallet (Hyperliquid's dual-block architecture: small blocks cap a tx at 2-3M gas,
// big blocks at 30M; contract deploys above the cap must go to big blocks). The switch is a HyperCore action,
// `evmUserModify {usingBigBlocks}`, signed as an L1 action (EIP-712 phantom agent, chainId 1337): a browser wallet can't
// sign that domain on its own chain, so the page makes a throwaway AGENT key, has the wallet approve it once
// (`approveAgent`, a user-signed action on the wallet's own chain), and the agent signs `evmUserModify`. The agent key
// lives only in this page's memory; it can place HyperCore orders for the account until replaced (a new approval with
// the same empty name replaces it), so it is used for this one action and forgotten.
// The account must be a HyperCore user (have received any Core asset) or Hyperliquid refuses both actions.
// The L1 signing matches the Hyperliquid Python SDK's test vector (sign_l1_action, mainnet).
import { concat, hexToSignature, keccak256, type Address } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { signTypedData } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";

const API = "https://api.hyperliquid.xyz/exchange";

/** MessagePack of `{type: "evmUserModify", usingBigBlocks}`: a fixmap of two fixstr keys, a fixstr and a bool (the only
 *  shape signed here; equal to @msgpack/msgpack's output, pinned in scripts/hyper-big-blocks.test.mjs). */
export function packEvmUserModify(on: boolean): Uint8Array {
  const str = (s: string) => [0xa0 | s.length, ...new TextEncoder().encode(s)];
  return new Uint8Array([0x82, ...str("type"), ...str("evmUserModify"), ...str("usingBigBlocks"), on ? 0xc3 : 0xc2]);
}
const HYPEREVM = 999;

async function post(body: unknown): Promise<void> {
  const r = await fetch(API, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = (await r.json().catch(() => null)) as { status?: string; response?: unknown } | null;
  if (j?.status !== "ok") {
    const why = typeof j?.response === "string" ? j.response : JSON.stringify(j ?? r.status);
    throw new Error(/does not exist|not exist|User or API Wallet/i.test(why) ? "Hyperliquid doesn't know this address yet: send it any HyperCore asset first (e.g. 1 USDC on Hyperliquid), then try again." : `Hyperliquid refused it: ${why.slice(0, 200)}`);
  }
}

/** Switch the wallet's HyperEVM transactions to big blocks (`on`) or back. Two prompts: the agent approval (wallet),
 *  then nothing more (the agent signs). The wallet must be on HyperEVM (the approval is signed on chain id 999). */
export async function setBigBlocks(account: Address, on: boolean): Promise<void> {
  const agentKey = generatePrivateKey();
  const agent = privateKeyToAccount(agentKey);
  const nonce = Date.now();
  // 1. the wallet approves the agent (user-signed action, its own chain id as signatureChainId)
  const sig = await signTypedData(wagmiConfig, {
    account,
    domain: { name: "HyperliquidSignTransaction", version: "1", chainId: HYPEREVM, verifyingContract: "0x0000000000000000000000000000000000000000" },
    types: { "HyperliquidTransaction:ApproveAgent": [{ name: "hyperliquidChain", type: "string" }, { name: "agentAddress", type: "address" }, { name: "agentName", type: "string" }, { name: "nonce", type: "uint64" }] },
    primaryType: "HyperliquidTransaction:ApproveAgent",
    message: { hyperliquidChain: "Mainnet", agentAddress: agent.address, agentName: "", nonce: BigInt(nonce) },
  });
  const a = hexToSignature(sig);
  // (an empty agent name is signed as "" and left out of the action, as Hyperliquid's SDK does)
  await post({ action: { type: "approveAgent", signatureChainId: "0x3e7", hyperliquidChain: "Mainnet", agentAddress: agent.address, nonce }, nonce, signature: { r: a.r, s: a.s, v: Number(a.v) } });
  // 2. the agent signs evmUserModify (L1 action: phantom agent over msgpack(action) ++ nonce ++ no vault)
  const action = { type: "evmUserModify", usingBigBlocks: on };
  const n2 = nonce + 1;
  const nb = new Uint8Array(8);
  new DataView(nb.buffer).setBigUint64(0, BigInt(n2));
  const connectionId = keccak256(concat([packEvmUserModify(on), nb, new Uint8Array([0])]));
  const s2 = await agent.signTypedData({
    domain: { name: "Exchange", version: "1", chainId: 1337, verifyingContract: "0x0000000000000000000000000000000000000000" },
    types: { Agent: [{ name: "source", type: "string" }, { name: "connectionId", type: "bytes32" }] },
    primaryType: "Agent",
    message: { source: "a", connectionId },
  });
  const b = hexToSignature(s2);
  await post({ action, nonce: n2, signature: { r: b.r, s: b.s, v: Number(b.v) }, vaultAddress: null });
}
