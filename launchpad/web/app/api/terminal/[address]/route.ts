import { NextResponse } from "next/server";
import { terminalFor, terminalLive } from "@/lib/server/terminal";
import { isSolanaAddress } from "@/lib/terminalSol";
import { isMoveTerminalChain, moveTokenId } from "@/lib/terminalMove";
import { indexedChain, tokenId } from "@/lib/terminalChains";
import { feltHex } from "@/lib/terminalGt";
import { HIDDEN_TOKENS } from "@/lib/server/starknet/external";
import { apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { storeReady } from "@/lib/server/tradeStore";
import { evmAppChain, kickFollow, terminalAnswer, terminalLiveAnswer, terminalOlderAnswer } from "@/lib/server/tradeIndexer";
import { terminalPayload } from "@/lib/terminalPayload";
import { coalesced, jsonBody } from "@/lib/server/loadShed";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

/** GET /api/terminal/{address}?chain={key} - the pro-terminal aggregate for ANY EVM token on a
 *  served chain, plus Starknet, Solana, Move and the indexed chains (not just launchpad tokens).
 *
 *  FROM THE TRADE STORE ONLY (lib/server/tradeStore.ts): the token's stored tape and its candles,
 *  plus the terminal's last stored snapshot (name, stats, holders), all computed by the indexer in
 *  the background (lib/server/tradeIndexer.ts). Nothing here reads a chain or an indexer API; a
 *  token asked for the first time answers `partial` + `syncing` at once and fills in as the
 *  indexer reads it (the page polls). `history` says how much of the tape is stored. */
export async function GET(req: Request, { params }: { params: Promise<{ address: string }> }) {
  const { address } = await params;
  const sp = new URL(req.url).searchParams;
  const chain = sp.get("chain") ?? "";
  // (the live poll, every 3 s while a page is looked at, has its own budget)
  const live = sp.get("live") === "1";
  // 240/min: the live tape polls every 1.5 s (40/min per tab), so 60 fit one and a half tabs per shared IP.
  if (!rateLimit(`terminal${live ? ":live" : ""}:${callerIp(req)}`, 240, 60_000)) {
    return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  }
  // Starknet token addresses are felts (up to 64 hex digits); every other served chain is EVM.
  // (and below the field prime: anything larger is no Starknet address at all)
  const okAddress = chain === "starknet" ? /^0x[0-9a-fA-F]{1,64}$/.test(address) && BigInt(address) < 2n ** 251n + 17n * 2n ** 192n + 1n
    : chain === "solana" ? isSolanaAddress(address)
      : isMoveTerminalChain(chain) ? moveTokenId(decodeURIComponent(address)) !== ""
        : indexedChain(chain) ? tokenId(indexedChain(chain)!.kind, address) !== ""
      : /^0x[0-9a-fA-F]{40}$/.test(address);
  if (!okAddress) {
    return NextResponse.json({ error: "bad address" }, { status: 400 });
  }
  // The stream's key: the same normal form terminalFor uses.
  const ix = indexedChain(chain);
  const key = chain === "starknet" ? feltHex(address)
    : chain === "solana" ? address.trim()
      : isMoveTerminalChain(chain) ? moveTokenId(decodeURIComponent(address))
        : ix ? tokenId(ix.kind, address)
          : address.toLowerCase();
  const streamChain = ix ? ix.key : chain;
  if (chain !== "starknet" && chain !== "solana" && !isMoveTerminalChain(chain) && !ix && !evmAppChain(chain)) {
    return NextResponse.json({ error: "unknown chain" }, { status: 400 });
  }
  // ?desk=1: the bundle desk only (owner 2026-12-19: the hidden token must still work "in the bundle"). Every public
  // page asks without it and gets "no longer listed".
  const desk = sp.get("desk") === "1";
  if (!desk && chain === "starknet" && HIDDEN_TOKENS.some((h) => BigInt(h) === BigInt(key))) {
    return NextResponse.json({ error: "This token is no longer listed on STARKPad." }, { status: 404 });
  }
  const since = sp.get("since");
  try {
    if (storeReady()) {
      // "Load more": `?before=<unix s>:<tx>` -> one page of older stored trades (oldest first) and the next cursor.
      const before = sp.get("before");
      if (before !== null) {
        const m = /^(\d{1,12}):(0x[0-9a-fA-F]{1,64}|[1-9A-HJ-NP-Za-km-z]{32,100})$/.exec(before);
        if (!m) return NextResponse.json({ error: "bad cursor" }, { status: 400 });
        return jsonBody(await coalesced(`termold:${streamChain}:${key}:${before}`, 5_000, () => terminalOlderAnswer(streamChain, key, { t: Number(m[1]), tx: m[2] }, 200)),
          "public, max-age=0, s-maxage=30, stale-while-revalidate=300");
      }
      // The trade list's live poll: `?live=1&since=<unix s>` -> only the newer stored trades.
      if (live && since !== null && /^\d{1,12}$/.test(since)) {
        if (sp.get("fresh") === "1") { // the viewer just traded: read the newest blocks now, never a shared copy
          kickFollow(streamChain);
          return NextResponse.json(terminalLiveAnswer(streamChain, key, Number(since)), { headers: { "cache-control": "no-store" } });
        }
        // Capacity pass 2026-12-07: every viewer of a token polls with the same `since` (the newest shown trade), so
        // the 1.5 s poll of N viewers is ONE store read per second here, and a 1 s edge copy behind Cloudflare.
        return jsonBody(await coalesced(`termlive:${streamChain}:${key}:${since}`, 1_000, () => terminalLiveAnswer(streamChain, key, Number(since))),
          "public, max-age=0, s-maxage=1, stale-while-revalidate=2");
      }
      const shown = chain === "starknet" || chain === "solana" ? key : isMoveTerminalChain(chain) ? decodeURIComponent(address) : address;
      // A served (non-partial) answer: built and serialized once per second per token, shared by every viewer.
      const memoKey = `term:${streamChain}:${key}:${shown}:${sp.get("candles") === "1" ? 1 : 0}`;
      let partialSeen = false;
      const body = await coalesced(memoKey, 1_000, () => {
        const d = terminalAnswer(streamChain, shown, key);
        if (d.partial) { partialSeen = true; throw new Error("partial: not shared"); }
        return terminalPayload(d, sp);
      }).catch(() => null);
      if (body !== null && !partialSeen) return jsonBody(body, "public, max-age=0, s-maxage=2, stale-while-revalidate=30");
      const data = terminalAnswer(streamChain, shown, key);
      // (a token the indexer found to be no token at all)
      if (data.partial && data.history.error && /not a .*token|no longer listed/i.test(data.history.error)) {
        return NextResponse.json({ error: data.history.error }, { status: 404 });
      }
      // Shared by every viewer; short, because the store moves every indexer tick.
      // (no tick candles unless ?candles=1: no client reads them, lib/terminalPayload.ts)
      return NextResponse.json(terminalPayload(data, sp), { headers: { "cache-control": data.partial ? "no-store" : "public, max-age=0, s-maxage=2, stale-while-revalidate=30" } });
    }
    // The store did not open (logged at boot): the computed answer this route served before it.
    if (live && since !== null && /^\d{1,12}$/.test(since)) {
      return NextResponse.json(await terminalLive(chain, isMoveTerminalChain(chain) ? decodeURIComponent(address) : address, Number(since), { desk }), { headers: { "cache-control": "no-store" } });
    }
    return NextResponse.json(terminalPayload(await terminalFor(chain, isMoveTerminalChain(chain) ? decodeURIComponent(address) : address, { desk }), sp), { headers: { "cache-control": "public, max-age=0, s-maxage=8, stale-while-revalidate=600" } });
  } catch (e: any) {
    return apiFail("terminal", e);
  }
}
