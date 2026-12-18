import { NextResponse } from "next/server";
import { listFeed, createPost, setLike, reportPost, reviewQueue, resolveReport, pnlSharingOn, type Sort, type ModerationAction } from "@/lib/server/feed";
import { PLATFORM_OWNER, verifiedCreators } from "@/lib/server/verify";
import { readJsonCapped, callerIp, apiFail } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";

export const dynamic = "force-dynamic";
// CACHE DIRECTIVE, NOT A PREFERENCE. `dynamic = "force-dynamic"` sets `forceDynamic` and
// nothing else, leaving `store.revalidate = false`, under which Next FILES EVERY fetch this
// route makes - JSON-RPC POSTs included - in the on-disk Data Cache at `revalidate: 31536000`.
// This is the one directive that turns that off for the whole request. See lib/server/client.ts.
export const fetchCache = "force-no-store";

// Every write below is signature-gated inside lib/server/feed.ts. This layer only rate
// limits, caps the body, and shapes errors - it must never be the thing that decides who
// may write, because it cannot see a signature.

// GET ?chain=…[&token=0x…][&sort=new|top|disclosed][&viewer=0x…][&limit=30]
export async function GET(req: Request) {
  const url = new URL(req.url);
  if (!rateLimit(`feed:read:${callerIp(req)}`, 120)) {
    return NextResponse.json({ error: "Too many requests." }, { status: 429 });
  }
  try {
    // The review queue. Not owner-GATED on purpose: it carries no reporter identities and
    // only content that is already public, so hiding it would be theatre rather than a
    // control, and a visible queue lets anyone check we are actually working it. ACTING on
    // a report is owner-signed, which is where the real gate belongs.
    if (url.searchParams.get("action") === "reports") {
      const open = url.searchParams.get("state") !== "resolved";
      const rows = await reviewQueue(open);
      const kyc = new Set((await verifiedCreators().catch(() => [] as string[])).map((a) => a.toLowerCase()));
      for (const r of rows) r.authorKyc = kyc.has(r.author.toLowerCase());
      return NextResponse.json({ reports: rows, owner: PLATFORM_OWNER });
    }

    const viewer = url.searchParams.get("viewer") ?? undefined;
    const posts = await listFeed({
      chain: url.searchParams.get("chain") ?? "",
      token: url.searchParams.get("token") ?? undefined,
      sort: (url.searchParams.get("sort") ?? "new") as Sort,
      viewer,
      limit: Number(url.searchParams.get("limit") ?? 30),
    });
    // So the composer can disable the position toggle instead of failing the post later.
    return NextResponse.json({ posts, pnlOptIn: viewer ? await pnlSharingOn(viewer) : false });
  } catch (e: any) {
    return apiFail("feed", e, { posts: [] });
  }
}

// POST { action: "post" | "like" | "report", … }
export async function POST(req: Request) {
  try {
    const ip = callerIp(req);
    // Sized for a 500-char post PLUS a full-size ERC-1271 / ERC-6492 signature blob (up to
    // 8KB of bytes, so 16KB of hex). Capping at 8KB here would 413 every smart account.
    const b = await readJsonCapped(req, 20_480);
    const action = String(b?.action ?? "");
    const who = String(b?.author ?? b?.liker ?? b?.by ?? "").toLowerCase().slice(0, 42);
    const chain = String(b?.chain ?? "");

    if (action === "moderate") {
      if (!rateLimit(`feed:mod:${ip}`, 30)) return NextResponse.json({ error: "slow down" }, { status: 429 });
      const out = await resolveReport(
        String(b?.report ?? ""),
        String(b?.decision ?? "") as ModerationAction,
        String(b?.note ?? ""),
        b?.owner,
        b?.signature,
        chain,
      );
      return NextResponse.json(out);
    }

    if (action === "post") {
      // Two buckets on purpose: the IP bucket stops one host flooding, the wallet bucket
      // stops a botnet posting from one wallet. Either one alone is trivially routed around.
      if (!rateLimit(`feed:post:${ip}`, 6, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
      if (who && !rateLimit(`feed:post:w:${who}`, 10, 600_000)) return NextResponse.json({ error: "you are posting too often" }, { status: 429 });
      return NextResponse.json({
        post: await createPost(
          { author: b.author, chain, token: b.token, replyTo: b.replyTo, body: b.body, at: Number(b.at), position: b.position === true },
          b.signature,
        ),
      });
    }
    if (action === "like") {
      if (!rateLimit(`feed:like:${ip}`, 40, 60_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
      return NextResponse.json(await setLike(String(b.id ?? ""), String(b.liker ?? ""), b.on === true, b.signature, chain));
    }
    if (action === "report") {
      if (!rateLimit(`feed:report:${ip}`, 10, 3_600_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
      if (who && !rateLimit(`feed:report:w:${who}`, 20, 3_600_000)) return NextResponse.json({ error: "slow down" }, { status: 429 });
      return NextResponse.json(await reportPost(String(b.id ?? ""), String(b.by ?? ""), String(b.reason ?? ""), b.signature, chain));
    }
    return NextResponse.json({ error: "unknown action" }, { status: 400 });
  } catch (e: any) {
    return apiFail("feed", e);
  }
}
