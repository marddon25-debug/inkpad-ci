"use client";
// Owner dashboard card for the Arc DYNAMIC-FEE launcher's on-chain setters. Rendered only behind
// NEXT_PUBLIC_ARC_DYN_FEE (its caller gates it), so with the flag off the dashboard is byte-identical.
// Every write goes through lib/client/arcDynOwner.ts, which simulates then signs from the CONNECTED
// owner wallet - this component never holds a key. The row is owner-gated by launcher.owner().
import { useCallback, useEffect, useMemo, useState } from "react";
import { useAccount } from "wagmi";
import { readContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { getAddress, isAddress, type Address } from "viem";
import { ARC_MAINNET_CHAIN_ID, arcV4LauncherFor, getChain } from "@/lib/chains";
import { arcV4LauncherDynAbi } from "@/lib/generated/arcV4LauncherDyn.abi";
import { setDefaultPlatformFee, setCreationFeeUsdc, lowerPlatformFees } from "@/lib/client/arcDynOwner";
import { ARC_MAX_FEE_BPS_SIDE } from "@/lib/arcDynFee";
import { ConnectWallet } from "@/components/ConnectWallet";
import { useToast } from "@/components/Toast";
import { Lock, Check } from "@/components/icons";

const CHAIN = "arc-mainnet";
const pct = (b: number) => `${(b / 100).toFixed(b % 100 === 0 ? 0 : 2)}%`;

export function ArcDynFeeControls() {
  const toast = useToast();
  const { address, isConnected } = useAccount();
  const [owner, setOwner] = useState<string | null>(null);
  const [live, setLive] = useState<{ buy: number; sell: number; creation: bigint } | null>(null);
  const [busy, setBusy] = useState("");
  // drafts
  const [buy, setBuy] = useState("");
  const [sell, setSell] = useState("");
  const [creation, setCreation] = useState("");
  const [tok, setTok] = useState("");
  const [tbuy, setTbuy] = useState("");
  const [tsell, setTsell] = useState("");

  const launcher = useMemo(() => { try { return arcV4LauncherFor(getChain(CHAIN)); } catch { return null; } }, []);
  const isOwner = !!(isConnected && address && owner && address.toLowerCase() === owner.toLowerCase());

  const load = useCallback(async () => {
    if (!launcher) { setLive(null); return; }
    try {
      const a = getAddress(launcher) as Address;
      const r = (fn: "owner" | "defaultPlatformBuyBps" | "defaultPlatformSellBps" | "creationFeeUsdc") =>
        readContract(wagmiConfig, { chainId: ARC_MAINNET_CHAIN_ID, address: a, abi: arcV4LauncherDynAbi, functionName: fn });
      const [o, b, s, c] = await Promise.all([r("owner"), r("defaultPlatformBuyBps"), r("defaultPlatformSellBps"), r("creationFeeUsdc")]);
      setOwner(o as string);
      setLive({ buy: Number(b), sell: Number(s), creation: BigInt(c as bigint) });
    } catch { setOwner(null); setLive(null); }
  }, [launcher]);
  useEffect(() => { load(); }, [load]);

  const bps = (s: string): number | null => (/^\d{1,4}$/.test(s.trim()) && Number(s) <= ARC_MAX_FEE_BPS_SIDE ? Number(s) : null);
  const run = async (key: string, fn: () => Promise<`0x${string}`>) => {
    if (!isOwner) return;
    setBusy(key);
    try {
      const h = await fn();
      toast({ kind: "ok", text: `Sent · ${h.slice(0, 10)}…` });
      await load();
    } catch (e: unknown) {
      const m = e as { shortMessage?: string; message?: string };
      toast({ kind: "err", text: m?.shortMessage ?? m?.message ?? "Transaction failed" });
    } finally { setBusy(""); }
  };

  if (!launcher) return null;

  return (
    <div className="glass mt-3 p-4">
      <div className="mb-1 flex items-center justify-between gap-2">
        <h2 className="font-display font-bold">Dynamic-fee launcher · owner</h2>
        {!isConnected ? <ConnectWallet /> : isOwner
          ? <span className="chip border-up/40 bg-up/10 text-up"><Check size={11} /> owner</span>
          : <span className="chip border-warn/40 bg-warn/10 text-warn"><Lock size={11} /> connect the owner wallet</span>}
      </div>
      <p className="mb-3 text-[11px] leading-snug text-mut">
        On-chain setters on ArcV4LauncherDyn + ArcDynFeeHook. Each tx is signed from the owner wallet. New launches are stamped with the default; existing tokens keep their launch fee (per-token platform fee can only be lowered).
      </p>

      {/* default platform fee (buy/sell) */}
      <div className="mb-3 rounded-xl border border-white/[0.07] bg-white/[0.02] p-3">
        <div className="mb-1 flex items-center justify-between gap-2">
          <span className="text-sm font-semibold">Default platform fee · buy / sell</span>
          <span className="chip border-acc/40 bg-acc/10 font-mono text-acc">{live ? `${pct(live.buy)} · ${pct(live.sell)}` : "…"}</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input inputMode="numeric" value={buy} onChange={(e) => setBuy(e.target.value.replace(/[^\d]/g, ""))} disabled={!isOwner || busy !== ""} className="input w-24 text-sm" aria-label="Default platform buy fee bps" placeholder="buy bps" />
          <input inputMode="numeric" value={sell} onChange={(e) => setSell(e.target.value.replace(/[^\d]/g, ""))} disabled={!isOwner || busy !== ""} className="input w-24 text-sm" aria-label="Default platform sell fee bps" placeholder="sell bps" />
          <button
            onClick={() => { const b = bps(buy), s = bps(sell); if (b === null || s === null) { toast({ kind: "err", text: `Enter 0-${ARC_MAX_FEE_BPS_SIDE} bps per side.` }); return; } run("plat", () => setDefaultPlatformFee(CHAIN, b, s)); }}
            disabled={!isOwner || busy !== "" || (bps(buy) === null || bps(sell) === null)} className="btn-primary btn-sm">
            {busy === "plat" ? "…" : "Set default"}
          </button>
        </div>
      </div>

      {/* creation fee */}
      <div className="mb-3 rounded-xl border border-white/[0.07] bg-white/[0.02] p-3">
        <div className="mb-1 flex items-center justify-between gap-2">
          <span className="text-sm font-semibold">Creation fee · USDC</span>
          <span className="chip border-acc/40 bg-acc/10 font-mono text-acc">{live ? `${(Number(live.creation) / 1e6).toLocaleString("en-US", { maximumFractionDigits: 2 })} USDC` : "…"}</span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input inputMode="decimal" value={creation} onChange={(e) => setCreation(e.target.value.replace(/[^\d.]/g, ""))} disabled={!isOwner || busy !== ""} className="input w-32 text-sm font-mono" aria-label="Creation fee in USDC" placeholder="USDC" />
          <button onClick={() => run("creation", () => setCreationFeeUsdc(CHAIN, creation))} disabled={!isOwner || busy !== "" || creation.trim() === ""} className="btn-primary btn-sm">
            {busy === "creation" ? "…" : "Set fee"}
          </button>
        </div>
      </div>

      {/* per-token lower */}
      <div className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-3">
        <div className="mb-1 text-sm font-semibold">Lower a token&apos;s platform fee</div>
        <p className="mb-2 text-[11px] text-mut">Per token, LOWER ONLY. The hook reverts if the new value is not below the current one.</p>
        <div className="flex flex-wrap items-center gap-2">
          <input value={tok} onChange={(e) => setTok(e.target.value)} disabled={!isOwner || busy !== ""} className="input w-full text-sm font-mono sm:w-80" aria-label="Token address" placeholder="0x… token" autoCapitalize="none" spellCheck={false} />
          <input inputMode="numeric" value={tbuy} onChange={(e) => setTbuy(e.target.value.replace(/[^\d]/g, ""))} disabled={!isOwner || busy !== ""} className="input w-24 text-sm" aria-label="New platform buy fee bps" placeholder="buy bps" />
          <input inputMode="numeric" value={tsell} onChange={(e) => setTsell(e.target.value.replace(/[^\d]/g, ""))} disabled={!isOwner || busy !== ""} className="input w-24 text-sm" aria-label="New platform sell fee bps" placeholder="sell bps" />
          <button
            onClick={() => { const b = bps(tbuy), s = bps(tsell); if (!isAddress(tok.trim())) { toast({ kind: "err", text: "Enter a valid 0x token address." }); return; } if (b === null || s === null) { toast({ kind: "err", text: `Enter 0-${ARC_MAX_FEE_BPS_SIDE} bps per side.` }); return; } run("lower", () => lowerPlatformFees(CHAIN, tok.trim(), b, s)); }}
            disabled={!isOwner || busy !== "" || !isAddress(tok.trim()) || bps(tbuy) === null || bps(tsell) === null} className="btn-primary btn-sm">
            {busy === "lower" ? "…" : "Lower"}
          </button>
        </div>
      </div>
    </div>
  );
}
