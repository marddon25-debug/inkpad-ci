import { NextResponse } from "next/server";
import { apiFail, callerIp, readJsonCapped } from "@/lib/server/apiError";
import { rateLimit } from "@/lib/server/comments";
import { ACCOUNTS_ENABLED } from "@/lib/account/flag";
import { requireSession } from "@/lib/server/account/session";
import { addressForUsername, followLists, getAccount, setAvatar, setUsername, usernamesFor } from "@/lib/server/account/store";

// UniPad accounts. Public reads; every write needs a sign-in session (lib/server/account/session.ts)
// and only ever changes the session's OWN wallet.
//
// GET  ?address=0x… | ?name=alice [&viewer=0x…]   -> account card (username, avatar, follow counts)
// GET  ?address=0x…&list=followers|following       -> up to 200 wallets with their usernames
// POST {action:"username", username}                -> claim / change / clear ("" ) a username
// POST {action:"avatar", dataUrl|null}              -> set / clear the avatar (PNG/JPEG/WebP ≤ 48 KB)
export const dynamic = "force-dynamic";
export const fetchCache = "force-no-store";

const off = () => NextResponse.json({ error: "not found" }, { status: 404 });
const isAddr = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);
const BASE = process.env.NEXT_PUBLIC_BASE_PATH || "";
const avatarUrl = (address: string, v: number) => (v ? `${BASE}/api/account/avatar/${address.toLowerCase()}?v=${v}` : "");

export async function GET(req: Request) {
  if (!ACCOUNTS_ENABLED) return off();
  try {
    if (!rateLimit(`account:${callerIp(req)}`, 120)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
    const q = new URL(req.url).searchParams;
    let address = (q.get("address") ?? "").trim().toLowerCase();
    const name = (q.get("name") ?? "").trim();
    if (!address && name) address = (await addressForUsername(name)) ?? "";
    if (!isAddr(address)) return NextResponse.json({ error: name ? "No account with that username." : "bad address" }, { status: name ? 404 : 400 });

    const list = q.get("list");
    if (list === "followers" || list === "following") {
      const l = await followLists(address);
      const wallets = (list === "followers" ? l.followers : l.following).slice(-200).reverse();
      const names = await usernamesFor(wallets);
      return NextResponse.json({ list: wallets.map((a) => ({ address: a, username: names[a]?.username ?? "", avatar: avatarUrl(a, names[a]?.avatarV ?? 0) })) });
    }

    const [rec, l] = await Promise.all([getAccount(address), followLists(address)]);
    const viewer = (q.get("viewer") ?? "").toLowerCase();
    return NextResponse.json({
      account: {
        address,
        username: rec?.username ?? "",
        avatar: avatarUrl(address, rec?.avatarV ?? 0),
        followers: l.followers.length,
        following: l.following.length,
        createdAt: rec?.createdAt ?? 0,
        ...(isAddr(viewer) ? { viewerFollows: l.followers.includes(viewer) } : {}),
      },
    });
  } catch (e) {
    return apiFail("account", e);
  }
}

export async function POST(req: Request) {
  if (!ACCOUNTS_ENABLED) return off();
  try {
    if (!rateLimit(`account-set:${callerIp(req)}`, 20)) return NextResponse.json({ error: "Too many requests." }, { status: 429 });
    const who = await requireSession(req);
    const b = await readJsonCapped(req, 80_000);
    if (b.action === "username") {
      if (typeof b.username !== "string") return NextResponse.json({ error: "Send a username." }, { status: 400 });
      const rec = await setUsername(who, b.username);
      return NextResponse.json({ ok: true, username: rec.username });
    }
    if (b.action === "avatar") {
      if (b.dataUrl !== null && typeof b.dataUrl !== "string") return NextResponse.json({ error: "Send an image." }, { status: 400 });
      const rec = await setAvatar(who, b.dataUrl);
      return NextResponse.json({ ok: true, avatar: avatarUrl(who, rec.avatarV) });
    }
    return NextResponse.json({ error: "action: 'username' or 'avatar'." }, { status: 400 });
  } catch (e) {
    return apiFail("account save", e);
  }
}
