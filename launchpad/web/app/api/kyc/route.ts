import { NextResponse } from "next/server";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { apply, familyOf, feeUsd, listForOwner, quote, recipientFor, review, statusOf } from "@/lib/server/kycApplications";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE: see app/api/kyc-fee/route.ts. Every receipt read this route
// makes must be a fresh read.
export const fetchCache = "force-no-store";

/**
 * KYC applications for a token (lib/server/kycApplications.ts).
 *
 * GET  ?action=status&chain=&token=            public: decision + (rejected) reason, never the application
 * GET  ?action=quote&chain=&token=&asset=native|usdc   what to pay, where, and who may pay it (the creator)
 * POST {action:"apply", chain, token, asset, txHash, fields}   verify the payment on-chain, store
 * POST {action:"list", owner, issuedAt, signature}              owner only: every application
 * POST {action:"review", id, decision, reason, owner, signature} owner only: approve / reject
 */
export async function GET(req: Request) {
  if (!rateLimit(`kyc:get:${callerIp(req)}`, 90)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  const u = new URL(req.url);
  const chain = u.searchParams.get("chain") ?? "";
  const token = u.searchParams.get("token") ?? "";
  try {
    const action = u.searchParams.get("action") ?? "status";
    if (action === "status") {
      const family = familyOf(chain);
      const s = family ? await statusOf(chain, token) : { status: "none" as const };
      return NextResponse.json(
        { ...s, feeUsd: feeUsd(), payable: !!family && !!recipientFor(family) },
        { headers: { "cache-control": "no-store" } },
      );
    }
    if (action === "quote") {
      const asset = u.searchParams.get("asset") === "usdc" ? "usdc" : "native";
      return NextResponse.json(await quote(chain, token, asset), { headers: { "cache-control": "no-store" } });
    }
    return NextResponse.json({ error: "unknown action" }, { status: 400 });
  } catch (e) {
    return apiFail("kyc", e);
  }
}

export async function POST(req: Request) {
  const ip = callerIp(req);
  try {
    const b = await readJsonCapped(req, 8192);
    const action = String(b?.action ?? "");
    if (action === "apply") {
      // Each apply reads a receipt and a price: real work.
      if (!rateLimit(`kyc:apply:${ip}`, 10)) return NextResponse.json({ error: "Slow down." }, { status: 429 });
      return NextResponse.json(await apply(b));
    }
    if (action === "list") {
      if (!rateLimit(`kyc:list:${ip}`, 30)) return NextResponse.json({ error: "Slow down." }, { status: 429 });
      return NextResponse.json({ applications: await listForOwner(b) }, { headers: { "cache-control": "no-store" } });
    }
    if (action === "review") {
      if (!rateLimit(`kyc:review:${ip}`, 30)) return NextResponse.json({ error: "Slow down." }, { status: 429 });
      return NextResponse.json(await review(b));
    }
    return NextResponse.json({ error: "unknown action" }, { status: 400 });
  } catch (e) {
    return apiFail("kyc", e);
  }
}
