"use client";
// The watchlist star on a token page (owner 2026-12-14: "on tokens pages, make sure they all show the favorites
// button"). Same store and icon as the board's card star (lib/client/watchlist.ts); rendered from the address alone, so
// it shows while the market is still loading or unreadable. 44px tap target on touch screens.
import clsx from "clsx";
import { Star } from "@/components/icons";
import { isWatched, useWatchlist } from "@/lib/client/watchlist";

export function FavoriteButton({ token, symbol, className }: { token: string; symbol?: string; className?: string }) {
  const { watch, toggle } = useWatchlist();
  const on = isWatched(watch, token);
  const what = symbol ? `$${symbol}` : "this token";
  return (
    <button type="button" onClick={() => toggle(token)} aria-pressed={on} aria-label={on ? `Remove ${what} from watchlist` : `Add ${what} to watchlist`} title={on ? "On your watchlist" : "Add to watchlist"} data-favorite
      className={clsx("grid h-10 w-10 shrink-0 place-items-center rounded-xl transition hover:bg-white/[0.06] [@media(pointer:coarse)]:h-11 [@media(pointer:coarse)]:w-11", on ? "text-[#F2C94C]" : "text-mut hover:text-fg", className)}>
      <Star size={18} />
    </button>
  );
}
