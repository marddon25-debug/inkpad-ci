// Liveness for the platform's health checks (Fly): answers as long as this server process serves
// requests. Deliberately touches nothing external, so a slow RPC never marks a healthy server dead.
export const dynamic = "force-dynamic";
export function GET() {
  return Response.json({ ok: true, at: Date.now(), build: process.env.NEXT_PUBLIC_BUILD_STAMP ?? "" }, { headers: { "Cache-Control": "public, max-age=0, s-maxage=30, stale-while-revalidate=30" } });
}
