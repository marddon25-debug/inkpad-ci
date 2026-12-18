"use client";
// APTOS ⇄ ARC / EVM MULTI-WALLET BRIDGE (USDC over Circle CCTP V2; rules in lib/aptos/cctp.ts). Wallet keys pasted by
// the user stay in THIS TAB'S MEMORY only. Every pair is signed locally and all are submitted at the same moment.
//   Aptos → Arc/EVM: each Aptos key burns with Circle's Forwarding hook; Circle mints on the destination.
//   Arc/EVM → Aptos: each EVM key approves + burns to the Aptos address; once Circle attests, ONE Aptos key (any
//   wallet with a little APT) submits every mint in parallel (explicit sequence numbers).
import { bridgeFeeBps } from "@/lib/bridge/fee";
import { createPublicClient, createWalletClient, defineChain, erc20Abi, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { withBase } from "@/lib/basePath";
import { ARC_CHAIN_ID, ARC_LANE, CCTP_V2, FINALITY, IRIS_API, forwardPhase, parseForwardFee, tokenMessengerV2Abi, type CctpLane } from "@/lib/cctp";
import { CCTP_SOURCE_CHAINS } from "@/lib/generated/cctpChains";
import { APTOS_CCTP_DOMAIN, APTOS_USDC, aptosBurnScript, aptosMintScript, aptosOutSplit, cctpRecipient32 } from "@/lib/aptos/cctp";
import { confirmAptosTx } from "@/lib/move/aptosLaunchpad";
import type { AptosKeyWallet } from "@/lib/client/aptosWalletBundle";

export const APTOS_MAINNET_RPC = "https://api.mainnet.aptoslabs.com/v1";
/** Arc first, then every CCTP V2 EVM chain (Solana is not offered: its mint recipient is a token account). */
export const APTOS_BRIDGE_LANES: CctpLane[] = [ARC_LANE, ...CCTP_SOURCE_CHAINS.filter((c) => c.id > 0)];
/** The Aptos platform fee wallet (USDC FA), when the owner has set one; no fee is taken without it. */
export const APTOS_FEE_RECIPIENT = (process.env.NEXT_PUBLIC_APTOS_FEE_RECIPIENT ?? "").trim();
/** The platform fee on Aptos-out transfers: 0 until an Aptos fee wallet is configured. */
export const APTOS_FEE_BPS = /^0x[0-9a-fA-F]{1,64}$/.test(APTOS_FEE_RECIPIENT) ? bridgeFeeBps() : 0;

export type BridgePair = { from: number; to: string; amount: bigint };
export type RowState = { phase: "idle" | "signing" | "sent" | "attesting" | "minting" | "done" | "failed"; tx?: string; outTx?: string; note?: string };

async function sdk() {
  const s = await import("@aptos-labs/ts-sdk");
  return { s, c: new s.Aptos(new s.AptosConfig({ network: s.Network.MAINNET, fullnode: APTOS_MAINNET_RPC })) };
}

/** USDC on Aptos per wallet (null = unread). */
export async function aptosUsdc(addrs: string[]): Promise<(bigint | null)[]> {
  return Promise.all(addrs.map(async (a) => {
    try {
      const r = await fetch(`${APTOS_MAINNET_RPC}/view`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ function: "0x1::primary_fungible_store::balance", type_arguments: ["0x1::fungible_asset::Metadata"], arguments: [a, APTOS_USDC] }) });
      const j = await r.json();
      return r.ok ? BigInt(String(j[0])) : null;
    } catch { return null; }
  }));
}

async function irisFees(src: number, dst: number, forward: boolean) {
  const r = await fetch(`${IRIS_API}/v2/burn/USDC/fees/${src}/${dst}${forward ? "?forward=true" : ""}`, { cache: "no-store" });
  const j = await r.json();
  if (!Array.isArray(j)) throw new Error(String(j?.error ?? "Circle fee read failed"));
  const fast = j.find((x: { finalityThreshold: number }) => x.finalityThreshold === FINALITY.fast) ?? j[0];
  return { minFeeBps: Number(fast?.minimumFee ?? 0), forward: forward ? parseForwardFee(fast?.forwardFee) : null };
}

async function irisMessage(domain: number, tx: string): Promise<{ message: string; attestation: string; status: string; forwardState?: string; forwardTxHash?: string } | null> {
  const r = await fetch(`${IRIS_API}/v2/messages/${domain}?transactionHash=${tx}`, { cache: "no-store" }).catch(() => null);
  if (!r || !r.ok) return null;
  const m = (await r.json().catch(() => null))?.messages?.[0];
  return m ?? null;
}

/** Aptos → Arc/EVM. `keys` are the Aptos senders; `pairs[i].from` indexes them. */
export async function sendFromAptos(keys: AptosKeyWallet[], dst: CctpLane, pairs: BridgePair[], onRow: (i: number, s: RowState) => void): Promise<void> {
  const { s, c } = await sdk();
  const fees = await irisFees(APTOS_CCTP_DOMAIN, dst.domain, true);
  if (!fees.forward) throw new Error("Circle is not forwarding to that chain right now.");
  // Per sender: a run of sequence numbers, so one wallet's many transfers go out together.
  const seq = new Map<number, bigint>();
  await Promise.all([...new Set(pairs.map((p) => p.from))].map(async (k) => seq.set(k, BigInt((await c.getAccountInfo({ accountAddress: keys[k].address })).sequence_number))));
  const next = (k: number) => { const v = seq.get(k)!; seq.set(k, v + 1n); return v; };
  const built = await Promise.all(pairs.map(async (p, i) => {
    try {
      onRow(i, { phase: "signing" });
      const split = aptosOutSplit(p.amount, APTOS_FEE_BPS, fees.forward!.high, fees.minFeeBps);
      const w = keys[p.from];
      const txs = [];
      if (split.fee > 0n) {
        txs.push(await c.transaction.build.simple({ sender: w.address, data: { function: "0x1::primary_fungible_store::transfer", typeArguments: ["0x1::fungible_asset::Metadata"], functionArguments: [APTOS_USDC, APTOS_FEE_RECIPIENT, split.fee.toString()] }, options: { accountSequenceNumber: next(p.from), maxGasAmount: 5_000 } }));
      }
      const burn = aptosBurnScript({ amount: split.burn, destDomain: dst.domain, recipient: p.to, maxFee: split.maxFee, finality: FINALITY.fast, forward: true });
      txs.push(await c.transaction.build.simple({ sender: w.address, data: burn as never, options: { accountSequenceNumber: next(p.from), maxGasAmount: 20_000 } }));
      return { i, w, txs };
    } catch (e) { onRow(i, { phase: "failed", note: (e as Error).message }); return null; }
  }));
  await Promise.all(built.map(async (b) => {
    if (!b) return;
    try {
      const hashes = await Promise.all(b.txs.map((tx) => c.transaction.signAndSubmitTransaction({ signer: b.w.account, transaction: tx }).then((r) => r.hash)));
      const burnHash = hashes[hashes.length - 1];
      onRow(b.i, { phase: "sent", tx: burnHash });
      await Promise.all(hashes.map((h) => confirmAptosTx(APTOS_MAINNET_RPC, h)));
      onRow(b.i, { phase: "attesting", tx: burnHash });
      for (let t = 0; t < 400; t++) {
        const m = await irisMessage(APTOS_CCTP_DOMAIN, burnHash);
        const fp = forwardPhase(m?.forwardState);
        if (fp === "delivered") { onRow(b.i, { phase: "done", tx: burnHash, outTx: m?.forwardTxHash }); return; }
        if (fp === "failed") { onRow(b.i, { phase: "failed", tx: burnHash, note: "Circle could not forward it: mint it from the /bridge page." }); return; }
        await new Promise((r) => setTimeout(r, t < 20 ? 1_500 : 5_000));
      }
      onRow(b.i, { phase: "attesting", tx: burnHash, note: "still with Circle" });
    } catch (e) { onRow(b.i, { phase: "failed", note: (e as Error).message.slice(0, 160) }); }
  }));
}

function evmClients(lane: CctpLane, secret: Hex) {
  const rpc = lane.id === ARC_CHAIN_ID ? `${window.location.origin}${withBase("/api/arc/rpc")}` : lane.rpc;
  const chain = defineChain({ id: lane.id, name: lane.name, nativeCurrency: { name: "native", symbol: lane.id === ARC_CHAIN_ID ? "USDC" : "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  const account = privateKeyToAccount(secret);
  return { account, pub: createPublicClient({ chain, transport: http() }), wal: createWalletClient({ account, chain, transport: http() }) };
}

/** Arc/EVM → Aptos. `evmKeys` burn on `src`; `minter` (an Aptos key with a little APT) submits every mint. */
export async function sendToAptos(evmKeys: { secret: string }[], src: CctpLane, pairs: BridgePair[], minter: AptosKeyWallet, onRow: (i: number, s: RowState) => void): Promise<void> {
  const fees = await irisFees(src.domain, APTOS_CCTP_DOMAIN, false);
  // One sender's legs go in order (nonces); different senders in parallel.
  const bySender = new Map<number, number[]>();
  pairs.forEach((p, i) => bySender.set(p.from, [...(bySender.get(p.from) ?? []), i]));
  const burned: { i: number; hash: string }[] = [];
  await Promise.all([...bySender.entries()].map(async ([k, idx]) => {
    const { account, pub, wal } = evmClients(src, evmKeys[k].secret as Hex);
    for (const i of idx) {
      const p = pairs[i];
      try {
        onRow(i, { phase: "signing" });
        const maxFee = (p.amount * BigInt(fees.minFeeBps) + 9_999n) / 10_000n;
        const allowance = await pub.readContract({ address: src.usdc, abi: erc20Abi, functionName: "allowance", args: [account.address, CCTP_V2.tokenMessenger] });
        if (allowance < p.amount) {
          const ah = await wal.writeContract({ address: src.usdc, abi: erc20Abi, functionName: "approve", args: [CCTP_V2.tokenMessenger, p.amount] });
          await pub.waitForTransactionReceipt({ hash: ah, pollingInterval: 250 });
        }
        const h = await wal.writeContract({ address: CCTP_V2.tokenMessenger, abi: tokenMessengerV2Abi, functionName: "depositForBurn", args: [p.amount, APTOS_CCTP_DOMAIN, cctpRecipient32(p.to) as Hex, src.usdc, ("0x" + "0".repeat(64)) as Hex, maxFee, FINALITY.fast] });
        onRow(i, { phase: "sent", tx: h });
        const rc = await pub.waitForTransactionReceipt({ hash: h, pollingInterval: 250 });
        if (rc.status !== "success") throw new Error("the burn reverted");
        burned.push({ i, hash: h });
        onRow(i, { phase: "attesting", tx: h });
      } catch (e) { onRow(i, { phase: "failed", note: (e as Error).message.slice(0, 160) }); }
    }
  }));
  // Mint each as soon as Circle attests it; the minter's sequence numbers are handed out in order.
  const { c } = await sdk();
  let seq = BigInt((await c.getAccountInfo({ accountAddress: minter.address })).sequence_number);
  await Promise.all(burned.map(async ({ i, hash }) => {
    for (let t = 0; t < 400; t++) {
      const m = await irisMessage(src.domain, hash);
      if (m?.status === "complete" && m.attestation?.startsWith("0x")) {
        try {
          onRow(i, { phase: "minting", tx: hash });
          const tx = await c.transaction.build.simple({ sender: minter.address, data: aptosMintScript(m.message, m.attestation) as never, options: { accountSequenceNumber: seq++, maxGasAmount: 20_000 } });
          const r = await c.transaction.signAndSubmitTransaction({ signer: minter.account, transaction: tx });
          await confirmAptosTx(APTOS_MAINNET_RPC, r.hash);
          onRow(i, { phase: "done", tx: hash, outTx: r.hash });
        } catch (e) { onRow(i, { phase: "failed", tx: hash, note: `mint: ${(e as Error).message.slice(0, 140)}` }); }
        return;
      }
      await new Promise((r) => setTimeout(r, t < 20 ? 1_500 : 5_000));
    }
    onRow(i, { phase: "attesting", tx: hash, note: "still with Circle" });
  }));
}
