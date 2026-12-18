import { NextResponse } from "next/server";
import { getAddress, isAddress, type Address } from "viem";
import { clientsFor } from "@/lib/server/client";
import { exemptState, submitExempt, EXEMPT_CAP } from "@/lib/server/padAntiSnipe";
import { padsOf } from "@/lib/padWiring";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

/** The pad named in the request must be one of this chain's own pads: nothing else is ever asked. */
function resolve(chain: unknown, pad: unknown, token: unknown) {
  if (typeof chain !== "string" || typeof pad !== "string" || typeof token !== "string" || !isAddress(pad) || !isAddress(token)) return null;
  let c;
  try { c = clientsFor(chain); } catch { return null; }
  if (c.cfg.kind === "move") return null;
  const own = padsOf(c.cfg).find((p) => p.toLowerCase() === pad.toLowerCase());
  return own ? { c, pad: own, token: getAddress(token) as Address } : null;
}

/** GET ?chain&pad&token -> { count, known }: the tax-free whitelist of an anti-snipe launch, verified on-chain. */
export async function GET(req: Request) {
  const u = new URL(req.url).searchParams;
  if (!rateLimit(`pad-exempt:${callerIp(req)}`, 60, 60_000)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  const r = resolve(u.get("chain"), u.get("pad"), u.get("token"));
  if (!r) return NextResponse.json({ error: "bad request" }, { status: 400 });
  try {
    return NextResponse.json(await exemptState(r.c, r.pad, r.token));
  } catch (e) { return apiFail("pad-exempt", e); }
}

/** POST { chain, pad, token, wallets[] } -> { stored, known }. No signature: a wallet is kept only if the pad
 *  itself says it is exempt, so a false entry cannot be planted. */
export async function POST(req: Request) {
  if (!rateLimit(`pad-exempt-w:${callerIp(req)}`, 12, 60_000)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  try {
    const body = await readJsonCapped(req, 64 * 1024);
    const r = resolve(body?.chain, body?.pad, body?.token);
    const list: unknown[] = Array.isArray(body?.wallets) ? body.wallets : [];
    if (!r || !list.length || list.length > EXEMPT_CAP || !list.every((w) => typeof w === "string" && isAddress(w))) {
      return NextResponse.json({ error: "bad request" }, { status: 400 });
    }
    return NextResponse.json(await submitExempt(r.c, r.pad, r.token, (list as string[]).map((w) => getAddress(w))));
  } catch (e) { return apiFail("pad-exempt", e); }
}
