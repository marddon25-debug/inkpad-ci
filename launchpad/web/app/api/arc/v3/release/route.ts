import { NextResponse } from "next/server";
import { ARC_V3_RELEASE } from "@/lib/arcV3Release";

/** Recorded evidence only. No signer, RPC, POST or transaction handler. */
export function GET() {
  return NextResponse.json(ARC_V3_RELEASE, {
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}
