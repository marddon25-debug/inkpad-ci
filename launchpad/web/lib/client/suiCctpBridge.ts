"use client";
// SUI ⇄ ARC / EVM MULTI-WALLET BRIDGE over Circle CCTP V2 (USDC; PTB builders + rules in lib/sui/cctp.ts).
// LI.FI has no Arc ⇄ Sui route; this is Circle's own bridge, the cheapest there is (no aggregator spread).
//   Sui → Arc/EVM: each Sui sender signs ONE PTB holding every transfer it makes (+ the platform fee), each burn
//     carrying Circle's Forwarding hook, so Circle mints on the destination and recipients need no gas there.
//   Arc/EVM → Sui: each EVM sender pays the platform fee and burns (nonces in a row, sent back to back); as Circle
//     attests, ONE Sui signer (pasted key or connected wallet; ~0.003 SUI per mint) mints up to 50 per PTB.
// Pasted keys stay in THIS TAB'S MEMORY only.
import { createPublicClient, createWalletClient, defineChain, encodeFunctionData, erc20Abi, http, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { getAccount, readContract, sendTransaction, switchChain, waitForTransactionReceipt } from "wagmi/actions";
import { toBase64 } from "@mysten/sui/utils";
import { withBase } from "@/lib/basePath";
import { wagmiConfig } from "@/lib/wagmi";
import { ARC_CHAIN_ID, ARC_LANE, CCTP_V2, FINALITY, IRIS_API, forwardPhase, parseForwardFee, tokenMessengerV2Abi, type CctpLane } from "@/lib/cctp";
import { CCTP_SOURCE_CHAINS } from "@/lib/generated/cctpChains";
import { bridgeFeeBps, bridgeFeeRecipient } from "@/lib/bridge/fee";
import { bridgeFeeWaived } from "@/lib/bridge/feeWaiver";
import { executeSuiTx, suiClient } from "@/lib/move/suiLaunchpad";
import { SUI_MAINNET_LP, type SuiWalletSign } from "@/lib/client/suiMultiBridge";
import { suiKeypairOf } from "@/lib/sui/bridge";
import { SUI_CCTP_DOMAIN, SUI_MINTS_PER_TX, buildSuiBurnTx, buildSuiMintTx, cctpMessageTarget, suiCctpRecipient, suiOutSplit } from "@/lib/sui/cctp";

/** Arc first, then every CCTP V2 EVM chain (Solana is not offered: its mint recipient is a token account). */
export const SUI_CCTP_LANES: CctpLane[] = [ARC_LANE, ...CCTP_SOURCE_CHAINS.filter((c) => c.id > 0)];
/** The Sui platform fee wallet (USDC), when the owner has set one; no Sui-out fee is taken without it. */
export const SUI_FEE_RECIPIENT = (process.env.NEXT_PUBLIC_SUI_FEE_RECIPIENT ?? "").trim();
export const SUI_OUT_FEE_BPS = /^0x[0-9a-fA-F]{64}$/.test(SUI_FEE_RECIPIENT) ? bridgeFeeBps() : 0;
/** Into Sui the platform fee is taken on the EVM side, in USDC, to the platform EVM fee wallet (none if unset). */
export const suiInFeeBps = () => (bridgeFeeRecipient() ? bridgeFeeBps() : 0);

export type CctpPair = { from: string; to: string; amount: bigint; key: { secret: string } | null };
export type CctpRow = { phase: "idle" | "signing" | "sent" | "attesting" | "minting" | "done" | "failed"; tx?: string; outTx?: string; note?: string; receives?: bigint };

type IrisMsg = { message: string; attestation: string; status: string; forwardState?: string; forwardTxHash?: string; decodedMessage?: { decodedMessageBody?: { mintRecipient?: string; amount?: string } } };

async function irisFees(src: number, dst: number, forward: boolean) {
  const r = await fetch(`${IRIS_API}/v2/burn/USDC/fees/${src}/${dst}${forward ? "?forward=true" : ""}`, { cache: "no-store" });
  const j = await r.json();
  if (!Array.isArray(j)) throw new Error(String(j?.error ?? "Circle fee read failed"));
  const fast = j.find((x: { finalityThreshold: number }) => x.finalityThreshold === FINALITY.fast) ?? j[0];
  return { minFeeBps: Number(fast?.minimumFee ?? 0), forward: forward ? parseForwardFee(fast?.forwardFee) : null };
}

async function irisMessages(domain: number, tx: string): Promise<IrisMsg[]> {
  const r = await fetch(`${IRIS_API}/v2/messages/${domain}?transactionHash=${tx}`, { cache: "no-store" }).catch(() => null);
  if (!r || !r.ok) return [];
  return ((await r.json().catch(() => null))?.messages ?? []) as IrisMsg[];
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errText = (e: unknown) => ((e as { shortMessage?: string }).shortMessage ?? (e as Error).message ?? String(e)).slice(0, 160);

// ── Sui → Arc / EVM ─────────────────────────────────────────────────────────────────────────

/** Every pair from Sui to `dst`. Pairs of one sender go in ONE PTB (one signature); senders run in parallel
 *  (the connected wallet: its one popup). Rows follow Circle until it has minted on the destination. */
export async function sendFromSui(dst: CctpLane, pairs: CctpPair[], onRow: (i: number, s: CctpRow) => void, suiWallet: SuiWalletSign | null): Promise<void> {
  const fees = await irisFees(SUI_CCTP_DOMAIN, dst.domain, true);
  if (!fees.forward) throw new Error(`Circle is not forwarding to ${dst.name} right now.`);
  const client = suiClient(SUI_MAINNET_LP);
  const groups = new Map<string, number[]>();
  pairs.forEach((p, i) => groups.set(p.from, [...(groups.get(p.from) ?? []), i]));
  await Promise.all([...groups.entries()].map(async ([from, idx]) => {
    const set = (s: CctpRow) => idx.forEach((i) => onRow(i, s));
    let digest = "";
    try {
      set({ phase: "signing" });
      const splits = idx.map((i) => suiOutSplit(pairs[i].amount, SUI_OUT_FEE_BPS, fees.forward!.high, fees.minFeeBps));
      const tx = buildSuiBurnTx({
        sender: from, legs: idx.map((i, k) => ({ burn: splits[k].burn, maxFee: splits[k].maxFee, recipient: pairs[i].to })),
        fee: splits.reduce((a, s) => a + s.fee, 0n), feeRecipient: SUI_OUT_FEE_BPS ? SUI_FEE_RECIPIENT : null,
        destDomain: dst.domain, finality: FINALITY.fast, forward: true,
      });
      const bytes = await tx.build({ client }); // resolves the USDC + gas and dry-runs the budget
      const key = pairs[idx[0]].key;
      if (key) {
        const kp = suiKeypairOf(key.secret);
        if (kp.toSuiAddress() !== from) throw new Error("key mismatch");
        const signed = await kp.signTransaction(bytes);
        digest = (await executeSuiTx(SUI_MAINNET_LP, signed.bytes, signed.signature)).digest;
      } else {
        if (!suiWallet) throw new Error("Connect a Sui wallet first.");
        digest = await suiWallet(from, toBase64(bytes));
      }
      idx.forEach((i, k) => onRow(i, { phase: "attesting", tx: digest, receives: splits[k].receivesAtLeast }));
    } catch (e) { set({ phase: "failed", tx: digest || undefined, note: errText(e) }); return; }
    // Circle reports one message per burn; match them to legs by recipient + amount.
    const open = new Set(idx);
    for (let t = 0; t < 400 && open.size; t++) {
      const msgs = await irisMessages(SUI_CCTP_DOMAIN, digest);
      const used = new Set<number>();
      for (const i of [...open]) {
        const want = suiCctpRecipient(pairs[i].to);
        const k = msgs.findIndex((m, n) => !used.has(n) && m.decodedMessage?.decodedMessageBody?.mintRecipient && suiCctpRecipient(m.decodedMessage.decodedMessageBody.mintRecipient) === want);
        if (k < 0) continue;
        used.add(k);
        const fp = forwardPhase(msgs[k].forwardState);
        if (fp === "delivered") { onRow(i, { phase: "done", tx: digest, outTx: msgs[k].forwardTxHash }); open.delete(i); }
        else if (fp === "failed") { onRow(i, { phase: "failed", tx: digest, note: "Circle could not forward it: mint it on the destination from the /bridge page." }); open.delete(i); }
      }
      if (open.size) await sleep(t < 40 ? 1_000 : 5_000);
    }
    open.forEach((i) => onRow(i, { phase: "attesting", tx: digest, note: "still with Circle" }));
  }));
}

// ── Arc / EVM → Sui ─────────────────────────────────────────────────────────────────────────

function laneChain(lane: CctpLane) {
  const rpc = lane.id === ARC_CHAIN_ID ? `${window.location.origin}${withBase("/api/arc/rpc")}` : lane.rpc;
  return defineChain({ id: lane.id, name: lane.name, nativeCurrency: { name: "native", symbol: lane.id === ARC_CHAIN_ID ? "USDC" : "ETH", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
}

type EvmSender = { address: Hex; read: (fn: "allowance") => Promise<bigint>; send: (to: Hex, data: Hex) => Promise<Hex>; wait: (h: Hex) => Promise<boolean> };

function keySender(lane: CctpLane, secret: string): EvmSender {
  const chain = laneChain(lane);
  const account = privateKeyToAccount(secret as Hex);
  const pub = createPublicClient({ chain, transport: http() });
  const wal = createWalletClient({ account, chain, transport: http() });
  let nonce: number | null = null;
  return {
    address: account.address,
    read: () => pub.readContract({ address: lane.usdc, abi: erc20Abi, functionName: "allowance", args: [account.address, CCTP_V2.tokenMessenger] }),
    // explicit nonces so one wallet's transactions go out back to back, not one receipt at a time
    send: async (to, data) => {
      if (nonce === null) nonce = await pub.getTransactionCount({ address: account.address, blockTag: "pending" });
      return wal.sendTransaction({ to, data, nonce: nonce++ });
    },
    wait: async (h) => (await pub.waitForTransactionReceipt({ hash: h, pollingInterval: 250 })).status === "success",
  };
}

async function walletSender(lane: CctpLane, from: string): Promise<EvmSender> {
  const acct = getAccount(wagmiConfig);
  if (acct.address?.toLowerCase() !== from.toLowerCase()) throw new Error("Your EVM wallet account changed - send again.");
  if (acct.chainId !== lane.id) await switchChain(wagmiConfig, { chainId: lane.id });
  return {
    address: acct.address as Hex,
    read: () => readContract(wagmiConfig, { chainId: lane.id, address: lane.usdc, abi: erc20Abi, functionName: "allowance", args: [acct.address as Hex, CCTP_V2.tokenMessenger] }),
    send: (to, data) => sendTransaction(wagmiConfig, { chainId: lane.id, to, data }),
    wait: async (h) => (await waitForTransactionReceipt(wagmiConfig, { chainId: lane.id, hash: h, pollingInterval: 500 })).status === "success",
  };
}

export type SuiMinter = { address: string; sign: (bytes: Uint8Array) => Promise<string> };

/** A pasted Sui key as the minter (signs + executes; returns the digest). */
export function suiKeyMinter(secret: string): SuiMinter {
  const kp = suiKeypairOf(secret);
  return { address: kp.toSuiAddress(), sign: async (bytes) => { const s = await kp.signTransaction(bytes); return (await executeSuiTx(SUI_MAINNET_LP, s.bytes, s.signature)).digest; } };
}
/** The connected Sui wallet as the minter (one popup per batch of ≤50 mints). */
export function suiWalletMinter(address: string, sign: SuiWalletSign): SuiMinter {
  return { address, sign: (bytes) => sign(address, toBase64(bytes)) };
}

/** Every pair from `src` to Sui: fee + burn per pair from each EVM sender, then batched Sui mints by `minter`. */
export async function sendToSui(src: CctpLane, pairs: CctpPair[], minter: SuiMinter, onRow: (i: number, s: CctpRow) => void): Promise<void> {
  const fees = await irisFees(src.domain, SUI_CCTP_DOMAIN, false);
  const feeBps = suiInFeeBps();
  const feeTo = bridgeFeeRecipient();
  const groups = new Map<string, number[]>();
  pairs.forEach((p, i) => groups.set(p.from.toLowerCase(), [...(groups.get(p.from.toLowerCase()) ?? []), i]));
  const burned: { i: number; hash: Hex }[] = [];

  await Promise.all([...groups.values()].map(async (idx) => {
    let s: EvmSender;
    try {
      const k = pairs[idx[0]].key;
      s = k ? keySender(src, k.secret) : await walletSender(src, pairs[idx[0]].from);
      if (s.address.toLowerCase() !== pairs[idx[0]].from.toLowerCase()) throw new Error("key mismatch");
    } catch (e) { idx.forEach((i) => onRow(i, { phase: "failed", note: errText(e) })); return; }
    const plan = idx.map((i) => {
      const fee = feeBps > 0 && !bridgeFeeWaived(pairs[i].from) ? (pairs[i].amount * BigInt(feeBps) + 9_999n) / 10_000n : 0n; // owner's wallets: free
      const burn = pairs[i].amount - fee;
      const maxFee = (burn * BigInt(Math.round(fees.minFeeBps * 100)) + 999_999n) / 1_000_000n;
      return { i, fee, burn, maxFee };
    });
    try {
      idx.forEach((i) => onRow(i, { phase: "signing" }));
      const need = plan.reduce((a, p) => a + p.burn, 0n);
      if ((await s.read("allowance")) < need) {
        const ah = await s.send(src.usdc, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [CCTP_V2.tokenMessenger, need] }));
        if (!(await s.wait(ah))) throw new Error("the USDC approval reverted");
      }
    } catch (e) { idx.forEach((i) => onRow(i, { phase: "failed", note: errText(e) })); return; }
    const sent: { i: number; hash: Hex; feeHash?: Hex }[] = [];
    for (const p of plan) {
      try {
        const feeHash = p.fee > 0n ? await s.send(src.usdc, encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [feeTo!, p.fee] })) : undefined;
        const hash = await s.send(CCTP_V2.tokenMessenger, encodeFunctionData({
          abi: tokenMessengerV2Abi, functionName: "depositForBurn",
          args: [p.burn, SUI_CCTP_DOMAIN, suiCctpRecipient(pairs[p.i].to) as Hex, src.usdc, ("0x" + "0".repeat(64)) as Hex, p.maxFee, FINALITY.fast],
        }));
        onRow(p.i, { phase: "sent", tx: hash, receives: p.burn - p.maxFee });
        sent.push({ i: p.i, hash, feeHash });
      } catch (e) { onRow(p.i, { phase: "failed", note: errText(e) }); }
    }
    await Promise.all(sent.map(async (x) => {
      try {
        if (!(await s.wait(x.hash))) throw new Error("the burn reverted");
        if (x.feeHash && !(await s.wait(x.feeHash))) throw new Error("the fee transfer reverted");
        burned.push({ i: x.i, hash: x.hash });
        onRow(x.i, { phase: "attesting", tx: x.hash });
      } catch (e) { onRow(x.i, { phase: "failed", tx: x.hash, note: errText(e) }); }
    }));
  }));

  // Mint as Circle attests: every ready message goes into one PTB (≤50 each); the rest wait for the next pass.
  let open = burned.slice();
  for (let t = 0; t < 400 && open.length; t++) {
    const ready: { i: number; hash: Hex; message: string; attestation: string }[] = [];
    await Promise.all(open.map(async (b) => {
      const m = (await irisMessages(src.domain, b.hash))[0];
      if (m?.status === "complete" && m.attestation?.startsWith("0x") && m.message?.startsWith("0x")) {
        const tgt = cctpMessageTarget(m.message);
        if (tgt.destDomain === SUI_CCTP_DOMAIN && tgt.recipient === suiCctpRecipient(pairs[b.i].to)) ready.push({ ...b, message: m.message, attestation: m.attestation });
        else { onRow(b.i, { phase: "failed", tx: b.hash, note: "Circle's message does not match this transfer" }); open = open.filter((o) => o !== b); }
      }
    }));
    for (let k = 0; k < ready.length; k += SUI_MINTS_PER_TX) {
      const batch = ready.slice(k, k + SUI_MINTS_PER_TX);
      batch.forEach((b) => onRow(b.i, { phase: "minting", tx: b.hash }));
      try {
        const bytes = await buildSuiMintTx(minter.address, batch).build({ client: suiClient(SUI_MAINNET_LP) });
        const digest = await minter.sign(bytes);
        batch.forEach((b) => onRow(b.i, { phase: "done", tx: b.hash, outTx: digest }));
      } catch (e) { batch.forEach((b) => onRow(b.i, { phase: "failed", tx: b.hash, note: `mint: ${errText(e)} (the burn is safe: mint it again from here or /bridge)` })); }
      open = open.filter((o) => !batch.some((b) => b.hash === o.hash));
    }
    if (open.length) await sleep(t < 40 ? 1_000 : 5_000);
  }
  open.forEach((b) => onRow(b.i, { phase: "attesting", tx: b.hash, note: "still with Circle" }));
}

/** Recovery: mint one attested Arc/EVM → Sui burn by its source tx hash (any Sui signer may submit it). */
export async function mintPendingToSui(src: CctpLane, hash: string, minter: SuiMinter): Promise<string> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) throw new Error("Paste the burn's transaction hash (0x + 64 hex).");
  const ready = (await irisMessages(src.domain, hash)).filter((m) => m.status === "complete" && m.attestation?.startsWith("0x") && cctpMessageTarget(m.message).destDomain === SUI_CCTP_DOMAIN);
  if (!ready.length) throw new Error(`Circle has no attested Sui transfer for that ${src.name} transaction yet.`);
  const bytes = await buildSuiMintTx(minter.address, ready.slice(0, SUI_MINTS_PER_TX)).build({ client: suiClient(SUI_MAINNET_LP) });
  return minter.sign(bytes);
}
