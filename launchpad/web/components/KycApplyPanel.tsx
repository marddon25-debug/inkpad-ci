"use client";
// "Apply for KYC" on a token's page: shown to the token's CREATOR only. The creator fills the form,
// pays the fixed fee to the platform fee wallet, and the server verifies the payment on-chain
// before it stores the application (lib/server/kycApplications.ts). The owner reviews it on
// /dev/admin. The fee opens an application; it does not buy the badge.
import { useCallback, useEffect, useMemo, useState } from "react";
import { useWallets } from "@/lib/client/wallets/useWallets";
import { useToast } from "./Toast";
import { ShieldCheck, Info, Check, Close, Copy } from "./icons";
import { fmtUsd } from "@/lib/format";
import { canon, cleanFields, type KycFields, type PayAssetKind } from "@/lib/kycApply";
import { kycApply, kycQuote, kycStatus, payKycEvm, type KycQuote, type KycStatusAnswer } from "@/lib/client/kycApply";
import { LearnMore } from "@/components/LearnMore";

const trim0 = (s: string) => (s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") : s);

export function KycApplyPanel({ chain, token, creator, family }: { chain: string; token: string; creator: string; family: "evm" | "starknet" }) {
  const w = useWallets();
  const toast = useToast();
  const me = family === "evm" ? w.evm : w.starknet;
  const isCreator = !!me && !!creator && canon(me) === canon(creator);

  const [status, setStatus] = useState<KycStatusAnswer | null>(null);
  const [asset, setAsset] = useState<PayAssetKind>("usdc");
  const [quote, setQuote] = useState<KycQuote | null>(null);
  const [quoteErr, setQuoteErr] = useState("");
  const [form, setForm] = useState({ projectName: "", contact: "", teamLinks: "", docsLink: "" });
  const [txHash, setTxHash] = useState("");
  const [busy, setBusy] = useState<"" | "pay" | "submit">("");
  const [open, setOpen] = useState(false);

  const loadStatus = useCallback(() => {
    kycStatus(chain, token).then(setStatus).catch(() => setStatus(null));
  }, [chain, token]);
  useEffect(() => { if (isCreator) loadStatus(); }, [isCreator, loadStatus]);

  const loadQuote = useCallback(() => {
    setQuoteErr("");
    kycQuote(chain, token, asset)
      .then((q) => {
        setQuote(q);
        // A chain without USDC: fall back to its native coin.
        if (!q.assets.some((a) => a.kind === asset) && q.assets[0]) setAsset(q.assets[0].kind);
      })
      .catch((e: Error) => { setQuote(null); setQuoteErr(e.message); });
  }, [chain, token, asset]);
  useEffect(() => {
    if (!isCreator || !open) return;
    loadQuote();
    const id = setInterval(() => { if (!document.hidden) loadQuote(); }, 60_000); // the band is 3%
    return () => clearInterval(id);
  }, [isCreator, open, loadQuote]);

  const fields = useMemo((): { ok: true; v: KycFields } | { ok: false; error: string } => {
    try {
      return { ok: true, v: cleanFields({ ...form, teamLinks: form.teamLinks.split(/[\s,]+/).filter(Boolean) }) };
    } catch (e) {
      return { ok: false, error: (e as Error).message };
    }
  }, [form]);

  if (!isCreator) return null;

  const st = status?.status ?? "none";
  const canApply = (st === "none" || st === "rejected") && status?.payable !== false;

  async function submit(hash: string) {
    if (!fields.ok) return toast({ kind: "err", text: fields.error });
    setBusy("submit");
    try {
      await kycApply({ chain, token, asset, txHash: hash, fields: fields.v });
      setTxHash("");
      setOpen(false);
      loadStatus();
      toast({ kind: "ok", text: "Payment verified. Your KYC application is under review." });
    } catch (e) {
      toast({ kind: "err", text: (e as Error).message || "Could not verify that payment" });
    } finally {
      setBusy("");
    }
  }

  async function payAndApply() {
    if (!quote) return;
    if (!fields.ok) return toast({ kind: "err", text: fields.error });
    setBusy("pay");
    let hash: string;
    try {
      hash = await payKycEvm(quote);
    } catch (e) {
      setBusy("");
      const err = e as { shortMessage?: string; message?: string };
      return toast({ kind: "err", text: err.shortMessage ?? err.message ?? "Payment failed" });
    }
    // The money moved: keep the hash in the field so a failed verification can be retried.
    setTxHash(hash);
    await submit(hash);
  }

  const copy = (s: string) => navigator.clipboard?.writeText(s).then(() => toast({ kind: "ok", text: "Copied" }), () => {});
  const set = (k: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setForm((f) => ({ ...f, [k]: e.target.value }));

  return (
    <div className="glass p-4" id="kyc">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <ShieldCheck size={15} className="text-acc" />
          <span className="label">KYC for this token</span>
        </div>
        <span className="chip-new">{fmtUsd(status?.feeUsd ?? quote?.feeUsd ?? 299)} fee</span>
      </div>

      {st === "approved" && (
        <p className="mt-3 flex items-center gap-1.5 text-[13px] text-up"><Check size={13} /> {status?.legacy ? "Your creator wallet is already KYC verified: the badge shows on this token, no new application needed." : "Approved: the KYC badge shows on this token everywhere."}</p>
      )}
      {st === "pending" && (
        <p className="mt-3 flex items-start gap-1.5 text-[13px] text-warn"><Info size={13} className="mt-0.5 shrink-0" /> Payment verified. Your application is waiting for the platform&apos;s review.</p>
      )}
      {st === "rejected" && (
        <div className="mt-3 rounded-xl border border-danger/30 bg-danger/[0.06] p-3 text-[12px] leading-snug">
          <div className="flex items-center gap-1.5 font-semibold text-danger"><Close size={12} /> Application rejected</div>
          {status?.reason && <p className="mt-1 text-fg/85">Reason: {status.reason}</p>}
          <p className="mt-1 text-mut">Refunds are manual: contact the platform with your payment transaction.</p>
        </div>
      )}
      {status && !status.payable && st === "none" && (
        <p className="mt-3 text-[12px] text-mut">Applications are closed on this network: no fee wallet is configured.</p>
      )}

      {canApply && !open && (
        <>
          <p className="mt-3 text-[12px] leading-snug text-mut">
            Verify your team for a KYC badge on this token. <LearnMore to="kyc" />
          </p>
          <button type="button" onClick={() => setOpen(true)} className="btn-primary mt-3 w-full text-sm">Apply for KYC</button>
        </>
      )}

      {canApply && open && (
        <div className="mt-3 space-y-2.5">
          <div className="rounded-xl border border-warn/30 bg-warn/[0.06] p-3 text-[11px] leading-snug">
            <div className="font-semibold text-fg">The fee opens an application. It does not buy the badge.</div>
            <p className="mt-1 text-mut">Granted only if the review approves. Refunds are manual.</p>
          </div>
          <label className="block"><span className="label">Project name</span>
            <input className="input mt-1" value={form.projectName} onChange={set("projectName")} maxLength={80} placeholder="Your project" />
          </label>
          <label className="block"><span className="label">Contact (Telegram or email)</span>
            <input className="input mt-1" value={form.contact} onChange={set("contact")} maxLength={120} placeholder="@handle or you@team.com" autoCapitalize="none" spellCheck={false} />
          </label>
          <label className="block"><span className="label">Team member links (one per line)</span>
            <textarea className="input mt-1 min-h-[72px] py-2" value={form.teamLinks} onChange={set("teamLinks")} placeholder={"https://x.com/founder\nhttps://linkedin.com/in/cto"} spellCheck={false} />
          </label>
          <label className="block"><span className="label">Documents link</span>
            <input className="input mt-1" value={form.docsLink} onChange={set("docsLink")} placeholder="https://drive.google.com/… (shared with the platform)" spellCheck={false} />
          </label>
          <p className="hint">Only the platform owner can see what you submit here.</p>
          {!fields.ok && (form.projectName || form.contact || form.teamLinks || form.docsLink) && <p className="text-[11px] text-danger">{fields.error}</p>}

          <div>
            <div className="label mb-1.5">Pay with</div>
            <div className="seg">
              {(quote?.assets ?? [{ kind: "usdc", symbol: "USDC" }, { kind: "native", symbol: family === "starknet" ? "STRK" : "native" }]).map((a) => (
                <button key={a.kind} type="button" className="seg-btn" aria-pressed={asset === a.kind} onClick={() => setAsset(a.kind as PayAssetKind)}>{a.symbol}</button>
              ))}
            </div>
          </div>

          {quoteErr ? (
            <p className="text-[12px] text-danger">{quoteErr}</p>
          ) : !quote ? (
            <div className="skeleton h-20 w-full rounded-xl" />
          ) : !quote.payTo ? (
            <p className="text-[12px] text-mut">Applications are closed on this deployment: no fee wallet is configured.</p>
          ) : (
            <div className="rounded-xl border border-white/10 bg-black/20 p-3">
              <div className="label">Send exactly</div>
              <div className="mt-0.5 font-mono text-lg font-bold tabular-nums text-fg">{trim0(quote.amount)} <span className="text-sm text-mut">{quote.symbol}</span></div>
              <div className="mt-1 text-[11px] text-mut">{fmtUsd(quote.feeUsd)} at {fmtUsd(quote.unitUsd)} / {quote.symbol}. Accepted within 3%, from the creator wallet, within 72h.</div>
              <div className="mt-2 flex items-center justify-between gap-2 border-t border-white/[0.06] pt-2">
                <div className="min-w-0"><div className="label">To (platform fee wallet)</div><div className="truncate font-mono text-xs text-fg">{quote.payTo}</div></div>
                <button type="button" onClick={() => copy(quote.payTo)} className="btn-ghost btn-sm shrink-0"><Copy size={11} /> Copy</button>
              </div>
            </div>
          )}

          {family === "evm" && quote?.payTo && (
            <button type="button" onClick={payAndApply} disabled={!fields.ok || busy !== ""} className="btn-primary w-full text-sm">
              {busy === "pay" ? "Confirm in your wallet…" : busy === "submit" ? "Verifying…" : `Pay ${trim0(quote.amount)} ${quote.symbol} and apply`}
            </button>
          )}
          <div className="border-t border-white/[0.06] pt-2.5">
            <div className="label mb-1.5">{family === "evm" ? "Already paid? Submit the transaction" : "Send the fee from your creator wallet, then submit the transaction"}</div>
            <div className="flex gap-2">
              <input value={txHash} onChange={(e) => setTxHash(e.target.value.trim())} placeholder="0x… transaction hash" spellCheck={false} className="input font-mono text-xs" />
              <button type="button" onClick={() => submit(txHash)} disabled={!fields.ok || busy !== "" || !/^0x[0-9a-fA-F]{1,64}$/.test(txHash)} className="btn-ghost shrink-0 text-xs">
                {busy === "submit" ? "Verifying…" : "Submit"}
              </button>
            </div>
          </div>
          <button type="button" onClick={() => setOpen(false)} className="btn-ghost btn-sm w-full">Cancel</button>
        </div>
      )}
    </div>
  );
}
