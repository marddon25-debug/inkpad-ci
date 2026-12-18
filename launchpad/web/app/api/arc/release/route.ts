import { NextResponse } from "next/server";
import { ARC_RELEASE } from "@/lib/arcRelease";

/** Recorded public evidence only. Deliberately no POST, signer, RPC or launch handler. */
export function GET() {
  return NextResponse.json(ARC_RELEASE, {
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}
