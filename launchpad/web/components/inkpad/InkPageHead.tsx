import clsx from "clsx";

/** Every INK page's title, in the home's look (owner 2026-12-22: "all pages needs to look somehow like" the new
 *  home): a mono kicker, then the display title with its last words in the italic lilac accent. No sentence under
 *  it (owner rule: no description paragraphs on Ink pages). `compact` for the trading screens. */
export function InkPageHead({ kicker, title, accent, compact = false, right, className }: {
  kicker: string; title: string; accent?: string; compact?: boolean; right?: React.ReactNode; className?: string;
}) {
  return (
    <header className={clsx("ink-page-head flex flex-wrap items-end justify-between gap-3", compact ? "pb-1" : "pb-2 pt-2 sm:pt-4", className)} data-ink-page-head>
      <div className="min-w-0">
        <p className="ink-kicker">{kicker}</p>
        <h1 className={clsx(compact ? "ink-h3 mt-2" : "ink-h-page mt-3")}>
          {title}{accent ? <> <em className="ink-serif">{accent}</em></> : null}
        </h1>
      </div>
      {right}
    </header>
  );
}
