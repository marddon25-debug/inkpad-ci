import "server-only";
// Every ERC-20 an Elysium wallet has ever RECEIVED, so Portfolio can read its balance of tokens from any launchpad
// (2026-11-11 owner report "what's in the wallet doesn't reflect on the dapp": a wallet holding 160,823 Volta UNIPAD showed
// HYPE alone, because Portfolio only knew our own pad's launches). Elysium has 143k+ tokens and no per-wallet index on the
// chain side, so the ElysPad indexer (pushapp/elysium, Fly app elyspad-api) walks each wallet's Transfer-in history and
// answers GET /api/wallet/<address>/tokens -> { tokens, complete, scannedTo }. This is only its client.
//   - 404: the indexer does not serve that path yet -> "not available": Portfolio lists what it knew before;
//   - any other failure or an unfinished walk (complete: false) -> the holdings are reported partial ("-"), never "none".
import { getAddress, type Address } from "viem";
import { parseWalletTokens, type WalletTokens } from "@/lib/elysiumWalletTokens";

const UPSTREAM = () => (/^https:\/\/\S+$/.test(process.env.ELYSPAD_API?.trim() ?? "") ? process.env.ELYSPAD_API!.trim().replace(/\/$/, "") : "https://elyspad-api.fly.dev");

export async function elysiumWalletTokens(wallet: string): Promise<WalletTokens> {
  const w = getAddress(wallet).toLowerCase();
  const r = await fetch(`${UPSTREAM()}/api/wallet/${w}/tokens`, { cache: "no-store", signal: AbortSignal.timeout(8_000) }); // ~470 KB for a 3k-token wallet; 3.3 s cold (elyspad-api v72)
  // not served yet: a 404, or the indexer's page fallback (200 text/html, measured 2026-11-11 before the endpoint existed)
  if (r.status === 404 || (r.ok && !/json/i.test(r.headers.get("content-type") ?? ""))) return { tokens: [] as Address[], complete: true, available: false, stats: new Map() };
  if (!r.ok) throw new Error(`elyspad-api ${r.status}`);
  return parseWalletTokens(await r.json());
}
