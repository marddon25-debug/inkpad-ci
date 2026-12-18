"use client";
import { useState } from "react";
import { ExternalLink } from "@/components/icons";
import { useToast } from "@/components/Toast";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { ensureStarknetMainnet, signCommunity } from "@/lib/client/communityWallets";
import { postJson } from "@/lib/client/starknetTx";
import { walletError } from "@/lib/client/walletError";
import { fmtUsdCompact, shortAddr } from "@/lib/format";
import { kycTypedData } from "@/lib/starknet/profile";
import { V2 } from "@/lib/starknet/v2";
import { voyager } from "@/lib/starknet/constants";

const sameAddr = (a: string, b: string) => {
  try {
    return BigInt(a) === BigInt(b);
  } catch {
    return false;
  }
};

export interface LaunchInfo {
  creator: string; startMcapUsd: number; pooledPct: number; quoteSymbol: string; txHash: string; createdAt: number;
  description?: string; version?: 1 | 2; allocations?: { to: string; pct: number; fee?: boolean }[]; official?: boolean; kyc?: boolean; holdersBps?: number; taxBps?: number; burnBps?: number;
  /** Fee-locker launch: STARKPad's fee charged on chain on every trade (bps at launch) + the pool. */
  feeLocker?: boolean; platformFeeBps?: number; pool?: { fee: string };
  /** The lock check (live-contract audit H-1); absent = locked. */
  lpLock?: "locked" | "not-effective" | "unknown";
}

/** A STARKPad launch at a glance: badges (KYC, official, tax-free, locked), where the supply sits,
 *  and, for STARKPad's owner only, the KYC mark. */
export function LaunchCard({ token, l, onChange }: { token: string; l: LaunchInfo; onChange?: () => void }) {
  const { conn, address } = useStarknetWallet();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const isOwner = !!address && sameAddr(address, V2.platformRecipient);
  const kept = (l.allocations ?? []).filter((a) => !a.fee && !sameAddr(a.to, V2.platformRecipient)).reduce((s, a) => s + a.pct, 0);
  const badges: [string, string][] = [
    l.kyc ? ["KYC verified", "bg-[#3ee08f]/15 text-[#3ee08f]"] : ["No KYC", "bg-white/[0.06] text-mut"],
    ...(l.official ? [["STARKPad official", "bg-[#EC796B]/15 text-[#EC796B]"] as [string, string]] : []),
    l.taxBps ? [`${l.taxBps / 100}% buy/sell tax${l.burnBps ? ` · ${l.burnBps / 100}% burned` : ""}`, "bg-white/[0.06] text-fg"] : ["0% tax", "bg-white/[0.06] text-fg"],
    ...(l.feeLocker && l.pool ? [[`Every trade, any app: ${(l.platformFeeBps ?? 0) / 100}% platform + ${Math.round(((Number(BigInt(l.pool.fee)) / 2 ** 128) * 10_000 - (l.platformFeeBps ?? 0))) / 100}% creator (on chain)`, "bg-[#6b6bd6]/15 text-fg"] as [string, string]] : []),
    l.lpLock === "not-effective" ? ["Not effectively locked", "bg-red-500/20 text-red-300"] : l.lpLock === "unknown" ? ["LP lock -", "bg-white/[0.06] text-mut"] : ["LP locked", "bg-white/[0.06] text-fg"],
    ...(l.version === 2 ? [["Holder rewards", "bg-white/[0.06] text-fg"] as [string, string]] : []),
  ];

  async function mark(verified: boolean) {
    if (!conn || busy) return;
    setBusy(true);
    try {
      await ensureStarknetMainnet(conn);
      const at = Date.now();
      const signature = await signCommunity(conn, "", { typed: kycTypedData(token, verified, at), nonce: "" });
      await postJson("/api/starknet/launches", { token, kyc: verified, at, signature });
      toast({ kind: "ok", text: verified ? "Marked KYC verified" : "KYC mark removed" });
      onChange?.();
    } catch (e) {
      toast({ kind: "err", text: walletError(e) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="glass space-y-2.5 border-acc/30 p-4 text-xs">
      <div className="text-sm font-bold text-acc">Launched on STARKPad</div>
      <div className="flex flex-wrap gap-1.5">
        {badges.map(([t, c]) => <span key={t} className={`rounded-full px-2 py-0.5 text-[10.5px] font-semibold ${c}`}>{t}</span>)}
      </div>
      {l.description && <p className="whitespace-pre-line text-[12.5px] text-fg/90">{l.description}</p>}
      <dl className="grid grid-cols-2 gap-x-3 gap-y-1">
        <dt className="text-mut">Opened at</dt><dd className="num text-right">{l.startMcapUsd > 0 ? fmtUsdCompact(l.startMcapUsd) : "-"} · {l.quoteSymbol}</dd>
        <dt className="text-mut">In the pool</dt><dd className="num text-right">{l.pooledPct}% · locked forever</dd>
        {(l.allocations ?? []).map((a) => (
          <div key={a.to} className="contents">
            {/* (older records carry no fee flag: STARKPad's own wallet is the fee either way) */}
            <dt className="text-mut">{a.fee || sameAddr(a.to, V2.platformRecipient) ? "STARKPad fee · " : "Sent to "}<a href={voyager("contract", a.to)} target="_blank" rel="noreferrer" className="num hover:text-fg">{shortAddr(a.to)}</a></dt>
            <dd className="num text-right">{a.pct}%</dd>
          </div>
        ))}
        <dt className="text-mut">Creator</dt><dd className="num text-right">{shortAddr(l.creator)}</dd>
      </dl>
      {kept > 0 && <p className="text-[10.5px] text-mut">{kept.toFixed(2).replace(/\.00$/, "")}% of the supply went to the wallets above at launch.</p>}
      <a href={voyager("tx", l.txHash)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-acc hover:underline">Launch transaction <ExternalLink size={11} /></a>
      {isOwner && (
        <div className="flex gap-2 border-t border-white/[0.06] pt-2.5">
          <button type="button" disabled={busy} onClick={() => mark(!l.kyc)} className="btn-ghost btn-sm flex-1 justify-center disabled:opacity-50">
            {busy ? "Sign in your wallet…" : l.kyc ? "Remove KYC mark" : "Mark KYC verified"}
          </button>
        </div>
      )}
    </div>
  );
}
