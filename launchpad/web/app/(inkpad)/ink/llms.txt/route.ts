import { inkLlmsText } from "@/lib/inkpad/llms";

export const dynamic = "force-static";

/** /llms.txt (llmstxt.org): what INK Launcher is, for AI answer engines (next.config.js serves it at the site's root). */
export function GET() {
  return new Response(inkLlmsText(), { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=0, s-maxage=3600, stale-while-revalidate=86400" } });
}
