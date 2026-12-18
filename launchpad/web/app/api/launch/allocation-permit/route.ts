import { NextResponse } from "next/server";
import { arcAllocLauncherFor, isArcAsLauncher, requireChain } from "@/lib/chains";
import { ARC_ALLOC_DOMAIN_NAME_AS, ARC_ALLOC_DOMAIN_NAME_DYN, ARC_DYN_LAUNCHER_MAINNET } from "@/lib/arcAllocations";
import { callerIp, readJsonCapped } from "@/lib/server/apiError";
import { handleAllocationPermit, REFUSED } from "@/lib/server/allocationPermit";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// Passkey-gated EIP-712 permit for keeping supply aside at an Arc launch. See
// lib/server/allocationPermit.ts. Secrets are read from process.env at request time only.
export async function POST(req: Request) {
  let launcher: string | null = null;
  let domainName: string | undefined;
  try {
    const cfg = requireChain("arc-mainnet");
    launcher = arcAllocLauncherFor(cfg);
    if (isArcAsLauncher(cfg, launcher)) domainName = ARC_ALLOC_DOMAIN_NAME_AS;
    else if (launcher?.toLowerCase() === ARC_DYN_LAUNCHER_MAINNET) domainName = ARC_ALLOC_DOMAIN_NAME_DYN;
  } catch {
    launcher = null;
  }
  let body: unknown = null;
  try {
    body = await readJsonCapped(req, 16_384);
  } catch {
    return NextResponse.json({ error: REFUSED }, { status: 403, headers: { "cache-control": "no-store" } });
  }
  try {
    const r = await handleAllocationPermit(body, {
      ip: callerIp(req),
      launcher,
      domainName,
      env: {
        SUPPLY_ASIDE_PASSKEY_SALT: process.env.SUPPLY_ASIDE_PASSKEY_SALT,
        SUPPLY_ASIDE_PASSKEY_SCRYPT: process.env.SUPPLY_ASIDE_PASSKEY_SCRYPT,
        ALLOC_SIGNER_KEY: process.env.ALLOC_SIGNER_KEY,
      },
    });
    return NextResponse.json(r.body, { status: r.status, headers: { "cache-control": "no-store" } });
  } catch {
    // Never echo the cause: it could carry request fields. Same reply as any refusal.
    return NextResponse.json({ error: REFUSED }, { status: 403, headers: { "cache-control": "no-store" } });
  }
}
