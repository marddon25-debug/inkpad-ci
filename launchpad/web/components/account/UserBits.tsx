"use client";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
/* eslint-disable @next/next/no-img-element -- avatars are tiny same-origin API images with a version in the URL */
import { Avatar } from "@/components/ui";
import { shortAddr } from "@/lib/format";
import { useToast } from "@/components/Toast";
import { avatarDataUrl, follow, saveAvatar, saveUsername, signOutEverywhere, useSession, userHref, type AccountCard } from "@/lib/client/account";
import { USERNAME_MAX } from "@/lib/account/core";

/** A wallet's face: its uploaded avatar, else the generated gradient. */
export function UserAvatar({ address, avatar, size = 28 }: { address: string; avatar?: string; size?: number }) {
  const [broken, setBroken] = useState(false);
  if (avatar && !broken) return <img src={avatar} alt="" width={size} height={size} onError={() => setBroken(true)} className="shrink-0 rounded-full object-cover ring-1 ring-white/10" style={{ width: size, height: size }} />;
  return <Avatar address={address} symbol={address.slice(2, 4)} size={size} />;
}

/** Avatar + @username (or short address), linking to the profile. */
export function UserChip({ address, username, avatar, size = 22 }: { address: string; username?: string; avatar?: string; size?: number }) {
  return (
    <Link href={userHref({ address, username })} className="inline-flex min-w-0 items-center gap-1.5 hover:text-acc">
      <UserAvatar address={address} avatar={avatar} size={size} />
      <span className="truncate font-semibold">{username ? `@${username}` : shortAddr(address)}</span>
    </Link>
  );
}

export function FollowButton({ target, following, onChange }: { target: string; following: boolean; onChange: () => void }) {
  const { address } = useSession();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  if (!address || address === target.toLowerCase()) return null;
  async function flip() {
    setBusy(true);
    try {
      await follow(address!, target, !following);
      onChange();
    } catch (e) {
      toast({ kind: "err", text: String((e as Error).message || e).slice(0, 200) });
    } finally {
      setBusy(false);
    }
  }
  return (
    <button type="button" className={following ? "btn-ghost btn-sm" : "btn-primary btn-sm"} disabled={busy} onClick={() => void flip()}>
      {busy ? "…" : following ? "Following" : "Follow"}
    </button>
  );
}

/** Owner-only: username + avatar, saved through the sign-in session. */
export function AccountEditor({ account, onSaved }: { account: AccountCard; onSaved: () => void }) {
  const { address, signedIn, signIn, busy: signing } = useSession();
  const toast = useToast();
  const [name, setName] = useState(account.username);
  const [busy, setBusy] = useState("");
  const file = useRef<HTMLInputElement>(null);
  useEffect(() => setName(account.username), [account.username]);
  if (!address || address !== account.address.toLowerCase()) return null;
  const run = async (what: string, f: () => Promise<unknown>, ok: string) => {
    setBusy(what);
    try {
      await f();
      onSaved();
      toast({ kind: "ok", text: ok });
    } catch (e) {
      toast({ kind: "err", text: String((e as Error).message || e).slice(0, 200) });
    } finally {
      setBusy("");
    }
  };
  return (
    <div className="mt-4 space-y-3 border-t border-white/[0.06] pt-4">
      {!signedIn && (
        <div className="flex flex-wrap items-center gap-2 text-[12px] text-mut">
          <button type="button" className="btn-primary btn-sm" disabled={signing} onClick={() => void signIn().catch((e) => toast({ kind: "err", text: String(e?.message || e).slice(0, 200) }))}>{signing ? "Check your wallet…" : "Sign in with wallet"}</button>
          One free signature, no password. Lets you set a username and avatar, follow wallets and post callouts.
        </div>
      )}
      <div className="flex flex-wrap items-end gap-2">
        <label className="block min-w-[200px] flex-1">
          <span className="label">Username</span>
          <div className="mt-1 flex items-center gap-1"><span className="text-mut">@</span><input className="input" value={name} maxLength={USERNAME_MAX} placeholder="pick a handle" onChange={(e) => setName(e.target.value.toLowerCase())} /></div>
        </label>
        <button type="button" className="btn-ghost btn-sm" disabled={!!busy || name === account.username} onClick={() => void run("name", () => saveUsername(address, name), name ? `You're @${name}` : "Username cleared")}>{busy === "name" ? "Saving…" : "Save username"}</button>
      </div>
      <p className="hint">3-20 letters, numbers or underscores. Your profile also lives at /u/&lt;username&gt;.</p>
      <div className="flex flex-wrap items-center gap-2">
        <UserAvatar address={account.address} avatar={account.avatar} size={40} />
        <input ref={file} type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="hidden" onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) void run("avatar", async () => saveAvatar(address, await avatarDataUrl(f)), "Avatar updated");
        }} />
        <button type="button" className="btn-ghost btn-sm" disabled={!!busy} onClick={() => file.current?.click()}>{busy === "avatar" ? "Uploading…" : "Upload avatar"}</button>
        {account.avatar && <button type="button" className="btn-ghost btn-sm" disabled={!!busy} onClick={() => void run("avatar", () => saveAvatar(address, null), "Avatar removed")}>Remove</button>}
        {signedIn && <button type="button" className="btn-ghost btn-sm ml-auto text-[11px]" onClick={() => void signOutEverywhere(address).then(() => toast({ kind: "info", text: "Signed out on every browser." }))}>Sign out everywhere</button>}
      </div>
    </div>
  );
}
