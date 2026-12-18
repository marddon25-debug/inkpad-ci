"use client";
// IMPORTED-WALLET BUNDLES ON STARKNET, in as few transactions as the chain allows (Arc's one-tx bundle, the
// Starknet way): every wallet signs its own trade as a SNIP-9 outside execution (keys stay in this tab, in
// memory) and the FIRST wallet of each chunk submits the chunk as ONE multicall, its own trade included, paying
// the gas for all of them. No contract of ours, no approval step, no custody: each inner call runs as the
// wallet that signed it, so every wallet pays its own STRK (buys) or sells its own tokens and receives the
// proceeds itself. A chunk is all-or-nothing (it simulates first). Only a chunk whose dry run is refused (an
// account that can't execute from outside, undeployed, an old class) falls back to each wallet sending its own
// transaction, in list order; a chunk whose SEND failed is never re-sent (it may have landed).
import { withBase } from "@/lib/basePath";
import { waitStarknetTx } from "@/lib/client/starknetTx";
import { kickTrades, postOptimisticTrades } from "@/lib/client/liveTrades";

export type SnCall = { contract_address: string; entry_point: string; calldata: string[] };
export interface BundleLeg {
  addr: string;
  key: string;
  calls: SnCall[];
  /** what the plan expects, for the chart row shown at broadcast */
  strk: number;
  tokens: number;
}
export type LegState = "signing" | "landing" | "done" | `failed: ${string}`;

/** Wallets per transaction. Each outside execution carries its calls + a 2-felt signature and echoes events;
 *  20 stays far below Starknet's calldata/event caps (a 200-wallet curve bundle measured 1,046 felts). */
export const SNIP9_PER_TX = 20;

const toStarknetJs = (c: SnCall) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata });
const randomNonce = () => "0x" + Array.from(crypto.getRandomValues(new Uint8Array(31)), (b) => b.toString(16).padStart(2, "0")).join("");

async function sdk() {
  const s = await import("starknet");
  const provider = new s.RpcProvider({ nodeUrl: new URL(withBase("/api/starknet/rpc"), window.location.href).toString(), chainId: s.constants.StarknetChainId.SN_MAIN });
  return { s, provider, account: (addr: string, key: string) => new s.Account({ provider, address: addr, signer: key }) };
}

/**
 * Runs the legs: chunks of SNIP9_PER_TX, in order (each chunk has its own submitter).
 * `onLeg(i, state, tx)` reports each wallet. Resolves with each leg's final state.
 */
export async function runSnip9Bundle(token: string, side: "buy" | "sell", legs: BundleLeg[], onLeg: (i: number, state: LegState, tx?: string) => void): Promise<{ oneTx: number; single: number; failed: number }> {
  const { s, account } = await sdk();
  const now = Math.floor(Date.now() / 1000);
  const stats = { oneTx: 0, single: 0, failed: 0 };
  const row = (l: BundleLeg, tx: string) => ({ time: Math.floor(Date.now() / 1000), side, priceBase: l.tokens > 0 ? l.strk / l.tokens : 0, baseAmount: l.strk, tokenAmount: l.tokens, trader: l.addr, txHash: tx, venue: "pool" as const });

  // one wallet, its own transaction
  const single = async (i: number) => {
    const l = legs[i];
    try {
      onLeg(i, "signing");
      const r = await account(l.addr, l.key).execute(l.calls.map(toStarknetJs), { tip: 0n });
      onLeg(i, "landing", r.transaction_hash);
      const rc = await waitStarknetTx(r.transaction_hash);
      if (rc.state !== "succeeded") throw new Error(rc.reason ?? rc.state);
      // on the tape only now that its receipt says it landed (owner rule: "sent" is a status, never a row)
      postOptimisticTrades(token, [row(l, r.transaction_hash)]);
      onLeg(i, "done", r.transaction_hash);
      stats.single++;
    } catch (e) {
      onLeg(i, `failed: ${String((e as Error)?.message ?? e).slice(0, 90)}`);
      stats.failed++;
    }
  };

  const chunks: number[][] = [];
  for (let i = 0; i < legs.length; i += SNIP9_PER_TX) chunks.push(legs.slice(i, i + SNIP9_PER_TX).map((_, k) => i + k));

  // Chunks one after another (each sent once the one before is pre-confirmed): every wallet's floor allows
  // for the bundle's own price move BEFORE it, which holds only if they land in list order.
  for (const ix of chunks) {
    if (ix.length === 1) { await single(ix[0]); continue; }
    const [lead, ...rest] = ix;
    const submitter = account(legs[lead].addr, legs[lead].key);
    ix.forEach((i) => onLeg(i, "signing"));
    let calls: Parameters<typeof submitter.execute>[0];
    try {
      // every other wallet signs its trade for the submitter (local signing: no round trip); valid 2 minutes
      const outside = await Promise.all(rest.map((i) => account(legs[i].addr, legs[i].key).getOutsideTransaction(
        { caller: legs[lead].addr, execute_after: now - 300, execute_before: Math.floor(Date.now() / 1000) + 120 }, legs[i].calls.map(toStarknetJs), s.OutsideExecutionVersion.V2, randomNonce())));
      calls = [...legs[lead].calls.map(toStarknetJs), ...s.outsideExecution.buildExecuteFromOutsideCall(outside)];
      // the dry run, on its own: ONLY a chunk refused here falls back to one transaction per wallet
      await submitter.estimateInvokeFee(calls, { tip: 0n }); // no tip given = starknet.js downloads 2 full blocks for tip stats
    } catch {
      for (const i of ix) await single(i);
      continue;
    }
    let hash = "";
    try {
      const r = await submitter.execute(calls, { tip: 0n });
      hash = r.transaction_hash;
    } catch (e) {
      // The send itself failed: it may still have reached a node, so NOTHING is re-sent (a retry could trade
      // these wallets twice). The wallets' activity on an explorer tells.
      ix.forEach((i) => onLeg(i, `failed: send unconfirmed (${String((e as Error)?.message ?? e).slice(0, 50)}), check the wallet before retrying`));
      stats.failed += ix.length;
      continue;
    }
    ix.forEach((i) => onLeg(i, "landing", hash));
    const rc = await waitStarknetTx(hash);
    if (rc.state === "succeeded") { postOptimisticTrades(token, ix.map((i) => row(legs[i], hash))); ix.forEach((i) => onLeg(i, "done", hash)); stats.oneTx += ix.length; continue; }
    ix.forEach((i) => onLeg(i, rc.state === "reverted" ? `failed: reverted (${String(rc.reason ?? "").slice(0, 60)})` : "failed: still pending", hash));
    stats.failed += ix.length;
  }
  kickTrades();
  return stats;
}
