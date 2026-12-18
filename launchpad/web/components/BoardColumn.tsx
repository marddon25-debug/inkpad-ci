"use client";
import clsx from "clsx";
import { Appear } from "@/lib/client/appear";
import { InfoTip } from "./ui";
import { CaretDown, CaretUp } from "./icons";
import { BoardCard, BoardCardSkeleton } from "./BoardCard";
import { sortsFor, type BoardCard as Card, type Lane, type SortKey } from "@/lib/client/board";

/**
 * One lane of the board.
 *
 * The header states the lane's RULE (served with the payload, so it is the rule the server
 * actually applied) and the count it is showing against the count it has. Each column
 * sorts independently; the list scrolls inside the column on desktop so a busy lane never
 * pushes the others down the page, and stacks naturally at phone width.
 */

const TONE: Record<Lane, { dot: string; bar: string }> = {
  new: { dot: "bg-acc2", bar: "from-acc2/60" },
  climbing: { dot: "bg-acc", bar: "from-acc/60" },
  graduated: { dot: "bg-up", bar: "from-up/60" },
};

export interface BoardColumnProps {
  lane: Lane;
  label: string;
  rule: string;
  cards: Card[];
  /** Cards in this lane before filters, so the header can say what is being hidden. */
  total: number;
  sort: SortKey;
  dir: "asc" | "desc";
  onSort: (key: SortKey) => void;
  onDir: () => void;
  loading: boolean;
  baseSymbol?: string;
}

export function BoardColumn({ lane, label, rule, cards, total, sort, dir, onSort, onDir, loading, baseSymbol }: BoardColumnProps) {
  const tone = TONE[lane];
  const options = sortsFor(lane);

  return (
    <section className="flex min-w-0 flex-col">
      <header className="glass mb-2 px-3 py-2">
        <div className={clsx("mb-2 h-px w-full bg-gradient-to-r to-transparent", tone.bar)} />
        <div className="flex items-center gap-2">
          <span className={clsx("h-1.5 w-1.5 shrink-0 rounded-full", tone.dot)} />
          <h2 className="font-display text-sm font-bold">{label}</h2>
          {rule && <InfoTip text={rule} />}
          <span className="num ml-auto text-[11px] text-mut" title={`${cards.length} shown of ${total} in this lane`}>
            {cards.length === total ? total : `${cards.length}/${total}`}
          </span>
        </div>
        <div className="mt-1.5 flex items-center gap-1">
          <label className="hint shrink-0" htmlFor={`sort-${lane}`}>
            sort
          </label>
          <select
            id={`sort-${lane}`}
            value={sort}
            onChange={(e) => onSort(e.target.value as SortKey)}
            className="min-w-0 flex-1 cursor-pointer truncate rounded-lg border border-white/[0.08] bg-black/30 px-2 py-1 text-[11px] font-semibold text-fg outline-none transition hover:border-white/20 focus:border-acc/60"
          >
            {options.map((s) => (
              <option key={s.key} value={s.key} className="bg-panel text-fg">
                {s.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            onClick={onDir}
            aria-label={dir === "desc" ? "Sort ascending" : "Sort descending"}
            title={dir === "desc" ? "Highest first" : "Lowest first"}
            className="btn-ghost shrink-0 rounded-lg px-1.5 py-1"
          >
            {dir === "desc" ? <CaretDown size={12} /> : <CaretUp size={12} />}
          </button>
        </div>
      </header>

      {/* Reserved minimum height: an empty lane keeps the row's shape instead of
          collapsing and shoving the columns beside it around on every refresh. Only where the
          lanes sit side by side (lg): stacked on a phone, two empty lanes were 600 px of
          scrolling before the first token. */}
      <div className="space-y-2 lg:min-h-[220px] lg:max-h-[calc(100vh-13rem)] lg:overflow-y-auto lg:pr-1">
        {/* Where lanes stack (below lg), three skeleton cards per lane and then an empty lane
            collapsing to its 84 px box dragged everything under it up (CLS 0.46 at 768 px). */}
        {loading && cards.length === 0 && (
          <>
            {/* stacked: a placeholder the size of the empty box, so an empty lane does not move */}
            <div aria-hidden className="skeleton min-h-[84px] rounded-[16px] lg:hidden" />
            {Array.from({ length: 3 }, (_, i) => (
              <div key={i} className="hidden lg:block"><BoardCardSkeleton curve={lane !== "graduated"} /></div>
            ))}
          </>
        )}
        {!loading && cards.length === 0 && (
          <div className="flex min-h-[84px] flex-col items-center justify-center rounded-[16px] border border-dashed border-white/[0.1] bg-white/[0.012] px-4 py-4 text-center lg:min-h-[140px] lg:py-8">
            <div className="text-[13px] font-semibold text-white/80">{total === 0 ? "Nothing here yet" : "All filtered out"}</div>
            <div className="mt-1 text-[12px] text-mut">{total === 0 ? "Tokens land in this lane as they move." : "Clear a filter to see them."}</div>
          </div>
        )}
        {cards.map((c, i) => (
          <Appear key={c.address} id={`board-${c.address}`} index={i}>
            <BoardCard c={c} baseSymbol={baseSymbol} />
          </Appear>
        ))}
      </div>
    </section>
  );
}
