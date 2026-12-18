"use client";
// Send a UniPad TON message through TonConnect and report it in plain words.
import type { TonConnectUI } from "@tonconnect/ui-react";
import type { Cell } from "@ton/core";
import type { TonConfig } from "@/lib/ton/core";

export async function tonSend(ui: TonConnectUI, cfg: TonConfig, to: string, amount: bigint, body: Cell): Promise<string> {
  if (!ui.account) throw new Error("Connect a TON wallet first.");
  if (ui.account.chain !== cfg.tonConnectChain) throw new Error(`Your wallet is on ${ui.account.chain === "-3" ? "testnet" : "mainnet"}; switch it to ${cfg.label}.`);
  try {
    const r = await ui.sendTransaction({
      validUntil: Math.floor(Date.now() / 1000) + 300,
      network: cfg.tonConnectChain,
      messages: [{ address: to, amount: amount.toString(), payload: body.toBoc().toString("base64") }],
    });
    return r.boc;
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    if (/reject|declin|cancel/i.test(m)) throw new Error("You declined the transaction in your wallet.");
    throw new Error(m || "The wallet could not send the transaction.");
  }
}

/** Parse a decimal TON string to nanoTON (null when invalid). */
export function parseTon(s: string, decimals = 9): bigint | null {
  const t = s.trim();
  if (!/^\d*(\.\d*)?$/.test(t) || t === "" || t === ".") return null;
  const [i, f = ""] = t.split(".");
  if (f.length > decimals) return null;
  return BigInt(i || "0") * 10n ** BigInt(decimals) + BigInt((f + "0".repeat(decimals)).slice(0, decimals) || "0");
}
