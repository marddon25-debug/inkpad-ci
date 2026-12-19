// Owner 2026-12-16: a roadmap at the very top of the stocks page, "a mini one with only what's coming without description
// texts". Titles only. No route, provider or bridge names, no numbers.
export const ROADMAP: readonly string[] = ["Instant trades", "Meme stocks", "STARKStock Rewards", "Stocks as launch collateral"];

/** Owner 2026-12-19: "this needs to show as what is coming next and needs to be bigger": a lit panel with its own
 *  heading and large chips that wrap (no sideways scroll), still titles only. */
export function StocksRoadmap() {
  return (
    <section aria-label="What's coming next" data-testid="sn-stocks-b-roadmap" className="relative overflow-hidden rounded-3xl border border-sky-400/25 bg-gradient-to-r from-sky-400/[0.10] via-white/[0.02] to-transparent px-4 py-3 sm:px-5 sm:py-4">
      <span aria-hidden className="pointer-events-none absolute -left-10 -top-16 h-40 w-40 rounded-full bg-sky-400/20 blur-3xl" />
      <div className="relative flex flex-col gap-2.5 lg:flex-row lg:items-center lg:gap-5">
        <h3 className="flex shrink-0 items-center gap-2 text-[15px] font-extrabold leading-tight tracking-tight text-fg sm:text-[18px]">
          <span aria-hidden className="relative flex h-2.5 w-2.5"><span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-sky-400/60 motion-reduce:hidden" /><span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-sky-400" /></span>
          What&apos;s coming next
        </h3>
        <ul className="flex min-w-0 flex-wrap items-center gap-2">
          {ROADMAP.map((title) => (
            <li key={title} className="inline-flex min-h-[36px] items-center gap-2 rounded-full border border-sky-400/30 bg-sky-400/[0.08] px-3.5 py-1.5 text-[13px] font-semibold text-fg sm:min-h-[40px] sm:px-4 sm:text-[14.5px]">
              <span aria-hidden className="h-2 w-2 shrink-0 rounded-full bg-sky-400" />
              {title}
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
