import "server-only";
import { sameAddress, snAddress } from "../../starknet/encode";
import { externalTokens } from "./external";
import { launchyTokensOf } from "./launchyCreators";
import { listLaunches } from "./launches";
import { curveIndex } from "./curve";

/** How long the creator page's read waits for the other pads' token list. */
export const EXT_WAIT_MS = 3_000;

/** One token on the creator page: what to show; the claim itself is read per token (creatorFees). */
export interface CreatorToken { token: string; symbol: string; name: string; logo: string; /** launch time, ms (STARKPad and curve launches) */ at?: number; source: "starkpad" | "factory" | "qubyt" | "curve" }

/**
 * The tokens a wallet created, for /starknet/creator: its STARKPad launches (the launch records, which the chain sync
 * keeps complete: lib/server/starknet/launches.ts) and its Launchy-factory tokens (the factory's MemecoinCreated
 * events: launchyCreators.ts), and its Qubyt tokens (Qubyt's markets list, via externalTokens). `complete` false = the Launchy list is still being read for the first time (the page
 * says so and asks again); a store or chain read that failed is never answered as "no tokens".
 */
export async function creatorTokens(accountIn: string): Promise<{ tokens: CreatorToken[]; complete: boolean }> {
  const account = snAddress(accountIn);
  if (!account) return { tokens: [], complete: true };
  // the board's other-pad list is time-boxed (a cold instance with an empty store read it for up to ~30 pages x 10 s):
  // past the box this answer goes without Qubyt tokens / Launchy logos and says `complete: false` (the page asks again)
  let extLate = false;
  const extP = externalTokens().catch(() => []);
  // the bonding-curve launches (the pads' Created events, kept 15 s): same time box; a failed read is "not complete"
  let curveLate = false;
  const curveP = curveIndex().catch(() => null);
  const [launches, ext, curves] = await Promise.all([
    listLaunches(500),
    Promise.race([extP, new Promise<null>((r) => setTimeout(() => r(null), EXT_WAIT_MS))]).then((v) => v ?? ((extLate = true), [] as Awaited<typeof extP>)),
    Promise.race([curveP, new Promise<null>((r) => setTimeout(() => r(null), EXT_WAIT_MS))]).then((v) => v ?? ((curveLate = true), [])),
  ]);
  const out: CreatorToken[] = launches
    .filter((l) => sameAddress(l.creator, account))
    .map((l) => ({ token: snAddress(l.token), symbol: l.symbol, name: l.name, logo: l.profile?.image ?? "", ...(l.createdAt ? { at: l.createdAt } : {}), source: "starkpad" as const }));
  const ly = launchyTokensOf(account);
  const logo = new Map(ext.map((t) => [BigInt(t.token).toString(16), t]));
  for (const t of ly.tokens) {
    if (out.some((x) => sameAddress(x.token, t.token))) continue;
    const e = logo.get(BigInt(t.token).toString(16));
    out.push({ token: t.token, symbol: e?.symbol || t.symbol || "TOKEN", name: e?.name || t.name, logo: e?.logo ?? "", source: "factory" });
  }
  // Qubyt tokens: the creator its markets list reports (the claim card re-checks it on the launcher)
  for (const t of ext) {
    if (t.pad !== "qubyt" || !t.creator || !sameAddress(t.creator, account) || out.some((x) => sameAddress(x.token, t.token))) continue;
    out.push({ token: snAddress(t.token), symbol: t.symbol || "TOKEN", name: t.name, logo: t.logo, source: "qubyt" });
  }
  // STARKPad curve launches this wallet created (the launch-time creator: the claim card re-checks who is paid now)
  for (const c of curves) {
    if (!sameAddress(c.creator, account) || out.some((x) => sameAddress(x.token, c.token))) continue;
    out.push({ token: snAddress(c.token), symbol: c.symbol || "TOKEN", name: c.name, logo: "", ...(c.createdAt ? { at: c.createdAt < 1e12 ? c.createdAt * 1000 : c.createdAt } : {}), source: "curve" });
  }
  return { tokens: out, complete: ly.complete && !extLate && !curveLate };
}
