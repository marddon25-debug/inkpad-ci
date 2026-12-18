import { NextResponse } from "next/server";
import { callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { ALL_TOPICS, PERMIT2 } from "@/lib/revoke/discover";
import { REVOKE_CHAINS, REVOKE_SOURCES } from "@/lib/revoke/sources";

export const dynamic = "force-dynamic";
// no Data Cache for the upstream fetch (see app/api/approvals/route.ts)
export const fetchCache = "force-no-store";

// GET ?chain=<chain id>&fromBlock=…&topic0=…&topic1=…[&address=Permit2] -> one page of a wallet's approval logs from
// Etherscan's V2 API, for the chains no keyless source can scan (lib/revoke/sources.ts `etherscan`). Read-only.
// It answers ONLY when the server holds ETHERSCAN_API_KEY; without one it says 501 "needs-key" and the revoke page
// shows the chain as "not scanned: needs an explorer key" (never as clean). The key never leaves the server, and the
// query is pinned to approval events filtered by one owner, so the proxy cannot be used as a general Etherscan door.
const KEYED = new Map(REVOKE_CHAINS.filter((c) => (REVOKE_SOURCES[c.key] ?? []).some((s) => s.kind === "etherscan")).map((c) => [String(c.chainId), c]));

export async function GET(req: Request) {
  const key = (process.env.ETHERSCAN_API_KEY ?? "").trim();
  if (!key) return NextResponse.json({ error: "needs-key" }, { status: 501 });
  if (!rateLimit(`revoke-logs:${callerIp(req)}`, 60)) return NextResponse.json({ status: "0", message: "Too many requests.", result: null }, { status: 429 });
  const q = new URL(req.url).searchParams;
  const chain = q.get("chain") ?? "", topic0 = (q.get("topic0") ?? "").toLowerCase(), topic1 = (q.get("topic1") ?? "").toLowerCase();
  const from = q.get("fromBlock") ?? "0", address = q.get("address");
  if (!KEYED.has(chain) || !(ALL_TOPICS as readonly string[]).includes(topic0) || !/^0x0{24}[0-9a-f]{40}$/.test(topic1) || !/^\d{1,12}$/.test(from)
    || (address !== null && address.toLowerCase() !== PERMIT2.toLowerCase())) {
    return NextResponse.json({ status: "0", message: "Bad request.", result: null }, { status: 400 });
  }
  const url = `https://api.etherscan.io/v2/api?chainid=${chain}&module=logs&action=getLogs&fromBlock=${from}&toBlock=latest&topic0=${topic0}&topic1=${topic1}&topic0_1_opr=and${address ? `&address=${PERMIT2}` : ""}&apikey=${encodeURIComponent(key)}`;
  try {
    const r = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(20_000) });
    const body = (await r.json()) as { status?: string; message?: string; result?: unknown };
    // pass the explorer's own answer through (its "No records found" and its refusals are told apart by the client)
    return NextResponse.json({ status: body.status ?? "0", message: body.message ?? "", result: body.result ?? null });
  } catch {
    return NextResponse.json({ status: "0", message: "The explorer did not answer.", result: null }, { status: 502 });
  }
}
