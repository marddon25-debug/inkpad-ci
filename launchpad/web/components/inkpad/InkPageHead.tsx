import clsx from "clsx";
import type { SolidName } from "@/lib/inkpad/motion/solid";
import { InkSolid } from "./InkStage";

/** Every INK page's title: a lit violet banner with the page's own solid icon standing in it (a wallet for the Portfolio,
 *  a bridge for the Bridge). `chips`: a few facts to know before using the page. No sentence under it (owner rule: no
 *  description paragraphs on Ink pages). `compact` for the trading screens: one line and no banner, so the chart and the
 *  trade box start higher. */
export function InkPageHead({ title, accent, compact = false, icon, chips, children, className }: {
  title: string; accent?: string; compact?: boolean; icon?: SolidName; chips?: readonly string[]; children?: React.ReactNode; className?: string;
}) {
  const h1 = <h1 className={compact ? "lq-h3" : "lq-h2"}>{title}{accent ? <> <span className="lq-wet">{accent}</span></> : null}</h1>;
  if (compact) return <header className={clsx("lq-page-slim", className)} data-ink-page-head>{h1}</header>;
  return (
    <header className={clsx("lq-page lq-card f-lit", className)} data-ink-page-head data-wet="2">
      <div className="lq-page-in">
        <div className="min-w-0">
          {h1}
          {chips?.length ? <div className="lq-chips">{chips.map((c) => <span key={c} className="lq-chip">{c}</span>)}</div> : null}
          {children}
        </div>
        {icon ? <InkSolid name={icon} eager /> : null}
      </div>
    </header>
  );
}
