"use client";
// STARKPad launcher v8, the launch flow: Basics, Supply (airdrop), Fees, Protection, Bundle, Review. Every limit comes
// from the locker's on-chain platform config read at page load (/api/starknet/v8?what=config); the checks are the
// contracts' own bounds (lib/starknet/launcherV8/rules.ts). Review asks the server to validate, build and dry-run the
// ONE launch multicall; the page rebuilds those calls from what was entered and signs only when they match. The token
// shows as launched only after the success receipt.
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import clsx from "clsx";
import { useT } from "@/lib/i18n/client";
import { postJson } from "@/lib/client/starknetTx";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { withBase } from "@/lib/basePath";
import { DASH, fmtBps, fmtDuration, fmtPct, fmtUsdCompact, fmtWei, shortAddr } from "@/lib/format";
import { V8 } from "@/lib/starknet/launcherV8/config";
import { inputsFromWire, inputsProblem, launchCallsV8, type LaunchInputsWire } from "@/lib/starknet/launcherV8/calls";
import {
  airdropDrops, caps, checkDraft, disclosures, feeBreakdown, parseAirdrop, poolFee, snipeSplit, startRowUsd, strictestHoldBps, supplyRawOf,
  type Draft, type Limits, type Problem,
} from "@/lib/starknet/launcherV8/rules";
import type { SnCall } from "@/lib/starknet/encode";
import { useV8Send } from "./useV8Send";
import { SendStatus } from "./DashboardV8";

interface ConfigAnswer { limits: Limits; defaults: Draft; strkUsd: number; platformFeeBps: number; quote: string; locker: string; tokenClass: string }
interface PlanAnswer {
  problems: Problem[]; inputs?: LaunchInputsWire; calls?: SnCall[]; token?: string; legs?: { to: string; tokens: string }[];
  poolFeeBps?: number; startMcapUsd?: number; sim?: { ok: boolean; simulated: boolean; revertReason: string; feeFri: string }; error?: string;
}
const STEPS = ["Basics", "Supply", "Fees", "Protection", "Bundle", "Review"] as const;
type StepName = (typeof STEPS)[number];
const FIELDS: Record<StepName, string[]> = {
  Basics: ["name", "symbol", "supply", "startMcap"], Supply: ["airdrop"], Fees: ["poolTax", "buyTax", "buyTaxMax", "buyTaxMkt", "split", "marketingWallet", "platformFee"],
  Protection: ["snipe", "whitelist", "tiers"], Bundle: ["bundle"], Review: [],
};
const pct = (bps: number) => String(bps / 100);
const toBps = (s: string) => { const v = Number(s); return Number.isFinite(v) && v >= 0 ? Math.round(v * 100) : NaN; };

function Err({ ps }: { ps: Problem[] }) {
  const { t } = useT();
  return ps.length ? <ul className="space-y-0.5 text-[11px] text-danger" role="alert">{ps.map((p, i) => <li key={i}>{t(p.key, p.vars)}</li>)}</ul> : null;
}
function Num({ label, value, onChange, hint }: { label: string; value: string | number; onChange: (s: string) => void; hint?: string }) {
  return (
    <label className="block">
      <span className="text-[11px] text-mut">{label}</span>
      <input className="input mt-1 py-1.5 font-mono text-xs" inputMode="decimal" value={value} onChange={(e) => onChange(e.target.value)} />
      {hint && <span className="mt-0.5 block text-[10.5px] text-mut">{hint}</span>}
    </label>
  );
}
function Row({ k, v }: { k: string; v: ReactNode }) {
  return (<><dt className="text-mut">{k}</dt><dd className="text-right num">{v}</dd></>);
}

export function LaunchV8() {
  const { t } = useT();
  const { conn, address } = useStarknetWallet();
  const [cfg, setCfg] = useState<ConfigAnswer | null>(null);
  const [cfgErr, setCfgErr] = useState("");
  const [d, setD] = useState<Draft | null>(null);
  const [at, setAt] = useState<StepName>("Basics");
  const [plan, setPlan] = useState<PlanAnswer | null>(null);
  const [launched, setLaunched] = useState<string>("");
  const load = useCallback(async () => {
    setCfgErr("");
    try {
      const r = await fetch(withBase("/api/starknet/v8?what=config"), { cache: "no-store" });
      const j = (await r.json()) as ConfigAnswer & { error?: string };
      if (!r.ok || j.error) throw new Error(j.error || `HTTP ${r.status}`);
      setCfg(j);
      setD((x) => x ?? j.defaults);
    } catch (e) { setCfgErr((e as Error).message); }
  }, []);
  useEffect(() => { if (V8) void load(); }, [load]);
  const { step, send, busy } = useV8Send(`sn:v8:launch:${address}`, useCallback(() => { setLaunched(plan?.token ?? ""); }, [plan]));
  const set = (p: Partial<Draft>) => { setD((x) => (x ? { ...x, ...p } : x)); setPlan(null); };

  const problems = useMemo(() => (cfg && d ? checkDraft(d, cfg.limits, { creator: address || "0x1", quote: cfg.quote, platformFeeBps: cfg.platformFeeBps, strkUsd: cfg.strkUsd }) : []), [cfg, d, address]);
  if (!V8) return null;
  if (cfgErr) return <div className="glass p-4 text-xs text-danger" role="alert">{t("The launch limits couldn't be read from chain: {why}", { why: cfgErr })} <button type="button" className="underline" onClick={() => void load()}>{t("Try again")}</button></div>;
  if (!cfg || !d) return <div className="glass p-4 text-xs text-mut" role="status">{t("Reading the launch limits from chain…")}</div>;
  if (!cfg.limits.quoteAllowed) return <div className="glass p-4 text-xs text-warn" role="status">{t("Launches aren't open yet: STARKPad hasn't enabled STRK on the new launcher.")}</div>;

  const L = cfg.limits, c = caps(L), cf = L.config;
  const buyFeeOn = c.buyTaxBps > 0; // the platform's buy fee cap; 0 = no changeable buy fee on this deploy
  const pf = poolFee(d.tier, cfg.platformFeeBps, d.poolTaxBps);
  const fb = feeBreakdown({ poolFeeBps: pf.bps, platformFeeBps: cfg.platformFeeBps, poolTaxBps: d.poolTaxBps, split: d.split, shareBps: cf.creatorShareBps, buyTaxBps: d.buyTaxMaxBps, buyTaxMktBps: d.buyTaxMktBps });
  const snipe = snipeSplit(10_000n, cf.snipePlatformBps, cf.snipeCreatorBps);
  const supplyRaw = Number.isInteger(d.supplyTokens) && d.supplyTokens > 0 ? supplyRawOf(d.supplyTokens) : 0n;
  const air = airdropDrops(parseAirdrop(d.airdrop, supplyRaw));
  const airBps = supplyRaw > 0n ? Number((air.total * 1_000_000n) / supplyRaw) / 100 : 0;
  const disc = disclosures(d, cf, { wallets: air.per.size, bps: airBps });
  const row0 = startRowUsd(d), strict = strictestHoldBps(d);
  const stepProblems = (s: StepName) => problems.filter((p) => FIELDS[s].includes(p.field));
  const review = async () => {
    setPlan(null);
    try {
      const r = await postJson<PlanAnswer>("/api/starknet/v8", { kind: "launch", creator: address, draft: d });
      setPlan(r.error ? { problems: [{ field: "", key: r.error }] } : r);
    } catch (e) { setPlan({ problems: [{ field: "", key: (e as Error).message }] }); }
  };
  const sign = async () => {
    if (!plan?.inputs || !plan.calls) return;
    const inputs = inputsFromWire(plan.inputs);
    const bad = inputsProblem(inputs, d, air.drops, address, { locker: V8!.locker, tokenClass: V8!.tokenClass, quote: cfg.quote });
    if (bad) { setPlan({ ...plan, problems: [{ field: "", key: bad }] }); return; }
    await send(conn, "Launch", launchCallsV8(inputs), plan.calls, plan.sim?.simulated ? plan.sim : null);
  };

  if (launched) {
    return (
      <div className="glass space-y-2 p-4 text-xs" role="status">
        <p className="font-semibold text-[#3ee08f]">{t("{symbol} is live: confirmed on chain.", { symbol: d.symbol })}</p>
        <a className="btn-primary inline-block px-3 py-2 font-bold" href={withBase(`/terminal/${launched}`)}>{t("Open the token page")}</a>
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <nav className="flex flex-wrap gap-1.5" aria-label={t("Launch steps")}>
        {STEPS.map((s, i) => (
          <button key={s} type="button" onClick={() => setAt(s)} aria-current={at === s ? "step" : undefined}
            className={clsx("rounded-full border px-2.5 py-1 text-[11px] font-semibold", at === s ? "border-acc/60 text-fg" : "border-white/[0.08] text-mut", stepProblems(s).length && "border-danger/50")}>
            {i + 1}. {t(s)}
          </button>
        ))}
      </nav>
      <section className="glass space-y-3 p-4 text-xs">
        {at === "Basics" && (<>
          <label className="block"><span className="text-[11px] text-mut">{t("Name")}</span><input className="input mt-1 py-1.5 text-xs" value={d.name} onChange={(e) => set({ name: e.target.value })} /></label>
          <label className="block"><span className="text-[11px] text-mut">{t("Ticker")}</span><input className="input mt-1 py-1.5 text-xs uppercase" value={d.symbol} onChange={(e) => set({ symbol: e.target.value.toUpperCase() })} /></label>
          <Num label={t("Total supply (tokens)")} value={d.supplyTokens} onChange={(s) => set({ supplyTokens: Math.floor(Number(s)) })} />
          <Num label={t("Starting market cap, USD")} value={d.startMcapUsd} onChange={(s) => set({ startMcapUsd: Number(s) })} hint={t("STRK now: {usd}", { usd: cfg.strkUsd > 0 ? `$${cfg.strkUsd.toFixed(4)}` : DASH })} />
          <div className="flex gap-2" role="radiogroup" aria-label={t("Pool fee tier")}>
            {(["1", "0.3"] as const).map((tier) => (
              <button key={tier} type="button" role="radio" aria-checked={d.tier === tier} onClick={() => set({ tier })} className={clsx("flex-1 rounded-lg border px-2 py-1.5", d.tier === tier ? "border-acc/60 text-fg" : "border-white/[0.08] text-mut")}>
                {t("{pct} pool", { pct: `${tier}%` })}
              </button>
            ))}
          </div>
          <Err ps={stepProblems("Basics")} />
        </>)}

        {at === "Supply" && (<>
          <p className="text-[11px] text-mut">{t("Everything not airdropped goes into the pool, locked for good. You keep no supply: buy yours in the Bundle step.")}</p>
          <label className="block">
            <span className="text-[11px] text-mut">{t("Airdrop at launch (optional, off by default): up to {n} lines, at most {pct} of supply in total", { n: 50, pct: fmtBps(c.reserveBps) })}</span>
            <textarea className="input mt-1 h-24 py-1.5 font-mono text-xs" placeholder={t("address, % of supply   (or: address, 2500000 tokens)")} value={d.airdrop} onChange={(e) => set({ airdrop: e.target.value })} />
          </label>
          <p className="text-[11px] text-mut">{t("Airdrop total: {pct} of supply to {n} wallets. A wallet listed twice gets both amounts.", { pct: fmtPct(airBps), n: air.per.size })}</p>
          {strict !== null && <p className="text-[11px] text-warn">{t("The max a wallet can hold applies to these wallets after launch: one holding more than {pct} can't receive more tokens until the open tier (it can always sell). Above {start}, the limit at launch, the airdrop is refused.", { pct: fmtBps(strict), start: row0 ? `${row0.pct}%` : DASH })}</p>}
          <Err ps={stepProblems("Supply")} />
        </>)}

        {at === "Fees" && (<>
          {buyFeeOn && (<>
            <Num label={t("Buy fee ceiling, % (at most {max})", { max: fmtBps(c.buyTaxBps) })} value={pct(d.buyTaxMaxBps)} onChange={(s) => set({ buyTaxMaxBps: toBps(s), ...(toBps(s) > 0 ? { poolTaxBps: 0 } : {}) })} hint={t("Fixed at launch. You can raise up to it only after the announced wait.")} />
            {d.buyTaxMaxBps > 0 && (<>
              <Num label={t("Buy fee at launch, %")} value={pct(d.buyTaxBps)} onChange={(s) => set({ buyTaxBps: toBps(s) })} />
              <Num label={t("Marketing part of the buy fee, %")} value={pct(d.buyTaxMktBps)} onChange={(s) => set({ buyTaxMktBps: toBps(s) })} />
            </>)}
          </>)}
          {d.buyTaxMaxBps === 0 && (
            <Num label={t("Creator pool tax, % (0 to {max}), on every buy and sell, fixed for good", { max: fmtBps(600) })} value={pct(d.poolTaxBps)} onChange={(s) => set({ poolTaxBps: toBps(s) })} />
          )}
          <p className="text-[11px] font-semibold">{t("Pool fee split")}</p>
          <div className="grid grid-cols-2 gap-2">
            <Num label={t("Holder rewards %")} value={pct(d.split.holdersBps)} onChange={(s) => set({ split: { ...d.split, holdersBps: toBps(s) } })} />
            <Num label={t("Buyback %")} value={pct(d.split.buybackBps)} onChange={(s) => set({ split: { ...d.split, buybackBps: toBps(s) } })} />
            <Num label={t("Marketing %")} value={pct(d.split.marketingBps)} onChange={(s) => set({ split: { ...d.split, marketingBps: toBps(s) } })} />
            <Num label={t("Creator %")} value={pct(d.split.creatorBps)} onChange={(s) => set({ split: { ...d.split, creatorBps: toBps(s) } })} />
          </div>
          <label className="block"><span className="text-[11px] text-mut">{t("Marketing wallet (0x…)")}</span><input className="input mt-1 py-1.5 font-mono text-xs" value={d.marketingWallet} onChange={(e) => set({ marketingWallet: e.target.value })} /></label>
          <dl className="grid grid-cols-2 gap-x-3 gap-y-1 rounded-xl border border-white/[0.06] p-2.5">
            <Row k={t("Pool fee, every buy and sell")} v={fmtBps(pf.bps)} />
            {d.poolTaxBps > 0 && <Row k={t("Creator pool tax, after STARKPad's share")} v={fmtBps(fb.pool.poolTax)} />}
            {buyFeeOn && <Row k={t("Most a buy can cost (pool fee + buy fee ceiling, cap {cap})", { cap: fmtBps(c.totalCostBps) })} v={fmtBps(pf.bps + d.buyTaxMaxBps)} />}
            <Row k={t("STARKPad: its slice of the pool fee")} v={fmtBps(fb.pool.platformSlice)} />
            <Row k={t("STARKPad: {share} of the creator and marketing shares", { share: fmtBps(cf.creatorShareBps) })} v={fmtBps(fb.pool.platformFromCreator)} />
            {d.buyTaxMaxBps > 0 && <Row k={t("STARKPad: {share} of the buy fee", { share: fmtBps(cf.creatorShareBps) })} v={fmtBps(fb.buyTax.platform)} />}
            <Row k={t("STARKPad in all, per buy / per sell")} v={`${fmtBps(fb.platformBuy)} / ${fmtBps(fb.platformSell)}`} />
            <Row k={t("Holder rewards / buyback (never cut)")} v={`${fmtBps(fb.pool.holders)} / ${fmtBps(fb.pool.buyback)}`} />
            <Row k={t("Marketing / creator, after STARKPad's share")} v={`${fmtBps(fb.pool.marketing + fb.buyTax.marketing)} / ${fmtBps(fb.pool.creator + fb.buyTax.creator)}`} />
          </dl>
          <p className="text-[10.5px] text-mut">{d.buyTaxMaxBps > 0 ? t("Figures are % of each trade, at the buy fee ceiling. Amounts round down in the contract, to the wei.") : t("Figures are % of each trade. Amounts round down in the contract, to the wei.")}</p>
          <Err ps={stepProblems("Fees")} />
        </>)}

        {at === "Protection" && (<>
          <Num label={t("Anti-snipe tax at open, % (0 to {max})", { max: fmtBps(9000) })} value={pct(d.snipeBps)} onChange={(s) => set({ snipeBps: toBps(s) })} />
          <Num label={t("Anti-snipe timer, seconds (0 to {max})", { max: 300 })} value={d.snipeSecs} onChange={(s) => set({ snipeSecs: Math.floor(Number(s)) })} hint={t("The tax falls to 0 in a straight line over the timer.")} />
          <p className="text-[11px] text-mut">{t("Anti-snipe tax goes {p} to STARKPad, {c} to you and {h} to holder rewards.", { p: fmtBps(Number(snipe.platform)), c: fmtBps(Number(snipe.creator)), h: fmtBps(Number(snipe.community)) })}</p>
          <label className="block">
            <span className="text-[11px] text-mut">{t("Tax-free list (one address per line, up to 50). Free of the anti-snipe tax only.")}</span>
            <textarea className="input mt-1 h-20 py-1.5 font-mono text-xs" value={d.whitelist.join("\n")} onChange={(e) => set({ whitelist: e.target.value.split(/\s+/).filter(Boolean) })} />
          </label>
          <label className="flex items-center gap-2"><input type="checkbox" checked={d.tiersOn} onChange={(e) => set({ tiersOn: e.target.checked })} /><span>{t("Max a wallet can hold / max per buy, by market cap")}</span></label>
          {d.tiersOn && (
            <div className="space-y-1.5">
              {d.tiersUsd.map((r, i) => (
                <div key={i} className="grid grid-cols-3 gap-2">
                  <Num label={i === 0 ? t("From $0") : t("From market cap, USD")} value={i === 0 ? 0 : r.fromUsd} onChange={(s) => set({ tiersUsd: d.tiersUsd.map((x, j) => (j === i ? { ...x, fromUsd: Number(s) } : x)) })} />
                  <Num label={t("Max a wallet can hold %")} value={r.pct} onChange={(s) => set({ tiersUsd: d.tiersUsd.map((x, j) => (j === i ? { ...x, pct: Number(s) } : x)) })} />
                  <Num label={t("Max per buy %")} value={r.txPct ?? ""} onChange={(s) => set({ tiersUsd: d.tiersUsd.map((x, j) => (j === i ? { ...x, txPct: s === "" ? undefined : Number(s) } : x)) })} />
                </div>
              ))}
              <div className="flex gap-2">
                {d.tiersUsd.length < 4 && <button type="button" className="btn-ghost px-2 py-1 text-[11px]" onClick={() => set({ tiersUsd: [...d.tiersUsd, { fromUsd: (d.tiersUsd[d.tiersUsd.length - 1]?.fromUsd ?? 0) * 5 || 10_000, pct: 1 }] })}>{t("Add a row")}</button>}
                {d.tiersUsd.length > 1 && <button type="button" className="btn-ghost px-2 py-1 text-[11px]" onClick={() => set({ tiersUsd: d.tiersUsd.slice(0, -1) })}>{t("Remove the last row")}</button>}
              </div>
              <p className="text-[10.5px] text-mut">{t("Open above the last row. Thresholds are in STRK, fixed at launch; dollar figures use today's STRK price.")}</p>
              <p className="text-[10.5px] text-mut">{t("It counts every arrival at a wallet, transfers between wallets included. Selling is never blocked.")}</p>
            </div>
          )}
          <Err ps={stepProblems("Protection")} />
        </>)}

        {at === "Bundle" && (<>
          <p className="text-[11px] text-mut">{t("Opening buys inside the launch transaction, at most {cap} of supply together. They skip the anti-snipe tax only: the buy fee and the max a wallet can hold apply.", { cap: fmtBps(c.openingBps) })}</p>
          {d.bundle.map((b, i) => (
            <div key={i} className="grid grid-cols-[1fr_7rem_auto] items-end gap-2">
              <label className="block"><span className="text-[11px] text-mut">{t("Wallet {n}", { n: i + 1 })}</span><input className="input mt-1 py-1.5 font-mono text-xs" value={b.to} onChange={(e) => set({ bundle: d.bundle.map((x, j) => (j === i ? { ...x, to: e.target.value } : x)) })} /></label>
              <label className="block"><span className="text-[11px] text-mut">STRK</span><input className="input mt-1 py-1.5 font-mono text-xs" inputMode="decimal" value={b.quoteIn} onChange={(e) => set({ bundle: d.bundle.map((x, j) => (j === i ? { ...x, quoteIn: e.target.value } : x)) })} /></label>
              <button type="button" className="btn-ghost px-2 py-1.5 text-[11px]" aria-label={t("Remove")} onClick={() => set({ bundle: d.bundle.filter((_, j) => j !== i) })}>{t("Remove")}</button>
            </div>
          ))}
          {d.bundle.length < 100 && <button type="button" className="btn-ghost px-2 py-1 text-[11px]" onClick={() => set({ bundle: [...d.bundle, { to: d.bundle.length === 0 ? address : "", quoteIn: "" }] })}>{t("Add a wallet")}</button>}
          <Err ps={stepProblems("Bundle")} />
        </>)}

        {at === "Review" && (<>
          <dl className="grid grid-cols-2 gap-x-3 gap-y-1">
            <Row k={t("Token")} v={`${d.name || DASH} (${d.symbol || DASH})`} />
            <Row k={t("Total supply (tokens)")} v={d.supplyTokens.toLocaleString("en-US")} />
            <Row k={t("Starting market cap, USD")} v={fmtUsdCompact(plan?.startMcapUsd ?? d.startMcapUsd)} />
            <Row k={t("Pool fee, every buy and sell")} v={fmtBps(pf.bps)} />
            {d.buyTaxMaxBps > 0 && <Row k={t("Buy fee at launch / ceiling")} v={`${fmtBps(d.buyTaxBps)} / ${fmtBps(d.buyTaxMaxBps)}`} />}
            {d.poolTaxBps > 0 && <Row k={t("Creator pool tax")} v={fmtBps(d.poolTaxBps)} />}
            <Row k={t("Fee split")} v={t("Holders {h} · Buyback {b} · Marketing {m} · Creator {c}", { h: fmtBps(d.split.holdersBps), b: fmtBps(d.split.buybackBps), m: fmtBps(d.split.marketingBps), c: fmtBps(d.split.creatorBps) })} />
            <Row k={t("Marketing wallet")} v={d.marketingWallet ? shortAddr(d.marketingWallet) : DASH} />
            <Row k={t("STARKPad in all, per buy / per sell")} v={`${fmtBps(fb.platformBuy)} / ${fmtBps(fb.platformSell)}`} />
            <Row k={t("Airdrop at launch")} v={air.drops.length ? t("{pct} of supply to {n} wallets", { pct: fmtPct(airBps), n: air.per.size }) : DASH} />
            <Row k={t("Anti-snipe tax")} v={d.snipeBps ? `${fmtBps(d.snipeBps)} · ${fmtDuration(d.snipeSecs)}` : DASH} />
            <Row k={t("Tax-free list")} v={d.whitelist.length ? d.whitelist.map((w) => shortAddr(w)).join(", ") : DASH} />
            <Row k={t("Max a wallet can hold")} v={d.tiersOn ? d.tiersUsd.map((r, i) => `${i === 0 ? "$0" : fmtUsdCompact(r.fromUsd)}: ${r.pct}%${r.txPct ? ` / ${r.txPct}%` : ""}`).join(", ") : t("No limit")} />
            <Row k={t("Opening buys")} v={d.bundle.length ? d.bundle.map((b) => `${shortAddr(b.to)} ${b.quoteIn} STRK`).join(", ") : DASH} />
            <Row k={t("Locker")} v={shortAddr(V8.locker)} />
          </dl>
          {air.drops.length > 0 && (
            <details className="rounded-xl border border-white/[0.06] p-2">
              <summary className="cursor-pointer text-mut">{t("Airdrop wallets")}</summary>
              <ul className="mt-1.5 space-y-1">{[...air.per].map(([to, amt]) => <li key={to} className="flex justify-between gap-2"><span className="num">{shortAddr(to)}</span><span className="num">{fmtWei(amt, 18)}</span></li>)}</ul>
            </details>
          )}
          <div className="space-y-1 rounded-xl border border-white/[0.06] p-2.5">
            <p className="font-semibold">{t("After launch, the creator CAN:")}</p>
            <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-mut">{disc.can.map((x, i) => <li key={i}>{t(x.key, x.vars)}</li>)}</ul>
            <p className="pt-1 font-semibold">{t("The creator CANNOT:")}</p>
            <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-mut">{disc.cannot.map((x, i) => <li key={i}>{t(x.key, x.vars)}</li>)}</ul>
            <p className="pt-1 font-semibold">{t("Supply placed at launch:")}</p>
            <ul className="list-disc space-y-0.5 pl-4 text-[11px] text-mut">{disc.placed.map((x, i) => <li key={i}>{t(x.key, x.vars)}</li>)}</ul>
          </div>
          {problems.length > 0 && <ul className="space-y-0.5 text-[11px] text-danger" role="alert">{problems.map((p, i) => <li key={i}>{t(p.key, p.vars)}</li>)}</ul>}
          {plan?.problems?.length ? <ul className="space-y-0.5 text-[11px] text-danger" role="alert">{plan.problems.map((p, i) => <li key={i}>{t(p.key, p.vars)}</li>)}</ul> : null}
          {plan?.legs && plan.legs.length > 0 && (
            <p className="text-[11px] text-mut">{t("Opening buys get about: {list}", { list: plan.legs.map((l) => `${shortAddr(l.to)} ${fmtWei(BigInt(l.tokens), 18)}`).join(", ") })}</p>
          )}
          {plan?.sim && <p className={clsx("text-[11px]", plan.sim.ok ? "text-mut" : "text-danger")}>{!plan.sim.simulated ? t("Dry run skipped: this account isn't deployed yet.") : plan.sim.ok ? t("Dry run passed. Network fee about {fee}.", { fee: fmtWei(BigInt(plan.sim.feeFri), 18, "STRK") }) : t("The dry run failed: {why}", { why: plan.sim.revertReason || DASH })}</p>}
          {!address ? <p className="text-[11px] text-warn">{t("Connect your wallet first.")}</p> : !plan?.calls ? (
            <button type="button" disabled={problems.length > 0 || busy} onClick={() => void review()} className="btn-primary w-full py-2 text-xs font-bold">{t("Check the launch")}</button>
          ) : (
            <button type="button" disabled={busy || !!plan.problems?.length || (plan.sim?.simulated && !plan.sim.ok)} onClick={() => void sign()} className="btn-primary w-full py-2 text-xs font-bold">{t("Launch: one signature")}</button>
          )}
          <SendStatus step={step} />
        </>)}
      </section>
      <div className="flex justify-between">
        <button type="button" className="btn-ghost px-3 py-1.5 text-xs" disabled={at === STEPS[0]} onClick={() => setAt(STEPS[Math.max(0, STEPS.indexOf(at) - 1)])}>{t("Back")}</button>
        <button type="button" className="btn-ghost px-3 py-1.5 text-xs" disabled={at === "Review"} onClick={() => setAt(STEPS[Math.min(STEPS.length - 1, STEPS.indexOf(at) + 1)])}>{t("Next")}</button>
      </div>
    </div>
  );
}
