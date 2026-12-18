import { NextResponse } from "next/server";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { buildEvmSnapshot, publishEvmProof, readEvmProof } from "@/lib/server/adminCommunity";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";
export const maxDuration = 60;

/** COMMUNITY MODE proofs on EVM pad v3.2 (lib/server/adminCommunity.ts).
 *
 *   GET  ?op=snapshot&chain=<key>&token=<0x>[&exclude=<0x>,<0x>]  build the next snapshot (not published)
 *   GET  ?op=proof&chain=<key>&token=<0x>&epoch=<n>               a published proof file (+ committed on chain?)
 *   POST { chain, file, issuedAt, signature }                       publish, signed by the token's locker owner
 *
 * The claim panel (components/CommunityRewards.tsx) reads the static copy first and this route
 * second, so proofs published from /dev/admin are claimable without a web deploy. */
export async function GET(req: Request) {
  const url = new URL(req.url);
  const op = url.searchParams.get("op");
  const chain = url.searchParams.get("chain");
  const token = url.searchParams.get("token");
  try {
    if (op === "snapshot") {
      // A full Transfer-log scan: a few per minute per caller.
      if (!rateLimit(`evm-community:snap:${callerIp(req)}`, 3, 60_000)) return NextResponse.json({ error: "Too many snapshots: wait a minute." }, { status: 429 });
      const exclude = (url.searchParams.get("exclude") ?? "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 50);
      return NextResponse.json(await buildEvmSnapshot(chain, token, exclude), { headers: { "cache-control": "no-store" } });
    }
    if (op === "proof") {
      if (!rateLimit(`evm-community:proof:${callerIp(req)}`, 60, 60_000)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
      const got = await readEvmProof(chain, token, url.searchParams.get("epoch"));
      if (!got) return NextResponse.json({ error: "no snapshot published for that epoch" }, { status: 404 });
      return NextResponse.json(got, { headers: { "cache-control": "no-store" } });
    }
    return NextResponse.json({ error: "op must be snapshot or proof" }, { status: 400 });
  } catch (e) {
    return apiFail("evm-community", e);
  }
}

export async function POST(req: Request) {
  if (!rateLimit(`evm-community:publish:${callerIp(req)}`, 10, 60_000)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  try {
    const body = await readJsonCapped(req, 8 * 1024 * 1024);
    return NextResponse.json({ ok: true, ...(await publishEvmProof(body ?? {})) });
  } catch (e) {
    return apiFail("evm-community publish", e);
  }
}
