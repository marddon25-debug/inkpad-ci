import { NextResponse } from "next/server";
import { isAddress } from "viem";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { kvLoad, kvSave } from "@/lib/server/kv";
import { merkleRoot, type Family } from "@/lib/otc/merkle";
import { isSolAddress } from "@/lib/otc/b58";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// Private-deal buyer lists, content-addressed by their merkle root: anyone may store a list (the
// root is recomputed here, so a stored list always matches its key) and anyone may read one back
// to build a proof. Lists are public by construction - the buyers' addresses, nothing else.
const MAX = 500;

export async function GET(req: Request) {
  try {
    const root = (new URL(req.url).searchParams.get("root") ?? "").toLowerCase();
    if (!/^0x[0-9a-f]{64}$/.test(root)) return NextResponse.json({ error: "root must be 32 bytes hex" }, { status: 400 });
    const v = await kvLoad<{ family: Family; members: string[] } | null>(`otc:allow:${root}`, null);
    if (!v) return NextResponse.json({ error: "Unknown list. Ask the seller for the deal link." }, { status: 404 });
    return NextResponse.json(v, { headers: { "cache-control": "public, max-age=3600" } });
  } catch (e) {
    return apiFail("otc-allowlist", e, {});
  }
}

export async function POST(req: Request) {
  try {
    if (!rateLimit(`otc:allow:${callerIp(req)}`, 20, 60_000)) return NextResponse.json({ error: "Too many requests - slow down." }, { status: 429 });
    const body = await readJsonCapped(req, 64_000);
    const family: Family = body?.family === "solana" ? "solana" : "evm";
    const raw: unknown[] = Array.isArray(body?.members) ? body.members : [];
    const members = [...new Set(raw.map((m) => String(m).trim()).filter(Boolean))];
    if (!members.length || members.length > MAX) return NextResponse.json({ error: `1 to ${MAX} buyer addresses` }, { status: 400 });
    const bad = members.find((m) => (family === "evm" ? !isAddress(m) : !isSolAddress(m)));
    if (bad) return NextResponse.json({ error: `${bad.slice(0, 48)} is not a ${family === "evm" ? "0x" : "Solana"} address` }, { status: 400 });
    const root = merkleRoot(family, members).toLowerCase();
    await kvSave(`otc:allow:${root}`, { family, members });
    return NextResponse.json({ root, members: members.length });
  } catch (e) {
    return apiFail("otc-allowlist", e, {});
  }
}
