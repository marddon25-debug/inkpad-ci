import { NextResponse } from "next/server";
import { getAddress, isAddress } from "viem";
import { listComments, addComment, rateLimit } from "@/lib/server/comments";
import { apiFail, readJsonCapped, callerIp } from "@/lib/server/apiError";
import { COMMENT_CLOCK_SKEW, MAX_COMMENT, verifyCommentSignature } from "@/lib/comments";
import { snCommentTypedData, snFelt, SN_COMMENTS_DOMAIN_LEGACY } from "@/lib/starknet/comments";
import { verifyStarknetTyped } from "@/lib/server/communityVerify";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

export async function GET(req: Request) {
  const token = new URL(req.url).searchParams.get("token") ?? "";
  try {
    return NextResponse.json({ comments: await listComments(token) });
  } catch (e: any) {
    return apiFail("read", e, { comments: [] });
  }
}

export async function POST(req: Request) {
  try {
    if (!rateLimit(`comments:${callerIp(req)}`)) {
      return NextResponse.json({ error: "Too many comments - slow down." }, { status: 429 });
    }
    const { token, author, text, sig, at, chain } = await readJsonCapped(req, 4096);
    const body = String(text ?? "").trim();
    if (!token || !body) {
      return NextResponse.json({ error: "token and text required" }, { status: 400 });
    }
    // A Starknet wallet: SNIP-12 typed data over this exact comment, checked by the author's own account
    // (is_valid_signature) - the same proof as its order capability and token profile.
    const snAuthor = !isAddress(String(author ?? "")) ? snFelt(author) : "";
    if (snAuthor) {
      if (!snFelt(token) || Array.isArray(sig) === false || !Number.isFinite(Number(at)) || Math.abs(Date.now() - Number(at)) > COMMENT_CLOCK_SKEW || body.length > MAX_COMMENT) {
        return NextResponse.json({ error: "signature did not verify" }, { status: 401 });
      }
      const fields = { token: String(token), text: body, at: Number(at), wallet: snAuthor };
      let v = await verifyStarknetTyped(snAuthor, snCommentTypedData(fields), sig);
      if (v === false) v = await verifyStarknetTyped(snAuthor, snCommentTypedData(fields, SN_COMMENTS_DOMAIN_LEGACY), sig); // a tab opened before the prompt was renamed
      if (v === "unreachable") return NextResponse.json({ error: "Starknet didn't answer - try again" }, { status: 503 });
      if (!v) return NextResponse.json({ error: "signature did not verify" }, { status: 401 });
      const res = await addComment(String(token), snAuthor, body, Date.now());
      if ("error" in res) return NextResponse.json({ error: res.error }, { status: 400 });
      return NextResponse.json({ comment: res });
    }
    // Posting is wallet-signed (SIWE-style): the author must have signed this exact comment with
    // their EVM wallet. No valid signature, no post - so nobody can speak as another address.
    if (!isAddress(String(author ?? ""))) {
      return NextResponse.json({ error: "connect an EVM wallet to post" }, { status: 400 });
    }
    const signer = getAddress(String(author));
    const ok = await verifyCommentSignature(sig, { token: String(token), chain: String(chain ?? ""), text: body, at: Number(at), wallet: signer });
    if (!ok) {
      return NextResponse.json({ error: "signature did not verify" }, { status: 401 });
    }
    const res = await addComment(String(token), signer, body, Date.now());
    if ("error" in res) return NextResponse.json({ error: res.error }, { status: 400 });
    return NextResponse.json({ comment: res });
  } catch (e: any) {
    return apiFail("comment", e);
  }
}
