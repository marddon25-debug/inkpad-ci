import { ACCOUNTS_ENABLED } from "@/lib/account/flag";
import { getAvatar } from "@/lib/server/account/store";
import { callerIp } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

// A wallet's avatar image. Raster only (validated magic bytes at upload), served with nosniff and a
// locked-down CSP so the bytes can only ever render as an image. The URL carries ?v=<version>, so a
// long cache is safe: a new upload is a new URL.
export const dynamic = "force-dynamic";

export async function GET(req: Request, { params }: { params: Promise<{ address: string }> }) {
  if (!ACCOUNTS_ENABLED) return new Response("not found", { status: 404 });
  if (!rateLimit(`avatar:${callerIp(req)}`, 300)) return new Response("slow down", { status: 429 });
  const { address } = await params;
  const a = await getAvatar(address).catch(() => null);
  if (!a) return new Response("not found", { status: 404, headers: { "cache-control": "public, max-age=60" } });
  return new Response(new Uint8Array(a.bytes), {
    headers: {
      "content-type": a.mime,
      "cache-control": "public, max-age=86400, immutable",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
    },
  });
}
