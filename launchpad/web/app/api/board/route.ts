import { NextResponse } from "next/server";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { boardFor, boardFromTokens, emptyBoard } from "@/lib/server/board";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { DEFAULT_CHAIN, requireChain } from "@/lib/chains";
import { isMoveChain, listMoveStrict } from "@/lib/server/moveRead";
import { allNetworksBoard } from "@/lib/server/discover";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

/**
 * GET ?chain= - the whole lifecycle board in one response.
 *
 * One request per poll for every card on the page: the launch state is a shared scan, the
 * market-data enrichment runs behind the response, and the result is SWR-cached per chain,
 * so N viewers cost the same as one.
 */
export async function GET(req: Request) {
  // Sliced: the key is echoed back inside the empty board on the failure paths, and it is
  // caller-supplied until requireChain has had a look at it.
  const chain = (new URL(req.url).searchParams.get("chain") ?? DEFAULT_CHAIN).slice(0, 32);
  const t0 = Date.now();
  try {
    // The board polls ~6s per viewer; 60/min leaves room for chain switching and a second
    // tab without letting one IP drive the enrichment fan-out.
    if (!rateLimit(`board:${callerIp(req)}`, 60, 60_000)) {
      return NextResponse.json({ error: "Too many requests - slow down.", board: emptyBoard(chain) }, { status: 429 });
    }
    // ?chain=all: every live network on one board (lib/server/discover.ts holds the merge).
    if (chain === "all") return NextResponse.json({ board: await allNetworksBoard() }, { headers: cdnHeaders(10, 120) });
    requireChain(chain); // 400 on a bad chain instead of a 500 out of clientsFor
    // Move (Sui/Aptos) chains: the same lanes, built from the Move feed /api/tokens serves.
    if (isMoveChain(chain)) return NextResponse.json({ board: boardFromTokens(chain, await listMoveStrict(chain)) }, { headers: cdnHeaders(10, 120) });
    const board = await boardFor(chain);
    return NextResponse.json(
      { board },
      { headers: { ...cdnHeaders(10, 120), "server-timing": `board;dur=${Date.now() - t0};desc="${board.scanned} tokens, ${board.enriched} enriched"` } },
    );
  } catch (e: any) {
    return apiFail("board", e, { board: emptyBoard(chain) });
  }
}
