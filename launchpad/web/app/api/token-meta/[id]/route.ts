import { loadTokenMeta } from "@/lib/server/tokenMeta";

export const dynamic = "force-dynamic";

/** GET a token's metadata JSON by its content hash. Immutable: the id IS the document's SHA-256. */
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const json = await loadTokenMeta(String(id ?? "").toLowerCase());
  if (!json) return new Response("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
  return new Response(json, {
    status: 200,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "public, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "access-control-allow-origin": "*",
      "cross-origin-resource-policy": "cross-origin",
    },
  });
}
