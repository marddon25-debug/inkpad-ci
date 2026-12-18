"use client";
// APTOS WALLET BUNDLE (browser side; the math is lib/move/aptosWalletBundle.ts). Wallet keys pasted by the user live
// in THIS TAB'S MEMORY only: never stored, never sent anywhere. Each wallet signs its own leg locally; every leg is
// built and signed first, then ALL are submitted at the same moment, and each is confirmed with a 250 ms watch.
//   - Cheapest gas: the network's lowest price (estimate_gas_price `deprioritized`, the 100-octa floor) and a
//     max_gas_amount from a simulation of the first leg x1.5, not the 200k default that strands small wallets.
//   - Fee payer: optionally ONE wallet pays the gas of every leg (Aptos sponsored transactions), so wallets holding
//     only tokens can still sell.
//   - One transaction: a buy run can instead go out as ONE bundle_buy, paid by one wallet for all of them.
import type { Account as AptosAccount } from "@aptos-labs/ts-sdk";
import { aptosAddress, aptosAppFeeBps, aptosCalls, confirmAptosTx, explainAptosAbort, type AptosLaunchpadConfig } from "@/lib/move/aptosLaunchpad";
import { aptosBundleBuyCall, aptosBundleGasLimit, aptosMarketLive } from "@/lib/move/aptosBundle";
import { aptosKeyHex, aptosLegQuotes } from "@/lib/move/aptosWalletBundle";
import { aptosDropPending, aptosShowCommitted, aptosShowPending } from "@/lib/client/aptosLive";

/** Plain words for what the SDK throws (a 429 arrives as "Unexpected token 'P', "Per anonym"... is not valid JSON"). */
export function aptosRunError(e: unknown): string {
  const t = String((e as Error)?.message ?? e);
  if (/Per anonym|rate limit|429/i.test(t)) return "The Aptos node is rate-limiting this network address. Wait a minute and try again.";
  return explainAptosAbort(e);
}

export interface AptosKeyWallet { address: string; account: AptosAccount }
export type LegPhase = "idle" | "signing" | "sent" | "done" | "failed";
export interface LegState { phase: LegPhase; hash?: string; note?: string; ms?: number }

async function sdk() { return import("@aptos-labs/ts-sdk"); }
const clients = new Map<string, unknown>();
async function client(rpcUrl: string) {
  const s = await sdk();
  let c = clients.get(rpcUrl) as InstanceType<typeof s.Aptos> | undefined;
  if (!c) { c = new s.Aptos(new s.AptosConfig({ network: s.Network.CUSTOM, fullnode: rpcUrl })); clients.set(rpcUrl, c); }
  return { s, c };
}

/** Keys, one per line. Duplicates and wrong formats are reported, never guessed. */
export async function parseAptosKeys(text: string): Promise<{ wallets: AptosKeyWallet[]; errors: string[] }> {
  const { Account, Ed25519PrivateKey } = await sdk();
  const wallets: AptosKeyWallet[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const [n, line] of text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).entries()) {
    const hex = aptosKeyHex(line.split(/[\s,;]+/)[0]);
    if (!hex) { errors.push(`line ${n + 1}: not an Aptos private key (0x + 64 hex)`); continue; }
    try {
      const account = Account.fromPrivateKey({ privateKey: new Ed25519PrivateKey(hex, false) });
      const address = aptosAddress(account.accountAddress.toString());
      if (seen.has(address)) { errors.push(`line ${n + 1}: duplicate wallet`); continue; }
      seen.add(address);
      wallets.push({ address, account });
    } catch (e) { errors.push(`line ${n + 1}: ${(e as Error).message}`); }
  }
  return { wallets, errors };
}

async function view(rpcUrl: string, fn: string, typeArgs: string[], args: string[]): Promise<bigint | null> {
  try {
    const r = await fetch(`${rpcUrl.replace(/\/$/, "")}/view`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ function: fn, type_arguments: typeArgs, arguments: args }), signal: AbortSignal.timeout(8000) });
    const j = await r.json();
    return r.ok && Array.isArray(j) ? BigInt(String(j[0])) : null;
  } catch { return null; }
}

/** APT and token balances of each wallet (null = unread, never 0). */
export async function aptosBalances(rpcUrl: string, token: string, addrs: string[]): Promise<{ apt: bigint | null; token: bigint | null }[]> {
  const out: { apt: bigint | null; token: bigint | null }[] = [];
  for (let i = 0; i < addrs.length; i += 8) {
    out.push(...await Promise.all(addrs.slice(i, i + 8).map(async (a) => {
      const [apt, tok] = await Promise.all([
        view(rpcUrl, "0x1::coin::balance", ["0x1::aptos_coin::AptosCoin"], [a]),
        view(rpcUrl, "0x1::primary_fungible_store::balance", ["0x1::fungible_asset::Metadata"], [a, token]),
      ]);
      return { apt, token: tok };
    })));
  }
  return out;
}

/** The lowest gas price the network takes right now (octas per unit). */
export async function aptosCheapestGasPrice(rpcUrl: string): Promise<number> {
  try {
    const j = await (await fetch(`${rpcUrl.replace(/\/$/, "")}/estimate_gas_price`, { signal: AbortSignal.timeout(5000) })).json();
    return Math.max(100, Number(j?.deprioritized_gas_estimate ?? j?.gas_estimate ?? 100));
  } catch { return 100; }
}

export interface RunPlan {
  side: "buy" | "sell";
  /** One per wallet: octas to spend (buy) or token base units to sell; 0 = skip that wallet. */
  amounts: bigint[];
  slippageBps: number;
  /** Index of the wallet that pays every leg's gas, or null (each pays its own). */
  feePayer: number | null;
  /** Buy only: one bundle_buy from wallet `feePayer ?? 0` for every wallet. */
  oneTx?: boolean;
}

/** Send the run. Resolves when every leg is settled; `onLeg` reports each one. Returns the wall time in ms. */
export async function runAptosBundle(cfg: AptosLaunchpadConfig, token: string, wallets: AptosKeyWallet[], plan: RunPlan, onLeg: (i: number, s: LegState) => void): Promise<number> {
  const t0 = performance.now();
  const { c } = await client(cfg.rpcUrl);
  const idx = plan.amounts.map((a, i) => (a > 0n ? i : -1)).filter((i) => i >= 0);
  if (!idx.length) throw new Error("Nothing to trade: set an amount for at least one wallet.");
  const [live, gasUnitPrice] = await Promise.all([aptosMarketLive(cfg, token), aptosCheapestGasPrice(cfg.rpcUrl)]);
  // The app fee (mainnet module only) rides inside every call, as on the main trade panel.
  const appBps = aptosAppFeeBps(cfg);
  const quotes = aptosLegQuotes(plan.side, live, idx.map((i) => plan.amounts[i]), plan.slippageBps, 0n, appBps);
  quotes.forEach((q, k) => { if (q.min <= 0n) throw new Error(`Wallet ${idx[k] + 1}: too small to trade at this slippage.`); });

  if (plan.side === "buy" && plan.oneTx) {
    const payerI = plan.feePayer ?? idx[0];
    const payer = wallets[payerI];
    const legs = idx.map((i, k) => ({ recipient: wallets[i].address, octas: plan.amounts[i], minTokensOut: quotes[k].min }));
    // One transaction runs the legs in order; the order-safe minimums above are simply looser.
    const data = aptosBundleBuyCall(cfg, token, legs, undefined, appBps);
    idx.forEach((i) => onLeg(i, { phase: "signing" }));
    const tx = await c.transaction.build.simple({ sender: payer.account.accountAddress, data: data as never, options: { gasUnitPrice, maxGasAmount: aptosBundleGasLimit("bulk", legs.length) } });
    const res = await c.transaction.signAndSubmitTransaction({ signer: payer.account, transaction: tx });
    idx.forEach((i) => onLeg(i, { phase: "sent", hash: res.hash }));
    try {
      const done = await confirmAptosTx(cfg.rpcUrl, res.hash);
      aptosShowCommitted(cfg, token, done);
      const ms = Math.round(performance.now() - t0);
      idx.forEach((i) => onLeg(i, { phase: "done", hash: res.hash, ms }));
    } catch (e) {
      idx.forEach((i) => onLeg(i, { phase: "failed", hash: res.hash, note: aptosRunError(e) }));
    }
    return Math.round(performance.now() - t0);
  }

  const call = (i: number, k: number) => (plan.side === "buy"
    ? (appBps ? aptosCalls.buyApp(cfg, token, plan.amounts[i], quotes[k].min, appBps) : aptosCalls.buy(cfg, token, plan.amounts[i], quotes[k].min))
    : (appBps ? aptosCalls.sellApp(cfg, token, plan.amounts[i], quotes[k].min, appBps) : aptosCalls.sell(cfg, token, plan.amounts[i], quotes[k].min)));
  const sponsor = plan.feePayer !== null ? wallets[plan.feePayer] : null;
  // Gas from one simulation (x1.5), the same for every leg (each leg is the same call on a fresh or known store).
  let maxGasAmount = 20_000;
  try {
    const first = idx[0];
    const probe = await c.transaction.build.simple({ sender: wallets[first].account.accountAddress, data: call(first, 0) as never, options: { gasUnitPrice, maxGasAmount } });
    const [sim] = await c.transaction.simulate.simple({ signerPublicKey: wallets[first].account.publicKey, transaction: probe });
    if (sim?.success) maxGasAmount = Math.max(2_000, Math.ceil(Number(sim.gas_used) * 1.5));
  } catch { /* keep the cap */ }

  // Build + sign every leg first, then submit them all at once.
  const signed = await Promise.all(idx.map(async (i, k) => {
    onLeg(i, { phase: "signing" });
    try {
      const w = wallets[i];
      const tx = await c.transaction.build.simple({ sender: w.account.accountAddress, data: call(i, k) as never, withFeePayer: !!sponsor, options: { gasUnitPrice, maxGasAmount } });
      const senderAuthenticator = c.transaction.sign({ signer: w.account, transaction: tx });
      const feePayerAuthenticator = sponsor ? c.transaction.signAsFeePayer({ signer: sponsor.account, transaction: tx }) : undefined;
      return { i, k, tx, senderAuthenticator, feePayerAuthenticator };
    } catch (e) { onLeg(i, { phase: "failed", note: aptosRunError(e) }); return null; }
  }));
  await Promise.all(signed.map(async (s) => {
    if (!s) return;
    let hash = "";
    try {
      const res = await c.transaction.submit.simple({ transaction: s.tx, senderAuthenticator: s.senderAuthenticator, ...(s.feePayerAuthenticator ? { feePayerAuthenticator: s.feePayerAuthenticator } : {}) });
      hash = res.hash;
      onLeg(s.i, { phase: "sent", hash });
      const q = quotes[s.k];
      aptosShowPending(cfg, token, plan.side === "buy"
        ? { side: "buy", native: q.used, tokens: q.best, trader: wallets[s.i].address, hash, graduated: live.graduated }
        : { side: "sell", native: q.best, tokens: plan.amounts[s.i], trader: wallets[s.i].address, hash, graduated: live.graduated });
      const done = await confirmAptosTx(cfg.rpcUrl, hash);
      aptosShowCommitted(cfg, token, done);
      onLeg(s.i, { phase: "done", hash, ms: Math.round(performance.now() - t0) });
    } catch (e) {
      if (hash) aptosDropPending(token, hash);
      onLeg(s.i, { phase: "failed", hash: hash || undefined, note: aptosRunError(e) });
    }
  }));
  return Math.round(performance.now() - t0);
}
