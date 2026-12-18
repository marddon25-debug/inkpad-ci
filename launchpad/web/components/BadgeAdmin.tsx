"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { useAccount } from "wagmi";
import { signMessage } from "wagmi/actions";
import { getAddress, isAddress } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { useChain } from "@/components/ChainProvider";
import { useToast } from "@/components/Toast";
import { ConnectWallet } from "@/components/ConnectWallet";
import { BadgeChip, BadgeChips } from "@/components/BadgeChip";
import { Skeleton } from "@/components/ui";
import { ArrowLeft, ShieldCheck, Info, ExternalLink } from "@/components/icons";
import { getChain } from "@/lib/chains";
import { shortAddr, timeAgo, fmtUsd } from "@/lib/format";
import {
  BADGES,
  badgeMessage,
  applicationReviewMessage,
  loadBadgeConsole,
  submitBadgeDecision,
  submitApplicationReview,
  type BadgeConsole,
  type BadgeKind,
  type QueueRow,
} from "@/lib/client/badges";
import { LearnMore } from "@/components/LearnMore";

// Operator surface for the two platform badges. The signing half already existed
// (lib/server/verify.ts + /api/kyc-fee); this is where a reviewer actually works.
//
// The separation this screen has to make obvious, because the whole point of a safety
// badge is that it cannot be bought:
//   Approve / Reject  = a LEGACY $199 application (retired; past records) was reviewed. Grants nothing.
//   Grant KYC/Vetted  = a badge. A second, separate owner signature, every time.

type Busy = string; // `${rowId}:${what}` - one action in flight at a time

export function BadgeAdmin() {
  const { chain } = useChain();
  const { address, isConnected } = useAccount();
  const toast = useToast();

  const [data, setData] = useState<BadgeConsole | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState<Busy>("");
  const [pendingOnly, setPendingOnly] = useState(true);
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [manual, setManual] = useState("");
  const [manualReason, setManualReason] = useState("");

  const owner = data?.owner ?? "";
  const isOwner = !!(isConnected && address && owner && address.toLowerCase() === owner.toLowerCase());

  const load = useCallback(async () => {
    try {
      setData(await loadBadgeConsole());
      setErr("");
    } catch (e: any) {
      setErr(e?.message ?? "could not load the console");
      setData((d) => d ?? { owner: "", queue: [], holders: [], audit: [] });
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const queue = useMemo(() => {
    const rows = data?.queue ?? [];
    return pendingOnly ? rows.filter((r) => r.status === "paid") : rows;
  }, [data, pendingOnly]);
  const pendingCount = (data?.queue ?? []).filter((r) => r.status === "paid").length;

  /** Sign the canonical message and post the decision. Every badge write goes through here. */
  async function decide(kind: BadgeKind, subject: string, grant: boolean, key: string, reason?: string) {
    if (!isOwner) return;
    if (!isAddress(subject)) {
      toast({ kind: "err", text: "Enter a valid 0x address" });
      return;
    }
    const s = getAddress(subject);
    setBusy(key);
    try {
      // The message binds badge + subject + decision, so this blob can do nothing else.
      const issued = Date.now();
      const signature = await signMessage(wagmiConfig, { message: badgeMessage(kind, s, grant, issued) });
      await submitBadgeDecision({ badge: kind, subject: s, grant, owner: address!, signature, issued, chain, reason });
      toast({ kind: "ok", text: `${BADGES[kind].label} ${grant ? "granted" : "revoked"}` });
      await load();
    } catch (e: any) {
      toast({ kind: "err", text: e?.shortMessage ?? e?.message ?? "Failed" });
    } finally {
      setBusy("");
    }
  }

  /** Application outcome only. Does not touch a badge - that is the point. */
  async function review(row: QueueRow, status: "approved" | "rejected") {
    if (!isOwner) return;
    const key = `${row.id}:${status}`;
    setBusy(key);
    try {
      const issued = Date.now();
      const signature = await signMessage(wagmiConfig, { message: applicationReviewMessage(row.id, status, issued) });
      await submitApplicationReview({ id: row.id, status, owner: address!, signature, issued, chain, note: reasons[row.id]?.trim() || undefined });
      toast({ kind: "ok", text: `Application ${status}` });
      await load();
    } catch (e: any) {
      toast({ kind: "err", text: e?.shortMessage ?? e?.message ?? "Failed" });
    } finally {
      setBusy("");
    }
  }

  const txUrl = (row: QueueRow) => {
    const ex = getChain(row.chain).explorer;
    return ex ? `${ex.replace(/\/$/, "")}/tx/${row.txHash}` : "";
  };

  return (
    <div>
      <Link href="/" className="mb-4 inline-flex items-center gap-1.5 text-sm text-mut transition hover:text-acc">
        <ArrowLeft size={14} /> Discover
      </Link>
      <div className="mb-1 flex items-center gap-2">
        <ShieldCheck size={18} className="text-acc" />
        <h1 className="font-display text-2xl font-extrabold">Badge admin</h1>
      </div>
      <p className="mb-4 text-sm text-mut">Review applications, grant and revoke. Owner-signed, no gas.</p>

      {/* What the two badges mean. Written once, here, and the chip carries it everywhere else. */}
      <div className="glass mb-4 grid gap-2 p-4 sm:grid-cols-2">
        <div>
          <BadgeChip kind="kyc" />
          <p className="hint mt-1.5">{BADGES.kyc.what} {BADGES.kyc.qualifier}</p>
        </div>
        <div>
          <BadgeChip kind="vetted" />
          <p className="hint mt-1.5">{BADGES.vetted.what} {BADGES.vetted.qualifier}</p>
        </div>
        <p className="hint flex items-start gap-1.5 border-t border-white/[0.06] pt-2 sm:col-span-2">
          <Info size={11} className="mt-px shrink-0" />
          Legacy creator applications below are past records; per-token KYC is reviewed in /dev/admin. <LearnMore to="kyc" />
        </p>
      </div>

      <div className="glass mb-4 flex flex-wrap items-center justify-between gap-2 p-4 text-sm">
        <div>
          <div className="label">Platform owner</div>
          <div className="num">{owner ? shortAddr(owner) : "…"}</div>
        </div>
        {!isConnected ? (
          <ConnectWallet />
        ) : isOwner ? (
          <span className="chip-ok">you are the owner</span>
        ) : (
          <span className="chip-warn">connect owner wallet</span>
        )}
      </div>

      {err && (
        <div className="glass mb-4 border-danger/40 p-4 text-sm text-danger">
          {err}{" "}
          <button onClick={load} className="underline">
            Retry
          </button>
        </div>
      )}

      {/* ---- review queue ---- */}
      <div className="mb-2 flex items-center justify-between">
        <h2 className="font-display font-bold">
          Queue <span className="num text-sm font-normal text-mut">{pendingCount} pending</span>
        </h2>
        <button onClick={() => setPendingOnly((v) => !v)} className="btn-ghost btn-sm">
          {pendingOnly ? "Show all" : "Pending only"}
        </button>
      </div>

      {data === null ? (
        <div className="space-y-2">{Array.from({ length: 3 }).map((_, i) => <Skeleton key={i} className="h-24 rounded-xl" />)}</div>
      ) : queue.length === 0 ? (
        <div className="glass p-10 text-center text-sm text-mut">{pendingOnly ? "Nothing pending." : "No applications yet."}</div>
      ) : (
        <div className="grid gap-2">
          {queue.map((row) => {
            const url = txUrl(row);
            const tone = row.status === "approved" ? "chip-ok" : row.status === "rejected" ? "chip-bad" : "chip-warn";
            return (
              <div key={row.id} className="glass p-3">
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
                  <span className="num text-sm font-semibold">{shortAddr(row.creator)}</span>
                  <span className={tone}>{row.status}</span>
                  <BadgeChips state={row.state} />
                  <span className="ml-auto hint">
                    <span className="num text-fg">{fmtUsd(row.usdAtPayment)}</span> {row.asset} · {getChain(row.chain).label} · {timeAgo(row.paidAt)}
                  </span>
                </div>
                <div className="mt-1 hint">
                  <span className="num">{row.amount} {row.asset}</span>
                  {url && (
                    <>
                      {" · "}
                      <a href={url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-acc hover:underline">
                        tx <ExternalLink size={10} />
                      </a>
                    </>
                  )}
                  {row.note && <> · note: {row.note}</>}
                </div>

                <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                  <input
                    value={reasons[row.id] ?? ""}
                    onChange={(e) => setReasons((r) => ({ ...r, [row.id]: e.target.value }))}
                    placeholder="Reason (public)"
                    maxLength={200}
                    className="input min-w-[10rem] flex-1 py-1.5 text-xs"
                  />
                  <button onClick={() => review(row, "approved")} disabled={!isOwner || busy !== ""} className="btn-ghost btn-sm">
                    {busy === `${row.id}:approved` ? "…" : "Approve"}
                  </button>
                  <button onClick={() => review(row, "rejected")} disabled={!isOwner || busy !== ""} className="btn-ghost btn-sm">
                    {busy === `${row.id}:rejected` ? "…" : "Reject"}
                  </button>
                </div>
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                  {(["kyc", "vetted"] as BadgeKind[]).map((k) => {
                    const held = k === "kyc" ? row.state.kyc : row.state.vetted;
                    const key = `${row.id}:${k}`;
                    return (
                      <button
                        key={k}
                        onClick={() => decide(k, row.creator, !held, key, reasons[row.id]?.trim() || undefined)}
                        disabled={!isOwner || busy !== ""}
                        className={clsx("btn-sm", held ? "btn-ghost" : "btn-primary")}
                      >
                        {busy === key ? "…" : `${held ? "Revoke" : "Grant"} ${BADGES[k].label}`}
                      </button>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* ---- grant by address (no application needed) ---- */}
      <div className="glass mt-4 p-4">
        <h2 className="mb-2 font-display font-bold">Grant by address</h2>
        <div className="flex flex-wrap gap-2">
          <input value={manual} onChange={(e) => setManual(e.target.value)} placeholder="Wallet 0x…" className="input min-w-0 flex-1 num text-xs" />
          <input value={manualReason} onChange={(e) => setManualReason(e.target.value)} placeholder="Reason (public)" maxLength={200} className="input min-w-0 flex-1 text-xs" />
        </div>
        <div className="mt-2 flex flex-wrap gap-1.5">
          {(["kyc", "vetted"] as BadgeKind[]).map((k) => (
            <span key={k} className="flex gap-1.5">
              <button
                onClick={() => decide(k, manual.trim(), true, `manual:${k}:grant`, manualReason.trim() || undefined)}
                disabled={!isOwner || busy !== ""}
                className="btn-primary btn-sm"
              >
                {busy === `manual:${k}:grant` ? "…" : `Grant ${BADGES[k].label}`}
              </button>
              <button
                onClick={() => decide(k, manual.trim(), false, `manual:${k}:revoke`, manualReason.trim() || undefined)}
                disabled={!isOwner || busy !== ""}
                className="btn-ghost btn-sm"
              >
                {busy === `manual:${k}:revoke` ? "…" : `Revoke ${BADGES[k].label}`}
              </button>
            </span>
          ))}
        </div>
        {!isOwner && <p className="mt-2 text-[11px] text-warn">Connect the owner wallet to sign.</p>}
      </div>

      {/* ---- who holds what ---- */}
      {(data?.holders.length ?? 0) > 0 && (
        <div className="glass mt-4 p-4">
          <div className="label mb-2">Holders ({data!.holders.length})</div>
          <div className="grid gap-1.5">
            {data!.holders.map((h) => (
              <div key={h.subject} className="flex flex-wrap items-center gap-2 text-xs">
                <button onClick={() => setManual(h.subject)} title="load into the field above" className="num text-mut transition hover:text-fg">
                  {shortAddr(h.subject)}
                </button>
                <BadgeChips state={h.state} />
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ---- audit trail ---- */}
      <div className="glass mt-4 p-4">
        <div className="label mb-2">Audit</div>
        {(data?.audit.length ?? 0) === 0 ? (
          <p className="hint">No decisions recorded yet.</p>
        ) : (
          <ul className="grid gap-1.5 text-xs">
            {data!.audit.map((e) => (
              <li key={e.id} className="flex flex-wrap items-center gap-2">
                <span className={e.action === "grant" ? "text-up" : "text-mut"}>{e.action}</span>
                <span className="font-semibold">{BADGES[e.badge]?.label ?? e.badge}</span>
                <span className="num text-mut">{shortAddr(e.subject)}</span>
                <span className="hint">by {shortAddr(e.by)} · {timeAgo(e.at)}</span>
                {e.reason && <span className="hint w-full sm:w-auto">“{e.reason}”</span>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
