"use client";
// Owner: deploy the Uni mirrors' EVM routes to MAINNET from this wallet (0xa627…4444): Robinhood Chain
// and BNB Chain vaults, the two Base relays, and on Arc the hubs, oracle, desk and peg keeper, then
// the listings, prices and limits. lib/mirrorsDeploy.ts holds every step; this panel only reads the
// chain, shows where it stands, and sends the next step's transactions (as one wallet batch where the
// wallet can). Rerunning is safe: a step reads what is already done and sends only the rest.
// Rehearsed end to end on mainnet forks with the same engine (contracts/script/mirror-owner-rehearsal.mjs).
import { useCallback, useEffect, useMemo, useState } from "react";
import { useAccount } from "wagmi";
import { formatEther, getAddress, type PublicClient } from "viem";
import { getPublicClient, sendTransaction, switchChain, waitForTransactionReceipt } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { sendWalletCalls } from "@/lib/client/walletBatch";
import { useChain } from "@/components/ChainProvider";
import { useToast } from "@/components/Toast";
import { withBase } from "@/lib/basePath";

type Engine = typeof import("@/lib/mirrorsDeploy");
/** Arc refuses a transaction above 2^24 gas. */
const ARC_TX_GAS_CAP = 16_777_216n;
const chainNameOf = (id: number) => ({ 5042: "Arc", 8453: "Base", 4663: "Robinhood Chain", 56: "BNB Chain" } as Record<number, string>)[id] ?? `chain ${id}`;
const isRejection = (e: unknown) => /reject|denied|cancel/i.test(String((e as Error)?.message)) || (e as { code?: number })?.code === 4001;
/** The wallet/RPC error as it came: code + the shortest real message (viem wraps the raw one). */
function errText(e: unknown): string {
  const x = e as { code?: number; shortMessage?: string; details?: string; message?: string; cause?: { code?: number } };
  const code = x?.code ?? x?.cause?.code;
  const m = x?.details || x?.shortMessage || x?.message || String(e);
  return `${code !== undefined ? `[${code}] ` : ""}${m}`.slice(0, 300);
}
type Row = { id: string; title: string; chainId: number; done: boolean; note: string };

/** What the v2 deploy needs on each chain: the fork rehearsal (2026-10-29: Arc 0.78 USDC, Robinhood
 *  0.0072 ETH, Base 0.0011 ETH + the 0.01 ETH relay float), plus ~10% margin, native units. */
const NEED: Record<number, { amount: number; unit: string }> = {
  5042: { amount: 0.85, unit: "USDC" }, 8453: { amount: 0.0122, unit: "ETH" }, 4663: { amount: 0.008, unit: "ETH" }, 56: { amount: 0.01, unit: "BNB" },
};
/** What each step costs (fork rehearsal 2026-10-29, gas in native units, +~10%): the panel asks only for
 *  what the steps NOT yet done need, so a half-finished deploy isn't told to fund the whole thing again. */
const STEP_COST: Record<string, number> = {
  "arc-deploy": 0.14, "base-deploy": 0.0007, "robinhood-deploy": 0.0038, "base-wire": 0.00005, "robinhood-list": 0.0041,
  "arc-list": 0.55, "arc-config": 0.06, "base-float": 0.00005, "arc-express-deploy": 0.08, "arc-express-config": 0.05,
};
/** The retired v1 relay on Base: its 0.01 ETH float can be withdrawn and reused (Base relay panel). */
const RELAY_V1 = "0x990FdC4584DCaE2A1D8064925043A8faac08f135" as const;

export function OwnerMirrorsDeploy() {
  const { cfg } = useChain();
  const { address } = useAccount();
  const toast = useToast();
  const [eng, setEng] = useState<Engine | null>(null);
  const [rows, setRows] = useState<Row[] | null>(null);
  // arc-price-pools: USD per stock pool (half USDC, half the stock); the owner can raise it before signing
  const [seedUsd, setSeedUsd] = useState(100);
  const [bal, setBal] = useState<Record<number, bigint | null>>({});
  const [busy, setBusy] = useState("");
  const [log, setLog] = useState<string[]>([]);
  const [v1Float, setV1Float] = useState<bigint | null>(null);
  const [relayFloat, setRelayFloat] = useState<bigint | null>(null);
  const show = cfg.chainId === 5042;
  // v1 retired (Uni stock v2 phase 1 cut it over: hub v5's fast signer is 0). Its steps would try to turn v1 minting back
  // on (setFastSigner on hub v5, measured 2026-11-02: reverted), so the card stops offering them.
  const [retired, setRetired] = useState(false);

  useEffect(() => { if (show) void import("@/lib/mirrorsDeploy").then(setEng); }, [show]);
  const plan = useMemo(() => eng?.mirrorsPlan() ?? null, [eng]);
  const steps = useMemo(() => (eng && plan ? eng.mirrorsSteps(plan) : []), [eng, plan]);
  const chains = useMemo(() => (eng ? [5042, 8453, ...eng.ACTIVE.map((s) => eng.CHAIN[s].id)] : []), [eng]);
  const read = useCallback((chainId: number) => getPublicClient(wagmiConfig, { chainId }) as unknown as PublicClient, []);
  const prices = useCallback(async () => {
    const r = await fetch(withBase("/api/mirror/prices"), { cache: "no-store" }).then((x) => x.json());
    if (!r?.prices) throw new Error("No live prices right now. Try again shortly.");
    return r.prices as Record<string, number>;
  }, []);

  const refresh = useCallback(async () => {
    if (!eng) return;
    // retired first: until this answers, nothing below is read or offered
    if (plan) {
      const fs = await read(5042).readContract({ address: plan.hub.robinhood.address, abi: [{ type: "function", name: "fastSigner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] }], functionName: "fastSigner" }).catch(() => null);
      if (fs !== null && /^0x0{40}$/i.test(String(fs))) { setRetired(true); return; }
    }
    const ctx = { read, prices: {}, poolSeedUsd: seedUsd };
    setRows(await Promise.all(steps.map(async (s) => ({ id: s.id, title: s.title, chainId: s.chainId, ...(await s.status(ctx).catch(() => ({ done: false, note: "unreadable" }))) }))));
    const owner = eng.OWNER;
    const b: Record<number, bigint | null> = {};
    for (const id of chains) b[id] = await read(id).getBalance({ address: owner }).catch(() => null);
    setBal(b);
    setV1Float(await read(8453).getBalance({ address: RELAY_V1 }).catch(() => null));
    if (plan) setRelayFloat(await read(8453).getBalance({ address: plan.relay.robinhood.address }).catch(() => null));

  }, [eng, steps, read, chains, plan, seedUsd]);
  useEffect(() => { void refresh(); }, [refresh]);

  if (!show) return null;
  if (retired) return (
    <div className="glass mb-4 p-4">
      <h2 className="font-display font-bold">Uni stocks v1 (retired)</h2>
      <p className="hint mt-1">v1 minting is off: the Uni stocks moved to v2. Use the v2 card below; nothing here needs running.</p>
    </div>
  );
  const isOwner = !!address && !!eng && getAddress(address) === eng.OWNER;
  const next = rows?.find((r) => !r.done) ?? null;
  /** What the remaining (not done) steps on `id` still need, native units. */
  const needNow = (id: number): number => {
    let n = 0;
    for (const r of rows ?? []) {
      if (r.done || r.chainId !== id) continue;
      n += STEP_COST[r.id] ?? 0;
      if (r.id === "base-float") n += Math.max(0, 0.01 - Number(formatEther(relayFloat ?? 0n))); // the float itself, less what's there
    }
    return n;
  };

  async function runNext() {
    if (!eng || !next || !isOwner) return;
    const step = steps.find((s) => s.id === next.id)!;
    const chainName = chainNameOf(step.chainId);
    const say = (m: string) => setLog((l) => [...l, m]);
    let at = "preparing";
    setBusy(step.id);
    try {
      const batches = await step.build({ read, prices: await prices(), poolSeedUsd: seedUsd });
      if (!batches.length) { toast({ kind: "ok", text: "Nothing left to send for this step." }); return; }
      at = "switching network";
      await switchChain(wagmiConfig, { chainId: step.chainId });
      const c = read(step.chainId);
      // lib/client/walletBatch.ts batches only where the wallet ALREADY is a smart account (4444 on
      // Arc), ≤10 calls each; "ready" (MetaMask would first upgrade a plain account) goes one by one.
      let n = 0;
      /** One call: balance check for what it carries, gas estimated NOW (after the calls before it
       *  landed: later calls in a step depend on earlier ones), capped under Arc's limit, then sent. */
      const sendOne = async (call: { to: `0x${string}`; data: `0x${string}`; value?: bigint }, k: number) => {
        at = `call ${k}`;
        const value = call.value ?? 0n;
        const have = await c.getBalance({ address: eng.OWNER });
        if (value > 0n && have <= value) throw new Error(`${chainName} needs ${formatEther(value)} ${NEED[step.chainId]?.unit ?? ""} plus gas for call ${k}, the wallet has ${Number(formatEther(have)).toFixed(6)}. Top it up and run again (it resumes).`);
        at = `call ${k}: estimating gas`;
        const g = await c.estimateGas({ account: eng.OWNER, to: call.to, data: call.data, value });
        let gas = (g * 12n) / 10n;
        if (step.chainId === 5042) {
          if (g >= ARC_TX_GAS_CAP) throw new Error(`call ${k} needs ${g} gas, over Arc's per-transaction cap`);
          if (gas >= ARC_TX_GAS_CAP) gas = ARC_TX_GAS_CAP - 1n;
        }
        const price = await c.getGasPrice().catch(() => 0n);
        if (have < value + gas * price) throw new Error(`${chainName} needs about ${Number(formatEther(value + gas * price)).toFixed(6)} ${NEED[step.chainId]?.unit ?? ""} for call ${k}, the wallet has ${Number(formatEther(have)).toFixed(6)}. Top it up and run again (it resumes).`);
        at = `call ${k}: waiting for the wallet`;
        say(`${step.id}: call ${k}: confirm in your wallet (switch to ${chainName} if it asks)…`);
        const h = await sendTransaction(wagmiConfig, { chainId: step.chainId, to: call.to, data: call.data, gas, ...(value ? { value } : {}) });
        at = `call ${k}: waiting for the chain`;
        const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: step.chainId, hash: h, timeout: 240_000 }).catch((e) => {
          throw new Error(`call ${k} (${h}) still unconfirmed after 4 minutes on ${chainName}: check it in the explorer, then run again (it resumes from the chain). ${errText(e).slice(0, 80)}`);
        });
        if (rc.status !== "success") throw new Error(`reverted on chain: ${h}`);
        say(`${step.id}: call ${k} ${h.slice(0, 10)}… ok`);
      };
      for (const b of batches) {
        // batches of up to 10 where the wallet is a smart account (bigger bundles are refused), one
        // estimated call at a time otherwise; a batch the wallet took is never resent
        const base = n;
        at = `calls ${base + 1}-${base + b.length}`;
        await sendWalletCalls({
          chainId: step.chainId,
          calls: b,
          sendOne: (call, i) => sendOne(call, base + i + 1),
          onProgress: (done, total, note) => say(`${step.id}: ${note} (${base + done}/${base + total})`),
        });
        n += b.length;
      }
      toast({ kind: "ok", text: `${step.title}: sent.` });
    } catch (e) {
      if (!isRejection(e)) {
        const msg = `${step.id} (${chainName}), ${at}: ${errText(e)}`;
        say(`FAILED ${msg}`);
        toast({ kind: "err", text: msg });
      }
    } finally {
      setBusy("");
      void refresh();
    }
  }

  return (
    <div className="glass mb-4 space-y-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <h2 className="font-display font-bold">Deploy Uni stocks (Robinhood) to mainnet</h2>
        <span className="text-[12px] text-mut">{rows ? `${rows.filter((r) => r.done).length}/${rows.length} steps done` : "reading…"}</span>
      </div>
      <p className="hint">
        {plan ? `${plan.assets.length} Uni stocks and ETFs (TSLA, NVDA, AAPL, SPY, MSTR, CRCL…), each backed 1:1 by the real Robinhood Stock Token locked in UniPad's vault on Robinhood Chain, carried to Arc by Chainlink CCIP through a relay on Base. ` : ""}
        Every contract lands at an address fixed in advance, so the app finds it after the deploy. This wallet becomes owner, guardian and fee recipient. No external audit (owner-waived).
        Each step reads the chain first, so you can stop and come back.
      </p>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {chains.map((id) => {
          const n = { amount: Number(needNow(id).toFixed(id === 5042 ? 2 : 5)), unit: NEED[id].unit };
          const have = bal[id];
          const ok = have != null && Number(formatEther(have)) >= n.amount;
          return (
            <div key={id} className="rounded-xl border border-white/[0.07] bg-black/20 p-2 text-[11px]">
              <div className="text-mut">{eng?.CHAIN[id === 5042 ? "arc" : id === 8453 ? "base" : id === 4663 ? "robinhood" : "bsc"].name}</div>
              <div className={ok ? "text-up" : "text-warn"}>{have == null ? "-" : Number(formatEther(have)).toFixed(4)} / {n.amount} {n.unit}</div>
            </div>
          );
        })}
      </div>
      {rows && (() => {
        // what blocks the remaining steps, in plain words, before anything is clicked
        const pending = rows.filter((r) => !r.done);
        const lines: string[] = [];
        for (const id of [...new Set(pending.map((r) => r.chainId))]) {
          const have = bal[id];
          if (!NEED[id] || have == null) continue;
          const n = { amount: Number(needNow(id).toFixed(id === 5042 ? 2 : 5)), unit: NEED[id].unit };
          const h = Number(formatEther(have));
          if (h >= n.amount) continue;
          const which = pending.map((r, i) => (r.chainId === id ? rows.indexOf(r) + 1 : 0)).filter(Boolean).join(", ");
          const name = chainNameOf(id);
          let line = `${name} (steps ${which}): needs about ${n.amount} ${n.unit}, the owner wallet has ${h.toFixed(id === 5042 ? 2 : 5)}. Send ${(n.amount - h).toFixed(id === 5042 ? 2 : 4)} ${n.unit} to 0xa627…4444 on ${name}.`;
          if (id === 8453 && v1Float && v1Float > 0n) line += ` Or withdraw the retired v1 relay's ${Number(formatEther(v1Float)).toFixed(4)} ETH first (Base relay float panel, "v1 (retired)").`;
          lines.push(line);
        }
        return lines.length ? (
          <div className="space-y-1 rounded-xl border border-amber-400/20 bg-amber-500/[0.06] p-2.5 text-[12px] text-amber-100">
            <p className="font-semibold">What blocks the deploy right now</p>
            {lines.map((l) => <p key={l}>{l}</p>)}
          </div>
        ) : pending.length ? <p className="text-[12px] text-up">Every chain has enough for the remaining steps.</p> : null;
      })()}
      <ol className="space-y-1">
        {(rows ?? []).map((r, i) => (
          <li key={r.id} className="flex items-center justify-between gap-2 rounded-lg bg-white/[0.02] px-2 py-1.5 text-[12px]">
            <span>{i + 1}. {r.title}</span>
            <span className={r.done ? "text-up" : "text-mut"}>{r.done ? "done ✓" : r.note}</span>
            {r.id === "arc-price-pools" && !r.done && (
              <label className="flex items-center gap-1 text-[11px] text-mut">
                $ per stock
                <input type="number" min={2} step={10} value={seedUsd} onChange={(e) => setSeedUsd(Math.max(2, Number(e.target.value) || 100))}
                  className="input !w-20 !py-0.5 text-[11px]" aria-label="USD per stock pool (half USDC, half the stock)" />
              </label>
            )}
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" disabled={!isOwner || !next || !!busy} onClick={() => void runNext()} className="btn-primary btn-sm disabled:opacity-40">
          {busy ? "Sending…" : !rows ? "Reading…" : next ? `Run: ${next.title}` : "All done ✓"}
        </button>
        {!isOwner && <span className="text-[11px] text-warn">Connect 0xa627…4444 to deploy.</span>}
        {rows && !next && <span className="text-[11px] text-mut">Deployed. The app lists them with the next site update.</span>}
      </div>
      {log.length > 0 && <pre className="max-h-32 overflow-auto rounded-lg bg-black/30 p-2 text-[10px] text-mut">{log.join("\n")}</pre>}
    </div>
  );
}
