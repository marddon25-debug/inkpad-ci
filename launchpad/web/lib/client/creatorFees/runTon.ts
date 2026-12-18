"use client";
// Send the TON claim actions through TonConnect: one transaction carrying up to 4 ClaimFees messages
// (one per curve), so a single launch is one prompt and "Claim all" is one prompt per 4 launches.
import type { TonConnectUI } from "@tonconnect/ui-react";
import { claimFeesBody, type TonConfig } from "@/lib/ton/core";
import { TON_MAX_MESSAGES } from "./ton";
import { chunks, settleResults, type ClaimAction, type ClaimResult } from "./types";

type TonAction = Extract<ClaimAction, { kind: "ton" }>;

export async function runTonClaims(ui: TonConnectUI, cfg: TonConfig, actions: ClaimAction[]): Promise<ClaimResult[]> {
  const ton = actions.filter((a): a is TonAction => a.kind === "ton");
  const landed = new Map<string, string>();
  let error: string | null = null;
  if (!ui.account) error = "Connect a TON wallet first.";
  else if (ui.account.chain !== cfg.tonConnectChain) error = `Your wallet is on ${ui.account.chain === "-3" ? "testnet" : "mainnet"}; switch it to ${cfg.label}.`;
  if (!error) {
    const payload = claimFeesBody().toBoc().toString("base64");
    for (const part of chunks(ton, TON_MAX_MESSAGES)) {
      try {
        await ui.sendTransaction({
          validUntil: Math.floor(Date.now() / 1000) + 300,
          network: cfg.tonConnectChain,
          messages: part.map((a) => ({ address: a.to, amount: a.amount, payload })),
        });
        // TonConnect returns the signed message BOC, not a transaction hash: the result links the curve.
        for (const a of part) landed.set(a.id, "");
      } catch (e) {
        const m = e instanceof Error ? e.message : String(e);
        error = /reject|declin|cancel/i.test(m) ? "Cancelled in the wallet." : m || "The wallet could not send the transaction.";
        break;
      }
    }
  }
  return settleResults(ton, landed, error);
}
