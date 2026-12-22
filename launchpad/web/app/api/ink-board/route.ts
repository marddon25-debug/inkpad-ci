import { NextResponse } from "next/server";
import { INKPAD } from "@/lib/inkpad/site";
import { CHAINS } from "@/lib/chains";
import { getTrades, listTokens, tradesUnread } from "@/lib/server/read";
import { marketData, marketUnread } from "@/lib/server/marketdata";
import { swr } from "@/lib/server/swr";
import { mapLimited } from "@/lib/server/cache";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { isUnread, UNREAD_HOLDERS, UNREAD_QUOTE_USD, UNREAD_TRADES } from "@/lib/unread";
import { inkBornAt, inkHeld } from "@/lib/inkpad/server/heldBy";
import { inkBoardStat, inkTape24h, INK_BOARD_MAX } from "@/lib/inkpad/boardStats";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const maxDuration = 60;

/** How long the board waits for one token's trades when the market read gave up on them (it stops at 2.5 s). */
const TAPE_MS = 9_000;
/** How long it waits for the holder count (0.8 s for the pad's first four days). */
const HELD_MS = 8_000;

/**
 * GET /api/ink-board: the figures a board card shows that the token list does not carry: 24 h volume, 24 h price
 * change, holders and launch time, for the newest INK_BOARD_MAX tokens. Each token's figures are the same read its
 * own page uses (kept 20 s, served up to 5 minutes old while one refresh runs); a figure that did not read is null,
 * the card shows "-", and such an answer is kept for seconds only. Holders and launch times are counted from the tokens' own transfers, all tokens in one pass.
 */
export async function GET() {
  const cfg = CHAINS.find((c) => c.key === INKPAD.chainKey);
  if (!cfg) return NextResponse.json({ stats: {} }, { status: 404 });
  try {
    const tokens = (await listTokens(INKPAD.chainKey)).slice(0, INK_BOARD_MAX);
    // The holder count goes first and covers every token in one pass over the chain; each token's market read below then
    // finds its own count ready.
    const held = new Map(await Promise.all(tokens.map(async (t) => [t.address.toLowerCase(), await Promise.race([inkHeld(t.address).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), HELD_MS))])] as const)));
    const stats: Record<string, ReturnType<typeof inkBoardStat>> = {};
    await mapLimited(tokens, 6, async (t) => {
      const a = t.address.toLowerCase();
      const market = await swr(`market:${INKPAD.chainKey}:${a}`, 20_000, 300_000, () => marketData(INKPAD.chainKey, t.address), marketUnread).catch(() => null);
      const bornAt = t.createdAt > 0 ? t.createdAt : await inkBornAt(a, held.get(a)).catch(() => null);
      // The market read stops waiting for a token's trades after 2.5 s, and on a host that sleeps between requests that
      // answer stayed: the card's volume read "-" for good (live 2026-12-22, 3 of 4 tokens). The trades are then read here.
      let tape: { volumeBase: number; changePct: number } | null = null;
      if (market && isUnread(market, UNREAD_TRADES) && market.quoteUsd > 0 && !isUnread(market, UNREAD_QUOTE_USD)) {
        const rows = await Promise.race([getTrades(INKPAD.chainKey, t.address).catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), TAPE_MS))]);
        if (rows && !(rows.length === 0 && tradesUnread(INKPAD.chainKey, t.address))) tape = inkTape24h(rows, Math.floor(Date.now() / 1000));
      }
      stats[a] = inkBoardStat(
        market ? { volume24hUsd: tape ? tape.volumeBase * market.quoteUsd : market.volume24hUsd, holders: market.holders, priceChange24hPct: tape ? tape.changePct : market.priceChange24hPct, tradesUnread: !tape && isUnread(market, UNREAD_TRADES), holdersUnread: isUnread(market, UNREAD_HOLDERS), usdUnread: market.txns24h > 0 && isUnread(market, UNREAD_QUOTE_USD) } : null,
        bornAt,
      );
    });
    const part = Object.values(stats).some((s) => s.volume24hUsd === null || s.changePct === null || s.holders === null);
    return NextResponse.json({ stats }, { headers: part ? cdnHeaders(3, 10) : cdnHeaders(10, 60) });
  } catch {
    return NextResponse.json({ stats: {} }, { status: 503, headers: { "cache-control": "no-store" } });
  }
}
