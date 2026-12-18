import { NextResponse } from "next/server";
import { balancesCached } from "@/lib/server/starknet/tokens";
import { callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { bridgedAccounts, holdingsLine, isSolanaAddress } from "@/lib/starknet/earlierFunds";

export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

// GET ?solana=<base58>&current=0x.. -> { accounts: [{ address, line }] }: other Starknet accounts this Solana wallet bridged
// to (Layerswap's public explorer) that still hold something. Read-only, public facts only; the page shows it as a
// notice so a wallet that opened the new account knows its earlier one still has funds. Any failure: no notice.
const cache = new Map<string, { at: number; v: unknown }>();
export async function GET(req: Request) {
  if (!rateLimit(`sn:earlier:${callerIp(req)}`, 10, 60_000)) return NextResponse.json({ accounts: [] }, { status: 429 });
  const u = new URL(req.url);
  const sol = u.searchParams.get("solana");
  const current = u.searchParams.get("current");
  if (!isSolanaAddress(sol)) return NextResponse.json({ accounts: [] }, { status: 400 });
  const key = `${sol}|${current ?? ""}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return NextResponse.json(hit.v, { headers: { "cache-control": "no-store" } });
  try {
    const r = await fetch(`https://api.layerswap.io/api/v2/explorer/${sol}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8_000), cache: "no-store" });
    const rows = r.ok ? await r.json() : null;
    const addrs = bridgedAccounts(rows, sol, current);
    const accounts = (await Promise.all(addrs.map(async (address) => {
      const b = await balancesCached(address).catch(() => null);
      const line = b ? holdingsLine(b.holdings) : "";
      return line ? { address, line } : null;
    }))).filter(Boolean);
    const v = { accounts };
    cache.set(key, { at: Date.now(), v });
    if (cache.size > 500) cache.delete(cache.keys().next().value!);
    return NextResponse.json(v, { headers: { "cache-control": "no-store" } });
  } catch {
    return NextResponse.json({ accounts: [] }, { headers: { "cache-control": "no-store" } });
  }
}
