"use client";
// The UniPad NEAR feed (/near?chain=near-testnet): the factory's markets, newest first, with each
// market's live curve state. Read through /api/near/markets (cached server-side) and, if that
// fails, straight from the chain in the browser. The last good read stays on screen when a
// refresh fails, and says so.
import { useEffect, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { nearExplorerUrl, nearFactories, type NearConfig } from "@/lib/chains";
import { withBase, siteAsset } from "@/lib/basePath";
import { explainNearError, formatNear, mcapNear, readMarketState, readMarkets, type NearMarketEntry, type NearMarketState } from "@/lib/near/padNear";
import { useNativeUsd, usd, liveUsd } from "@/components/dev/devUi";
import { NearChainTabs, shortNear } from "./NearWallet";
import { LearnMore } from "@/components/LearnMore";
import { visibleInterval } from "@/lib/client/visibleInterval";

type Row = NearMarketEntry & { factory?: string; state: Pick<NearMarketState, "phase" | "v_n" | "v_t" | "total_supply" | "progress_bps" | "holder_count" | "volume_near" | "trade_count"> | null };

const PAGE = 30;

/** An icon URL the browser can load (ipfs:// and ar:// through public gateways). */
export function iconSrc(u: string | null | undefined): string | null {
  if (!u) return null;
  if (u.startsWith("https://")) return u;
  if (u.startsWith("ipfs://")) return `https://ipfs.io/ipfs/${u.slice(7).replace(/^ipfs\//, "")}`;
  if (u.startsWith("ar://")) return `https://arweave.net/${u.slice(5)}`;
  return null;
}

export const ago = (ms: number) => {
  const s = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : s < 86_400 ? `${Math.floor(s / 3600)}h ago` : `${Math.floor(s / 86_400)}d ago`;
};

async function readRows(cfg: NearConfig, limit: number): Promise<Row[]> {
  try {
    const r = await fetch(withBase(`/api/near/markets?chain=${cfg.key}&limit=${limit}`), { cache: "no-store" });
    const j = await r.json();
    if (r.ok && Array.isArray(j.markets)) return j.markets as Row[];
    throw new Error(j?.error ?? `HTTP ${r.status}`);
  } catch {
    // The API could not answer: read the chain from this browser.
    const lists = await Promise.all(nearFactories(cfg).map((f, i) =>
      readMarkets({ rpcUrls: cfg.rpcUrls, factory: f }, 0, limit, true).then((l) => l.map((e) => ({ ...e, factory: f })), (e) => { if (i === 0) throw e; return []; })));
    const entries = lists.flat().sort((a, b) => Number(b.created_ms) - Number(a.created_ms)).slice(0, limit);
    return Promise.all(entries.map(async (e) => ({ ...e, state: e.status === "Live" ? await readMarketState(cfg, e.token).catch(() => null) : null })));
  }
}

export function NearFeed({ cfg }: { cfg: NearConfig }) {
  const [rows, setRows] = useState<{ list?: Row[]; error?: string } | null>(null);
  const [limit, setLimit] = useState(PAGE);
  const price = useNativeUsd("NEAR");
  const px = liveUsd(price); // 0 unless a LIVE price answered (never the fixed anchor)

  useEffect(() => {
    let live = true;
    const read = () => readRows(cfg, limit).then(
      (list) => { if (live) setRows({ list }); },
      (e) => { if (live) setRows((p) => ({ list: p?.list, error: explainNearError(e) })); },
    );
    void read();
    const t = visibleInterval(read, 15_000);
    return () => { live = false; clearInterval(t); };
  }, [cfg, limit]);

  const list = rows?.list ?? [];
  return (
    <div className="mx-auto max-w-6xl space-y-4">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold">NEAR launches</h1>
          <p className="max-w-2xl text-sm text-mut">
            Bonding-curve launches that graduate into Ref Finance, liquidity locked forever. <LearnMore to="near" />
          </p>
        </div>
        <div className="flex items-center gap-2">
          <NearChainTabs cfg={cfg} path="/near" />
          <Link href={`/near/create?chain=${cfg.key}`} className="btn btn-primary">Launch a token</Link>
        </div>
      </header>

      {rows?.error && <p className="text-xs text-mut">Couldn&apos;t refresh the list ({rows.error}){rows.list ? "; showing the last read." : "."}</p>}
      {!rows ? <div className="glass p-4 text-sm text-mut">Reading launches from {cfg.label}…</div> : list.length === 0 && !rows.error ? (
        <div className="glass p-4 text-sm text-mut">No launches yet on {cfg.label}. <Link className="text-acc hover:underline" href={`/near/create?chain=${cfg.key}`}>Be the first</Link>.</div>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {list.map((m) => {
            const s = m.state;
            const mcap = s ? mcapNear(s.v_n, s.v_t, s.total_supply) : 0;
            const icon = iconSrc(m.icon);
            const body = (
              <>
                <div className="flex items-center gap-3">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  {icon ? <img src={siteAsset(icon)} alt="" referrerPolicy="no-referrer" className="h-11 w-11 rounded-xl object-cover" onError={(e) => (e.currentTarget.style.visibility = "hidden")} />
                    : <span className="grid h-11 w-11 place-items-center rounded-xl bg-acc/15 text-sm font-bold text-acc">{m.symbol.slice(0, 2)}</span>}
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium">{m.name} <span className="text-xs text-mut">${m.symbol}</span></p>
                    <p className="truncate font-mono text-[11px] text-mut">{m.token}</p>
                  </div>
                  <span className={clsx("chip text-[10px]", m.status === "Failed" ? "text-danger" : m.status === "Pending" ? "text-warn" : s?.phase === "Graduated" ? "text-acc" : "")}>
                    {m.status !== "Live" ? m.status : s?.phase === "Curve" ? "Curve" : s?.phase ?? "Live"}
                  </span>
                </div>
                {m.status === "Live" && (
                  s ? (
                    <div className="mt-3 space-y-1.5 text-xs">
                      <div className="flex justify-between text-mut">
                        <span>Market cap {px > 0 ? <><b className="num text-fg">{usd(mcap * px)}</b> · {mcap.toLocaleString("en-US", { maximumFractionDigits: 0 })} NEAR</> : <b className="num text-fg" title="USD price unavailable">{mcap.toLocaleString("en-US", { maximumFractionDigits: 0 })} NEAR</b>}</span>
                        <span className="num">{(s.progress_bps / 100).toFixed(1)}%</span>
                      </div>
                      <div className="h-1.5 overflow-hidden rounded-full bg-white/10"><div className="h-full rounded-full bg-acc" style={{ width: `${Math.min(100, s.progress_bps / 100)}%` }} /></div>
                      <div className="flex justify-between text-[11px] text-mut">
                        <span>{s.holder_count} holders · {formatNear(BigInt(s.volume_near), 2)} NEAR volume</span>
                        <span>{ago(Number(m.created_ms))}</span>
                      </div>
                    </div>
                  ) : <p className="mt-3 text-[11px] text-mut">Couldn&apos;t read this market right now.</p>
                )}
                {m.status !== "Live" && (
                  <p className="mt-3 text-[11px] text-mut">
                    {m.status === "Pending" ? "Being created…" : "This creation failed and was rolled back; the creator can withdraw the refund on the launch page."}
                    {" "}by <span className="font-mono">{shortNear(m.creator)}</span>
                  </p>
                )}
              </>
            );
            return (
              <li key={`${m.factory ?? ""}:${m.index}`}>
                {m.status === "Live"
                  ? <Link href={`/near/${m.token}?chain=${cfg.key}`} className="glass block p-4 transition hover:border-acc/40">{body}</Link>
                  : <div className="glass block p-4 opacity-80">{body}</div>}
              </li>
            );
          })}
        </ul>
      )}
      {list.length >= limit && (
        <div className="text-center"><button type="button" className="btn" onClick={() => setLimit((l) => Math.min(l + PAGE, 50))} disabled={limit >= 50}>{limit >= 50 ? "Showing the newest 50" : "Show more"}</button></div>
      )}
      <p className="text-center text-[11px] text-mut">Factory <a className="font-mono text-acc hover:underline" href={nearExplorerUrl(cfg, "address", cfg.factory)} target="_blank" rel="noreferrer">{cfg.factory}</a> on {cfg.label}</p>
    </div>
  );
}
