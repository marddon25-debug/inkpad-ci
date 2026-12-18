import { NextResponse } from "next/server";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { createdTokens } from "@/lib/server/viewerRole";
import { budgetView, dealAct, offer, openBudgets, operatorQueue, ownerAddress, recordDeposit, recordRefund, requestRefund, setBudget } from "@/lib/server/kolSupply";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE: see app/api/kol/route.ts. Every receipt read here must be fresh.
export const fetchCache = "force-no-store";

/**
 * KOL supply deals (lib/server/kolSupply.ts). Dark unless NEXT_PUBLIC_KOL_SUPPLY=1 (writes refuse).
 *
 * GET  ?action=budget&chain=&token=       public: budget, deals, ledger
 * GET  ?action=open                       public: budgets taking offers
 * GET  ?action=mine&evm=&starknet=&solana= public: tokens those wallets launched
 * GET  ?action=queue                      public: budgets with operator work pending
 * POST {action:"budget", chain, token, perDealBps, capBps, vesting, open, issuedAt, signature}   deployer
 * POST {action:"deposit", chain, token, txHash}                                                  anyone; chain-checked
 * POST {action:"offer", budgetId, kol, handle, bps, terms, issuedAt, signature}                  approved KOL
 * POST {action:"deal", id, act, signer, signature, detail?}                                      deployer / KOL / owner
 * POST {action:"refund.request", budgetId, amount, issuedAt, signature}                          deployer
 * POST {action:"refund.record", budgetId, refundId, txHash, owner, signature}                     owner; chain-checked
 */
const sigPresent = (v: unknown) =>
  (typeof v === "string" && v.length > 0 && v.length <= 4096) || (Array.isArray(v) && v.length > 0 && v.length <= 64);

export async function GET(req: Request) {
  if (!rateLimit(`kolsupply:get:${callerIp(req)}`, 90)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  const u = new URL(req.url);
  try {
    const action = u.searchParams.get("action") ?? "budget";
    if (action === "budget") {
      const v = await budgetView(u.searchParams.get("chain") ?? "", u.searchParams.get("token") ?? "");
      return NextResponse.json({ owner: ownerAddress(), ...v }, { headers: { "cache-control": "no-store" } });
    }
    if (action === "open") return NextResponse.json({ owner: ownerAddress(), budgets: await openBudgets() }, { headers: { "cache-control": "no-store" } });
    if (action === "mine") {
      // Tokens these wallets launched (EVM chains, STARKPad, UniPad Solana), so a deployer can open a budget.
      const tokens = await createdTokens((u.searchParams.get("evm") ?? "").trim(), (u.searchParams.get("starknet") ?? "").trim(), (u.searchParams.get("solana") ?? "").trim());
      return NextResponse.json({ tokens }, { headers: { "cache-control": "no-store" } });
    }
    if (action === "queue") return NextResponse.json({ owner: ownerAddress(), budgets: await operatorQueue() }, { headers: { "cache-control": "no-store" } });
    return NextResponse.json({ error: "unknown action" }, { status: 400 });
  } catch (e) {
    return apiFail("kol-supply", e);
  }
}

export async function POST(req: Request) {
  try {
    if (!rateLimit(`kolsupply:write:${callerIp(req)}`, 30)) return NextResponse.json({ error: "Slow down." }, { status: 429 });
    const b = await readJsonCapped(req, 8192);
    const action = String(b?.action ?? "");
    // Deposits are the one unsigned write: the receipt is the proof.
    // Shapes differ per wallet family (0x hex, Solana base64, Starknet felt[]): each verifier checks its own.
    if (action !== "deposit" && !sigPresent(b?.signature)) return NextResponse.json({ error: "signature required" }, { status: 403 });
    if (action === "budget") return NextResponse.json(await setBudget(b));
    if (action === "deposit") return NextResponse.json(await recordDeposit(b));
    if (action === "offer") return NextResponse.json(await offer(b));
    if (action === "deal") return NextResponse.json(await dealAct({ id: b?.id, action: b?.act, signer: b?.signer, signature: b?.signature, detail: b?.detail }));
    if (action === "refund.request") return NextResponse.json(await requestRefund(b));
    if (action === "refund.record") return NextResponse.json(await recordRefund(b));
    return NextResponse.json({ error: "unknown action" }, { status: 400 });
  } catch (e) {
    return apiFail("kol-supply", e);
  }
}
