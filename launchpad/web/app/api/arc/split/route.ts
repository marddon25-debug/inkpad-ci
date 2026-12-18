import { getAddress, isAddress } from "viem";
import { arcLaunchersFor, requireChain } from "@/lib/chains";
import { resolveArcTokenLauncher, type ArcLauncherRead } from "@/lib/arcLaunchers";
import { clientsFor } from "@/lib/server/client";
import { ARC_TAX_SPLIT_ON } from "@/lib/arcTaxSplit";
import { readArcTaxSplit } from "@/lib/server/arcTaxSplitRead";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// PUBLIC read of an Arc launch's creator-tax split and one holder's claimable dividends (ArcSplitVault).
// Behind NEXT_PUBLIC_ARC_TAX_SPLIT=1: with the flag unset this route answers 404 and reads nothing.
const HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };

export async function GET(request: Request) {
  if (!ARC_TAX_SPLIT_ON) return Response.json({ error: "not enabled" }, { status: 404, headers: HEADERS });
  const url = new URL(request.url);
  const token = url.searchParams.get("token") ?? "";
  const holder = url.searchParams.get("holder") ?? "";
  if (!isAddress(token)) return Response.json({ error: "token must be a 0x address" }, { status: 400, headers: HEADERS });
  if (holder && !isAddress(holder)) return Response.json({ error: "holder must be a 0x address" }, { status: 400, headers: HEADERS });
  let launchers: string[] = [];
  try { launchers = arcLaunchersFor(requireChain("arc-mainnet")); } catch { launchers = []; }
  if (!launchers.length) return Response.json({ configured: false }, { headers: HEADERS });
  try {
    // The token's OWN launcher (AS or Dyn); none launched it = the first, which reads as "no split".
    const pub = clientsFor("arc-mainnet").publicClient;
    const read: ArcLauncherRead = (a) => pub.readContract({ address: a.address, abi: a.abi, functionName: a.functionName, args: a.args }) as Promise<unknown>;
    const launcher = (await resolveArcTokenLauncher(read, token, launchers))?.launcher ?? launchers[0];
    const view = await readArcTaxSplit(clientsFor("arc-mainnet").publicClient, getAddress(launcher), getAddress(token), holder ? getAddress(holder) : null);
    return Response.json({ configured: true, ...view }, { headers: HEADERS });
  } catch {
    return Response.json({ error: "could not read the split from Arc" }, { status: 502, headers: HEADERS });
  }
}
