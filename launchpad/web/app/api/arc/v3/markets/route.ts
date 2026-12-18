import { loadArcV3Markets } from "@/lib/server/arcV3Markets";

/** Own deployment is deliberately absent. Requests cannot supply a manifest, RPC or fixture. */
export async function GET(request: Request) {
  const params = new URL(request.url).searchParams;
  const start = params.get("start") ?? "0";
  if ([...params.keys()].some(key => key !== "start") || params.getAll("start").length > 1 || !/^(?:0|[1-9]\d{0,77})$/.test(start) || BigInt(start) >= 1n << 256n) {
    return Response.json({ error: "Use one canonical nonnegative start index only." }, { status: 400, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
  }
  const result = await loadArcV3Markets({ source: { kind: "not-deployed", deployment: null }, startIndex: BigInt(start) });
  return Response.json(result, { headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}
