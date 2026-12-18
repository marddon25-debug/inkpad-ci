import { NextResponse } from "next/server";
import { apiFail } from "@/lib/server/apiError";
import { cdnHeaders } from "@/lib/server/cdnCache";
import { getDividends } from "@/lib/server/arcDividends";
import { keeperStatus } from "@/lib/server/dividendKeeper";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// PUBLIC: every Arc launch that pays holder dividends in ONE cached answer (lib/server/arcDividends.ts):
// taxed / paid to holders / claimed / unclaimed / waiting, every holder's claimable and claim history,
// recent payouts, plus the auto-payout keeper's status. `?token=` narrows it to one launch.
export async function GET(req: Request) {
  try {
    const only = new URL(req.url).searchParams.get("token")?.toLowerCase();
    const [body, keeper] = await Promise.all([getDividends(), keeperStatus()]);
    const tokens = only ? body.tokens.filter((t) => t.token.toLowerCase() === only) : body.tokens;
    return NextResponse.json({ ...body, tokens, keeper }, { headers: cdnHeaders(5, 30) });
  } catch (e) {
    return apiFail("dividends", e);
  }
}
