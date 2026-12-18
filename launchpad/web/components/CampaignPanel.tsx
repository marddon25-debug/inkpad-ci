"use client";
import { useMemo, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { useAccount } from "wagmi";
import { signMessage } from "wagmi/actions";
import { isAddress, getAddress } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { useChain } from "@/components/ChainProvider";
import { useToast } from "@/components/Toast";
import { ConnectWallet } from "@/components/ConnectWallet";
import { KolCard, KolLine } from "@/components/KolCard";
import { ExternalLink, Info } from "@/components/icons";
import { getChain } from "@/lib/chains";
import { shortAddr, fmtUsd } from "@/lib/format";
import {
  PAID_PROMO,
  campaignCreateMessage,
  campaignActionMessage,
  normBudget,
  createCampaign,
  campaignAct,
  type CampaignAction,
  type CampaignView,
  type KolView,
} from "@/lib/client/kol";

// Campaigns: a project pays approved creators to post about its token.
//
// LABELLING IS NOT DECORATION HERE. A campaign card carries the words "PAID PROMOTION" at
// the top, in full, at the same size as the rest of the card. Undisclosed paid promotion
// of a financial product is the thing that ends platforms, and a small grey "sponsored"
// is not disclosure.

const utc = (sec: number) => (sec > 0 ? new Date(sec * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "-");
/** <input type="datetime-local"> holds LOCAL wall time; store the absolute instant. */
const toEpoch = (v: string) => (v ? Math.floor(new Date(v).getTime() / 1000) : 0);

const TONE: Record<string, string> = {
  draft: "chip-mut",
  funded: "chip-warn",
  live: "chip-ok",
  ended: "chip-mut",
  cancelled: "chip-bad",
};

/** The disclosure. Rendered by every campaign surface, no exceptions. */
export function PaidPromoBanner({ className }: { className?: string }) {
  return (
    <div className={clsx("flex items-start gap-2 rounded-xl border border-warn/40 bg-warn/10 px-3 py-2 text-warn", className)}>
      <Info size={13} className="mt-0.5 shrink-0" />
      <p className="text-xs font-semibold leading-snug">{PAID_PROMO}</p>
    </div>
  );
}

export function CampaignCard({ c, actions }: { c: CampaignView; actions?: React.ReactNode }) {
  const ex = getChain(c.chain).explorer?.replace(/\/$/, "") ?? "";
  return (
    <div className="glass flex flex-col gap-2.5 p-4">
      <PaidPromoBanner />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <Link href={`/token/${c.token}`} className="font-display font-bold hover:text-acc">
          ${c.symbol}
        </Link>
        <span className={TONE[c.phase] ?? "chip-mut"}>{c.phase}</span>
        <span className="ml-auto hint">
          <span className="num text-fg">{fmtUsd(c.budgetUsd)}</span> budget
        </span>
      </div>

      <div className="flex flex-wrap gap-1.5">
        {c.kolHandles.map((k) => (
          <KolLine key={k.wallet} handle={k.handle} wallet={k.wallet} />
        ))}
      </div>

      <p className="text-xs leading-relaxed text-mut">{c.deliverables}</p>

      <div className="hint flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="num">
          {utc(c.startAt)} - {utc(c.endAt)}
        </span>
        <span>paid by {shortAddr(c.project)}</span>
        {c.fundingTx && ex && (
          <a href={`${ex}/tx/${c.fundingTx}`} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-acc hover:underline">
            funding tx <ExternalLink size={10} />
          </a>
        )}
        {c.deliveredAt && <span className="text-up">delivery confirmed</span>}
      </div>
      {actions}
    </div>
  );
}

/**
 * Project side: create a campaign, then move it along.
 *
 *   draft -> funded (record the funding tx) -> live (platform checks it) -> delivered
 *
 * The funding step is not a formality: the API refuses go-live without a recorded funding
 * proof, so the gate survives someone driving the endpoint directly.
 */
export function CampaignPanel({ kols, mineCampaigns, onDone }: { kols: KolView[]; mineCampaigns: CampaignView[]; onDone: () => void }) {
  const { chain } = useChain();
  const { address, isConnected } = useAccount();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const [token, setToken] = useState("");
  const [symbol, setSymbol] = useState("");
  const [budget, setBudget] = useState("");
  const [deliverables, setDeliverables] = useState("");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const [tx, setTx] = useState<Record<string, string>>({});

  const owned = useMemo(
    () => (address ? mineCampaigns.filter((c) => c.project.toLowerCase() === address.toLowerCase()) : []),
    [mineCampaigns, address],
  );
  const toggle = (w: string) => setPicked((p) => (p.includes(w) ? p.filter((x) => x !== w) : [...p, w]));

  async function submit() {
    if (!address) return;
    if (!isAddress(token)) return toast({ kind: "err", text: "Enter the token address" });
    const budgetUsd = normBudget(budget); // clamped exactly as the server does, or the signature 403s
    const startAt = toEpoch(start);
    const endAt = toEpoch(end);
    if (!picked.length) return toast({ kind: "err", text: "Pick at least one creator" });
    if (!(budgetUsd > 0)) return toast({ kind: "err", text: "Budget must be above zero" });
    if (!(endAt > startAt && startAt > 0)) return toast({ kind: "err", text: "Set a start and a later end" });
    setBusy("create");
    try {
      const t = getAddress(token);
      const signature = await signMessage(wagmiConfig, { message: campaignCreateMessage(address, t, budgetUsd, endAt) });
      await createCampaign(
        { chain, project: address, token: t, symbol: symbol.trim().toUpperCase(), kols: picked, budgetUsd, deliverables, startAt, endAt },
        signature,
      );
      toast({ kind: "ok", text: "Campaign created - record the funding next" });
      setOpen(false);
      setPicked([]);
      setToken("");
      setSymbol("");
      setBudget("");
      setDeliverables("");
      onDone();
    } catch (e: any) {
      toast({ kind: "err", text: e?.shortMessage ?? e?.message ?? "Failed" });
    } finally {
      setBusy("");
    }
  }

  async function act(c: CampaignView, action: CampaignAction) {
    if (!address) return;
    const detail = action === "fund" ? (tx[c.id] ?? "").trim() : "";
    if (action === "fund" && !/^0x[0-9a-fA-F]{64}$/.test(detail)) return toast({ kind: "err", text: "Paste the funding transaction hash" });
    const key = `${c.id}:${action}`;
    setBusy(key);
    try {
      const signature = await signMessage(wagmiConfig, { message: campaignActionMessage(action, c.id, detail) });
      await campaignAct({ id: c.id, act: action, signer: address, signature, chain, detail });
      toast({ kind: "ok", text: `Campaign ${action === "fund" ? "funding recorded" : action}` });
      onDone();
    } catch (e: any) {
      toast({ kind: "err", text: e?.shortMessage ?? e?.message ?? "Failed" });
    } finally {
      setBusy("");
    }
  }

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-display font-bold">Run a campaign</h2>
        {!isConnected ? <ConnectWallet /> : <button onClick={() => setOpen((v) => !v)} className="btn-primary btn-sm">{open ? "Close" : "New campaign"}</button>}
      </div>

      {open && isConnected && (
        <div className="glass mb-3 grid gap-3 p-4">
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="grid gap-1">
              <span className="label">Token address</span>
              <input value={token} onChange={(e) => setToken(e.target.value)} placeholder="0x…" className="input num text-xs" />
            </label>
            <label className="grid gap-1">
              <span className="label">Symbol</span>
              <input value={symbol} onChange={(e) => setSymbol(e.target.value)} placeholder="IGNITE" maxLength={32} className="input text-xs" />
            </label>
            <label className="grid gap-1">
              <span className="label">Budget (USD)</span>
              <input value={budget} onChange={(e) => setBudget(e.target.value)} inputMode="numeric" placeholder="2500" className="input num text-xs" />
            </label>
            <label className="grid gap-1">
              <span className="label">Start (local)</span>
              <input type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} className="input text-xs" />
            </label>
            <label className="grid gap-1">
              <span className="label">End (local)</span>
              <input type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} className="input text-xs" />
            </label>
            <label className="grid gap-1 sm:col-span-2">
              <span className="label">Deliverables</span>
              <input
                value={deliverables}
                onChange={(e) => setDeliverables(e.target.value)}
                maxLength={600}
                placeholder="3 posts + 1 space, over the window"
                className="input text-xs"
              />
            </label>
          </div>

          <div>
            <div className="label mb-1.5">Creators ({picked.length} picked)</div>
            {kols.length === 0 ? (
              <p className="hint">No approved creators yet.</p>
            ) : (
              <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                {kols.map((k) => (
                  <KolCard key={k.id} kol={k} selected={picked.includes(k.wallet)} onToggle={toggle} />
                ))}
              </div>
            )}
          </div>

          <p className="hint">No funds move here - you pay the creators yourself and record the transaction.</p>
          <button onClick={submit} disabled={busy !== ""} className="btn-primary btn-sm justify-self-start">
            {busy === "create" ? "…" : "Create campaign"}
          </button>
        </div>
      )}

      {owned.length > 0 && (
        <div className="grid gap-2">
          {owned.map((c) => (
            <CampaignCard
              key={c.id}
              c={c}
              actions={
                <div className="flex flex-wrap items-center gap-1.5 border-t border-white/[0.06] pt-2.5">
                  {(c.status === "draft" || c.status === "funded") && (
                    <>
                      <input
                        value={tx[c.id] ?? c.fundingTx ?? ""}
                        onChange={(e) => setTx((t) => ({ ...t, [c.id]: e.target.value }))}
                        placeholder="Funding tx hash 0x…"
                        className="input num min-w-[12rem] flex-1 py-1.5 text-xs"
                      />
                      <button onClick={() => act(c, "fund")} disabled={busy !== ""} className="btn-primary btn-sm">
                        {busy === `${c.id}:fund` ? "…" : "Record funding"}
                      </button>
                    </>
                  )}
                  {c.status === "funded" && <span className="hint">Waiting on the platform&apos;s funding check.</span>}
                  {c.status === "live" && (
                    <button onClick={() => act(c, "delivered")} disabled={busy !== ""} className="btn-ghost btn-sm">
                      {busy === `${c.id}:delivered` ? "…" : "Confirm delivery"}
                    </button>
                  )}
                  {c.status !== "cancelled" && c.status !== "ended" && (
                    <button onClick={() => act(c, "cancel")} disabled={busy !== ""} className="btn-ghost btn-sm">
                      {busy === `${c.id}:cancel` ? "…" : "Cancel"}
                    </button>
                  )}
                </div>
              }
            />
          ))}
        </div>
      )}
    </div>
  );
}
