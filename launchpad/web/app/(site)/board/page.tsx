"use client";
import { useCallback, useMemo, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { NetworkChips, usePadHostname } from "@/components/NetworkPicker";
import { CHAINS, getChain } from "@/lib/chains";
import { networkOf } from "@/lib/networks";
import { BoardColumn } from "@/components/BoardColumn";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { readUsd, totalUsd } from "@/lib/usd";
import { applyFilters, FILTERS, searchCards, sortCards, type BoardCard, type BoardResult, type Lane, type SortKey } from "@/lib/client/board";
import { ChainLogo } from "@/components/ChainLogo";
import { ARC_ONLY, ELYSIUM_KEY, LAUNCH_EXTRA_KEYS, isExtraLaunchKey } from "@/lib/arcOnly";

/**
 * The live lifecycle board: every launch on the active chain, in the three states this
 * launchpad has, refreshing in place.
 *
 * ONE request feeds all three columns (see /api/board). The polling client already stops
 * while the tab is hidden and backs off exponentially on failure; the per-viewer jitter
 * below spreads the herd so a hundred open tabs do not all tick on the same second.
 */

type LaneSort = { key: SortKey; dir: "asc" | "desc" };

const DEFAULT_SORT: Record<Lane, LaneSort> = {
  new: { key: "age", dir: "desc" },
  climbing: { key: "progress", dir: "desc" },
  graduated: { key: "volume", dir: "desc" },
};

const LANES: Lane[] = ["new", "climbing", "graduated"];

/** First paint only - the real labels and the rule text ride with the payload, so the
 *  header always states the rule the SERVER applied rather than a copy of it. */
type LaneHead = { id: Lane; label: string; rule: string };
const LANE_FALLBACK: LaneHead[] = [
  { id: "new", label: "New", rule: "" },
  { id: "climbing", label: "Climbing", rule: "" },
  { id: "graduated", label: "Graduated", rule: "" },
];

export default function Board() {
  // ALL NETWORKS BY DEFAULT: one board across every live network, narrowed by a logo chip. A
  // single app chain still gets its own enriched board (?chain=<key>), exactly as before.
  const [net, setNet] = useState("all");
  const pad = usePadHostname();
  const appChain = CHAINS.some((c) => c.key === net);
  const cfg = appChain ? getChain(net) : null;
  const netLabel = net === "all" ? (ARC_ONLY && !LAUNCH_EXTRA_KEYS.length ? "Arc" : "every network") : networkOf(net)?.label ?? net;
  // Read once, so the period is stable for the life of the subscription.
  const [every] = useState(() => 6000 + Math.floor(Math.random() * 2500));
  const [q, setQ] = useState("");
  const [active, setActive] = useState<string[]>([]);
  const [sorts, setSorts] = useState<Record<Lane, LaneSort>>(DEFAULT_SORT);

  const poll = usePoll<{ board: BoardResult }>(withBase(`/api/board?chain=${appChain ? net : "all"}`), { every, persist: true });
  const board = poll.data?.board ?? null;
  // STARKPad lives on starkpad.fun: UniPad's hosts do not list it (next.config.js host rules).
  const cards = useMemo(() => (board?.cards ?? []).filter((c) => (appChain || net === "all" || c.chain === net) && !(pad && c.chain === "starknet") && !(ARC_ONLY && !(c.chain ?? "arc").startsWith("arc") && !isExtraLaunchKey(c.chain) && !(net === ELYSIUM_KEY && c.chain === ELYSIUM_KEY))), [board?.cards, appChain, net, pad]);

  const activeSet = useMemo(() => new Set(active), [active]);
  const shown = useMemo(() => applyFilters(searchCards(cards, q), activeSet), [cards, q, activeSet]);

  const byLane = useMemo(() => {
    const out = {} as Record<Lane, BoardCard[]>;
    for (const lane of LANES) {
      const s = sorts[lane];
      out[lane] = sortCards(
        shown.filter((c) => c.lane === lane),
        s.key,
        s.dir,
      );
    }
    return out;
  }, [shown, sorts]);

  const totals = useMemo(() => {
    const out = { new: 0, climbing: 0, graduated: 0 } as Record<Lane, number>;
    for (const c of cards) out[c.lane]++;
    return out;
  }, [cards]);

  // THE HEADLINE FIGURE, which is the easiest one to lose: a sum is unfounded the moment ANY
  // row in it is. This printed "$73.4K MARKET CAP" off ./server/prices' anchor on the same
  // second the token page below it correctly refused to print a dollar sign at all. `totalUsd`
  // adds the rows up AND carries whether the reference behind them was read; lib/usd.ts turns
  // that into the chain's own units, or a dash when the rows do not share one.
  const mcap = useMemo(() => readUsd({ ...totalUsd(cards, (c) => c.mcapUsd, (c) => c.mcapBase), pendingText: "-" }), [cards]);

  const setSort = useCallback((lane: Lane, key: SortKey) => setSorts((p) => ({ ...p, [lane]: { key, dir: p[lane].dir } })), []);
  const flipDir = useCallback((lane: Lane) => setSorts((p) => ({ ...p, [lane]: { key: p[lane].key, dir: p[lane].dir === "desc" ? "asc" : "desc" } })), []);
  const toggle = useCallback((id: string) => setActive((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id])), []);

  const loading = poll.loading;
  const unrated = board ? board.scanned - board.enriched : 0;
  const undated = board ? board.scanned - board.aged : 0;
  const filtering = active.length > 0 || q.trim().length > 0;
  // All-networks board: networks that did not answer this pass (never shown as "no launches").
  const unreadNets = (board?.unread ?? []).filter((k) => (net === "all" || k === net) && !(pad && k.startsWith("starknet")));

  return (
    <div>
      <header className="mb-3 flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="page-title">Board</h1>
          <p className="hint mt-1 inline-flex flex-wrap items-center gap-1">Every launch on {net !== "all" && <ChainLogo bare chainKey={net} color={networkOf(net)?.color} label={netLabel} size={14} />} {netLabel}, by lifecycle.</p>
          {unreadNets.length > 0 && (
            <p className="hint mt-1" title={unreadNets.map((k) => networkOf(k)?.label ?? k).join(", ")}>
              {unreadNets.length === 1 ? `${networkOf(unreadNets[0])?.label ?? unreadNets[0]} did not answer` : `${unreadNets.length} networks did not answer`} just now; showing their last known launches.
            </p>
          )}
        </div>
        <div className="flex items-center gap-4">
          <div className="text-right">
            <div className="num font-display text-lg font-extrabold">{board ? cards.length : "-"}</div>
            <div className="label">Tokens</div>
          </div>
          <div className="text-right">
            <div className="num font-display text-lg font-extrabold" title={board ? mcap.title || undefined : undefined}>
              {board ? mcap.text : "-"}
            </div>
            <div className="label">Market cap</div>
          </div>
          <span
            className={clsx("chip", poll.error ? "chip-warn" : "border-up/30 bg-up/10 text-up")}
            title={
              poll.updatedAt
                ? `Fetched ${new Date(poll.updatedAt).toLocaleTimeString()}${board ? `, server snapshot ${new Date(board.at).toLocaleTimeString()}` : ""}`
                : "Loading"
            }
          >
            <span className={clsx("h-1.5 w-1.5 rounded-full", poll.error ? "bg-warn" : "bg-up animate-pulseDot")} />
            {poll.error ? "retrying" : "live"}
          </span>
        </div>
      </header>

      {(!ARC_ONLY || LAUNCH_EXTRA_KEYS.length > 0) && <div className="mb-2"><NetworkChips value={net} onChange={setNet} showSoon={false} /></div>}

      {/* controls */}
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search name, ticker, address"
          aria-label="Search the board"
          className="input h-10 w-full py-1.5 text-[13px] sm:w-60"
        />
        <div className="-mx-1 flex w-full items-center gap-1.5 overflow-x-auto px-1 pb-0.5 [scrollbar-width:none] sm:mx-0 sm:w-auto sm:flex-wrap sm:overflow-visible sm:px-0">
          {/* Sui/Aptos: creator holdings are not measured there, so "dev under 5%" would pass every
              card unread; and their pools are locked by construction, not by burning LP. */}
          {FILTERS.filter((f) => !(cfg?.kind === "move" && f.id === "dev")).map((f) => {
            const on = activeSet.has(f.id);
            return (
              <button
                key={f.id}
                type="button"
                onClick={() => toggle(f.id)}
                aria-pressed={on}
                title={cfg?.kind === "move" && f.id === "burn" ? "Graduated markets: the pool has no withdrawal function, so its liquidity can never be pulled." : f.title}
                className={clsx(
                  "min-h-[34px] shrink-0 whitespace-nowrap rounded-full border px-3 py-1 text-[12px] font-semibold transition",
                  on ? "border-acc/40 bg-acc/10 text-acc" : "border-white/[0.08] bg-white/[0.02] text-mut hover:border-white/20 hover:text-fg",
                )}
              >
                {cfg?.kind === "move" && f.id === "burn" ? "pool locked" : f.label}
              </button>
            );
          })}
          {filtering && (
            <button
              type="button"
              onClick={() => {
                setActive([]);
                setQ("");
              }}
              className="min-h-[34px] shrink-0 rounded-full px-2.5 py-1 text-[12px] font-semibold text-mut underline underline-offset-2 transition hover:text-fg"
            >
              clear
            </button>
          )}
        </div>
      </div>

      {/* What the numbers do and do not cover, stated rather than implied. The line keeps
          its height when it has nothing to say: the background pass finishing must not
          shunt the whole board up by a row. */}
      <p className="hint mb-2 h-4 truncate">
        {/* Sui/Aptos have no market-data pass at all, so "yet" would promise something. */}
        {board && unrated > 0 && cfg?.kind !== "move" && (
          <span title="Volume, trades and holders come from a background pass over the biggest tokens in each lane. Until it covers a token, its cells read - rather than 0.">
            {unrated} without market data yet
          </span>
        )}
        {board && unrated > 0 && cfg?.kind !== "move" && undated > 0 && " · "}
        {board && undated > 0 && (
          <span title="Launch times come from the on-chain Launched event. This network would not serve the log sweep for these.">{undated} without a launch time</span>
        )}
      </p>

      {poll.error && !board && (
        <div className="glass border-danger/40 p-4 text-sm text-danger">Board unavailable: {poll.error}. {cfg ? `The ${cfg.label} RPC may be unreachable.` : "Retrying automatically."}</div>
      )}
      {poll.error && board && <div className="glass mb-2 border-warn/40 p-3 text-xs text-warn">Showing the last good board - refresh failed ({poll.error}).</div>}

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
        {((board?.lanes ?? LANE_FALLBACK) as LaneHead[]).map((l) => (
          <BoardColumn
            key={l.id}
            lane={l.id}
            label={l.label}
            rule={l.rule}
            cards={byLane[l.id] ?? []}
            total={totals[l.id] ?? 0}
            sort={sorts[l.id].key}
            dir={sorts[l.id].dir}
            onSort={(k) => setSort(l.id, k)}
            onDir={() => flipDir(l.id)}
            loading={loading}
            baseSymbol={cfg?.baseSymbol}
          />
        ))}
      </div>

      {board && cards.length === 0 && !loading && (
        <div className="glass mt-3 p-8 text-center text-sm text-mut">
          Nothing launched on {netLabel} yet. <Link href="/create" className="text-acc">Launch the first →</Link>
        </div>
      )}
    </div>
  );
}
