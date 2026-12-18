"use client";
// STARKPad launcher v8, creator dashboard on a v8 token's page: what the launch holds and owes, the fee, the split,
// the marketing wallet, buyback, max a wallet can hold, the airdrop and opening (bundle) wallets, and the actions the
// contracts offer. Each action: the page builds the ONE multicall itself (lib/starknet/launcherV8/calls.ts), the server
// re-reads chain, builds the same calls and dry-runs them from this wallet, and the wallet signs only when both match.
// Values change only after the success receipt and a fresh read ("Sent" is a status). Unread = "-". Renders nothing
// unless v8 is live and the token is a v8 launch.
import { useCallback, useMemo, useState } from "react";
import clsx from "clsx";
import { useT } from "@/lib/i18n/client";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { postJson } from "@/lib/client/starknetTx";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { fmtBps, fmtDate, fmtDuration, fmtWei, shortAddr } from "@/lib/format";
import { voyager } from "@/lib/starknet/constants";
import { snAddress, type SnCall } from "@/lib/starknet/encode";
import { V8 } from "@/lib/starknet/launcherV8/config";
import { actionCalls, type ActionArg } from "@/lib/starknet/launcherV8/calls";
import { HARD, launchViewFromWire, splitIsInstant, type ActionId, type ActionState, type LaunchView } from "@/lib/starknet/launcherV8/rules";
import type { Split4 } from "@/lib/starknet/launcherV8/abi";
import { useV8Send } from "./useV8Send";
import type { V8Answer } from "./NoticesV8";

const LABEL: Record<ActionId, string> = {
  claim: "Claim fees", payMarketing: "Pay the marketing wallet", buyback: "Run buyback", burnTreasury: "Burn the bought-back tokens",
  setBurn: "Buyback: burn or keep", lowerTax: "Lower the buy fee", raiseTax: "Schedule a buy fee raise", cancelTax: "Cancel the raise",
  openMaxWallet: "Remove the max a wallet can hold", proposeSplit: "Change the fee split", applySplit: "Apply the announced split", cancelSplit: "Cancel the split change",
  proposeMarketing: "Change the marketing wallet", applyMarketing: "Apply the new marketing wallet", cancelMarketing: "Cancel the wallet change",
  flushSnipe: "Send anti-snipe proceeds",
};
const NEEDS: Partial<Record<ActionId, "bps" | "wallet" | "split" | "burn">> = { lowerTax: "bps", raiseTax: "bps", proposeMarketing: "wallet", proposeSplit: "split", setBurn: "burn" };
const pctToBps = (s: string) => { const v = Number(s); return Number.isFinite(v) && v >= 0 ? Math.round(v * 100) : NaN; };
const isZero = (a: string) => { try { return BigInt(a || "0x0") === 0n; } catch { return true; } };

export function V8Dashboard({ token }: { token: string }) {
  const { t } = useT();
  const { conn, address } = useStarknetWallet();
  const url = V8 ? withBase(`/api/starknet/v8?token=${token}${address ? `&account=${address}` : ""}`) : null;
  const q = usePoll<V8Answer>(url, { every: 20_000, enabled: !!V8 });
  const v = useMemo(() => (q.data?.launch ? launchViewFromWire(q.data.launch) : null), [q.data]);
  const actions = (q.data?.actions as ActionState[] | undefined) ?? [];
  const refresh = q.refresh;
  const { step, setStep, send, busy } = useV8Send(`sn:v8:dash:${token}:${address}`, useCallback(() => { void refresh(); }, [refresh]));
  const [open, setOpen] = useState<ActionId | null>(null);
  const [val, setVal] = useState("");
  const [split, setSplit] = useState<Split4 | null>(null);
  if (!V8 || !v) return null;
  const mine = !!address && snAddress(address) === snAddress(v.creator);
  const shown = mine ? actions : actions.filter((a) => a.available); // a buyer sees only what anyone may press
  const strk = (x: bigint | null | undefined) => fmtWei(x ?? null, 18, "STRK");
  const tok = (x: bigint | null | undefined) => fmtWei(x ?? null, 18);
  const addr = (a: string) => (isZero(a) ? <span>-</span> : <a href={voyager("contract", a)} target="_blank" rel="noreferrer" className="num hover:text-fg">{shortAddr(a)}</a>);
  const now = v.chainNow;

  const argOf = (id: ActionId): ActionArg | null => {
    const need = NEEDS[id];
    if (!need) return {};
    if (need === "bps") { const b = pctToBps(val); return Number.isInteger(b) ? { bps: b } : null; }
    if (need === "wallet") { const w = snAddress(val); return w ? { wallet: w } : null; }
    if (need === "burn") return val === "burn" ? { burn: true } : val === "keep" ? { burn: false } : null;
    return split ? { split } : null;
  };
  const run = async (id: ActionId) => {
    const arg = argOf(id);
    if (!arg) { setStep({ k: "refused", why: t("Enter a value first.") }); return; }
    const expected: SnCall[] | null = actionCalls({ locker: V8!.locker, id: v.id, token: v.token, marketingWallet: v.marketingWallet }, id, arg);
    setStep({ k: "checking" });
    try {
      const r = await postJson<{ calls?: unknown; sim?: { ok: boolean; revertReason: string }; error?: string }>("/api/starknet/v8", { kind: "action", token: v.token, account: address, action: id, arg });
      if (r.error) { setStep({ k: "refused", why: t(r.error) }); return; }
      await send(conn, LABEL[id], expected, r.calls, r.sim ?? null);
    } catch (e) { setStep({ k: "refused", why: (e as Error).message }); }
  };

  const tax = v.buyTax, bb = v.buyback, s = v.split;
  return (
    <section className="glass space-y-3 p-4 text-xs" aria-label={t("Creator dashboard")} data-v8-dashboard>
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-sm font-bold text-acc">{t("Creator dashboard")}</h3>
        <span className="rounded-full bg-white/[0.06] px-2 py-0.5 text-[10.5px] font-semibold text-mut">STARKPad v8 #{v.id}</span>
      </div>
      {!mine && <p className="text-[11px] text-mut">{t("Read from the launch contracts. Only the creator wallet can change settings; anyone can run the public actions.")}</p>}
      <dl className="grid grid-cols-2 gap-x-3 gap-y-1.5">
        <dt className="text-mut">{t("Creator wallet")}</dt><dd className="text-right">{addr(v.creator)}</dd>
        <dt className="text-mut">{t("Fees go to")}</dt><dd className="text-right">{addr(v.taxReceiver)}</dd>
        <dt className="text-mut">{t("Pool fee (every trade)")}</dt><dd className="text-right num">{fmtBps(v.poolFeeBps)}</dd>
        <dt className="text-mut">{t("STARKPad's slice of it")}</dt><dd className="text-right num">{fmtBps(v.platformFeeBps)}</dd>
        <dt className="text-mut">{t("STARKPad's share of creator and marketing fees")}</dt><dd className="text-right num">{fmtBps(v.shareBps)}</dd>
        {tax.maxBps > 0 && (<><dt className="text-mut">{t("Buy fee now / ceiling")}</dt><dd className="text-right num">{fmtBps(tax.nowBps)} / {fmtBps(tax.maxBps)}</dd></>)}
        {tax.pendingAt > 0 && (<><dt className="text-mut">{t("Announced raise")}</dt><dd className="text-right num">{fmtBps(tax.pendingBps)} · {fmtDate(tax.pendingAt, { time: true })}</dd></>)}
        <dt className="text-mut">{t("Fee split")}</dt>
        <dd className="text-right num">{t("Holders {h} · Buyback {b} · Marketing {m} · Creator {c}", { h: fmtBps(s.holdersBps), b: fmtBps(s.buybackBps), m: fmtBps(s.marketingBps), c: fmtBps(s.creatorBps) })}</dd>
        {v.pendingSplit.effectiveAt > 0 && (<><dt className="text-mut">{t("Announced split")}</dt><dd className="text-right num">{fmtBps(v.pendingSplit.split.holdersBps)} / {fmtBps(v.pendingSplit.split.buybackBps)} / {fmtBps(v.pendingSplit.split.marketingBps)} / {fmtBps(v.pendingSplit.split.creatorBps)} · {fmtDate(v.pendingSplit.effectiveAt, { time: true })}</dd></>)}
        <dt className="text-mut">{t("Marketing wallet")}</dt><dd className="text-right">{addr(v.marketingWallet)}</dd>
        {v.pendingMarketing.effectiveAt > 0 && (<><dt className="text-mut">{t("Announced marketing wallet")}</dt><dd className="text-right">{addr(v.pendingMarketing.wallet)} · {fmtDate(v.pendingMarketing.effectiveAt, { time: true })}</dd></>)}
        <dt className="text-mut">{t("Unclaimed pool fees")}</dt><dd className="text-right num">{strk(v.poolQuoteFees)}</dd>
        {tax.maxBps > 0 && (<><dt className="text-mut">{t("Buy fee owed to creator")}</dt><dd className="text-right num">{tok(v.owed.creator)}</dd></>)}
        <dt className="text-mut">{t("Owed to the marketing wallet")}</dt><dd className="text-right num">{strk(v.marketingOwed[0])} + {tok(v.marketingOwed[1])}</dd>
        <dt className="text-mut">{t("Anti-snipe proceeds to the community")}</dt><dd className="text-right num">{tok(v.owed.community)}</dd>
        <dt className="text-mut">{t("Buyback")}</dt>
        <dd className="text-right num">{s.buybackBps === 0 ? "-" : t("{mode} · pending {pending} · spent {spent} · burned {burned} · kept {kept}", { mode: bb.burn ? t("burn") : t("keep"), pending: strk(bb.pending), spent: strk(bb.totalSpent), burned: tok(bb.totalBurned), kept: tok(bb.totalKept) })}</dd>
        {s.buybackBps > 0 && bb.lastAt > 0 && (<><dt className="text-mut">{t("Next buyback possible")}</dt><dd className="text-right num">{bb.lastAt + HARD.buybackIntervalSecs > now ? fmtDuration(bb.lastAt + HARD.buybackIntervalSecs - now) : t("now")}</dd></>)}
        <dt className="text-mut">{t("Max a wallet can hold")}</dt><dd className="text-right num">{!v.maxWallet ? "-" : v.maxWallet.removed || v.maxWallet.tiers === 0 || v.maxWallet.maxBps >= 10_000 ? t("No limit") : fmtBps(v.maxWallet.maxBps)}</dd>
        <dt className="text-mut">{t("Airdrop at launch")}</dt>
        <dd className="text-right num">{v.reserve.total === 0n ? "-" : t("{tokens} tokens to {n} wallets", { tokens: tok(v.reserve.total), n: v.reserve.sends ? new Set(v.reserve.sends.map((x) => x.to)).size : "-" })}</dd>
        <dt className="text-mut">{t("Opening buys")}</dt><dd className="text-right num">{t("{n} wallets · {quote} · {tokens} tokens", { n: v.terms.openingLegs, quote: strk(v.terms.openingQuote), tokens: tok(v.terms.openingTokens) })}</dd>
      </dl>
      {v.reserve.sends && v.reserve.sends.length > 0 && (
        <details className="rounded-xl border border-white/[0.06] p-2">
          <summary className="cursor-pointer text-mut">{t("Airdrop wallets")}</summary>
          <ul className="mt-1.5 space-y-1">
            {v.reserve.sends.map((o, i) => (
              <li key={i} className="flex justify-between gap-2"><span>{addr(o.to)}</span><span className="num">{tok(o.amount)}</span></li>
            ))}
          </ul>
        </details>
      )}
      {v.opening && v.opening.length > 0 && (
        <details className="rounded-xl border border-white/[0.06] p-2">
          <summary className="cursor-pointer text-mut">{t("Bundle wallets")}</summary>
          <ul className="mt-1.5 space-y-1">
            {v.opening.map((o, i) => (
              <li key={i} className="flex justify-between gap-2"><span>{addr(o.recipient)}</span><span className="num">{strk(o.quoteIn)} → {tok(o.tokens)}</span></li>
            ))}
          </ul>
        </details>
      )}
      <div className="space-y-2 border-t border-white/[0.06] pt-2.5">
        {shown.map((a) => (
          <div key={a.id} className="space-y-1.5">
            <button type="button" disabled={!a.available || busy} aria-expanded={open === a.id}
              onClick={() => { setOpen(open === a.id ? null : a.id); setVal(""); setSplit(a.id === "proposeSplit" ? { ...v.split } : null); setStep({ k: "idle" }); }}
              className={clsx("flex min-h-[40px] w-full items-center justify-between rounded-xl border px-3 text-left font-semibold transition motion-reduce:transition-none disabled:opacity-50", open === a.id ? "border-acc/50 text-fg" : "border-white/[0.08] text-fg hover:border-white/20")}>
              <span>{t(LABEL[a.id])}</span><span aria-hidden className="text-mut">{open === a.id ? "-" : "+"}</span>
            </button>
            {!a.available && a.reason && <p className="text-[10.5px] text-mut">{t(a.reason, { wait: fmtDuration(Math.max(0, bb.lastAt + HARD.buybackIntervalSecs - now)) })}</p>}
            {open === a.id && a.available && (
              <div className="space-y-2 rounded-xl border border-white/[0.06] p-3">
                {NEEDS[a.id] === "bps" && (
                  <label className="block">
                    <span className="text-[11px] text-mut">{a.id === "lowerTax" ? t("New buy fee, % (below {now}, effective at once)", { now: fmtBps(tax.nowBps) }) : t("New buy fee, % (above {now}, at most {max}; applies after {delay})", { now: fmtBps(tax.nowBps), max: fmtBps(tax.maxBps), delay: fmtDuration(tax.delay) })}</span>
                    <input className="input mt-1 py-1.5 font-mono text-xs" inputMode="decimal" value={val} onChange={(e) => setVal(e.target.value)} />
                  </label>
                )}
                {NEEDS[a.id] === "wallet" && (
                  <label className="block">
                    <span className="text-[11px] text-mut">{t("New marketing wallet (0x…). It takes over after {delay}; the old wallet keeps what it earned.", { delay: fmtDuration(v.terms.creatorDelay) })}</span>
                    <input className="input mt-1 py-1.5 font-mono text-xs" value={val} onChange={(e) => setVal(e.target.value)} />
                  </label>
                )}
                {NEEDS[a.id] === "burn" && (
                  <div className="flex gap-2" role="radiogroup" aria-label={t("Buyback: burn or keep")}>
                    {(["burn", "keep"] as const).map((m) => (
                      <button key={m} type="button" role="radio" aria-checked={val === m} onClick={() => setVal(m)} className={clsx("flex-1 rounded-lg border px-2 py-1.5", val === m ? "border-acc/60 text-fg" : "border-white/[0.08] text-mut")}>
                        {m === "burn" ? t("Burn what buyback buys") : t("Keep it in the launch treasury")}
                      </button>
                    ))}
                  </div>
                )}
                {NEEDS[a.id] === "split" && split && (
                  <div className="grid grid-cols-2 gap-2">
                    {(["holdersBps", "buybackBps", "marketingBps", "creatorBps"] as const).map((k) => (
                      <label key={k} className="block">
                        <span className="text-[11px] text-mut">{t({ holdersBps: "Holder rewards %", buybackBps: "Buyback %", marketingBps: "Marketing %", creatorBps: "Creator %" }[k])}</span>
                        <input className="input mt-1 py-1.5 font-mono text-xs" inputMode="decimal" defaultValue={split[k] / 100} onChange={(e) => setSplit({ ...split, [k]: pctToBps(e.target.value) })} />
                      </label>
                    ))}
                    <p className="col-span-2 text-[11px] text-mut">{splitIsInstant(v.split, split) ? t("Only holders / buyback grow: applies at once.") : t("Applies after the announced wait of {delay}.", { delay: fmtDuration(v.terms.creatorDelay) })}</p>
                  </div>
                )}
                <button type="button" disabled={busy} onClick={() => void run(a.id)} className="btn-primary w-full py-2 text-xs font-bold">{t("Check and sign")}</button>
              </div>
            )}
          </div>
        ))}
        <SendStatus step={step} />
      </div>
    </section>
  );
}

export function SendStatus({ step }: { step: ReturnType<typeof useV8Send>["step"] }) {
  const { t } = useT();
  if (step.k === "idle") return null;
  const link = (h: string) => <a href={voyager("tx", h)} target="_blank" rel="noreferrer" className="underline">{t("View transaction")}</a>;
  if (step.k === "checking") return <p role="status" className="text-[11px] text-mut">{t("Checking on chain…")}</p>;
  if (step.k === "signing") return <p role="status" className="text-[11px] text-mut">{t("Confirm in your wallet…")}</p>;
  if (step.k === "refused") return <p role="alert" className="text-[11px] text-danger">{t(step.why)}</p>;
  if (step.k === "sent") return <p role="status" className="text-[11px] text-mut">{t("Sent. Waiting for the network to confirm.")} {link(step.hash)}</p>;
  if (step.k === "landed") return <p role="status" className="text-[11px] text-[#3ee08f]">{t("Confirmed on chain.")} {link(step.hash)}</p>;
  if (step.k === "reverted") return <p role="alert" className="text-[11px] text-danger">{t("The network refused it: {why}", { why: step.why || "-" })} {link(step.hash)}</p>;
  return <p role="status" className="text-[11px] text-warn">{t("Not confirmed yet. It may still land; check before trying again.")} {link(step.hash)}</p>;
}
