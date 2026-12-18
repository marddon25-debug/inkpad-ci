"use client";
// /dev/admin, KYC: the owner's queue of paid KYC applications (lib/server/kycApplications.ts).
// Reading the queue needs a fresh owner signature (the applications are private); every decision
// is a separate signed message binding the application, the decision and the reason. Self-contained
// so the admin page only mounts it.
import { useState } from "react";
import { useAccount } from "wagmi";
import { signMessage } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import { getChain } from "@/lib/chains";
import { shortAddr, fmtUsd } from "@/lib/format";
import { kycListMessage, kycReviewMessage, type KycDecision } from "@/lib/kycApply";
import { ConnectWallet } from "@/components/ConnectWallet";
import { useToast } from "@/components/Toast";
import type { KycApplication } from "@/lib/server/kycApplications";

async function post<T>(body: unknown): Promise<T> {
  const r = await fetch(withBase("/api/kyc"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cache: "no-store" });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j?.error) throw new Error(j?.error ?? `request failed (${r.status})`);
  return j as T;
}

const explorerTx = (a: KycApplication) => {
  if (a.family === "starknet") return `https://voyager.online/tx/${a.payment.txHash}`;
  try {
    const ex = getChain(a.chain).explorer;
    return ex ? `${ex}/tx/${a.payment.txHash}` : "";
  } catch {
    return "";
  }
};
const safeHref = (u: string) => (/^https:\/\//i.test(u) ? u : undefined);

export function KycReviewTab() {
  const { address, isConnected } = useAccount();
  const toast = useToast();
  const [apps, setApps] = useState<KycApplication[] | null>(null);
  const [filter, setFilter] = useState<"pending" | "all">("pending");
  const [busy, setBusy] = useState("");
  const [reasons, setReasons] = useState<Record<string, string>>({});

  async function load() {
    if (!address) return;
    setBusy("list");
    try {
      const issuedAt = Math.floor(Date.now() / 1000);
      const signature = await signMessage(wagmiConfig, { message: kycListMessage(issuedAt) });
      const j = await post<{ applications: KycApplication[] }>({ action: "list", owner: address, issuedAt, signature });
      setApps(j.applications);
    } catch (e) {
      toast({ kind: "err", text: (e as Error).message });
    } finally {
      setBusy("");
    }
  }

  async function decide(a: KycApplication, decision: KycDecision) {
    if (!address) return;
    const reason = (reasons[a.id] ?? "").trim();
    if (decision === "rejected" && reason.length < 3) return toast({ kind: "err", text: "Write the reason the applicant will see." });
    setBusy(a.id);
    try {
      const signature = await signMessage(wagmiConfig, { message: kycReviewMessage(a.id, decision, reason) });
      const j = await post<{ status: KycApplication["status"]; reason?: string; at: number }>({ action: "review", id: a.id, decision, reason, owner: address, signature });
      setApps((xs) => xs?.map((x) => (x.id === a.id ? { ...x, status: j.status, reason: j.reason, reviewedAt: j.at } : x)) ?? null);
      toast({ kind: "ok", text: decision === "approved" ? `${a.tokenSymbol} is KYC approved` : `${a.tokenSymbol} rejected` });
    } catch (e) {
      toast({ kind: "err", text: (e as Error).message });
    } finally {
      setBusy("");
    }
  }

  const shown = (apps ?? []).filter((a) => filter === "all" || a.status === "pending");
  return (
    <div className="glass space-y-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="font-display text-lg font-semibold">KYC applications</h2>
          <p className="text-xs text-mut">Approve to show the badge everywhere; reject with a reason the applicant sees. Refunds are manual.</p>
        </div>
        {isConnected ? (
          <button type="button" onClick={load} disabled={busy !== ""} className="btn-primary btn-sm">{busy === "list" ? "Sign in your wallet…" : apps ? "Reload" : "Sign to load"}</button>
        ) : (
          <ConnectWallet />
        )}
      </div>
      {apps && (
        <div className="seg max-w-xs">
          <button type="button" className="seg-btn" aria-pressed={filter === "pending"} onClick={() => setFilter("pending")}>Pending ({apps.filter((a) => a.status === "pending").length})</button>
          <button type="button" className="seg-btn" aria-pressed={filter === "all"} onClick={() => setFilter("all")}>All ({apps.length})</button>
        </div>
      )}
      {apps && shown.length === 0 && <p className="text-sm text-mut">Nothing {filter === "pending" ? "waiting for review" : "yet"}.</p>}
      {shown.map((a) => (
        <div key={a.id} className="space-y-2 rounded-xl border border-white/[0.07] bg-black/20 p-3 text-[13px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-semibold">
              {a.fields.projectName} <span className="font-mono text-mut">${a.tokenSymbol}</span> <span className="text-xs text-mut">on {a.chain}</span>
            </div>
            <span className={a.status === "approved" ? "chip-ok" : a.status === "rejected" ? "chip-bad" : "chip-warn"}>{a.status}</span>
          </div>
          <div className="kv"><span>Token</span><span className="font-mono">{a.token}</span></div>
          <div className="kv"><span>Creator</span><span className="font-mono">{shortAddr(a.creator)}</span></div>
          <div className="kv"><span>Contact</span><span>{a.fields.contact}</span></div>
          <div className="kv"><span>Documents</span><a className="truncate text-acc" href={safeHref(a.fields.docsLink)} target="_blank" rel="noopener noreferrer nofollow">{a.fields.docsLink}</a></div>
          <div>
            <div className="text-mut">Team</div>
            <ul className="mt-0.5 space-y-0.5">
              {a.fields.teamLinks.map((l) => <li key={l}><a className="break-all text-acc" href={safeHref(l)} target="_blank" rel="noopener noreferrer nofollow">{l}</a></li>)}
            </ul>
          </div>
          <div className="kv">
            <span>Paid</span>
            <a className="text-acc" href={explorerTx(a) || undefined} target="_blank" rel="noopener noreferrer">{a.payment.amount} {a.payment.symbol} ({fmtUsd(a.payment.usd)}) · {shortAddr(a.payment.txHash)}</a>
          </div>
          <div className="kv"><span>Applied</span><span>{new Date(a.createdAt * 1000).toLocaleString("en-US")}</span></div>
          {a.reason && <div className="kv"><span>Reason</span><span>{a.reason}</span></div>}
          <div className="flex flex-wrap gap-2 pt-1">
            <input className="input h-9 min-w-[200px] flex-1 text-xs" placeholder="Reason (required to reject, shown to the applicant)" maxLength={300}
              value={reasons[a.id] ?? ""} onChange={(e) => setReasons((r) => ({ ...r, [a.id]: e.target.value }))} />
            <button type="button" disabled={busy !== ""} onClick={() => decide(a, "approved")} className="btn-primary btn-sm">{busy === a.id ? "Signing…" : a.status === "approved" ? "Re-approve" : "Approve"}</button>
            <button type="button" disabled={busy !== ""} onClick={() => decide(a, "rejected")} className="btn-danger btn-sm">{a.status === "approved" ? "Revoke" : "Reject"}</button>
          </div>
        </div>
      ))}
    </div>
  );
}
