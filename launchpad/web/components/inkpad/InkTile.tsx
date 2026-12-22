"use client";
// A tool as a tile: a small moving picture of what it does (lib/inkpad/motion/scenes.ts), its name, and what to know
// before opening it. The home's grid and the Tools page are made of these.
import Link from "next/link";
import clsx from "clsx";
import { ArrowRight } from "@/components/icons";
import type { SceneName } from "@/lib/inkpad/motion/scenes";
import { InkBars, InkEth } from "./InkBrand";
import { InkScene } from "./InkStage";

/** The marks that ride on a picture's shapes: the mark on the launched coin, ETH and Ink on the bridge's two shores. */
export function InkPins({ scene, coin = 74 }: { scene: SceneName; coin?: number }) {
  if (scene === "launch") return <InkBars data-pin="coin" size={coin} className="text-[#5a1fd6]" />;
  if (scene === "bridge") return <><InkEth data-pin="from" size={30} className="text-white" /><InkBars data-pin="to" size={38} className="text-white" /></>;
  return null;
}

export function InkTile({ href, name, chips, scene, className, coin, wide, ...rest }: {
  href: string; name: string; chips: readonly string[]; scene: SceneName; className?: string; coin?: number; wide?: boolean;
} & Record<`data-${string}`, string>) {
  return (
    <Link href={href} prefetch={false} className={clsx("lq-card lq-tile lq-rise", className)} data-wet="4" {...rest}>
      <InkScene name={scene} wide={wide}><InkPins scene={scene} coin={coin} /></InkScene>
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
