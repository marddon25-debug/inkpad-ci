import { callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { dexQuote, type DexCandidate, type DexQuote } from "@/lib/server/starknet/dex/engine";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// STARKPad DEX streaming quote (behind NEXT_PUBLIC_STARKPAD_DEX=1; 404 otherwise). Server-sent events:
//   event: local  -> our own route as soon as the local engine has it (no outside call waited on)
//   event: final  -> the best of the local route and the floors (Ekubo's quoter, AVNU), net of gas
// GET ?sell=0x..&buy=0x..&amount=<raw>&taker=0x.. . Read-only: nothing is built or signed here.

const enabled = () => process.env.NEXT_PUBLIC_STARKPAD_DEX === "1";
const felt = (v: string | null) => (v && /^0x[0-9a-fA-F]{1,64}$/.test(v) ? v : null);

const candJson = (c: DexCandidate | null) =>
  c && { source: c.source, execution: c.execution, out: c.out.toString(), gasOut: c.gasOut.toString(), net: c.net.toString(), label: c.label, legs: c.legs };

const quoteJson = (q: DexQuote) => ({
  sell: q.sell, buy: q.buy, amountIn: q.amountIn.toString(), best: candJson(q.best), candidates: q.candidates.map(candJson), ms: q.ms, pools: q.pools,
  // STARKPad's own fee on this route: zero. LP fees are the pools' and are inside every output above.
  platformFeeBps: 0,
});

export async function GET(req: Request) {
  if (!enabled()) return new Response("Not found", { status: 404 });
  if (!rateLimit(`sn:dexq:${callerIp(req)}`, 240, 60_000)) return Response.json({ error: "slow down" }, { status: 429 });
  const u = new URL(req.url);
  const sell = felt(u.searchParams.get("sell")), buy = felt(u.searchParams.get("buy"));
  const taker = felt(u.searchParams.get("taker"));
  const raw = u.searchParams.get("amount") ?? "";
  if (!sell || !buy || !/^\d{1,40}$/.test(raw) || BigInt(raw) <= 0n) return Response.json({ error: "sell, buy and a positive raw amount are required" }, { status: 400 });
  const amount = BigInt(raw);
  const enc = new TextEncoder();
  const stream = new ReadableStream({
    async start(ctl) {
      const send = (event: string, data: unknown) => {
        try {
          ctl.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          /* client gone */
        }
      };
      try {
        const q = await dexQuote(sell, buy, amount, { taker: taker ?? undefined, onLocal: (c) => send("local", { best: candJson(c) }) });
        send("final", quoteJson(q));
      } catch {
        send("error", { error: "no quote right now - try again" });
      } finally {
        try {
          ctl.close();
        } catch {
          /* closed */
        }
      }
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" } });
}
