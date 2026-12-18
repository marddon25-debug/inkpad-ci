// Owner 2026-12-16: a roadmap at the very top of the stocks page, "a mini one with only what's coming without description
// texts". Titles only; one line that scrolls sideways on a phone. No route, provider or bridge names, no numbers.
export const ROADMAP: readonly string[] = ["Instant trades", "STARKStock Rewards", "Stocks as launch collateral"];

export function StocksRoadmap() {
  return (
    <section aria-label="Coming soon" data-testid="sn-stocks-b-roadmap" className="-mx-0.5 flex items-center gap-1.5 overflow-x-auto px-0.5 [scrollbar-width:none]">
      <span className="shrink-0 text-[10px] font-semibold uppercase tracking-[0.16em] text-mut">Coming soon</span>
      {ROADMAP.map((title) => (
        <span key={title} className="inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-white/[0.08] bg-white/[0.03] px-2.5 py-0.5 text-[11px] font-medium text-fg/85">
          <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-sky-400/80" />
          {title}
        </span>
      ))}
    </section>
  );
}
