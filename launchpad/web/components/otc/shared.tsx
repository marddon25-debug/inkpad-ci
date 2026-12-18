"use client";
// Shared bits of the OTC desk: the wallet for a chain, the busy/toast wrapper, chain chips.
import { useEffect, useState } from "react";
import { visiblePoll } from "@/lib/client/visibleInterval";
import { useAccount } from "wagmi";
import { useWallets } from "@/lib/client/wallets/useWallets";
import { useToast } from "@/components/Toast";
import { withBase } from "@/lib/basePath";
import type { OtcChain } from "@/lib/otc/config";
import { explorerTx } from "@/lib/otc/config";

export function useOtcWallet() {
  const w = useWallets();
  const { connector } = useAccount();
  return {
    evm: w.evm,
    sol: w.solana,
    connector,
    addressOn: (c: OtcChain | undefined) => (!c ? null : c.family === "evm" ? w.evm : w.solana),
    connect: (c: OtcChain | undefined) => w.connect(c?.family === "solana" ? "solana" : "evm"),
  };
}

/** Runs one wallet action with a stage line and a toast; returns the tx id or null. */
export function useAct() {
  const toast = useToast();
  const [busy, setBusy] = useState("");
  const [stage, setStage] = useState("");
  const [last, setLast] = useState<{ label: string; href: string } | null>(null);
  const run = async (label: string, c: OtcChain, f: (onStage: (s: string) => void) => Promise<string>, ok: string): Promise<string | null> => {
    setBusy(label);
    setStage("Preparing…");
    try {
      const tx = await f(setStage);
      toast({ kind: "ok", text: ok });
      setLast({ label: ok, href: explorerTx(c, tx) });
      return tx;
    } catch (e) {
      const m = (e as { shortMessage?: string; message?: string }).shortMessage || (e as Error).message || "Failed.";
      toast({ kind: "err", text: /reject|denied|cancel/i.test(m) ? "You cancelled it in your wallet." : m.slice(0, 220) });
      return null;
    } finally {
      setBusy("");
      setStage("");
    }
  };
  return { busy, stage, run, last };
}

export function LastTx({ last }: { last: { label: string; href: string } | null }) {
  if (!last) return null;
  return (
    <p className="mt-2 text-[12px] text-up">
      {last.label}{" "}
      <a className="underline decoration-dotted underline-offset-2" href={last.href} target="_blank" rel="noreferrer">View transaction</a>
    </p>
  );
}

export async function getJson<T>(path: string): Promise<T> {
  const r = await fetch(withBase(path), { cache: "no-store" });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j as { error?: string }).error || `HTTP ${r.status}`);
  return j as T;
}

export function ChainChip({ c }: { c: OtcChain }) {
  return (
    <span className="chip chip-mut whitespace-nowrap">
      {c.label}
      {c.testnet && <span className="ml-1 text-warn">test</span>}
    </span>
  );
}

export interface Balances { tokens: Record<string, string | null>; nfts: Record<string, string | null> }

/** The connected wallet's raw balances of `tokens` (and "collection:id" NFTs) on `chain`, refreshed
 *  on `refresh` changes and every 20 s. null while loading or without a wallet. */
export function useBalances(chain: string | undefined, owner: string | null, tokens: string[], nfts: string[] = [], refresh = 0): Balances | null {
  const [b, setB] = useState<Balances | null>(null);
  const tk = tokens.filter(Boolean).join(",");
  const nk = nfts.filter(Boolean).join(",");
  useEffect(() => {
    setB(null);
    if (!chain || !owner || (!tk && !nk)) return;
    let live = true;
    const load = () => getJson<Balances>(`/api/otc/balances?chain=${chain}&owner=${owner}&tokens=${encodeURIComponent(tk)}${nk ? `&nfts=${encodeURIComponent(nk)}` : ""}`)
      .then((j) => live && setB(j)).catch(() => live && setB({ tokens: {}, nfts: {} }));
    load();
    const stop = visiblePoll(load, 20_000);
    return () => { live = false; stop(); };
  }, [chain, owner, tk, nk, refresh]);
  return b;
}
