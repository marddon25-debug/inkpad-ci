"use client";
import { Stat } from "./ui";
import { isUnread } from "@/lib/unread";
import type { MarketData } from "@/lib/server/marketdata";

/**
 * ONE OF THE SIX HEADER STATS, over a source that can be absent.
 *
 * THREE states, and the third is the one the token page used to collapse into the second:
 *
 *   the /market payload has not arrived yet   ->  "…"
 *   the source answered                       ->  the number
 *   the source did NOT answer                 ->  "-", the same mark `HoldersPanel` renders off
 *                                                 the same field, with the reason in the title
 *
 * `fmtCompact(0)` is the string "0", and "Holders 0" is a sentence about a token nobody owns.
 * It was printed for every launch on BNB Chain - `lib/chains.ts` configures no Blockscout there
 * and says why - three inches above a panel rendering "-" off the identical field.
 *
 * A COMPONENT RATHER THAN A HELPER INSIDE THE PAGE, for the reason `FeeOnTransferPanel` is one:
 * the token page is a hooks-driven client route that cannot be rendered in isolation, so a
 * rule that lives inside it cannot be checked by anything. This can be, and
 * `contracts/script/prove-tax-row.mjs` does.
 *
 * `read` is a thunk so a formatter is never called on a figure that was never read.
 */
export function MarketStat({
  label,
  market,
  source,
  read,
}: {
  label: string;
  market: MarketData | null;
  source: string;
  read: (m: MarketData) => string;
}) {
  if (!market) return <Stat label={label} value="…" />;
  if (!isUnread(market, source)) return <Stat label={label} value={read(market)} />;
  return (
    <Stat
      label={label}
      value={
        <span className="text-mut" title={`Not read: ${source}. This is not a measurement of zero.`}>
          -
        </span>
      }
    />
  );
}
