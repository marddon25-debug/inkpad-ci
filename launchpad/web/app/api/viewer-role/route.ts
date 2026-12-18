import { NextResponse } from "next/server";
import { callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { resolvePlatformAuthority, hasPlatformAuthority } from "@/lib/platformAuthority";
import { viewerRole } from "@/lib/server/viewerRole";

export const dynamic = "force-dynamic";

/**
 * GET ?address=0x…[&starknet=0x…][&solana=…] -> { owner, creator, kol }. Only decides whether the nav SHOWS the owner/admin
 * links: it grants nothing. Every owner action is still authorised on chain or by a fresh owner
 * signature that the server verifies, exactly as before.
 *
 * The owner addresses are the platform-owner env values (PLATFORM_OWNER and its per-chain
 * PLATFORM_OWNER_<CHAIN> overrides); they are public on chain, and only a yes/no leaves here.
 */
function owners(): Set<string> {
  const out = new Set<string>();
  for (const [k, v] of Object.entries(process.env)) {
    if (k !== "PLATFORM_OWNER" && !k.startsWith("PLATFORM_OWNER_")) continue;
    if (v && hasPlatformAuthority(v)) out.add(resolvePlatformAuthority(v).toLowerCase());
  }
  return out;
}

export async function GET(req: Request) {
  const no = { owner: false, creator: false, kol: false };
  if (!rateLimit(`viewer-role:${callerIp(req)}`, 30, 60_000)) return NextResponse.json(no, { status: 429 });
  const u = new URL(req.url);
  const a = (u.searchParams.get("address") ?? "").trim();
  const sn = (u.searchParams.get("starknet") ?? "").trim();
  const sol = (u.searchParams.get("solana") ?? "").trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(a) && !/^0x[0-9a-fA-F]{1,64}$/.test(sn) && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(sol)) return NextResponse.json(no);
  const owner = /^0x[0-9a-fA-F]{40}$/.test(a) && owners().has(a.toLowerCase());
  // creator / kol only decide whether deployer surfaces (KOL desk, campaigns) SHOW.
  const role = await viewerRole(a, sn, sol).catch(() => ({ creator: false, kol: false }));
  return NextResponse.json({ owner, ...role }, { headers: { "cache-control": "private, max-age=60" } });
}
