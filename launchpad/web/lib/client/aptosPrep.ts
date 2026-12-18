"use client";
// APTOS PRE-SIMULATION (when the pointer reaches Buy / Sell): the exact entry call is built and simulated against the
// chain's current state with the wallet's public key, before the wallet is even opened. An abort (slippage, launch
// rules, balance) is shown on the button instead of after a signature; a clean simulation also tells the real gas
// used, so the wallet is offered a tight max_gas_amount (simulated x1.5) instead of the 200k-unit default.
// Best effort: wallets whose public key the SDK cannot use for simulation (keyless, multi-key) just skip it.
import type { InputGenerateTransactionPayloadData } from "@aptos-labs/ts-sdk";

type Net = "mainnet" | "testnet" | "devnet";
export interface AptosPrep { ok: boolean; gasUsed: number; maxGas: number; error?: string; at: number }

const clients = new Map<string, unknown>();
async function client(network: Net) {
  const sdk = await import("@aptos-labs/ts-sdk");
  let c = clients.get(network) as InstanceType<typeof sdk.Aptos> | undefined;
  if (!c) { c = new sdk.Aptos(new sdk.AptosConfig({ network: network as never })); clients.set(network, c); }
  return { sdk, c };
}

/** Simulate `data` from `sender`. Null when it could not be simulated (no usable public key, node down). */
export async function aptosPresimulate(network: Net, sender: string, publicKey: unknown, data: InputGenerateTransactionPayloadData): Promise<AptosPrep | null> {
  try {
    const { sdk, c } = await client(network);
    const hex = typeof publicKey === "string" ? publicKey : typeof (publicKey as { toString?: () => string })?.toString === "function" ? String(publicKey) : "";
    if (!/^0x[0-9a-fA-F]{64}$/.test(hex)) return null; // ed25519 only
    const signerPublicKey = new sdk.Ed25519PublicKey(hex);
    const transaction = await c.transaction.build.simple({ sender, data, options: { maxGasAmount: 200_000 } });
    const [r] = await c.transaction.simulate.simple({ signerPublicKey, transaction, options: { estimateGasUnitPrice: true } });
    const gasUsed = Number(r?.gas_used ?? 0);
    const maxGas = Math.max(2_000, Math.ceil(gasUsed * 1.5));
    return r?.success ? { ok: true, gasUsed, maxGas, at: Date.now() } : { ok: false, gasUsed, maxGas, error: String(r?.vm_status ?? "simulation failed"), at: Date.now() };
  } catch {
    return null;
  }
}
