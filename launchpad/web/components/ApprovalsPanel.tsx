"use client";
import { useCallback, useEffect, useState } from "react";
import { useAccount, useDisconnect } from "wagmi";
import { formatUnits } from "viem";
import { useChain } from "@/components/ChainProvider";
import { ConnectWallet } from "@/components/ConnectWallet";
import { useToast } from "@/components/Toast";
import { Skeleton } from "@/components/ui";
import { ShieldCheck, Refresh, ExternalLink, Info, Close, Check } from "@/components/icons";
import { shortAddr, fmtCompact } from "@/lib/format";
import { fetchApprovals, revokeApproval } from "@/lib/client/approvals";
import type { Approval } from "@/lib/approvalTypes";

// Standing permissions this wallet has given other contracts to move its tokens, and a
// one-click cancel for each. An approval outlives the visit that created it - this is
// where you find the ones you forgot about.

const amount = (a: Approval) => {
  if (a.unlimited) return "unlimited";
  const n = Number(formatUnits(BigInt(a.allowance), a.decimals));
  return fmtCompact(n);
};

export function ApprovalsPanel() {
  const { chain, cfg } = useChain();
  const { address, isConnected } = useAccount();
  const { disconnect } = useDisconnect();
  const toast = useToast();

  const [scan, setScan] = useState<{ approvals: Approval[]; truncated: boolean; fullHistory: boolean } | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState("");
  const [cleared, setCleared] = useState(false);

  const load = useCallback(async () => {
    if (!address) { setScan(null); return; }
    setErr("");
    try {
      setScan(await fetchApprovals(chain, address));
    } catch (e: any) {
      setErr(e?.message ?? "Could not read approvals");
      setScan(null);
    }
  }, [chain, address]);

  useEffect(() => { setScan(null); load(); }, [load]);

  async function revoke(a: Approval) {
    const tag = `${a.token}:${a.spender}`;
    setBusy(tag);
    try {
      await revokeApproval(chain, a.token, a.spender);
      toast({ kind: "ok", text: `Revoked ${a.symbol} for ${a.known ?? shortAddr(a.spender)}.` });
      await load(); // the row disappears once the allowance reads 0
    } catch (e: any) {
      toast({ kind: "err", text: e?.shortMessage ?? e?.message ?? "Revoke failed" });
    } finally {
      setBusy("");
    }
  }

  /** Clear what this site stored in THIS browser. Local only - it touches nothing
   *  on-chain and revokes no allowance, which the copy says plainly. */
  function clearSiteData() {
    try {
      for (const k of Object.keys(localStorage)) {
        if (k.startsWith("ignite.") || k.startsWith("0xvault.")) localStorage.removeItem(k);
      }
      sessionStorage.clear();
      setCleared(true);
      toast({ kind: "ok", text: "Cleared this site's saved data." });
    } catch {
      toast({ kind: "err", text: "Storage is unavailable in this browser." });
    }
  }

  const addrUrl = (a: string) => (cfg.explorer ? `${cfg.explorer}/address/${a}` : undefined);
  const list = scan?.approvals ?? [];

  return (
    <div className="glass p-5">
      <div className="flex flex-wrap items-center gap-2">
        <ShieldCheck size={16} className="text-acc" />
        <h2 className="font-display font-bold">Connections &amp; approvals</h2>
        {isConnected && (
          <button
            onClick={load}
            className="ml-auto inline-flex items-center gap-1.5 text-xs text-mut transition hover:text-acc"
            aria-label="Rescan approvals"
          >
            <Refresh size={12} /> rescan
          </button>
        )}
      </div>
      <p className="mt-1.5 text-xs leading-relaxed text-mut">
        Contracts allowed to move tokens out of this wallet on <b className="text-fg">{cfg.label}</b>. Approvals never expire; revoking moves no funds.
      </p>

      {!isConnected ? (
        <div className="mt-4 flex flex-col items-start gap-2">
          <p className="text-xs text-mut">Connect a wallet to scan its approvals.</p>
          <ConnectWallet />
        </div>
      ) : (
        <>
          {err && <div className="mt-3 rounded-lg border border-danger/40 bg-danger/[0.06] p-2.5 text-xs text-danger">{err}</div>}

          {!scan && !err && <div className="mt-4 space-y-2">{Array.from({ length: 3 }).map((_, i) => <Skeleton key={i} className="h-14 rounded-lg" />)}</div>}

          {scan && !scan.fullHistory && (
            <div className="mt-3 flex items-start gap-2 rounded-lg border border-warn/30 bg-warn/[0.06] p-2.5 text-[11px] text-warn">
              <Info size={13} className="mt-0.5 shrink-0" />
              <span>
                {cfg.label} has no full-history log source here, so this list may be incomplete - older approvals can be
                invisible. Treat an empty result as “not checked”, not as “none”.
              </span>
            </div>
          )}

          {scan && list.length === 0 && scan.fullHistory && (
            <p className="mt-4 rounded-lg border border-up/20 bg-up/[0.04] p-3 text-xs text-up">
              <Check size={11} className="mr-1 inline" />
              No live approvals on {cfg.label}. Nothing can move tokens out of this wallet without you signing.
            </p>
          )}

          {list.length > 0 && (
            <div className="mt-3 space-y-2">
              {list.map((a) => {
                const tag = `${a.token}:${a.spender}`;
                const holds = BigInt(a.balance) > 0n;
                return (
                  <div key={tag} className="flex flex-wrap items-center gap-3 rounded-lg border border-white/[0.07] bg-white/[0.02] p-2.5">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-sm font-bold">${a.symbol}</span>
                        {a.unlimited && <span className="chip border-warn/40 bg-warn/10 text-[10px] text-warn">unlimited</span>}
                        {holds ? (
                          <span className="chip border-white/10 bg-white/[0.03] text-[10px] text-mut">
                            you hold {fmtCompact(Number(formatUnits(BigInt(a.balance), a.decimals)))}
                          </span>
                        ) : (
                          <span className="chip border-white/10 bg-white/[0.03] text-[10px] text-mut">balance 0</span>
                        )}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-mut">
                        <span>can spend <b className="text-fg">{amount(a)}</b> via</span>
                        {a.known ? (
                          <span className="text-acc">{a.known}</span>
                        ) : (
                          <span className="font-mono">{shortAddr(a.spender)}</span>
                        )}
                        {addrUrl(a.spender) && (
                          <a href={addrUrl(a.spender)} target="_blank" rel="noreferrer" className="text-mut transition hover:text-acc" aria-label="Spender on the explorer">
                            <ExternalLink size={10} />
                          </a>
                        )}
                      </div>
                    </div>
                    <button
                      onClick={() => revoke(a)}
                      disabled={!!busy}
                      className="btn-ghost shrink-0 text-xs text-danger disabled:opacity-50"
                    >
                      {busy === tag ? "Revoking…" : "Revoke"}
                    </button>
                  </div>
                );
              })}
              {scan?.truncated && (
                <p className="text-[11px] text-warn">Showing the 400 most recent approvals - this wallet has more.</p>
              )}
            </div>
          )}

          {/* ---- the browser-side half: this site's own connection + stored data ---- */}
          <div className="mt-4 border-t border-white/[0.06] pt-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold">This site</span>
              <span className="font-mono text-[11px] text-mut">{shortAddr(address)}</span>
              <div className="ml-auto flex flex-wrap gap-2">
                <button onClick={clearSiteData} className="btn-ghost text-xs">
                  {cleared ? <><Check size={12} className="text-up" /> Cleared</> : "Clear saved data"}
                </button>
                <button onClick={() => disconnect()} className="btn-ghost text-xs text-danger">
                  <Close size={12} /> Disconnect
                </button>
              </div>
            </div>
            <p className="mt-1.5 text-[11px] leading-relaxed text-mut">
              Disconnecting only clears this browser. It does <b className="text-fg">not</b> revoke allowances: use Revoke above.
            </p>
          </div>
        </>
      )}
    </div>
  );
}
