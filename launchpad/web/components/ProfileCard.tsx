"use client";
import { useEffect, useState } from "react";
import clsx from "clsx";
import { Avatar } from "./ui";
import { BadgeChips, BadgeNote } from "./BadgeChip";
import { Check, Copy, ExternalLink } from "./icons";
import { shortAddr, timeAgo } from "@/lib/format";
import { useChain } from "./ChainProvider";
import { BIO_MAX, NAME_MAX, cleanBio, cleanName, saveProfile, type ProfileIdentity } from "@/lib/client/profile";
import { ChainLogo } from "./ChainLogo";
import { UserAvatar } from "./account/UserBits";
import type { AccountCard } from "@/lib/client/account";

/**
 * Identity header for a wallet profile: avatar, name / ENS / address, badges, bio, and the
 * chains it has launched on. The owner (and only the owner) gets an inline editor - the
 * name and bio are wallet-signed, so nobody can put words in someone else's profile.
 */
export function ProfileCard({ id, isOwner, onSaved, account, actions, children }: { id: ProfileIdentity; isOwner: boolean; onSaved: () => void; account?: AccountCard | null; actions?: React.ReactNode; children?: React.ReactNode }) {
  const { chain, cfg } = useChain();
  const [copied, setCopied] = useState(false);
  const [edit, setEdit] = useState(false);

  const explorer = cfg.explorer ? `${cfg.explorer}/address/${id.address}` : "";
  const title = id.name || (account?.username ? `@${account.username}` : "") || id.ens || shortAddr(id.address);

  const copy = () => {
    navigator.clipboard?.writeText(id.address).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1200);
      },
      () => {},
    );
  };

  return (
    <div className="glass p-5">
      <div className="flex flex-wrap items-start gap-4">
        {account?.avatar ? <UserAvatar address={id.address} avatar={account.avatar} size={56} /> : <Avatar address={id.address} symbol={id.address.slice(2, 4)} size={56} />}

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="truncate font-display text-xl font-extrabold">{title}</h1>
            {/* Drawn by the shared badge component, so the wording and the qualifier match
                every other surface. A badge must not read stronger here than on a card. */}
            <BadgeChips state={id.badges} />
            {id.ens && id.name && <span className="chip-mut">{id.ens}</span>}
            {account?.username && id.name && <span className="chip-mut">@{account.username}</span>}
          </div>
          {account && (
            <div className="num mt-1 flex flex-wrap items-center gap-3 text-xs text-mut">
              <span><b className="text-fg">{account.followers}</b> followers</span>
              <span><b className="text-fg">{account.following}</b> following</span>
            </div>
          )}

          <div className="mt-1 flex flex-wrap items-center gap-2">
            {/* The full address, not a second copy of the heading: when there is no display
                name the heading is already the short form. */}
            <button type="button" onClick={copy} className="tap num inline-flex max-w-full items-center gap-1.5 text-xs text-mut transition hover:text-fg" title="Copy address">
              <span className="truncate">{id.address}</span>
              {copied ? <Check size={11} className="shrink-0" /> : <Copy size={11} className="shrink-0" />}
            </button>
            {explorer && (
              <a href={explorer} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-xs text-mut transition hover:text-fg">
                Explorer <ExternalLink size={11} />
              </a>
            )}
          </div>

          {id.bio && <p className="mt-2 max-w-2xl text-sm leading-snug text-fg/90">{id.bio}</p>}

          <BadgeNote state={id.badges} className="mt-2" />

          {id.chains.length > 0 && (
            <div className="mt-3 flex flex-wrap items-center gap-1.5">
              <span className="label mr-1">Launched on</span>
              {id.chains.map((c) => (
                <span key={c.chain} className="chip border-white/10 bg-white/[0.04]" style={{ color: c.color }}>
                  <ChainLogo bare chainKey={c.chain} color={c.color} label={c.label} size={13} />
                  {c.label} <b className="num text-fg">{c.count}</b>
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="flex items-center gap-2">
          {actions}
          {isOwner && (
            <button type="button" className="btn-ghost btn-sm" onClick={() => setEdit((v) => !v)}>
              {edit ? "Close" : "Edit profile"}
            </button>
          )}
        </div>
      </div>

      {isOwner && edit && <Editor id={id} chain={chain} onSaved={onSaved} onClose={() => setEdit(false)} />}
      {isOwner && edit && children}
    </div>
  );
}

function Editor({ id, chain, onSaved, onClose }: { id: ProfileIdentity; chain: string; onSaved: () => void; onClose: () => void }) {
  const [name, setName] = useState(id.name);
  const [bio, setBio] = useState(id.bio);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  // Adopt server state when it changes underneath (e.g. the PnL toggle saved a round trip
  // ago and the poll brought back the canonical values).
  useEffect(() => {
    setName(id.name);
    setBio(id.bio);
  }, [id.name, id.bio]);

  const save = async () => {
    setBusy(true);
    setErr("");
    try {
      // sharePnl rides along unchanged - one signature always writes the whole record, so
      // saving a name can never silently republish (or unpublish) the PnL.
      await saveProfile({ address: id.address, chain, name: cleanName(name), bio: cleanBio(bio), sharePnl: id.sharePnl });
      onSaved();
      onClose();
    } catch (e: any) {
      setErr(String(e?.message ?? "save failed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-4 border-t border-white/[0.06] pt-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="label">Display name</span>
          <input className="input mt-1" value={name} maxLength={NAME_MAX} placeholder={shortAddr(id.address)} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="block">
          <span className="label">
            Bio <span className="num text-mut">{cleanBio(bio).length}/{BIO_MAX}</span>
          </span>
          <input className="input mt-1" value={bio} maxLength={BIO_MAX} placeholder="One line about you" onChange={(e) => setBio(e.target.value)} />
        </label>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <button type="button" className="btn-primary btn-sm" disabled={busy} onClick={save}>
          {busy ? "Sign in wallet…" : "Sign and save"}
        </button>
        <span className="hint">Signed by your wallet. Free, no gas.</span>
      </div>
      {err && <p className={clsx("mt-2 text-xs", "text-danger")}>{err}</p>}
    </div>
  );
}

/** Compact activity summary strip. Kept next to the identity because it is the same fact
 *  set: when the wallet first showed up, and how much it has done. */
export function ProfileStats({ items }: { items: { label: string; value: React.ReactNode; sub?: string }[] }) {
  return (
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
      {items.map((s) => (
        <div key={s.label} className="tile">
          <div className="label">{s.label}</div>
          <div className="num mt-0.5 text-sm font-semibold">{s.value}</div>
          {s.sub && <div className="hint">{s.sub}</div>}
        </div>
      ))}
    </div>
  );
}

/** "first seen" reads better as a date plus a relative age. */
export function firstSeenLabel(unixSec: number): { value: string; sub: string } {
  if (!unixSec) return { value: "-", sub: "" };
  const d = new Date(unixSec * 1000);
  return { value: d.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }), sub: timeAgo(unixSec) };
}
