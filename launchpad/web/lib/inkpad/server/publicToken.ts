import "server-only";
// The addresses of a token that anybody may ask (its metadata, its picture, its launch time): one look at the address, one
// limit for a visitor and one reading of the chain behind all of them. (Before: the metadata and the picture came out of a
// record made for other sites' crawlers, which waited 7 s on a server that had just started for a launch date nobody used
// here, and nothing bounded how often a stranger could ask.)
import { CHAINS } from "../../chains";
import { callerIp } from "../../server/apiError";
import { cdnHeaders } from "../../server/cdnCache";
import { rateLimit } from "../../server/comments";
import { getTokenLookup, type TokenSummary } from "../../server/read";
import { INKPAD } from "../site";

const NOT_KEPT = { "cache-control": "no-store" };

/** The token, or the status to answer with in its place. */
export async function inkPublicToken(req: Request, address: string): Promise<{ token: TokenSummary } | { token: null; status: 404 | 429 | 503; headers: Record<string, string> }> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address) || !CHAINS.some((c) => c.key === INKPAD.chainKey)) return { token: null, status: 404, headers: {} };
  // (a board of 300 pictures seen for the first time is no attack)
  if (!rateLimit(`ink-token:${callerIp(req)}`, 600, 60_000)) return { token: null, status: 429, headers: NOT_KEPT };
  const found = await getTokenLookup(INKPAD.chainKey, address);
  if (found.token) return { token: found.token };
  return found.state === "unread" ? { token: null, status: 503, headers: NOT_KEPT } : { token: null, status: 404, headers: cdnHeaders(2, 5) };
}
