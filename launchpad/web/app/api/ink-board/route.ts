import { NextResponse } from "next/server";
import { INKPAD } from "@/lib/inkpad/site";
import { CHAINS } from "@/lib/chains";
import { listTokens } from "@/lib/server/read";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { inkBoard } from "@/lib/inkpad/server/figures";
import { INK_BOARD_MAX } from "@/lib/inkpad/boardStats";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const maxDuration = 60;

/**
 * GET /api/ink-board: the figures a board card shows that the token list does not carry: 24 h volume, 24 h price
 * change, holders and launch time, for the newest INK_BOARD_MAX tokens. They are the same sums a token's own page shows,
 * over the same one reading of the pad's history (lib/inkpad/server/figures.ts). A figure that did not read is null, the
 * card shows "-", and such an answer is kept for seconds only.
 */
export async function GET() {
  if (!CHAINS.some((c) => c.key === INKPAD.chainKey)) return NextResponse.json({ stats: {} }, { status: 404 });
  try {
    const { stats, part } = await inkBoard(listTokens(INKPAD.chainKey).then((l) => l.slice(0, INK_BOARD_MAX)));
    return NextResponse.json({ stats }, { headers: part ? cdnHeaders(3, 3) : cdnHeaders(25, 4) });
  } catch {
    return NextResponse.json({ stats: {} }, { status: 503, headers: { "cache-control": "no-store" } });
  }
}
