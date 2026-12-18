"use client";
// Linked Starknet wallets (flag NEXT_PUBLIC_STARKNET_LINKED_WALLET; lib/client/linkedStarknet.ts).
//   LinkedStarknetAuto  mounted once by WalletHost: a connected EVM wallet's linked account becomes the page's Starknet
//                       wallet on STARKPad (so the wallet menu shows it with copy + balance, labelled "Linked to 0x…",
//                       and every route into Starknet delivers to it); a Solana wallet's opened account address is
//                       remembered (public address only).
//   LinkedSolanaRow     wallet menu row for a Solana wallet with no Starknet wallet: its linked address (once known)
//                       with copy and balance, and the one-signature button that opens it.
import { useEffect, useRef, useState } from "react";
import { useAccount } from "wagmi";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { useStarkpadActive } from "@/components/starknet/StarkpadTheme";
import { linkedEnabledHere } from "@/lib/starknet/linkedFlag";
import { isVirtualHost } from "@/lib/starknet/virtualHost";
import { withBase } from "@/lib/basePath";
import { fmtUsd } from "@/lib/format";
import { Check, Copy } from "@/components/icons";

/** The build flag, or this browser's own test opt-in (lib/starknet/linkedFlag.ts). False on the server and first paint. */
export function useLinkedEnabled(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => setOn(linkedEnabledHere()), []);
  return on;
}

export function LinkedStarknetAuto() {
  const enabled = useLinkedEnabled();
  const starkpad = useStarkpadActive();
  const { address: evm } = useAccount();
  const { conn } = useStarknetWallet();
  const wasLinked = useRef<string | null>(null);
  const on = enabled && starkpad;

  useEffect(() => {
    if (!on) return;
    let alive = true;
    void import("@/lib/client/linkedStarknet").then((m) => {
      if (!alive) return;
      if (!evm) return m.dropLinkedEvm();
      // another EVM address: its predecessor's linked account goes first
      if (!m.isLinkedFor(evm)) m.dropLinkedEvm();
      void m.adoptLinkedEvm(evm);
    });
    return () => { alive = false; };
  }, [on, evm]);

  // Disconnected from the wallet menu while the EVM wallet stayed connected: don't put it straight back.
  useEffect(() => {
    if (!on) return;
    const id = conn?.wallet.id ?? "";
    if (id.startsWith("linked:evm:")) { wasLinked.current = id.slice("linked:evm:".length); return; }
    if (!conn && wasLinked.current && evm && evm.toLowerCase() === wasLinked.current) {
      const who = wasLinked.current;
      void import("@/lib/client/linkedStarknet").then((m) => m.markLinkedDismissed(who));
    }
    wasLinked.current = null;
  }, [on, conn, evm]);

  // A Solana wallet opened its STARKPad account: remember its PUBLIC address for the menu's next visit.
  useEffect(() => {
    if (!on) return;
    let off = () => {};
    void Promise.all([import("@/lib/client/virtualStarknet"), import("@/lib/client/linkedStarknet")]).then(([v, l]) => {
      const save = () => { const i = v.virtualInfo(); if (i?.kind === "solana") l.rememberSolanaLinked(i.source, i.address); };
      save();
      off = v.subscribeVirtual(save);
    });
    return () => off();
  }, [on]);
  return null;
}

const short = (a: string) => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);

export function LinkedSolanaRow({ solana }: { solana: string }) {
  const [addr, setAddr] = useState<string | null>(null);
  const [usd, setUsd] = useState<number | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [copied, setCopied] = useState(false);
  const enabled = useLinkedEnabled();
  const [here, setHere] = useState(false);
  useEffect(() => setHere(isVirtualHost(window.location.host)), []);
  useEffect(() => {
    void import("@/lib/client/linkedStarknet").then((m) => setAddr(m.solanaLinked(solana)));
  }, [solana]);
  useEffect(() => {
    if (!addr) return;
    let alive = true;
    fetch(withBase("/api/account-value"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ starknet: addr }) })
      .then((r) => (r.ok ? r.json() : null))
      .then((j: { nets?: { starknet?: { usd?: number | null } } } | null) => { if (alive) setUsd(j?.nets?.starknet?.usd ?? null); })
      .catch(() => { if (alive) setUsd(null); });
    return () => { alive = false; };
  }, [addr]);
  if (!enabled) return null;
  const open = async () => {
    setBusy(true);
    setErr("");
    try {
      const v = await (await import("@/lib/client/virtualStarknet")).unlockVirtualStarknet("solana");
      (await import("@/lib/client/linkedStarknet")).rememberSolanaLinked(v.source, v.address);
      setAddr(v.address);
    } catch (e) { setErr(String((e as Error)?.message ?? e)); }
    finally { setBusy(false); }
  };
  return (
    <li className="rounded-xl border border-white/[0.06] bg-white/[0.015] px-2.5 py-2" data-linked-solana>
      <div className="flex items-center gap-2.5">
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-semibold text-white">Starknet <span className="text-[11px] font-medium text-mut">linked to {short(solana)}</span></div>
          {addr ? (
            <div className="flex items-center gap-1.5">
              <span className="num text-[12px] text-mut" title={addr}>{short(addr)}</span>
              <button type="button" aria-label="Copy linked Starknet address" className="text-mut hover:text-acc"
                onClick={() => navigator.clipboard?.writeText(addr).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1200); }, () => {})}>
                {copied ? <Check size={12} className="text-up" /> : <Copy size={12} />}
              </button>
            </div>
          ) : (
            <div className="text-[11px] text-mut">Sign one free message to show your Starknet address.</div>
          )}
        </div>
        <div className="shrink-0 text-right">
          {addr && <div className="num text-[13px] font-semibold text-white">{usd === undefined ? "…" : typeof usd === "number" ? fmtUsd(usd) : "-"}</div>}
          {here && (
            <button type="button" disabled={busy} onClick={() => void open()} className="text-[11px] font-semibold text-acc hover:underline">
              {busy ? "Check your wallet…" : addr ? "Use it" : "Show address"}
            </button>
          )}
        </div>
      </div>
      {err && <p role="alert" className="mt-1 text-[11px] text-danger">{err}</p>}
    </li>
  );
}
