// DEV ONLY: a JSON-RPC pass-through for the copytrade simulator in `next dev` (mainnet-beta 403s
// browser origins), falling back to publicnode on a rate limit. 404 in any other build.
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  if (process.env.NODE_ENV !== "development") return new Response("not found", { status: 404 });
  const body = await req.text();
  let last = "";
  for (const url of ["https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com"]) {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body });
    last = await r.text();
    if (r.status !== 429 && !/"code":\s*(429|-32005)/.test(last)) return new Response(last, { status: r.status, headers: { "content-type": "application/json" } });
  }
  return new Response(last, { status: 429, headers: { "content-type": "application/json" } });
}
