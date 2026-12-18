"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import { ChainLogo } from "@/components/ChainLogo";
import { ArcVenueNav } from "@/components/arc/ArcVenueNav";
import { ArrowRight, Lock } from "@/components/icons";
import { withBase } from "@/lib/basePath";
import { parseArcV3MarketsResponse } from "@/lib/arcV3MarketsResponse";
import type { ArcV3MarketsResult, ArcV3MarketSnapshot } from "@/lib/server/arcV3Markets";
import styles from "@/app/(site)/create/create.module.css";

type Snapshot = Extract<ArcV3MarketsResult, { pinnedBlock: unknown }>;
type View = { kind: "loading" } | { kind: "error"; message: string }
  | { kind: "not-deployed"; reason: string } | { kind: "verified"; snapshot: Snapshot };
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 25_000;

// Bound the decoded response stream, not just an untrusted Content-Length header.
async function readSnapshot(response: Response): Promise<ArcV3MarketsResult> {
  const contentType = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (contentType !== "application/json" || !response.body) {
    await response.body?.cancel();
    throw new Error("Invalid response.");
  }
  const length = response.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || length.length > 10 || BigInt(length) > BigInt(MAX_BODY_BYTES))) {
    await response.body.cancel();
    throw new Error("Response exceeds the read limit.");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const parts: string[] = [];
  let bytes = 0;
  let completed = false;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) { completed = true; break; }
      bytes += chunk.value.byteLength;
      if (bytes > MAX_BODY_BYTES) throw new Error("Response exceeds the read limit.");
      parts.push(decoder.decode(chunk.value, { stream: true }));
    }
    parts.push(decoder.decode());
    return parseArcV3MarketsResponse(JSON.parse(parts.join("")));
  } finally {
    if (!completed) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function grouped(value: string) { return value.replace(/\B(?=(\d{3})+(?!\d))/g, ","); }
function units(raw: string, decimals: number) {
  const padded = raw.padStart(decimals + 1, "0");
  const whole = padded.slice(0, -decimals);
  const fraction = padded.slice(-decimals).replace(/0+$/, "");
  return `${grouped(whole)}${fraction ? `.${fraction}` : ""}`;
}
function percent(bps: number) { return `${units(String(bps), 2)}%`; }
function short(address: string) { return `${address.slice(0, 8)}…${address.slice(-6)}`; }
function timestamp(raw: string) {
  const seconds = BigInt(raw);
  // uint64 timestamps can exceed JavaScript's Date range. Never round an amount.
  if (seconds > 8_640_000_000_000n) return `${grouped(raw)} seconds since epoch`;
  return new Date(Number(seconds * 1000n)).toISOString().replace("T", " · ").replace(".000Z", " UTC");
}
const LP_LABEL: Record<ArcV3MarketSnapshot["lp"]["status"], string> = {
  locked: "Locked", unlockable: "Unlockable at snapshot", burned: "Burned", withdrawn: "Withdrawn",
};

export function ArcV3MarketsWorkspace() {
  const [request, setRequest] = useState({ start: "0", revision: 0 });
  const [view, setView] = useState<View>({ kind: "loading" });
  const [selected, setSelected] = useState("");
  const generation = useRef(0);
  const activeController = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    activeController.current = controller;
    const id = ++generation.current;
    let active = true;
    const isCurrent = () => active && id === generation.current;
    const timer = setTimeout(() => {
      if (isCurrent()) setView({ kind: "error", message: "The V3 read timed out. Refresh to try again." });
      controller.abort();
    }, REQUEST_TIMEOUT_MS);
    void (async () => {
      try {
        const response = await fetch(withBase(`/api/arc/v3/markets?start=${encodeURIComponent(request.start)}`), {
          method: "GET", cache: "no-store", credentials: "same-origin", redirect: "error",
          headers: { Accept: "application/json" }, signal: controller.signal,
        });
        const result = await readSnapshot(response);
        if (!isCurrent() || controller.signal.aborted) return;
        if (result.status === "unavailable") {
          setView({ kind: "error", message: result.error.message });
        } else if (!response.ok || result.status === "fixture") {
          throw new Error("Unverified response.");
        } else if (result.status === "not-deployed") {
          setView({ kind: "not-deployed", reason: result.reason });
        } else {
          if (result.page.startIndex !== request.start) throw new Error("Unexpected registry page.");
          setView({ kind: "verified", snapshot: result });
        }
      } catch {
        if (isCurrent() && !controller.signal.aborted) {
          setView({ kind: "error", message: "This V3 snapshot could not be verified. No cached markets are shown." });
        }
      } finally { clearTimeout(timer); }
    })();
    return () => { active = false; clearTimeout(timer); controller.abort(); };
  }, [request]);

  function loadPage(start: string) {
    // Invalidate immediately, including the interval before the next effect runs.
    generation.current += 1;
    activeController.current?.abort();
    setView({ kind: "loading" });
    setSelected("");
    setRequest(previous => ({ start, revision: previous.revision + 1 }));
  }
  const snapshot = view.kind === "verified" ? view.snapshot : null;
  const market = snapshot?.markets.find(row => row.token === selected) ?? snapshot?.markets[0];
  const loading = view.kind === "loading";

  return <div className={styles.studio}>
    <header className={styles.header}>
      <div><p className={styles.eyebrow}>Arc / Uniswap V3</p><h1>Markets & liquidity.</h1><p className="mt-2 text-sm text-mut">Your launches. Their LP terms. One verified snapshot.</p></div>
      <div className={styles.network}><ChainLogo chainKey="arc-mainnet" color="#9f8cff" size={24} /> Arc · V3 <Lock size={13} /></div>
    </header>
    <ArcVenueNav active="v3" />
    <nav aria-label="V3 workspace" className={styles.sectionNav}>
      <Link href="/arc/v3">Prepare</Link><Link href="/arc/v3/markets" aria-current="page">Markets & LP</Link>
      <Link href="/arc" className={styles.reviewLink}>Release status <ArrowRight size={14} /></Link>
    </nav>

    <section className={`${styles.panel} mb-5`} aria-label="Snapshot controls">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div><h2 className="text-sm font-medium">Own-launcher registry</h2><p className="mt-1 text-xs text-mut">Read-only · no wallet required · release not approved</p></div>
        <div className="flex flex-wrap gap-2">
          {request.start !== "0" && <button type="button" disabled={loading} onClick={() => loadPage("0")} className="rounded-lg px-3 py-2 text-xs text-mut disabled:opacity-40">First page</button>}
          <button type="button" disabled={loading} onClick={() => loadPage(request.start)} className="rounded-lg border border-white/10 px-4 py-2 text-xs disabled:opacity-40">{loading ? "Checking…" : "Refresh snapshot"}</button>
        </div>
      </div>
      {snapshot && <SnapshotDetails snapshot={snapshot} />}
    </section>

    <div aria-busy={loading}>
      {loading && <div role="status" className={`${styles.panel} py-16 text-center`}><p className="text-sm text-mut">Checking V3 deployment and registry…</p></div>}
      {view.kind === "error" && <section role="alert" className={`${styles.panel} py-14 text-center`}><h2 className="font-display text-xl font-semibold">Snapshot unavailable</h2><p className="mx-auto mt-3 max-w-lg text-sm leading-relaxed text-mut">{view.message}</p><p className="mt-3 text-xs text-mut">No unverified balances or rehearsal fixtures are substituted.</p></section>}
      {view.kind === "not-deployed" && <section className={`${styles.panel} py-16 text-center`}>
        <div className="mx-auto grid h-14 w-14 place-items-center rounded-2xl border border-white/10 bg-white/[0.03]"><ChainLogo chainKey="arc-mainnet" color="#9f8cff" size={30} /></div>
        <h2 className="mt-6 font-display text-2xl font-semibold tracking-tight">Your V3 markets will live here.</h2>
        <p className="mx-auto mt-3 max-w-lg text-sm leading-relaxed text-mut">{view.reason}</p>
        <div className="mt-6 flex flex-wrap justify-center gap-3"><Link href="/arc/v3" className="btn-primary !text-sm">Prepare a V3 draft <ArrowRight size={14} /></Link><Link href="/arc" className="inline-flex items-center rounded-xl border border-white/10 px-4 py-3 text-sm">View release checks</Link></div>
        <p className="mt-6 text-xs text-mut">Only verified launches from our own V3 launcher appear here.</p>
      </section>}
      {snapshot && <>
        {market ? <div className="grid items-start gap-5 lg:grid-cols-[minmax(220px,0.7fr)_minmax(0,2fr)]">
          <section className={styles.panel} aria-label="V3 markets on this page"><h2 className="mb-4 text-sm font-medium">Markets <span className="ml-1 text-mut">/ {snapshot.page.returned}</span></h2><div className="space-y-2">
            {snapshot.markets.map(row => <button type="button" key={row.token} onClick={() => setSelected(row.token)} aria-pressed={market.token === row.token} className={`w-full rounded-xl border p-3 text-left ${market.token === row.token ? "border-[rgb(var(--ui-rgb)/0.4)] bg-[rgb(var(--ui-rgb)/0.06)]" : "border-white/[0.08]"}`}>
              <span className="block break-words text-sm font-medium">{row.name}</span><span className="mt-1 block break-words text-xs text-mut">{row.symbol} · {LP_LABEL[row.lp.status]}</span><span className="mt-2 block font-mono text-[11px] text-mut">{short(row.token)}</span>
            </button>)}
          </div></section>
          <MarketDetails key={market.token} market={market} creatorLpFeeBps={snapshot.feePolicy.creatorLpFeeBps} />
        </div> : <section className={`${styles.panel} py-14 text-center`}><h2 className="text-lg font-medium">No V3 markets on this page.</h2><p className="mt-3 text-sm text-mut">The verified own-launcher registry returned no rows at this snapshot.</p></section>}
        <Pagination snapshot={snapshot} loadPage={loadPage} />
      </>}
    </div>
  </div>;
}

function SnapshotDetails({ snapshot }: { snapshot: Snapshot }) {
  return <div className="mt-5 border-t border-white/[0.08] pt-4">
    <p className="text-xs leading-relaxed"><span className="text-up">Verified read-only snapshot</span><span className="text-mut"> · Block {grouped(snapshot.pinnedBlock.number)} · {timestamp(snapshot.pinnedBlock.timestamp)}</span></p>
    <p className="mt-2 text-xs text-mut">Own-launcher coverage only. Pages use separate pinned blocks, not a shared finality guarantee or activity history.</p>
    <details className="mt-4"><summary className="cursor-pointer text-xs text-mut">Deployment & snapshot identities</summary>
      <dl className="mt-4 space-y-3 text-xs"><Pair label="Block hash" value={snapshot.pinnedBlock.hash} mono />
        <Pair label="V3 launcher" value={snapshot.deployment.launcher} mono /><Pair label="Router" value={snapshot.deployment.router} mono />
        <Pair label="Locker" value={snapshot.deployment.locker} mono /><Pair label="Launcher owner" value={snapshot.deployment.launcherOwner} mono />
        <Pair label="Locker owner" value={snapshot.deployment.lockerOwner} mono /><Pair label="Canonical factory" value={snapshot.deployment.factory} mono />
        <Pair label="USDC" value={snapshot.deployment.quote} mono /><Pair label="Platform recipient" value={snapshot.feePolicy.platform} mono />
        <Pair label="Creation fee" value={`${units(snapshot.feePolicy.creationFeeUsdcRaw, 6)} USDC`} />
      </dl>
      <a className="tap mt-4 inline-block text-xs text-mut underline underline-offset-4" href={withBase("/api/arc/v3/release")}>Read V3 release data</a>
    </details>
  </div>;
}

function MarketDetails({ market, creatorLpFeeBps }: { market: ArcV3MarketSnapshot; creatorLpFeeBps: number }) {
  const { lp, launch, position, taxes } = market;
  const feesInaccessible = lp.status === "burned" || lp.status === "withdrawn";
  return <div className="min-w-0 space-y-5">
    <section className={`${styles.panel} ${styles.tokenPreview}`}>
      <div className="flex flex-wrap items-start justify-between gap-3"><div className="min-w-0"><p className="break-words text-xs text-mut">{market.symbol} / USDC · Registry #{grouped(market.registryIndex)}</p><h2 className="mt-2 break-words font-display text-2xl font-semibold tracking-tight">{market.name}</h2></div><span className={`rounded-full border border-white/10 px-3 py-1.5 text-xs ${lp.status === "unlockable" ? "text-warn" : "text-mut"}`}>{LP_LABEL[lp.status]}</span></div>
      <dl className="mt-6 space-y-4 text-sm">
        <Pair label="Current beneficiary" value={lp.beneficiary ?? "None · burned position"} mono={lp.beneficiary !== null} />
        {lp.unlockTime !== null && <Pair label={lp.status === "withdrawn" ? "Recorded unlock date" : "Unlock date"} value={timestamp(lp.unlockTime)} />}
        <Pair label="Principal" value={lp.status === "burned" ? "Permanently inaccessible" : lp.status === "withdrawn" ? "Withdrawal complete" : "Current beneficiary only"} />
      </dl>
      {lp.ownerCanExtend && <p className="mt-4 text-xs leading-relaxed text-mut">The locker owner can extend the date. Unlockability is measured at the pinned block, not your device clock.</p>}
      {lp.status === "burned" && <p className="mt-4 text-xs leading-relaxed text-mut">Burned LP principal and accrued fees cannot be recovered through the launcher.</p>}
      {position.residualAfterWithdrawal && <div className="mt-5 rounded-xl border border-warn/20 bg-warn/[0.04] p-4"><h3 className="text-sm font-medium text-warn">Irrecoverable withdrawn residual</h3><p className="mt-2 text-xs leading-relaxed text-mut">Liquidity or stored owed amounts remain in the withdrawn position. This locker cannot withdraw or collect them again.</p></div>}
      <details className="mt-5 border-t border-white/[0.08] pt-4"><summary className="cursor-pointer text-xs text-mut">LP accounting & identities</summary>
        <p className="mt-4 text-xs text-mut">Exact liquidity units, not token balances or USDC value.</p>
        <dl className="mt-4 space-y-3 text-xs"><Pair label="Current position liquidity" value={grouped(position.liquidityRaw)} /><Pair label="Original seed liquidity" value={grouped(position.originalSeedLiquidityRaw)} />
          <Pair label={lp.status === "withdrawn" ? "Residual liquidity after withdrawal" : "Additional / donated liquidity"} value={grouped(position.additionalLiquidityRaw)} />
          <Pair label="Position owner" value={position.owner} mono /><Pair label="Position key" value={position.key} mono />
          <Pair label="Token" value={market.token} mono /><Pair label="Pool" value={market.pool} mono /><Pair label="Original creator / treasury" value={market.creator} mono />
          <Pair label="Created" value={timestamp(launch.createdAt)} />
          {lp.unlockTime !== null && <Pair label="Original unlock date" value={timestamp(launch.originalUnlockTime)} />}
        </dl>
        <p className="mt-4 text-xs leading-relaxed text-mut">Original seed is a launch record, not a current balance. Extra liquidity does not identify its donor or create new withdrawal rights.</p>
      </details>
    </section>

    <section className={styles.panel}>
      <div className="flex flex-wrap items-center justify-between gap-2"><h2 className="font-medium">Stored owed fees</h2>{feesInaccessible && <span className="text-xs text-warn">{lp.status === "burned" || position.residualAfterWithdrawal ? "Inaccessible" : "Position withdrawn"}</span>}</div>
      <dl className="mt-5 grid gap-4 sm:grid-cols-2"><Metric label="USDC · 6 decimals" value={units(position.storedOwedUsdcRaw, 6)} /><Metric label={`${market.symbol} · 18 decimals`} value={units(position.storedOwedTokenRaw, 18)} /></dl>
      <p className="mt-4 text-xs leading-relaxed text-mut">Stored position amounts only. Excludes unpoked fee growth; this is not a claimable total.</p>
      {!feesInaccessible && <p className="mt-3 text-xs leading-relaxed text-mut">Collection is permissionless; proceeds are split {percent(creatorLpFeeBps)} to the current beneficiary and {percent(10_000 - creatorLpFeeBps)} to the platform. No collection controls are enabled here.</p>}
    </section>

    <section className={styles.panel}><details><summary className="cursor-pointer text-sm font-medium">Range & tax settings</summary>
      <dl className="mt-5 space-y-3 text-xs"><Pair label="Launch FDV range" value={`${units(launch.startMarketCapUsdcRaw, 6)} to ${units(launch.endMarketCapUsdcRaw, 6)} USDC`} />
        <Pair label="Opening buy" value={`${units(launch.initialBuyUsdcRaw, 6)} USDC`} /><Pair label="Lower / upper tick" value={`${launch.tickLower} / ${launch.tickUpper}`} />
        <Pair label="Current pool tick" value={String(market.poolState.tick)} /><Pair label="Pool fee" value="1%" />
        <Pair label="Creator base tax" value={percent(taxes.baseTaxBps)} /><Pair label="Initial launch tax" value={percent(taxes.launchTaxBps)} />
        <Pair label="Current token buy fee" value={percent(taxes.totalTokenBuyFeeBps)} /><Pair label="Current router sell tax" value={percent(taxes.routerSellTaxBps)} />
        <Pair label="Separate router trade fee" value={percent(taxes.routerTradeFeeBps)} />
      </dl><p className="mt-4 text-xs leading-relaxed text-mut">FDV is a launch-range parameter, not funds raised or a current valuation. Buy exemptions can apply. Sell tax is applied by our router to quote after its trade fee, not by every external route. Launch premium depends on both time and buy-volume decay.</p>
    </details></section>
  </div>;
}

function Pagination({ snapshot, loadPage }: { snapshot: Snapshot; loadPage: (start: string) => void }) {
  const start = BigInt(snapshot.page.startIndex);
  const previous = start > BigInt(snapshot.page.limit) ? start - BigInt(snapshot.page.limit) : 0n;
  const returned = BigInt(snapshot.page.returned);
  return <nav aria-label="V3 registry pages" className="mt-5 flex flex-wrap items-center justify-between gap-3">
    <p className="text-xs text-mut">{returned > 0n ? `Records ${grouped((start + 1n).toString())}-${grouped((start + returned).toString())}` : "No records on this page"} · {grouped(snapshot.page.totalTokens)} registered</p>
    <div className="flex gap-2"><button type="button" disabled={start === 0n} onClick={() => loadPage(previous.toString())} className="rounded-lg border border-white/10 px-4 py-2 text-xs disabled:opacity-40">Previous</button><button type="button" disabled={snapshot.page.nextIndex === null} onClick={() => { if (snapshot.page.nextIndex !== null) loadPage(snapshot.page.nextIndex); }} className="rounded-lg border border-white/10 px-4 py-2 text-xs disabled:opacity-40">Next</button></div>
  </nav>;
}
function Pair({ label, value, mono = false }: { label: string; value: ReactNode; mono?: boolean }) {
  return <div className="grid min-w-0 gap-1.5 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)] sm:gap-5"><dt className="text-mut">{label}</dt><dd className={`min-w-0 break-all sm:text-right ${mono ? "font-mono text-xs" : "tabular-nums"}`}>{value}</dd></div>;
}
function Metric({ label, value }: { label: string; value: string }) {
  return <div className="min-w-0 rounded-xl border border-white/[0.08] p-4"><dt className="break-words text-xs text-mut">{label}</dt><dd className="mt-3 break-all text-lg font-medium tabular-nums">{value}</dd></div>;
}
