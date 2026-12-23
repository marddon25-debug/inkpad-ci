"use client";
// A tool as a tile: its own solid icon, turning a little and leaning to the pointer (lib/inkpad/motion/solid.ts), its
// name, and what to know before opening it. The home's grid and the Tools page are made of these.
import Link from "next/link";
import clsx from "clsx";
import { ArrowRight } from "@/components/icons";
import type { SceneName } from "@/lib/inkpad/motion/scenes";
import type { SolidName } from "@/lib/inkpad/motion/solid";
import { InkScene, InkSolid } from "./InkStage";

/** What a tile or a title is made of: lit violet, white, pale lilac or deep violet (ink-motion.css). */
export type InkFaceKind = "lit" | "milk" | "pale" | "deep";

export function InkTile({ href, name, chips, icon, picture, face = "deep", className, trail = false, ...rest }: {
  href: string; name: string; chips: readonly string[]; icon: SolidName; /** a moving picture across the tile, in place of the icon */ picture?: SceneName; face?: InkFaceKind; className?: string; /** lines of speed behind the icon */ trail?: boolean;
} & Record<`data-${string}`, string>) {
  return (
    <Link href={href} prefetch={false} className={clsx("lq-card lq-tile lq-rise", `f-${face}`, picture && "show", className)} data-wet="5" {...rest}>
      {trail ? <span className="lq-trail" aria-hidden><i /><i /><i /><i /><i /><i /></span> : null}
      {picture ? <InkScene name={picture} /> : <InkSolid name={icon} />}
      <span className="lq-tile-foot">
        <span className="min-w-0">
          <b className="lq-h3 block">{name}</b>
          <span className="lq-chips">{chips.map((c) => <span key={c} className="lq-chip">{c}</span>)}</span>
        </span>
        <span className="lq-round" aria-hidden><ArrowRight size={19} /></span>
      </span>
    </Link>
  );
}
