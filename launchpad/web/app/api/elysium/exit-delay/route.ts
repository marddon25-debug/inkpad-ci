// GET /api/elysium/exit-delay: how long an exit from Elysium started now waits before it can be claimed on HyperEVM,
// read from the rollup at runtime (lib/server/elysiumExitDelay.ts). { delay: null } while unread: pages then show "-".
import { NextResponse } from "next/server";
import { elysiumExitDelay } from "@/lib/server/elysiumExitDelay";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

export async function GET() {
  const delay = await elysiumExitDelay().catch(() => null);
  return NextResponse.json({ delay }, { headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}
