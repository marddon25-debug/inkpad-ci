"use client";
/** THE PAIRING-ASSET PICKER every create page uses: assets grouped as Stablecoins / Majors /
 *  Stocks / Memes, each with the depth of its deepest USDC/ETH pool and a Deep / Medium / Thin
 *  label, and every group the chain cannot offer named with the reason.
 *
 *  It only ever lists what the CALLER passes as `options` - the assets the venue's contract
 *  accepts. The depth report (/api/pairing, five-minute cache) decorates them; it never adds a
 *  selectable asset, because an asset the launch path does not know would revert. */
import { useCallback, useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { withBase } from "@/lib/basePath";
import { fmtUsdCompact } from "@/lib/format";
import { pairLogo } from "@/lib/pairLogos";
import { TokenAvatar } from "@/components/TokenAvatar";
import {
  PAIRING_GROUPS, THIN_WARNING, TIER_LABEL, depthTier, pairingGroupOf,
  type DepthTier, type PairingAssetReport, type PairingGroup, type PairingReport,
} from "@/lib/pairing";
import { visibleInterval } from "@/lib/client/visibleInterval";

// ── data ─────────────────────────────────────────────────────────────────────────────────

const reportCache = new Map<string, { at: number; report: PairingReport }>();
const CLIENT_TTL = 5 * 60_000;

/** The chain's pairing report. Cached in the tab for five minutes as well as on the server. */
export function usePairingReport(chain: string | null | undefined): { report: PairingReport | null; loading: boolean; error: string } {
  const [state, setState] = useState<{ key: string; report: PairingReport | null; error: string }>({ key: "", report: null, error: "" });
  useEffect(() => {
    if (!chain) return;
    const hit = reportCache.get(chain);
    if (hit && Date.now() - hit.at < CLIENT_TTL) { setState({ key: chain, report: hit.report, error: "" }); return; }
    let dead = false;
    setState((s) => (s.key === chain ? s : { key: chain, report: null, error: "" }));
    fetch(withBase(`/api/pairing?chain=${encodeURIComponent(chain)}`))
      .then(async (r) => {
        const j = (await r.json().catch(() => null)) as { report?: PairingReport; error?: string } | null;
        if (!r.ok || !j?.report) throw new Error(j?.error || `HTTP ${r.status}`);
        return j.report;
      })
      .then((report) => { reportCache.set(chain, { at: Date.now(), report }); if (!dead) setState({ key: chain, report, error: "" }); })
      .catch((e) => { if (!dead) setState({ key: chain, report: null, error: e instanceof Error ? e.message : "unread" }); });
    return () => { dead = true; };
  }, [chain]);
  const mine = state.key === chain ? state : { report: null, error: "" };
  return { report: mine.report, loading: !!chain && !mine.report && !mine.error, error: mine.error };
}

/** USD per whole token of a pairing asset, read NOW (no cache beyond the server's 60 s price
 *  cache). `null` = no live price. Used at signing time. */
export async function fetchPairingPrice(chain: string, address: string): Promise<number | null> {
  try {
    const r = await fetch(withBase(`/api/pairing/price?chain=${encodeURIComponent(chain)}&address=${encodeURIComponent(address)}`), { cache: "no-store" });
    const j = (await r.json().catch(() => null)) as { usd?: number | null } | null;
    const u = Number(j?.usd);
    return r.ok && u > 0 && Number.isFinite(u) ? u : null;
  } catch {
    return null;
  }
}

export type PriceState = { usd: number | null; status: "loading" | "live" | "unavailable" };

/** The live USD price of the chosen pairing asset, refreshed every 15 s. */
export function usePairingPrice(chain: string, address: string): PriceState & { refresh: () => Promise<number | null> } {
  const key = `${chain}:${address.toLowerCase()}`;
  const [s, setS] = useState<{ key: string; usd: number | null; done: boolean }>({ key: "", usd: null, done: false });
  const refresh = useCallback(async () => {
    const u = await fetchPairingPrice(chain, address);
    setS({ key, usd: u, done: true });
    return u;
  }, [chain, address, key]);
  useEffect(() => {
    if (!chain || !address) return;
    let dead = false;
    setS((x) => (x.key === key ? x : { key, usd: null, done: false }));
    const read = () => fetchPairingPrice(chain, address).then((u) => { if (!dead) setS({ key, usd: u, done: true }); });
    void read();
    const t = visibleInterval(read, 15_000); // real time (owner 2026-11-01); the server caches each price 10 s
    return () => { dead = true; clearInterval(t); };
  }, [chain, address, key]);
  const mine = s.key === key ? s : { usd: null, done: false };
  return { usd: mine.usd, status: !mine.done ? "loading" : mine.usd ? "live" : "unavailable", refresh };
}

// ── view ─────────────────────────────────────────────────────────────────────────────────

export type PairingOption = { address: string; symbol: string; disabled?: boolean };

/** A pairing asset's logo: the chain's address-keyed mark (lib/pairLogos.ts), else the generated
 *  avatar. Never a broken image. */
export function PairAssetLogo({ chain, address, symbol, size = 20 }: { chain: string; address: string; symbol: string; size?: number }) {
  return <TokenAvatar src={pairLogo(symbol, { chain, address })} symbol={symbol} address={address} size={size} />;
}

const TIER_CLASS: Record<DepthTier, string> = {
  deep: "border-up/40 text-up",
  medium: "border-warn/40 text-warn",
  thin: "border-danger/40 text-danger",
  unknown: "border-white/10 text-mut",
};

function sameAddr(a: string, b: string): boolean {
  if (a.toLowerCase() === b.toLowerCase()) return true;
  try { return /^0x[0-9a-f]+$/i.test(a) && /^0x[0-9a-f]+$/i.test(b) && BigInt(a) === BigInt(b); } catch { return false; }
}

function depthTitle(r: PairingAssetReport | undefined, measured?: number | null): string {
  if (!r) return "Depth not read yet.";
  if (r.depthSource === "reference" || r.depthSource === "instant") return r.note ?? "";
  const parts: string[] = [];
  if (r.pool) parts.push(`Deepest pool: ${r.symbol}/${r.pool.against} on ${r.pool.dex}, ${fmtUsdCompact(r.pool.liquidityUsd)} liquidity.`);
  if (typeof measured === "number") parts.push(`± 2% depth measured on chain just now: ${fmtUsdCompact(measured)}.`);
  else if (r.depth2Usd !== null && r.depthSource === "quoter") parts.push(`± 2% depth ${fmtUsdCompact(r.depth2Usd)}, worse direction. ${r.note ?? ""}`);
  else if (r.depth2Usd !== null) parts.push(`± 2% depth ≈ ${fmtUsdCompact(r.depth2Usd)} (estimated from the pool's ${r.depthSource === "pool-liquidity" ? "in-range liquidity" : "reserves"}, worse direction).`);
  if (!parts.length && r.note) parts.push(r.note);
  return parts.join(" ");
}

/** $399.81 / $0.0123 / $2.27K: a pairing asset's USD price, compact. */
function fmtPairPrice(n: number | null | undefined): string {
  if (n == null || !Number.isFinite(n) || n <= 0) return "-";
  if (n >= 10_000) return "$" + Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 2 }).format(n);
  if (n >= 1) return "$" + n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return "$" + n.toPrecision(3);
}

/** "Deep · $1.2M ±2%" as a chip under a symbol. */
function DepthChip({ r, measured }: { r: PairingAssetReport | undefined; measured?: number | null }) {
  if (!r) return <span className="skeleton mt-1 block h-3.5 w-16 rounded" aria-label="depth…" />;
  if (r.depthSource === "reference") return <span className="mt-1 block font-mono text-[11px] leading-tight text-mut">reference</span>;
  if (r.depthSource === "instant") return null;
  const d = typeof measured === "number" ? measured : r.depth2Usd;
  const tier = depthTier(d);
  return (
    <span className={clsx("mt-1 inline-block max-w-full whitespace-normal break-words rounded-md border px-1.5 py-px text-[11px] font-semibold tabular-nums leading-tight", TIER_CLASS[tier])}>
      {TIER_LABEL[tier]}{d !== null && d !== undefined ? ` · ${fmtUsdCompact(d)}` : ""}
    </span>
  );
}

export function PairingPicker({
  chain,
  chainLabel,
  options,
  selected,
  onSelect,
  report,
  reportError,
  groupReasons = {},
  measured,
  filter = "",
  compact = false,
}: {
  chain: string;
  chainLabel: string;
  /** What the venue accepts, in display order. */
  options: PairingOption[];
  selected: string;
  onSelect: (address: string) => void;
  report: PairingReport | null;
  reportError?: string;
  /** Why a group with no options is missing, when the caller knows better than the report
   *  (e.g. "listed, but this launcher does not accept them"). */
  groupReasons?: Partial<Record<PairingGroup, string>>;
  /** A live on-chain ± 2% depth for the SELECTED asset, when the page measured one. */
  measured?: { depth2Usd: number | null; busy: boolean; source: string } | null;
  filter?: string;
  compact?: boolean;
}) {
  const byAddr = useMemo(() => {
    const m = new Map<string, PairingAssetReport>();
    for (const a of report?.assets ?? []) m.set(a.address.toLowerCase(), a);
    return m;
  }, [report]);
  const find = (addr: string) => byAddr.get(addr.toLowerCase()) ?? (report?.assets ?? []).find((a) => sameAddr(a.address, addr));
  const groupOf = (o: PairingOption): PairingGroup => find(o.address)?.group ?? pairingGroupOf(chain, o.symbol);
  const f = filter.trim().toLowerCase();
  const grouped = PAIRING_GROUPS.map((g) => ({
    ...g,
    all: options.filter((o) => groupOf(o) === g.id),
  })).map((g) => ({ ...g, shown: g.all.filter((o) => !f || sameAddr(o.address, selected) || o.symbol.toLowerCase().includes(f)) }));

  const sel = find(selected);
  // the chosen pair's price, re-read every minute (the report's is from when the list loaded)
  const selMeasured = measured && !measured.busy && typeof measured.depth2Usd === "number" ? measured.depth2Usd : null;
  const selDepth = selMeasured ?? sel?.depth2Usd ?? null;
  const selTier = sel?.depthSource === "reference" || sel?.depthSource === "instant" ? null : depthTier(selDepth);

  return (
    <div className="space-y-3.5">
      {grouped.filter((g) => g.all.length > 0).map((g) => (
        <section key={g.id} aria-label={`${g.label} pairing assets`}>
          <h4 className="mb-1.5 flex items-center gap-2 text-[12px] font-semibold uppercase tracking-[0.06em] text-mut">
            {g.label}
            {g.all.length > 0 && <span className="rounded-full bg-white/[0.07] px-1.5 py-px font-mono text-[11px] font-medium normal-case tracking-normal text-mut">{g.all.length}</span>}
          </h4>
          <div className={clsx("grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-1.5", !compact && g.all.length > 12 && "max-h-56 overflow-y-auto pr-1")}>
              {g.shown.map((o) => {
                const r = find(o.address);
                const on = sameAddr(o.address, selected);
                return (
                  <button
                    key={o.address}
                    type="button"
                    disabled={o.disabled}
                    aria-pressed={on}
                    title={depthTitle(r, on ? selMeasured : undefined)}
                    onClick={() => onSelect(o.address)}
                    className={clsx(
                      "relative min-h-[52px] min-w-0 rounded-xl border px-3 py-2 text-left transition-[border-color,background-color,transform] duration-150",
                      o.disabled ? "cursor-not-allowed border-white/[0.05] text-mut/50" : on ? "border-acc/60 bg-acc/10 text-acc shadow-[0_0_0_1px_rgb(var(--ui-rgb)/0.25)_inset]" : "border-white/[0.08] bg-white/[0.015] text-white/85 hover:-translate-y-px hover:border-white/20 hover:bg-white/[0.04] active:translate-y-0",
                    )}
                  >
                    <span className="flex items-center justify-between gap-1.5">
                      <span className="flex min-w-0 items-center gap-1.5">
                        <PairAssetLogo chain={chain} address={o.address} symbol={o.symbol} size={18} />
                        <span className="truncate text-sm font-bold">{o.symbol}</span>
                      </span>
                      {r?.priceUsd != null && r.depthSource !== "reference" && <span className="shrink-0 font-mono text-[11px] tabular-nums text-white/60">{fmtPairPrice(r.priceUsd)}</span>}
                      {on && (
                        <span aria-hidden className="grid h-4 w-4 shrink-0 place-items-center rounded-full bg-acc text-ink">
                          <svg width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3.5" strokeLinecap="round" strokeLinejoin="round"><path d="M20 6 9 17l-5-5" /></svg>
                        </span>
                      )}
                    </span>
                    <DepthChip r={r} measured={on ? selMeasured : undefined} />
                  </button>
                );
              })}
              {g.shown.length === 0 && <span className="col-span-full text-[12px] text-mut">No match for “{filter}”.</span>}
            </div>
        </section>
      ))}
      {selTier === "thin" && <p role="alert" className="rounded-lg border border-danger/30 bg-danger/[0.08] px-2.5 py-1.5 text-[12px] font-semibold text-danger">{THIN_WARNING}</p>}
    </div>
  );
}

/** The pairing section for a pad that pairs every launch with its chain's native coin (Sui,
 *  Aptos, NEAR, Stellar): the same groups, the coin's depth, and why the other groups are not
 *  offered there. */
export function NativePairing({ chain, chainLabel, symbol }: { chain: string; chainLabel: string; symbol: string }) {
  const { report, error } = usePairingReport(chain);
  const native = report?.assets[0];
  const address = native?.address ?? symbol;
  return (
    <section className="glass space-y-2 p-4" aria-label="Paired with">
      <h2 className="font-medium">Paired with</h2>
      <PairingPicker
        chain={chain}
        chainLabel={chainLabel}
        options={[{ address, symbol }]}
        selected={address}
        onSelect={() => {}}
        report={report}
        reportError={error}
        groupReasons={{
          stable: report?.stocksReason ?? `The ${chainLabel} pad pairs every launch with ${symbol}.`,
          stock: report?.stocksReason ?? `The ${chainLabel} pad pairs every launch with ${symbol}.`,
          meme: report?.memes.reason ?? `The ${chainLabel} pad pairs every launch with ${symbol}.`,
        }}
        compact
      />
    </section>
  );
}
