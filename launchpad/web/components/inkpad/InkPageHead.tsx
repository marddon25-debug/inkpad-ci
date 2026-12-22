import clsx from "clsx";
import type { SceneName } from "@/lib/inkpad/motion/scenes";
import { InkScene } from "./InkStage";
import { InkPins } from "./InkTile";

/** Every INK page's title: the wide face with its last words in wet ink, and beside it the page's own moving picture
 *  (the Bundler fills wallets, the Bridge sends drops across). No sentence under it (owner rule: no description paragraphs
 *  on Ink pages). `compact` for the trading screens: one line and no picture, so the chart and the trade box start higher. */
export function InkPageHead({ title, accent, compact = false, scene, picture, className }: {
  title: string; accent?: string; compact?: boolean; scene?: SceneName; picture?: React.ReactNode; className?: string;
}) {
  const h1 = <h1 className={compact ? "lq-h3" : "lq-h2"}>{title}{accent ? <> <span className="lq-wet">{accent}</span></> : null}</h1>;
  if (compact) return <header className={clsx("lq-page lq-page-slim", className)} data-ink-page-head>{h1}</header>;
  return (
    <header className={clsx("lq-page", className)} data-ink-page-head>
      <div className="lq-page-in">
        {h1}
        {picture ?? (scene ? <InkScene name={scene} wide eager><InkPins scene={scene} coin={64} /></InkScene> : null)}
      </div>
    </header>
  );
}
