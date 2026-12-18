import { NextResponse } from "next/server";
import { cachedGET } from "@/lib/server/routeCache";
import { quoteUsd } from "@/lib/server/starknet/prices";
import { STRK } from "@/lib/starknet/constants";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

/** STRK in USD for a multi-chain token's Starknet pool (opening price, the "Trades on N chains" strip): `{ strkUsd }`,
 *  0 when unread (the page then shows "-" and refuses to open a pool). Display + sizing only. */
async function getUncached() {
  const strkUsd = await quoteUsd(STRK.address, 18).catch(() => 0);
  return NextResponse.json({ strkUsd: strkUsd > 0 ? strkUsd : 0 }, { headers: { "cache-control": "no-store" } });
}

export async function GET(req: Request) {
  return cachedGET(req, 15_000, 120_000, () => getUncached());
}
