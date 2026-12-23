import { callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { inkHideSecrets } from "@/lib/inkpad/secrets";

// Failures users see in the app (every error toast), written to the server log as `[client-error]` so
// intermittent bridge / swap / bundle problems can be traced. Page path + message only; addresses in the
// message are shortened, and long codes (a key somebody typed into the wrong field) are left out. Rate-limited per caller;
// never stored.
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  if (!rateLimit(`client-error:${callerIp(req)}`, 30, 60_000)) return new Response(null, { status: 204 });
  try {
    const b = (await readJsonCapped(req, 4096)) as { path?: unknown; text?: unknown };
    const path = String(b.path ?? "").slice(0, 120).replace(/[^\w/.\-?=&:]/g, "");
    const text = inkHideSecrets(String(b.text ?? "")).slice(0, 600).replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").replace(/0x[0-9a-fA-F]{40}/g, (a) => `${a.slice(0, 6)}…${a.slice(-4)}`);
    if (text) console.error(`[client-error] ${path} :: ${text}`);
  } catch { /* malformed: ignore */ }
  return new Response(null, { status: 204 });
}
