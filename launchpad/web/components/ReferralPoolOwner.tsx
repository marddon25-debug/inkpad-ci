"use client";
import { useCallback, useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { useToast } from "@/components/Toast";
import { bridgeErrorText } from "@/lib/cctpRecovery";
import { feeWallet } from "@/lib/client/feeSweep";
import { fmtUsdc6 } from "@/lib/referralPool";
import { readPoolView, fundPool, publishPoolRoot, resolvePoolAddress, deployReferralPool, withdrawFromPool, type PoolView } from "@/lib/client/referralPool";
import { shortAddr } from "@/lib/format";

/** OWNER-only: deploy the referral pool (from your browser wallet), fund it, and publish the payout
 *  root. The pool holds the USDC the owner deposits; publishing a root authorises each referrer's
 *  cumulative share (they withdraw it themselves). */
export function ReferralPoolOwner() {
  const { address, isConnected } = useAccount();
  const toast = useToast();
  const wallet = feeWallet();
  const isOwner = isConnected && !!wallet && !!address && address.toLowerCase() === wallet.toLowerCase();

  const [poolAddr, setPoolAddr] = useState<string | null | undefined>(undefined); // undefined = loading
  const [view, setView] = useState<PoolView | null>(null);
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState("");

  const load = useCallback(async () => {
    const a = await resolvePoolAddress();
    setPoolAddr(a);
    if (!a || !address) return;
    try { setView(await readPoolView(address)); } catch { /* keep last */ }
  }, [address]);
  useEffect(() => { load(); }, [load]);

  async function deploy() {
    setBusy("deploy");
    try {
      const r = await deployReferralPool();
      toast({ kind: "ok", text: `Pool deployed at ${shortAddr(r.address)}. It's live, fund it, then publish.` });
      await load();
    } catch (e: any) { toast({ kind: "err", text: bridgeErrorText(e) }); }
    finally { setBusy(""); }
  }

  async function fund() {
    const n = Number(amount);
    if (!(n > 0)) return toast({ kind: "err", text: "Enter an amount." });
    setBusy("fund");
    try {
      await fundPool(BigInt(Math.floor(n * 1e6)));
      toast({ kind: "ok", text: `Funded ${n} USDC into the pool.` });
      setAmount(""); await load();
    } catch (e: any) { toast({ kind: "err", text: bridgeErrorText(e) }); }
    finally { setBusy(""); }
  }
  async function withdraw() {
    const bal = view?.poolBalance ?? 0n;
    const n = amount.trim() === "" ? Number(bal) / 1e6 : Number(amount); // blank = withdraw all
    if (!(n > 0)) return toast({ kind: "err", text: "Enter an amount (or leave blank to withdraw all)." });
    const raw = amount.trim() === "" ? bal : BigInt(Math.floor(n * 1e6));
    if (raw > bal) return toast({ kind: "err", text: "More than the pool holds." });
    setBusy("withdraw");
    try {
      await withdrawFromPool(raw); // to the owner wallet
      toast({ kind: "ok", text: `Withdrew ${fmtUsdc6(raw)} USDC from the pool.` });
      setAmount(""); await load();
    } catch (e: any) { toast({ kind: "err", text: bridgeErrorText(e) }); }
    finally { setBusy(""); }
  }
  async function publish() {
    setBusy("publish");
    try {
      const r = await publishPoolRoot();
      toast({ kind: "ok", text: `Published payout root for ${r.count} referrer${r.count === 1 ? "" : "s"}.` });
      await load();
    } catch (e: any) { toast({ kind: "err", text: bridgeErrorText(e) }); }
    finally { setBusy(""); }
  }

  if (!isOwner) return null;

  return (
    <div className="glass border-acc/30 p-4">
      <div className="mb-2 flex items-center justify-between gap-2">
        <div className="label">Referral payout pool</div>
        {poolAddr && <button onClick={load} className="text-[11px] text-mut transition hover:text-acc">refresh</button>}
      </div>

      {poolAddr === undefined ? (
        <div className="py-3 text-center text-[11px] text-mut">Checking…</div>
      ) : !poolAddr ? (
        <div className="space-y-2">
          <p className="text-[11px] leading-relaxed text-mut">
            The pool isn&apos;t deployed yet. Deploy it on Arc from this wallet, one transaction; it goes live immediately (no rebuild). The contract holds only what you later fund, and you can recover it any time.
          </p>
          <button onClick={deploy} disabled={busy === "deploy"} className="btn-primary w-full disabled:opacity-50">
            {busy === "deploy" ? "Deploying…" : "Deploy referral pool on Arc"}
          </button>
        </div>
      ) : (
        <>
          <div className="grid gap-2 sm:grid-cols-3">
            <Stat label="In the pool" value={view ? `${fmtUsdc6(view.poolBalance)} USDC` : "…"} />
            <Stat label="Root published" value={view?.rootUpdatedAt ? new Date(view.rootUpdatedAt).toLocaleDateString() : "never"} />
            <Stat label="Status" value={view?.rootStale ? "needs publish" : "up to date"} tone={view?.rootStale ? "warn" : "ok"} />
          </div>

          <div className="mt-3 flex flex-wrap items-end gap-2">
            <div className="flex-1 min-w-[140px]">
              <div className="label mb-1">Amount (USDC)</div>
              <input value={amount} onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))} inputMode="decimal" placeholder="e.g. 100 · blank = all (withdraw)" className="input w-full text-sm" />
            </div>
            <button onClick={fund} disabled={!!busy} className="btn-ghost px-3 py-2 text-sm disabled:opacity-50">{busy === "fund" ? "Funding…" : "Fund"}</button>
            <button onClick={withdraw} disabled={!!busy || !view?.poolBalance} className="btn-ghost px-3 py-2 text-sm disabled:opacity-50" title="Recover USDC from the pool to your wallet">{busy === "withdraw" ? "Withdrawing…" : "Withdraw"}</button>
          </div>
          <div className="mt-2">
            <button onClick={publish} disabled={!!busy} className="btn-primary w-full px-3 py-2 text-sm disabled:opacity-50" title="Rebuild the Merkle tree from the ledger and set it on-chain">
              {busy === "publish" ? "Publishing…" : "Publish payout root"}
            </button>
          </div>
          <p className="mt-2 text-[11px] text-mut">
            Pool contract <span className="font-mono">{shortAddr(poolAddr)}</span>. <b>Fund</b> it to cover what referrers are owed, then <b>Publish</b> to let them withdraw. The balance stays yours, <b>Withdraw</b> any excess back to your wallet (blank amount = all).
          </p>
        </>
      )}
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: string; tone?: "ok" | "warn" }) {
  return (
    <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] p-2.5">
      <div className="text-[10px] uppercase tracking-wide text-mut">{label}</div>
      <div className={`mt-0.5 text-sm font-semibold tabular-nums ${tone === "warn" ? "text-warn" : tone === "ok" ? "text-up" : "text-fg"}`}>{value}</div>
    </div>
  );
}
