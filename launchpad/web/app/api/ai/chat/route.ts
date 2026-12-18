import { NextResponse } from "next/server";
import { isAddress } from "viem";
import { readJsonCapped, apiFail, callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { AI_CHAT_ENABLED } from "@/lib/ai/tradeIntent";
import { AI_KEY_ENV, keyReady, markKeyBad, runTradeChat, type ChatTurn } from "@/lib/server/ai/tradeChat";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

const MAX_TEXT = 600;
const DAY = 86_400_000;

// GET /api/ai/chat → {ready}: whether the chat can answer (flag on and the server key works). The
// browser shows the chat button only when ready.
export async function GET() {
  if (!AI_CHAT_ENABLED) return NextResponse.json({ ready: false }, { status: 404 });
  return NextResponse.json({ ready: await keyReady(process.env[AI_KEY_ENV]) });
}

// POST /api/ai/chat {message, history?, wallet?, page?} → {reply, plan, candidates}. The AI trade
// chat (lib/server/ai/tradeChat.ts): turns a typed trade into a ticket prefill. Read-only: it never
// signs or sends. Dark unless NEXT_PUBLIC_AI_CHAT=1; the key is the server env UNIPAD_AI_API_KEY.
export async function POST(req: Request) {
  if (!AI_CHAT_ENABLED) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const apiKey = process.env[AI_KEY_ENV];
  if (!apiKey) return NextResponse.json({ error: "The trade chat isn't set up yet." }, { status: 503 });
  try {
    const ip = callerIp(req);
    if (!rateLimit(`ai-chat:${ip}`, 10, 60_000) || !rateLimit(`ai-chat-day:${ip}`, 150, DAY)) {
      return NextResponse.json({ error: "Too many messages. Wait a minute and try again." }, { status: 429 });
    }
    const b = await readJsonCapped(req, 16_000);
    const message = typeof b.message === "string" ? b.message.trim().slice(0, MAX_TEXT) : "";
    if (!message) return NextResponse.json({ error: "Type a trade, e.g. \"buy $50 of TOKEN\"." }, { status: 400 });
    const wallet = typeof b.wallet === "string" && (isAddress(b.wallet) || /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(b.wallet)) ? b.wallet : null;
    if (wallet && (!rateLimit(`ai-chat-w:${wallet.toLowerCase()}`, 10, 60_000) || !rateLimit(`ai-chat-wd:${wallet.toLowerCase()}`, 150, DAY))) {
      return NextResponse.json({ error: "Too many messages from this wallet. Wait a minute and try again." }, { status: 429 });
    }
    const history: ChatTurn[] = (Array.isArray(b.history) ? b.history : [])
      .filter((t: any) => t && (t.role === "user" || t.role === "assistant") && typeof t.text === "string")
      .slice(-10)
      .map((t: any) => ({ role: t.role, text: t.text.slice(0, MAX_TEXT) }));
    const pg = b.page && typeof b.page === "object" ? b.page : null;
    const page = pg && typeof pg.chain === "string" && typeof pg.token === "string"
      ? { chain: pg.chain.slice(0, 40), token: pg.token.slice(0, 100), symbol: typeof pg.symbol === "string" ? pg.symbol.slice(0, 24) : undefined }
      : null;
    return NextResponse.json(await runTradeChat({ history, message, wallet, page }, apiKey));
  } catch (e: any) {
    if (e?.status === 429) return NextResponse.json({ error: "The assistant is busy. Try again in a moment." }, { status: 503 });
    // A bad or revoked server key: say so plainly, never echo the provider's error to the browser.
    if (e?.status === 401 || e?.status === 403) {
      console.error("[ai-chat] model key rejected", e?.status, e?.requestID ?? "");
      markKeyBad(apiKey);
      return NextResponse.json({ error: "The trade chat isn't set up yet." }, { status: 503 });
    }
    return apiFail("ai-chat", e);
  }
}
