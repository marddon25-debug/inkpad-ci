import { loadArcCandidateMarkets } from "@/lib/server/arcCandidateMarkets";

/** No deployment, request-supplied factory, environment switch, fixture or RPC path.
 * Wire a reviewed own manifest and a bounded read adapter only after separate review.
 */
export async function GET() {
  const result = await loadArcCandidateMarkets({ source: { kind: "not-deployed", deployment: null } });
  return Response.json(result, { headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}
