"use client";
// Buy an Arc UniPad token from another chain, at the ONE Arc price (UniDoorArc; pure parts in lib/multichain/door.ts):
//   1. on the buyer's chain: approve USDC + Circle's depositForBurnWithHook, minting to the door with the order as hook
//   2. Circle attests (~20 s on the fast path)
//   3. on Arc: door.buy(message, attestation) - by UniPad's relayer when one runs (it takes the order's relayer fee),
//      else by the buyer's own wallet. The door buys on the Arc pool and delivers on Arc or on the buyer's chain.
import { erc20Abi, maxUint256, type Address, type Hex } from "viem";
import { readContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ensureChain } from "@/lib/client/exec";
import { withBase } from "@/lib/basePath";
import { CCTP_V2, IRIS_API, feeSchedule, parseIrisMessage, tokenMessengerV2Abi } from "@/lib/cctp";
import { CCTP_SOURCE_CHAINS, type CctpSourceChain } from "@/lib/generated/cctpChains";
import { DOOR_ARC, DOOR_ARC_ABI } from "@/lib/generated/uniWarpHub";
import { ARC_CCTP_DOMAIN, FAST_FINALITY, b32, encodeOrder, type DoorOrder } from "@/lib/multichain/door";

/** Source chains a buyer can pay from: Circle's CCTP V2 lanes into Arc that this build's wallet layer knows. */
export function doorSources(): CctpSourceChain[] {
  const known = new Set(wagmiConfig.chains.map((c) => c.id));
  return CCTP_SOURCE_CHAINS.filter((c) => known.has(c.id));
}

/** Circle's fast-transfer fee into Arc, in bps (null = fast not offered on this lane). */
export async function fastFeeBps(srcDomain: number): Promise<number | null> {
  const r = await fetch(`${IRIS_API}/v2/burn/USDC/fees/${srcDomain}/${ARC_CCTP_DOMAIN}`, { cache: "no-store" });
  if (!r.ok) return null;
  return feeSchedule(await r.json()).fastBps;
}

/** Step 1: burn USDC on `src` for the door, the order riding in the hook. Returns the burn tx hash. */
export async function burnForDoor(p: { src: CctpSourceChain; amount: bigint; order: DoorOrder; account: Address; feeBps: number; onStage?: (s: string) => void }): Promise<Hex> {
  await ensureChain(p.src.id);
  const usdc = p.src.usdc as Address;
  const allowance = await readContract(wagmiConfig, { chainId: p.src.id, address: usdc, abi: erc20Abi, functionName: "allowance", args: [p.account, CCTP_V2.tokenMessenger] });
  if (allowance < p.amount) {
    p.onStage?.("Approve USDC in your wallet…");
    const h = await writeContract(wagmiConfig, { chainId: p.src.id, account: p.account, address: usdc, abi: erc20Abi, functionName: "approve", args: [CCTP_V2.tokenMessenger, maxUint256] } as Parameters<typeof writeContract>[1]);
    await waitForTransactionReceipt(wagmiConfig, { chainId: p.src.id, hash: h });
  }
  // maxFee: Circle's fast fee plus a 1 bp cushion, never more than 1% of the amount
  const maxFee = (p.amount * BigInt(Math.ceil((p.feeBps + 1) * 100))) / 1_000_000n + 1n;
  if (maxFee * 100n > p.amount) throw new Error("Circle's fast fee is too high for this amount right now.");
  p.onStage?.("Confirm the buy in your wallet…");
  const hash = await writeContract(wagmiConfig, {
    chainId: p.src.id, account: p.account, address: CCTP_V2.tokenMessenger, abi: tokenMessengerV2Abi, functionName: "depositForBurnWithHook",
    args: [p.amount, ARC_CCTP_DOMAIN, b32(DOOR_ARC), usdc, b32(DOOR_ARC), maxFee, FAST_FINALITY, encodeOrder(p.order)],
  } as Parameters<typeof writeContract>[1]);
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: p.src.id, hash });
  if (rc.status !== "success") throw new Error("The USDC burn reverted: nothing left your wallet.");
  return hash;
}

/** Step 2: Circle's attestation for the burn (polled every 3 s, up to `ms`). */
export async function waitDoorAttestation(srcDomain: number, txHash: Hex, ms = 30 * 60_000, onStage?: (s: string) => void): Promise<{ message: Hex; attestation: Hex }> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const r = await fetch(`${IRIS_API}/v2/messages/${srcDomain}?transactionHash=${txHash}`, { cache: "no-store" }).catch(() => null);
    const m = r && r.ok ? parseIrisMessage(await r.json().catch(() => null)) : null;
    if (m?.status === "complete" && m.message && m.attestation) return { message: m.message, attestation: m.attestation };
    onStage?.(m?.delayReason ? `Circle is holding it: ${m.delayReason}` : "Waiting for Circle's attestation (~20 s)…");
    await new Promise((res) => setTimeout(res, 3_000));
  }
  throw new Error("Circle has not attested yet. It is not lost: retry from this page, or finish it on the bridge page.");
}

/** Step 3a: ask UniPad's relayer to fill it on Arc. False = no relayer here (the buyer finishes it, step 3b). */
export async function relayDoor(srcDomain: number, txHash: Hex): Promise<{ ok: true; tx: Hex } | { ok: false; reason: string }> {
  const r = await fetch(withBase("/api/door/relay"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ srcDomain, txHash }) }).catch(() => null);
  const j = r ? await r.json().catch(() => null) : null;
  return r?.ok && j?.tx ? { ok: true, tx: j.tx } : { ok: false, reason: j?.error ?? "no relayer" };
}

/** Step 3b: the buyer fills it on Arc themselves (needs a little USDC on Arc for gas). */
export async function fillOnArc(message: Hex, attestation: Hex, account: Address): Promise<Hex> {
  await ensureChain(5042);
  const hash = await writeContract(wagmiConfig, { chainId: 5042, account, address: DOOR_ARC, abi: DOOR_ARC_ABI, functionName: "buy", args: [message, attestation] } as Parameters<typeof writeContract>[1]);
  const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: 5042, hash });
  if (rc.status !== "success") throw new Error("Filling on Arc reverted (already filled, or not for this door).");
  return hash;
}
