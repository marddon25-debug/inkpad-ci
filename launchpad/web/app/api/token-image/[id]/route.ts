import { loadTokenImage } from "@/lib/server/tokenImage";

export const dynamic = "force-dynamic";

/** GET an uploaded token image by its content hash. Immutable: the id IS the bytes' SHA-256. */
export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const image = await loadTokenImage(String(id ?? "").toLowerCase());
  if (!image) return new Response("Not found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
  return new Response(Buffer.from(image.bytes), {
    status: 200,
    headers: {
      "content-type": image.type,
      "cache-control": "public, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
      "access-control-allow-origin": "*",
      "cross-origin-resource-policy": "cross-origin",
    },
  });
}
