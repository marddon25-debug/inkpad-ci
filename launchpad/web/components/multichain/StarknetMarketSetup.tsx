"use client";
// Token page, a multi-chain token's Starknet member: trading on Starknet, set up automatically
// (lib/multichain/starknetSetup.ts). Everyone sees the setup's progress; the creator, before it starts, sees the all-in
// cost (inventory both sides, gas, the price feed, the move) and pays it in one USDC transfer on the home chain. The
// server then does every step from the platform's own keys; the market stays paused until the keeper's price is live.
import { useCallback, useEffect, useState } from "react";
import { erc20Abi, type Address } from "viem";
import { signMessage, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import { fmtUsd } from "@/lib/format";
import { useToast } from "@/components/Toast";
import { visibleInterval } from "@/lib/client/visibleInterval";
import { loadChosenFee } from "@/lib/multichain/rollout";
import { NO_EXTRA_FEE } from "@/lib/multichain/marketFee";
import {
  DEFAULT_INVENTORY_USD, DEFAULT_PUSH_DAYS, MIN_INVENTORY_USD, PUSH_DAYS_CHOICES, SETUP_STEPS, SETUP_STEP_LABEL, nextSetupStep, setupMessage, setupStatus,
  type SetupJob, type SetupQuote, type SetupRequestFields,
} from "@/lib/multichain/starknetSetup";

const USDC = "0x3600000000000000000000000000000000000000" as Address; // Arc's USDC ERC-20 interface (6 dp)
const isRejection = (e: unknown) => /reject|denied|cancel|abort/i.test(String((e as Error)?.message));
// a payment that landed but whose setup request didn't (closed tab, declined signature, server error): kept to retry
const paidKey = (home: number, token: string) => `unipad:multichain:setup-paid:v1:${home}:${token.toLowerCase()}`;
const readPaid = (home: number, token: string): SetupRequestFields | null => { try { return JSON.parse(localStorage.getItem(paidKey(home, token)) ?? "null"); } catch { return null; } };
const writePaid = (home: number, token: string, v: SetupRequestFields | null) => { try { if (v) localStorage.setItem(paidKey(home, token), JSON.stringify(v)); else localStorage.removeItem(paidKey(home, token)); } catch { /* ignore */ } };

export function StarknetMarketSetup(p: {
  net: "mainnet" | "testnet"; home: number; token: string; copy: string; manager: boolean; evmAddress?: Address; snAddress?: string;
}) {
  const toast = useToast();
  const [job, setJob] = useState<SetupJob | null | undefined>(undefined);
  const [quote, setQuote] = useState<{ quote: SetupQuote; payTo: Address } | null>(null);
  const [quoteErr, setQuoteErr] = useState("");
  const [inventoryUsd, setInventoryUsd] = useState(DEFAULT_INVENTORY_USD);
  const [pushDays, setPushDays] = useState<number>(DEFAULT_PUSH_DAYS);
  const [busy, setBusy] = useState("");
  const qs = `net=${p.net}&home=${p.home}&token=${p.token}`;

  const loadJob = useCallback(async () => {
    const j = await fetch(withBase(`/api/multichain/starknet/setup?${qs}`), { cache: "no-store" }).then((r) => r.json()).catch(() => null);
    setJob(j ? (j.job as SetupJob | null) : null);
  }, [qs]);
  useEffect(() => { void loadJob(); const id = visibleInterval(() => void loadJob(), 8_000); return () => clearInterval(id); }, [loadJob]);

  useEffect(() => {
    if (!p.manager || job) return;
    let stop = false;
    const t = setTimeout(async () => {
      const r = await fetch(withBase(`/api/multichain/starknet/setup?quote=1&net=${p.net}&inventoryUsd=${inventoryUsd}&pushDays=${pushDays}`), { cache: "no-store" }).then((x) => x.json()).catch(() => null);
      if (stop) return;
      if (r?.quote && r.payTo) { setQuote(r); setQuoteErr(""); } else { setQuote(null); setQuoteErr(r?.error ?? "No quote right now."); }
    }, 400);
    return () => { stop = true; clearTimeout(t); };
  }, [p.manager, p.net, job, inventoryUsd, pushDays]);

  /** Sign the request with the creator's wallet and start the setup (the server checks the signature and the payment). */
  async function start(req: SetupRequestFields) {
    if (!p.evmAddress) return;
    setBusy("Sign the setup request in your wallet…");
    const signature = await signMessage(wagmiConfig, { account: p.evmAddress, message: setupMessage(req) });
    setBusy("Starting the setup…");
    const r = await fetch(withBase("/api/multichain/starknet/setup"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...req, signature }) }).then((x) => x.json());
    if (r.error) throw new Error(r.error);
    writePaid(p.home, p.token, null);
    setJob(r.job);
    toast({ kind: "ok", text: "Paid: Starknet trading is being set up" });
  }

  async function payAndStart() {
    if (!quote || !p.evmAddress || !p.snAddress || busy) return;
    try {
      setBusy("Confirm the USDC payment in your wallet…");
      const h = await writeContract(wagmiConfig, { chainId: p.home, account: p.evmAddress, address: USDC, abi: erc20Abi, functionName: "transfer", args: [quote.payTo, BigInt(quote.quote.usdc6)] } as Parameters<typeof writeContract>[1]);
      const req: SetupRequestFields = {
        net: p.net, token: p.token.toLowerCase(), copy: p.copy, creatorStarknet: p.snAddress, payTx: h,
        fee: loadChosenFee(p.home, p.token) ?? NO_EXTRA_FEE, inventoryUsd: quote.quote.inventoryUsd, pushDays: quote.quote.pushDays,
      };
      writePaid(p.home, p.token, req); // from here on the payment is never lost: a failed start can be retried
      setBusy("Waiting for the payment to land…");
      const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: p.home, hash: h });
      if (rc.status !== "success") { writePaid(p.home, p.token, null); throw new Error("The payment failed."); }
      await start(req);
    } catch (e) {
      if (!isRejection(e)) toast({ kind: "err", text: (e as Error).message });
    } finally { setBusy(""); }
  }

  async function retry() {
    const req = readPaid(p.home, p.token);
    if (!req || busy) return;
    try { await start(req); } catch (e) { if (!isRejection(e)) toast({ kind: "err", text: (e as Error).message }); } finally { setBusy(""); }
  }

  if (job === undefined) return null;
  if (job) {
    const st = setupStatus(job);
    const next = nextSetupStep(job);
    return (
      <div className="space-y-1 rounded-lg border border-white/[0.07] bg-black/20 p-2" data-testid="starknet-setup">
        <div className="flex justify-between">
          <span className="font-semibold">Trading on Starknet</span>
          <span className={st === "done" ? "text-up" : st === "failed" ? "text-warn" : "text-acc"}>{st === "done" ? "live" : st === "failed" ? "paused: retrying" : "setting up…"}</span>
        </div>
        <ol className="space-y-0.5">
          {SETUP_STEPS.map((s) => {
            const x = job.steps[s];
            return (
              <li key={s} className="flex justify-between gap-2">
                <span className={x.state === "done" ? "text-fg" : "text-mut"}>{x.state === "done" ? "✓" : s === next ? "…" : "·"} {SETUP_STEP_LABEL[s]}</span>
                {x.error ? <span className="truncate text-warn" title={x.error}>{x.error}</span> : x.note ? <span className="text-mut">{x.note}</span> : null}
              </li>
            );
          })}
        </ol>
        {st !== "done" && <p className="text-mut">Trading here stays paused until every step is done and the price feed is live. Nothing is half-open.</p>}
      </div>
    );
  }
  if (!p.manager) return null;
  const pending = typeof window !== "undefined" ? readPaid(p.home, p.token) : null;
  if (pending) {
    return (
      <div className="space-y-1.5 rounded-lg border border-acc/20 bg-acc/[0.04] p-2">
        <span className="font-semibold">Your payment is in; the setup hasn&apos;t started yet</span>
        <button type="button" className="btn-primary w-full" disabled={!!busy || !p.evmAddress} onClick={() => void retry()}>{busy || "Start the Starknet setup (sign once)"}</button>
        <p className="font-mono text-mut">{pending.payTx.slice(0, 10)}…{pending.payTx.slice(-6)}</p>
      </div>
    );
  }
  return (
    <div className="space-y-1.5 rounded-lg border border-acc/20 bg-acc/[0.04] p-2" data-testid="starknet-setup-quote">
      <span className="font-semibold">Open trading on Starknet</span>
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1">Inventory a side $
          <input className="input w-20 py-0.5 text-right font-mono" inputMode="decimal" defaultValue={DEFAULT_INVENTORY_USD} aria-label="Inventory per side, USD"
            onChange={(e) => { const v = Number(e.target.value); if (v >= MIN_INVENTORY_USD) setInventoryUsd(v); }} />
        </label>
        <label className="flex items-center gap-1">Price feed
          <select className="input py-0.5 text-xs" value={pushDays} onChange={(e) => setPushDays(Number(e.target.value))} aria-label="Price feed days">
            {PUSH_DAYS_CHOICES.map((d) => <option key={d} value={d}>{d} days</option>)}
          </select>
        </label>
      </div>
      {quote ? (
        <div className="space-y-0.5">
          {quote.quote.lines.map((l) => <div key={l.label} className="flex justify-between"><span className="text-mut">{l.label}</span><span className="font-mono">{fmtUsd(l.usd)}</span></div>)}
          <div className="flex justify-between border-t border-white/[0.07] pt-0.5 font-semibold"><span>All in (USDC)</span><span className="font-mono">{fmtUsd(quote.quote.totalUsd)}</span></div>
        </div>
      ) : <p className="text-mut">{quoteErr || "Reading the cost…"}</p>}
      <button type="button" className="btn-primary w-full" disabled={!quote || !!busy || !p.evmAddress || !p.snAddress} onClick={() => void payAndStart()}>
        {busy || (!p.snAddress ? "Connect your Starknet wallet first" : quote ? `Pay ${fmtUsd(quote.quote.totalUsd)} and open Starknet trading` : "…")}
      </button>
      <p className="text-mut">One USDC payment; UniPad does the rest: deploys the market, buys and moves the inventory, starts the price feed. The inventory belongs to the market; your share of its extra fee goes to your Starknet wallet.</p>
    </div>
  );
}
