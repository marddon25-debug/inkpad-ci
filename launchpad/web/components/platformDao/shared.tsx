"use client";
// Shared pieces of the platform-DAO pages (/governance, /rewards): the "is there a DAO on
// this network" gate, the wrong-network banner, a polling hook and the one-transaction button.
import { useCallback, useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { useChain } from "@/components/ChainProvider";
import { useToast } from "@/components/Toast";
import { ChainLogo } from "@/components/ChainLogo";
import { Info } from "@/components/icons";
import { useNetwork } from "@/lib/client/useNetwork";
import { walletError } from "@/lib/client/walletError";
import { daoChainKeys, daoFor, type DaoDeployment } from "@/lib/dao/config";
import { getChain } from "@/lib/chains";
import { getPublicClient } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { Skeleton } from "@/components/ui";

/** The DAO on the active chain, or the not-deployed card. */
export function DaoGate({ children, fallback }: { children: (dao: DaoDeployment) => React.ReactNode; /** shown instead of the not-deployed card */ fallback?: React.ReactNode }) {
  const { chain, cfg, chains, setChain } = useChain();
  const dao = daoFor(chain);
  if (dao) return <CodeCheck dao={dao}>{children}</CodeCheck>;
  if (fallback) return <>{fallback}</>;
  const elsewhere = daoChainKeys().filter((k) => chains.some((c) => c.key === k));
  return (
    <div className="glass flex flex-col items-center gap-3 p-10 text-center">
      <Info size={18} className="text-mut" />
      <p className="text-sm font-semibold">The UniPad DAO is not deployed on {cfg.label}.</p>
      {elsewhere.length > 0 ? (
        <>
          <p className="hint">Switch to a network where it is live:</p>
          <div className="flex flex-wrap justify-center gap-2">
            {elsewhere.map((k) => {
              const c = getChain(k);
              return (
                <button key={k} type="button" onClick={() => setChain(k)} className="btn-ghost btn-sm">
                  <ChainLogo chainKey={k} color={c.color} size={14} /> {c.label}
                </button>
              );
            })}
          </div>
        </>
      ) : (
        <p className="hint max-w-md">Coming soon.</p>
      )}
    </div>
  );
}

/** A deployment record can exist before its contracts do (a forge dry-run writes the same
 *  JSON a broadcast does). Check that the governor and staking contracts have code before
 *  rendering a page of reads that would all come back empty. An RPC failure is NOT taken as
 *  "no code": the page renders and its own reads report the failure. */
function CodeCheck({ dao, children }: { dao: DaoDeployment; children: (dao: DaoDeployment) => React.ReactNode }) {
  const { cfg } = useChain();
  const probe = usePoll(async () => {
    const client = getPublicClient(wagmiConfig, { chainId: dao.chainId });
    if (!client) return "unknown" as const;
    const codes = await Promise.all([dao.staking, dao.governor].map((a) => client.getCode({ address: a }).catch(() => null)));
    if (codes.some((c) => c === null)) return "unknown" as const;
    return codes.every((c) => !!c && c !== "0x") ? ("live" as const) : ("missing" as const);
  }, `${dao.chainKey}:${dao.staking}`, 60000);
  if (probe.data === null && !probe.err) return <Skeleton className="h-40 w-full" />;
  if (probe.data === "missing") {
    return (
      <div className="glass flex flex-col items-center gap-2 p-10 text-center">
        <Info size={18} className="text-mut" />
        <p className="text-sm font-semibold">The UniPad DAO deployment on {cfg.label} is recorded but its contracts are not on-chain yet.</p>
        <p className="hint max-w-md">This page goes live by itself once they are.</p>
      </div>
    );
  }
  return <>{children(dao)}</>;
}

/** Visible before any signature: the wallet is connected to a different chain. */
export function WrongNetworkBanner() {
  const { chain } = useChain();
  const net = useNetwork(chain);
  if (!net.wrong) return null;
  return (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warn/40 bg-warn/10 px-3 py-2 text-xs text-warn">
      <span>Your wallet is on another network. Reads below are from {net.targetLabel}; transactions need {net.targetLabel}.</span>
      <button type="button" onClick={net.switchNow} disabled={net.switching} className="btn-ghost btn-sm">
        {net.switching ? "Switching…" : `Switch to ${net.targetLabel}`}
      </button>
      {net.error && <span className="w-full text-danger">{net.error}</span>}
    </div>
  );
}

/** Load now, then every `ms` while the tab is visible, and again whenever `key` changes
 *  (chain, account...). Latest-wins: a slow answer for a previous key never lands after a
 *  newer one. */
export function usePoll<T>(load: () => Promise<T>, key: string, ms = 15000) {
  const [data, setData] = useState<T | null>(null);
  const [err, setErr] = useState("");
  const req = useRef(0);
  const loadRef = useRef(load);
  useEffect(() => { loadRef.current = load; });
  const refresh = useCallback(async () => {
    const mine = ++req.current;
    try {
      const d = await loadRef.current();
      if (mine !== req.current) return;
      setData(d);
      setErr("");
    } catch (e) {
      if (mine === req.current) setErr(walletError(e));
    }
  }, []);
  useEffect(() => {
    setData(null);
    setErr("");
    refresh();
    const t = setInterval(() => { if (!document.hidden) refresh(); }, ms);
    const r = req;
    return () => { clearInterval(t); r.current++; };
  }, [refresh, key, ms]);
  return { data, err, refresh };
}

/** One button = one (or a short sequence of) transaction(s), with its own busy state and
 *  a toast either way. `busyKey` lets a card disable its other buttons while one runs. */
export function useTxRunner(onDone?: () => void) {
  const toast = useToast();
  const [busy, setBusy] = useState("");
  const run = useCallback(
    async (key: string, okText: string, fn: () => Promise<unknown>) => {
      setBusy(key);
      try {
        await fn();
        toast({ kind: "ok", text: okText });
        onDone?.();
      } catch (e) {
        toast({ kind: "err", text: walletError(e) });
      } finally {
        setBusy("");
      }
    },
    [toast, onDone],
  );
  return { busy, run };
}

export function Tile({ label, value, sub, className }: { label: string; value: React.ReactNode; sub?: React.ReactNode; className?: string }) {
  return (
    <div className={clsx("tile min-w-0", className)}>
      <div className="label truncate">{label}</div>
      <div className="num mt-0.5 truncate text-sm font-semibold">{value}</div>
      {sub != null && <div className="mt-0.5 truncate text-[11px] text-mut">{sub}</div>}
    </div>
  );
}

export function CardTitle({ icon, children, right }: { icon?: React.ReactNode; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="mb-3 flex items-center gap-2">
      {icon}
      <span className="label">{children}</span>
      {right && <span className="ml-auto">{right}</span>}
    </div>
  );
}

/** Explorer link for an address on the active chain, or plain text when there is no explorer. */
export function AddrLink({ address, label, explorer }: { address: string; label?: string; explorer?: string }) {
  const text = label ?? `${address.slice(0, 6)}…${address.slice(-4)}`;
  if (!explorer) return <span className="num">{text}</span>;
  return (
    <a href={`${explorer}/address/${address}`} target="_blank" rel="noreferrer" className="num underline decoration-white/20 underline-offset-2 hover:text-acc">
      {text}
    </a>
  );
}
