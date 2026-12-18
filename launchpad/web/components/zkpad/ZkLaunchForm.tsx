"use client";
// ZKPad's launch form, in STARKPad's shape: 1 Your token, 2 Starting price, 3 Buy some yourself, Advanced (closed),
// and one summary card beside the Launch button.
//
// No money logic lives here. The form turns what was typed into the app's own launch calls (lib/client/exec.ts:
// launchClient / launchCurveClient / launchAndBuyClient / launchCurveAndBuyClient), which carry the chain switch, the
// launch guard, the wrap and approval for a first buy, and the receipt. What is sent is decided by the pure
// lib/zkpad/launch.ts (tested offline and driven against ZKsync Era, read-only, by scripts/zksync-flows-probe.mjs).
// The token is shown as launched only after its transaction's receipt came back with the Launched event.
import { useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useAccount } from "wagmi";
import { getAddress, type Address } from "viem";
import clsx from "clsx";
import { launchAndBuyClient, launchClient, launchCurveAndBuyClient, launchCurveClient } from "@/lib/client/exec";
import { explainWriteError } from "@/lib/client/arcSwap";
import { simulateBundle } from "@/lib/client/curveSim";
import { logoFromFile } from "@/lib/client/img";
import { formatWei, DEFAULT_CURVE_VIRTUAL_BASE } from "@/lib/curveCustom";
import { lpLineFor } from "@/lib/lpPolicy";
import { fmtBps, fmtPct, fmtUsdCompact, shortAddr } from "@/lib/format";
import { v2DexName } from "@/lib/chains";
import { liveUsd, useNativeUsd } from "@/components/dev/devUi";
import { ConnectNetworkButton } from "@/components/wallet/WalletButton";
import { Check, ImagePlus } from "@/components/icons";
import { ZKPAD, zkTokenHref } from "@/lib/zkpad/site";
import {
  ZK_DESCRIPTION_MAX, ZK_DRAFT, ZK_LOGO_CAP, ZK_NAME_MAX, ZK_TICKER_MAX, zkLaunchCommon, zkLaunchPreview, zkLaunchProblem, zkWei, type ZkLaunchDraft,
} from "@/lib/zkpad/launch";
import { zkChain, zkTxUrl } from "./zkChain";
import { useZkPadFacts, zkLimitsFrom } from "./useZkPad";

const SECTION = "card space-y-4 p-5";
const STEP = "grid h-6 w-6 shrink-0 place-items-center rounded-full bg-acc/15 text-[12px] font-bold text-acc";
const LABEL = "block text-[12.5px] font-medium text-fg/90";
const HINT = "mt-1 text-[11.5px] leading-relaxed text-mut";

const eth = (w: bigint) => Number(formatWei(w));
const ethText = (w: bigint) => `${eth(w).toLocaleString("en-US", { maximumFractionDigits: 6 })} ETH`;

function Head({ n, title, note }: { n: number; title: string; note?: string }) {
  return (
    <div className="flex items-center gap-2.5">
      <span className={STEP} aria-hidden>{n}</span>
      <h2 className="text-[15px] font-semibold text-fg">{title}</h2>
      {note && <span className="text-[12px] text-mut">{note}</span>}
    </div>
  );
}

function Row({ k, v, title }: { k: string; v: React.ReactNode; title?: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3 text-[13px]" title={title}>
      <dt className="text-mut">{k}</dt>
      <dd className="num min-w-0 truncate text-right font-semibold text-fg">{v}</dd>
    </div>
  );
}

type Done = { token: Address; txHash: `0x${string}`; logoStripped: boolean; symbol: string };

export function ZkLaunchForm() {
  const cfg = zkChain();
  const { address, isConnected } = useAccount();
  const { facts } = useZkPadFacts();
  const limits = useMemo(() => zkLimitsFrom(facts), [facts]);
  const price = useNativeUsd("ETH");
  const px = liveUsd(price); // 0 unless a live price answered: no dollar figure is drawn from a stale one
  const [d, setD] = useState<ZkLaunchDraft>(ZK_DRAFT);
  const [custom, setCustom] = useState(false);
  const [logoErr, setLogoErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState<Done | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const set = <K extends keyof ZkLaunchDraft>(k: K, v: ZkLaunchDraft[K]) => setD((s) => ({ ...s, [k]: v }));

  const problem = zkLaunchProblem(d, limits);
  const built = problem ? null : zkLaunchCommon(d, limits);
  // The summary's numbers come from the numbers alone, so they show while the token is still unnamed. What is sent is
  // `built`, which exists only once the whole form is valid, and its terms are these same ones (lib/zkpad/launch.ts).
  const terms = zkLaunchPreview(d, limits);
  const vbTyped = zkWei(d.startText);
  const lowest = limits.minVirtualBase;
  const feeBps = facts.tradeFeeBps;
  const venue = cfg ? `${v2DexName(cfg)} v2` : "a pool";
  // The creator's own buy, on the app's exact curve model: only once the pad's fee was read (it is part of the math).
  // Tax 0 on purpose: the pad charges the first buy bundled into the launch the creator tax only, never the
  // anti-snipe tax, and pays that tax to the creator, who is the buyer here. So the wallet ends up holding the whole
  // amount (measured on ZKsync Era, scripts/zksync-flows-probe.mjs zkpad-launchAndBuy: equal to the chain's to the wei).
  const mine = terms && terms.buyWei > 0n && feeBps !== null ? simulateBundle([terms.buyWei], feeBps, 0, terms.virtualBase) : null;
  const usdOf = (w: bigint) => (px > 0 ? fmtUsdCompact(eth(w) * px) : null);
  const withUsd = (w: bigint) => { const u = usdOf(w); return u ? `${ethText(w)} (${u})` : ethText(w); };

  async function pickLogo(file: File | undefined) {
    setLogoErr("");
    if (!file) return;
    if (!file.type.startsWith("image/")) return setLogoErr("Pick an image (PNG, JPG, WebP or GIF).");
    if (file.size > 8 * 1024 * 1024) return setLogoErr("That image is too large. Keep it under 8 MB.");
    try {
      const out = await logoFromFile(file, ZK_LOGO_CAP);
      if (out.length > ZK_LOGO_CAP + 400) return setLogoErr("That image could not be made small enough. Try a simpler one.");
      if (!/^data:image\/(png|jpe?g|gif|webp);base64,/.test(out)) return setLogoErr("That image format is not supported.");
      set("logo", out);
    } catch {
      setLogoErr("That image could not be read.");
    }
  }

  async function launch() {
    if (!cfg || !built || !address || busy) return;
    setBusy(true);
    setError("");
    try {
      const { terms: t, kind, common } = built;
      const me = getAddress(address);
      const r = kind === "launch" ? await launchClient(cfg.key, { ...common, mode: 1, quote: "" })
        : kind === "launchCurve" ? await launchCurveClient(cfg.key, { ...common, virtualBase: t.virtualBase })
          : kind === "launchAndBuy" ? await launchAndBuyClient(cfg.key, { ...common, recipients: [me], amounts: [t.buyWei] })
            : await launchCurveAndBuyClient(cfg.key, { ...common, virtualBase: t.virtualBase, recipients: [me], amounts: [t.buyWei] });
      // reached only after the receipt: the launch landed and the pad's Launched event named the token
      setDone({ ...r, symbol: common.symbol });
    } catch (e) {
      setError(explainWriteError(e, cfg.key));
    } finally {
      setBusy(false);
    }
  }

  if (!cfg) return null;

  if (done) {
    const href = zkTokenHref(done.token);
    const tx = zkTxUrl(cfg, done.txHash);
    return (
      <div className="card mx-auto max-w-xl space-y-4 p-6 text-center" role="status" data-zk-launched>
        <span className="mx-auto grid h-12 w-12 place-items-center rounded-full bg-up/15 text-up"><Check size={22} /></span>
        <h2 className="font-display text-[22px] font-bold text-fg">${done.symbol} is live on {ZKPAD.chainLabel}</h2>
        <p className="num break-all text-[13px] text-mut">{done.token}</p>
        {done.logoStripped && <p className="text-[12.5px] text-[#f2c94c]">The logo was too large for the launch transaction and was left out. A token&apos;s details cannot be changed after launch.</p>}
        <div className="flex flex-wrap items-center justify-center gap-2.5">
          {href && <Link href={href} prefetch={false} className="btn-primary min-h-[44px] px-5 text-[14px]">Open its page</Link>}
          {tx && <a href={tx} target="_blank" rel="noopener noreferrer" className="btn-ghost min-h-[44px] px-5 text-[14px]">View the transaction</a>}
        </div>
      </div>
    );
  }

  const startChoice = !custom && vbTyped === DEFAULT_CURVE_VIRTUAL_BASE ? "standard" : !custom && vbTyped === lowest ? "lowest" : "custom";
  const pickStart = (k: "standard" | "lowest" | "custom") => {
    setCustom(k === "custom");
    if (k === "standard") set("startText", formatWei(DEFAULT_CURVE_VIRTUAL_BASE));
    if (k === "lowest") set("startText", formatWei(lowest));
  };
  const startOptions = [
    { k: "standard" as const, title: "Standard", wei: DEFAULT_CURVE_VIRTUAL_BASE },
    { k: "lowest" as const, title: "Lowest", wei: lowest },
  ];

  return (
    <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_360px]" data-zk-launch>
      <div className="space-y-5">
        <section className={SECTION} aria-label="Your token">
          <Head n={1} title="Your token" />
          <div className="flex items-start gap-4">
            <div className="shrink-0">
              <button type="button" onClick={() => fileRef.current?.click()} aria-label={d.logo ? "Change the logo" : "Add a logo"}
                className="grid h-[72px] w-[72px] place-items-center overflow-hidden rounded-2xl border border-dashed border-white/[0.18] bg-white/[0.03] text-mut transition hover:border-acc/60 hover:text-acc">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                {d.logo ? <img src={d.logo} alt="" width={72} height={72} className="h-full w-full object-cover" /> : <ImagePlus size={22} />}
              </button>
              <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden" onChange={(e) => { void pickLogo(e.target.files?.[0]); e.target.value = ""; }} />
              {d.logo && <button type="button" onClick={() => set("logo", "")} className="tap mt-1.5 block w-full text-center text-[11.5px] text-mut hover:text-fg">Remove</button>}
            </div>
            <div className="grid min-w-0 flex-1 grid-cols-1 gap-3 sm:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
              <label className="block min-w-0"><span className={LABEL}>Name</span>
                <input className="input mt-1 w-full" maxLength={ZK_NAME_MAX} autoComplete="off" value={d.name} onChange={(e) => set("name", e.target.value)} placeholder="Token name" />
              </label>
              <label className="block min-w-0"><span className={LABEL}>Ticker</span>
                <input className="input mt-1 w-full uppercase" maxLength={ZK_TICKER_MAX} autoComplete="off" spellCheck={false} value={d.symbol} onChange={(e) => set("symbol", e.target.value.replace(/[^A-Za-z0-9]/g, ""))} placeholder="TICKER" />
              </label>
            </div>
          </div>
          {logoErr && <p className="text-[12px] text-[#f2c94c]" role="alert">{logoErr}</p>}
          <label className="block"><span className={LABEL}>Description <span className="font-normal text-mut">(optional)</span></span>
            <textarea className="input mt-1 h-20 w-full text-sm" maxLength={ZK_DESCRIPTION_MAX} value={d.description} onChange={(e) => set("description", e.target.value)} />
          </label>
          <details className="group">
            <summary className="tap inline-flex cursor-pointer list-none items-center gap-1.5 text-[13px] font-semibold text-acc [&::-webkit-details-marker]:hidden">Links <span className="font-normal text-mut">(optional)</span></summary>
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
              <label className="block min-w-0"><span className={LABEL}>Website</span><input className="input mt-1 w-full" inputMode="url" autoComplete="off" spellCheck={false} maxLength={200} value={d.website} onChange={(e) => set("website", e.target.value)} placeholder="example.com" /></label>
              <label className="block min-w-0"><span className={LABEL}>X</span><input className="input mt-1 w-full" autoComplete="off" spellCheck={false} maxLength={200} value={d.twitter} onChange={(e) => set("twitter", e.target.value)} placeholder="@handle" /></label>
              <label className="block min-w-0"><span className={LABEL}>Telegram</span><input className="input mt-1 w-full" autoComplete="off" spellCheck={false} maxLength={200} value={d.telegram} onChange={(e) => set("telegram", e.target.value)} placeholder="@group" /></label>
            </div>
          </details>
          <p className={HINT}>The name, ticker, logo and links are written on chain with the launch and cannot be changed afterwards.</p>
        </section>

        <section className={SECTION} aria-label="Starting price">
          <Head n={2} title="Starting price" />
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3" role="radiogroup" aria-label="Starting liquidity">
            {startOptions.map((o) => (
              <button key={o.k} type="button" role="radio" aria-checked={startChoice === o.k} onClick={() => pickStart(o.k)}
                className={clsx("rounded-xl border p-3 text-left transition", startChoice === o.k ? "border-acc/60 bg-acc/[0.07]" : "border-white/[0.08] hover:border-white/20")}>
                <div className="text-[13.5px] font-semibold text-fg">{o.title}</div>
                <div className="num mt-0.5 text-[12px] text-mut">Opens at {withUsd(o.wei)}</div>
                <div className="num mt-0.5 text-[12px] text-mut">Graduates after {ethText(o.wei * 4n)}</div>
              </button>
            ))}
            <button type="button" role="radio" aria-checked={startChoice === "custom"} onClick={() => pickStart("custom")}
              className={clsx("rounded-xl border p-3 text-left transition", startChoice === "custom" ? "border-acc/60 bg-acc/[0.07]" : "border-white/[0.08] hover:border-white/20")}>
              <div className="text-[13.5px] font-semibold text-fg">Custom</div>
              <div className="mt-0.5 text-[12px] text-mut">Pick the opening market cap yourself.</div>
            </button>
          </div>
          {startChoice === "custom" && (
            <label className="block max-w-xs"><span className={LABEL}>Opening market cap (ETH)</span>
              <input className="input mt-1 w-full" inputMode="decimal" autoComplete="off" value={d.startText} onChange={(e) => set("startText", e.target.value.replace(/[^\d.]/g, ""))} placeholder={formatWei(lowest)} />
              <span className={clsx(HINT, "block")}>At least {formatWei(lowest)} ETH, read from the pad.</span>
            </label>
          )}
          <p className={HINT}>
            This is virtual liquidity: no ETH leaves your wallet for it. A lower start means each buy moves the price more.
            The curve sells 80% of the supply; once it has raised four times the opening amount, the market moves to {venue}.
          </p>
        </section>

        <section className={SECTION} aria-label="Buy some yourself">
          <Head n={3} title="Buy some yourself" note="optional" />
          <label className="block max-w-xs"><span className={LABEL}>Amount (ETH)</span>
            <input className="input mt-1 w-full" inputMode="decimal" autoComplete="off" value={d.buyText} onChange={(e) => set("buyText", e.target.value.replace(/[^\d.]/g, ""))} placeholder="0" />
          </label>
          <p className={HINT}>
            Bought for you in the same transaction as the launch, so nobody can buy before you.
            {mine ? ` You get about ${fmtPct(mine.totalPctOfSupply, { dp: 2 })} of the supply.` : ""}
          </p>
        </section>

        <details className="card p-5" data-zk-advanced>
          <summary className="tap cursor-pointer list-none text-[15px] font-semibold text-fg [&::-webkit-details-marker]:hidden">Advanced <span className="ml-1 text-[12px] font-normal text-mut">creator tax, bot protection</span></summary>
          <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-3">
            <label className="block"><span className={LABEL}>Creator tax (%)</span>
              <input className="input mt-1 w-full" inputMode="decimal" autoComplete="off" value={d.taxPct} onChange={(e) => set("taxPct", e.target.value.replace(/[^\d.]/g, ""))} placeholder="0" />
              <span className={clsx(HINT, "block")}>Up to {limits.taxCapBps / 100}%, on every buy and sell, paid to you.</span>
            </label>
            <label className="block"><span className={LABEL}>Anti-snipe tax (%)</span>
              <input className="input mt-1 w-full" inputMode="decimal" autoComplete="off" value={d.antiSnipePct} onChange={(e) => set("antiSnipePct", e.target.value.replace(/[^\d.]/g, ""))} placeholder="0" />
              <span className={clsx(HINT, "block")}>Up to {limits.launchTaxCapBps / 100}% at launch, falling to the creator tax. Off unless above it. The part above your creator tax goes to the platform, not to you.</span>
            </label>
            <label className="block"><span className={LABEL}>Over (minutes)</span>
              <input className="input mt-1 w-full" inputMode="numeric" autoComplete="off" value={d.antiSnipeMinutes} onChange={(e) => set("antiSnipeMinutes", e.target.value.replace(/\D/g, ""))} placeholder="10" />
              <span className={clsx(HINT, "block")}>1 to {Math.floor(limits.launchTaxMaxSec / 60).toLocaleString("en-US")}.</span>
            </label>
          </div>
        </details>
      </div>

      <aside className="lg:sticky lg:top-20 lg:self-start" aria-label="Launch summary">
        <div className="card space-y-4 p-5">
          <h2 className="text-[15px] font-semibold text-fg">Summary</h2>
          <dl className="space-y-2.5">
            <Row k="Network" v={ZKPAD.chainLabel} />
            <Row k="Opens at" v={terms ? withUsd(terms.virtualBase) : "-"} title="Market cap at the first trade" />
            <Row k="Graduates after" v={terms ? withUsd(terms.gradTarget) : "-"} title="ETH raised on the curve before the market moves to a pool" />
            <Row k="Your first buy" v={terms ? (terms.buyWei > 0n ? ethText(terms.buyWei) : "None") : "-"} />
            <Row k="You get" v={mine ? `${fmtPct(mine.totalPctOfSupply, { dp: 2 })} of supply` : terms && terms.buyWei === 0n ? "None" : "-"} />
            <Row k="Launch fee" v={facts.creationFee === null ? "-" : facts.creationFee === 0n ? "None" : ethText(facts.creationFee)} title="Read from the pad contract" />
            <Row k="Trade fee on the curve" v={fmtBps(feeBps)} title="Read from the pad contract" />
            <Row k="Creator tax" v={terms ? fmtBps(terms.taxBps) : "-"} />
            <Row k="Anti-snipe" v={terms ? (terms.launchTaxBps > 0 ? `${fmtBps(terms.launchTaxBps)} for ${terms.launchTaxDuration / 60} min` : "Off") : "-"} />
          </dl>
          <p className="rounded-xl border border-white/[0.07] bg-white/[0.02] px-3 py-2.5 text-[12px] leading-relaxed text-mut" data-zk-lp-line>
            {facts.lpAfter ? `${lpLineFor(facts.lpAfter)}.` : "Liquidity is locked for 90 days at graduation."} You also pay the network fee for the transaction.
          </p>
          {problem && (d.name || d.symbol) ? <p className="rounded-xl border border-[#f2c94c]/30 px-3 py-2.5 text-[12.5px] text-[#f2c94c]" role="alert">{problem}</p> : null}
          {error && <p className="rounded-xl border border-down/40 px-3 py-2.5 text-[12.5px] text-down" role="alert">{error}</p>}
          {isConnected && address ? (
            <button type="button" className="btn-primary btn-lg w-full" disabled={!!problem || busy} onClick={launch}>
              {busy ? "Confirm in your wallet" : `Launch on ${ZKPAD.chainLabel}`}
            </button>
          ) : (
            <ConnectNetworkButton network="evm" label="Connect a wallet to launch" fullWidth />
          )}
          <p className="text-[11.5px] leading-relaxed text-mut">
            {isConnected && address ? <>Launching from <span className="num text-fg/90">{shortAddr(address)}</span>. </> : null}
            {terms && terms.buyWei > 0n ? "Your wallet wraps and approves the ETH for your first buy if needed, then signs one launch transaction." : "Your wallet signs one launch transaction."}
          </p>
        </div>
      </aside>
    </div>
  );
}
