"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useAccount } from "wagmi";
import { signMessage } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import { shortAddr } from "@/lib/format";
import { bpsLabel } from "@/lib/appFee";
import {
  settingMessage,
  PLATFORM_FEE_MIN_BPS,
  PLATFORM_FEE_MAX_BPS,
  type PlatformFeeKey,
} from "@/lib/platformFees";
import { ONCHAIN_FEE_CONTROLS } from "@/lib/onchainFeeControls";
import { ARC_DYN_FEE_ON } from "@/lib/arcDynFee";
import { ArcDynFeeControls } from "@/components/owner/ArcDynFeeControls";
import { ConnectWallet } from "@/components/ConnectWallet";
import { useToast } from "@/components/Toast";
import { Skeleton } from "@/components/ui";
import { ArrowLeft, ShieldCheck, Check, Close, Info, Refresh, Lock } from "@/components/icons";

interface SettingsResp {
  settings: { appSwapFeeBps: number; bundleFeeBps: number };
  defaults: { appSwapFeeBps: number; bundleFeeBps: number };
  owner: string;
  minBps: number;
  maxBps: number;
  read: boolean;
}

interface ArcFeeModel {
  label?: string;
  rpcLive?: boolean;
  creationFeeUsd?: number;
  creationFeeSymbol?: string;
  poolFeeBps?: number;
  curveFeeBps?: number;
}

// The two fees the owner sets at runtime. The store serves the live value; editing signs a
// message from the owner wallet and takes effect on the next request, no redeploy.
const WEB_ROWS: { key: PlatformFeeKey; label: string; desc: string }[] = [
  {
    key: "appSwapFeeBps",
    label: "App swap fee",
    desc: "The app's own fee on every swap it builds, on every chain - and the EVM launch-bundle fee (the bundler charges the app fee).",
  },
  {
    key: "bundleFeeBps",
    label: "Arc launch-bundle fee",
    desc: "The fee on an Arc launch bundle, on top of the in-tx fee the opening buy already paid.",
  },
];

/** A whole number of bps in [min, max], else null. */
function parseBps(raw: string, min: number, max: number): number | null {
  const s = raw.trim();
  if (!/^\d{1,7}$/.test(s)) return null;
  const n = Number(s);
  return n >= min && n <= max ? n : null;
}

export function PlatformFeeControls() {
  const toast = useToast();
  const { address, isConnected } = useAccount();

  const [data, setData] = useState<SettingsResp | null>(null);
  const [loadErr, setLoadErr] = useState(false);
  const [arc, setArc] = useState<ArcFeeModel | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [pending, setPending] = useState<PlatformFeeKey | null>(null); // which row is awaiting confirm
  const [busy, setBusy] = useState<PlatformFeeKey | "">("");

  const owner = data?.owner ?? null;
  const isOwner = useMemo(
    () => !!(isConnected && address && owner && address.toLowerCase() === owner.toLowerCase()),
    [isConnected, address, owner],
  );
  const maxBps = data?.maxBps ?? PLATFORM_FEE_MAX_BPS;
  const minBps = data?.minBps ?? PLATFORM_FEE_MIN_BPS;

  const load = useCallback(async () => {
    setLoadErr(false);
    try {
      const d: SettingsResp = await fetch(withBase("/api/platform-settings"), { cache: "no-store" }).then((r) => r.json());
      if (!d || !d.settings) throw new Error("bad response");
      setData(d);
      setDraft({ appSwapFeeBps: String(d.settings.appSwapFeeBps), bundleFeeBps: String(d.settings.bundleFeeBps) });
    } catch {
      setLoadErr(true);
    }
  }, []);

  const loadArc = useCallback(async () => {
    try {
      const d = await fetch(withBase("/api/fee-model?chain=arc-mainnet"), { cache: "no-store" }).then((r) => r.json());
      setArc((d?.models?.[0] as ArcFeeModel) ?? null);
    } catch {
      setArc(null); // the on-chain panel stays on "could not read" rather than lying
    }
  }, []);

  useEffect(() => { load(); loadArc(); }, [load, loadArc]);

  async function save(key: PlatformFeeKey) {
    if (!isOwner) return;
    const bps = parseBps(draft[key] ?? "", minBps, maxBps);
    if (bps === null) {
      toast({ kind: "err", text: `Enter a whole number of bps from ${minBps} to ${maxBps} (0% to ${bpsLabel(maxBps)}).` });
      return;
    }
    setBusy(key);
    try {
      const at = Date.now();
      const signature = await signMessage(wagmiConfig, { message: settingMessage({ key, bps, at }) });
      const d = await fetch(withBase("/api/platform-settings"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key, bps, at, signature }),
      }).then((r) => r.json());
      if (d.error) throw new Error(d.error);
      toast({ kind: "ok", text: `${WEB_ROWS.find((r) => r.key === key)?.label} set to ${bpsLabel(bps)}` });
      setPending(null);
      await load();
    } catch (e: any) {
      toast({ kind: "err", text: e?.shortMessage ?? e?.message ?? "Could not update the fee" });
    } finally {
      setBusy("");
    }
  }

  const onchainValue = (c: (typeof ONCHAIN_FEE_CONTROLS)[number]): string => {
    if (c.readFrom.kind === "static") return bpsLabel(c.readFrom.bps);
    if (!arc) return "…";
    const v = arc[c.readFrom.field];
    if (v === undefined || v === null || v < 0) return "n/a";
    if (c.unit === "usd") return `$${Number(v).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;
    return bpsLabel(Number(v));
  };

  return (
    <div>
      <Link href="/dev/admin" className="mb-4 inline-flex items-center gap-1.5 text-sm text-mut transition hover:text-acc">
        <ArrowLeft size={14} /> Platform admin
      </Link>
      <div className="mb-1 flex items-center gap-2">
        <ShieldCheck size={18} className="text-acc" />
        <h1 className="font-display text-2xl font-extrabold">Platform fees</h1>
      </div>
      <p className="mb-5 text-sm text-mut">
        Set the platform&apos;s own fees (0% to {bpsLabel(maxBps)}) at runtime - no redeploy. Changes take effect on the next request.
      </p>

      {/* fees-in / fee-rates hub */}
      <div className="mb-4 flex flex-wrap gap-2">
        <Link href="/dev/fees" className="chip border-white/15 bg-white/[0.03] hover:border-acc/60">
          Fees to collect (accrued) →
        </Link>
        <Link href="/dev/admin" className="chip border-white/15 bg-white/[0.03] hover:border-acc/60">
          Platform admin →
        </Link>
      </div>

      {/* owner identity */}
      {loadErr ? (
        <div className="glass mb-4 border-danger/40 p-4 text-sm text-danger">
          Couldn&apos;t read the platform settings. <button onClick={() => load()} className="underline">Retry</button>
        </div>
      ) : !data ? (
        <Skeleton className="mb-4 h-16 rounded-xl" />
      ) : (
        <div className="glass mb-4 flex flex-wrap items-center justify-between gap-2 p-4 text-sm">
          <div>
            <div className="label">Platform-owner wallet</div>
            <div className="font-mono">{shortAddr(owner ?? "")}</div>
          </div>
          {!isConnected ? (
            <ConnectWallet />
          ) : isOwner ? (
            <span className="chip border-up/40 bg-up/10 text-up"><Check size={11} /> you are the owner</span>
          ) : (
            <span className="chip border-warn/40 bg-warn/10 text-warn"><Lock size={11} /> connect the owner wallet</span>
          )}
        </div>
      )}

      {data && !data.read && (
        <div className="glass mb-4 border-warn/40 bg-warn/5 p-3 text-xs text-warn">
          <Info size={12} className="mr-1 inline" />
          The durable store did not answer - showing the documented defaults. Edits are disabled until it is reachable.
        </div>
      )}

      {/* web-controlled fees */}
      {data && (
        <div className="glass mb-4 p-4">
          <div className="mb-3 flex items-center justify-between gap-2">
            <h2 className="font-display font-bold">Web-controlled fees</h2>
            <button onClick={() => { load(); loadArc(); }} className="btn-ghost btn-sm" title="reload live values">
              <Refresh size={12} /> Refresh
            </button>
          </div>
          <div className="grid gap-3">
            {WEB_ROWS.map((row) => {
              const live = data.settings[row.key];
              const parsed = parseBps(draft[row.key] ?? "", minBps, maxBps);
              const invalid = (draft[row.key] ?? "") !== "" && parsed === null;
              const dirty = parsed !== null && parsed !== live;
              return (
                <div key={row.key} className="rounded-xl border border-white/[0.07] bg-white/[0.02] p-3">
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <span className="text-sm font-semibold">{row.label}</span>
                    <span className="chip border-acc/40 bg-acc/10 text-acc">live: {bpsLabel(live)}</span>
                  </div>
                  <p className="mb-2.5 text-[11px] leading-snug text-mut">{row.desc}</p>
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="flex items-center gap-1.5">
                      <input
                        inputMode="numeric"
                        value={draft[row.key] ?? ""}
                        onChange={(e) => { setDraft((d) => ({ ...d, [row.key]: e.target.value.replace(/[^\d]/g, "") })); setPending(null); }}
                        disabled={!isOwner || !data.read || busy !== ""}
                        className={`input w-24 text-sm ${invalid ? "border-danger/60" : ""}`}
                        aria-label={`${row.label} in bps`}
                      />
                      <span className="text-xs text-mut">bps</span>
                      <span className="text-xs text-fg">= {parsed !== null ? bpsLabel(parsed) : invalid ? "-" : bpsLabel(live)}</span>
                    </div>
                    {pending === row.key ? (
                      <div className="flex items-center gap-1.5">
                        <span className="text-[11px] text-warn">Sign to set {bpsLabel(parsed ?? live)}?</span>
                        <button onClick={() => save(row.key)} disabled={busy !== ""} className="btn-primary btn-sm">
                          {busy === row.key ? "…" : <><Check size={12} /> Confirm</>}
                        </button>
                        <button onClick={() => setPending(null)} disabled={busy !== ""} className="btn-ghost btn-sm"><Close size={12} /> Cancel</button>
                      </div>
                    ) : (
                      <button
                        onClick={() => setPending(row.key)}
                        disabled={!isOwner || !data.read || !dirty || busy !== ""}
                        className="btn-primary btn-sm"
                        title={!isOwner ? "owner only" : !dirty ? "change the value first" : "review and sign"}
                      >
                        Save
                      </button>
                    )}
                  </div>
                  {invalid && <p className="mt-1.5 text-[11px] text-danger">Enter 0 to {maxBps} bps (0% to {bpsLabel(maxBps)}).</p>}
                </div>
              );
            })}
          </div>
          {!isOwner && <p className="mt-3 text-[11px] text-warn">Connect the platform-owner wallet to edit. Every write is verified server-side.</p>}
        </div>
      )}

      {/* on-chain fees (read-only extension point) */}
      <div className="glass p-4">
        <div className="mb-1 flex items-center gap-2">
          <Lock size={16} className="text-mut" />
          <h2 className="font-display font-bold">On-chain fees {arc?.label ? `· ${arc.label}` : "· Arc"}</h2>
        </div>
        <p className="mb-3 text-[11px] leading-snug text-mut">
          A contract&apos;s own settings - read-only here. The setters wire in once the new Arc launcher ships.
        </p>
        <div className="grid gap-2">
          {ONCHAIN_FEE_CONTROLS.map((c) => (
            <div key={c.id} className="rounded-xl border border-white/[0.06] bg-white/[0.015] p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold">{c.label}</span>
                <span className="chip border-white/15 bg-white/[0.03] font-mono">{onchainValue(c)}</span>
              </div>
              <p className="mt-1 text-[11px] leading-snug text-mut">{c.description}</p>
              <p className="mt-1 text-[11px] italic text-mut/80">{c.note}</p>
            </div>
          ))}
        </div>
        {arc && arc.rpcLive === false && (
          <p className="mt-2 text-[11px] text-warn">Arc RPC did not answer - some live values show n/a.</p>
        )}
      </div>

      {/* The dynamic-fee launcher's owner setters (ONCHAIN_FEE_CONTROLS extension point).
          Behind NEXT_PUBLIC_ARC_DYN_FEE, so with the flag off this renders nothing. */}
      {ARC_DYN_FEE_ON && <ArcDynFeeControls />}
    </div>
  );
}
