import "server-only";
// Server-only re-export of the conditional-order wallet-ownership verifier. The logic lives in the
// framework-free lib/live/conditionAuthCore.ts so it can be unit-tested; this guard keeps the route
// path from being bundled into a client.
import { verifyConditionAuth } from "@/lib/live/conditionAuthCore";
import { sessionFrom } from "@/lib/server/account/session";
export { verifyConditionAuth };

/** The request may act on `maker`'s conditional orders: either the short-lived order capability
 *  (x-cond-auth) or a UniPad sign-in session (x-account-session) for that same wallet. */
export async function conditionAuthorized(req: Request, maker: string): Promise<boolean> {
  if (await verifyConditionAuth(req.headers.get("x-cond-auth"), maker)) return true;
  const who = await sessionFrom(req);
  return !!who && who === maker.toLowerCase();
}
