"use client";
import { useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { useAccount } from "wagmi";
import { Avatar, InfoTip, Skeleton } from "@/components/ui";
import { ShieldCheck, ExternalLink, Info, Users, Check } from "@/components/icons";
import { useChain } from "@/components/ChainProvider";
import { useToast } from "@/components/Toast";
import { usePoll } from "@/lib/client/poll";
import { shortAddr, timeAgo } from "@/lib/format";
import { PostComposer } from "@/components/PostComposer";
import { feedUrl, likeClient, reportClient, type PostView, type PostLink, type Sort } from "@/lib/client/feed";

/**
 * The feed surface. Two rules drive everything here:
 *
 *  1. a post body is TEXT. It is rendered as a text node, never as markup, and no URL in
 *     it is ever an anchor. Links are shown separately as their real host and need a
 *     deliberate confirm before the browser leaves - a launchpad feed is where a drainer
 *     link goes looking for a wallet.
 *  2. the badges are on-chain facts the server re-derived, not claims from the poster.
 */

const SORTS: { key: Sort; label: string }[] = [
  { key: "new", label: "New" },
  { key: "top", label: "Top" },
  { key: "disclosed", label: "Disclosed" },
];

const SORT_NOTE: Record<Sort, string> = {
  new: "Newest first.",
  top: "Distinct wallets, age-decayed. Wallets are free, read as a hint.",
  disclosed: "Author is the token's creator, or attached an on-chain position.",
};

const pct = (bps: number) => (bps >= 100 ? (bps / 100).toFixed(1) : (bps / 100).toFixed(2));

/** A link, shown as its true host and inert until confirmed. */
function LinkOut({ link }: { link: PostLink }) {
  const [open, setOpen] = useState(false);
  const safe = /^https?:\/\//i.test(link.href);
  if (!safe) return null;
  return (
    <span className="inline-flex flex-col gap-1">
      <button
        onClick={() => setOpen((v) => !v)}
        className={clsx("chip transition hover:brightness-125", link.risky ? "border-warn/40 bg-warn/10 text-warn" : "border-white/10 bg-white/[0.04] text-mut")}
        title="Check before you open"
      >
        <ExternalLink size={11} />
        {link.host}
        {link.risky && " (disguised)"}
      </button>
      {open && (
        <span className="tile flex flex-col gap-1.5">
          <span className="break-all font-mono text-[11px] text-fg/90">{link.href}</span>
          <span className="hint text-warn">Never connect a wallet or sign on a post-linked site.</span>
          <span className="flex gap-2">
            <button onClick={() => window.open(link.href, "_blank", "noopener,noreferrer")} className="btn-ghost btn-sm">
              Open anyway
            </button>
            <button onClick={() => setOpen(false)} className="btn-ghost btn-sm">
              Close
            </button>
          </span>
        </span>
      )}
    </span>
  );
}

function Badges({ p }: { p: PostView }) {
  return (
    <>
      {p.token && p.creator && (
        <span className="chip border-acc/40 bg-acc/10 text-acc" title="This wallet deployed this token">
          <Check size={11} /> Created ${p.tokenSymbol}
        </span>
      )}
      {p.token && p.holdsBps !== null && (
        <span className={clsx("chip", p.holdsBps > 0 ? "border-white/10 bg-white/[0.04] text-mut" : "border-warn/30 bg-warn/10 text-warn")} title="Live balance as a share of supply">
          {p.holdsBps > 0 ? `Holds ${pct(p.holdsBps)}%` : "Holds none"}
        </span>
      )}
      {p.kyc && (
        <span className="chip border-up/30 bg-up/10 text-up" title="Identity attested by the platform">
          <ShieldCheck size={11} /> KYC
        </span>
      )}
      {p.position && (
        <span className="chip border-acc2/30 bg-acc2/10 text-acc2" title="Read on-chain when the post was made">
          {p.position.bps > 0 ? `Position ${pct(p.position.bps)}%` : "Position none"}
        </span>
      )}
      {p.flags > 0 && (
        <span className="chip-warn" title="Reported by other wallets. Nobody has reviewed it.">
          Flagged {p.flags}
        </span>
      )}
    </>
  );
}

function PostBody({ p }: { p: PostView }) {
  return (
    <>
      {/* text node, never markup */}
      <p className="mt-1 whitespace-pre-wrap break-words text-sm text-fg/90">{p.body}</p>
      {p.links.length > 0 && <div className="mt-1.5 flex flex-wrap items-start gap-1.5">{p.links.map((l) => <LinkOut key={l.href} link={l} />)}</div>}
    </>
  );
}

function Card({ p, chain, viewer, onChanged, reply }: { p: PostView; chain: string; viewer?: string; onChanged: () => void; reply?: boolean }) {
  const toast = useToast();
  const [showReply, setShowReply] = useState(false);
  const [showReport, setShowReport] = useState(false);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);

  async function like() {
    if (!viewer) return toast({ kind: "info", text: "Connect a wallet to like." });
    setBusy(true);
    try {
      await likeClient(p.id, viewer, !p.liked, chain);
      onChanged();
    } catch (e: any) {
      toast({ kind: "err", text: e?.message ?? "Could not like." });
    } finally {
      setBusy(false);
    }
  }

  async function report() {
    if (!viewer) return toast({ kind: "info", text: "Connect a wallet to report." });
    setBusy(true);
    try {
      await reportClient(p.id, viewer, reason, chain);
      setShowReport(false);
      setReason("");
      toast({ kind: "ok", text: "Recorded. No human reviews these yet." });
      onChanged();
    } catch (e: any) {
      toast({ kind: "err", text: e?.message ?? "Could not report." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className={clsx(reply ? "border-l border-white/[0.07] pl-3" : "glass p-3.5")}>
      <div className="flex gap-2.5">
        <Avatar address={p.author} symbol={p.author.slice(2, 4)} size={reply ? 24 : 30} />
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="num text-xs font-semibold">{shortAddr(p.author)}</span>
            <span className="text-[11px] text-mut">{timeAgo(Math.floor(p.at / 1000))}</span>
            {p.token && !reply && (
              <Link href={`/token/${p.token}?chain=${chain}`} className="chip border-acc2/30 bg-acc2/10 text-acc2 hover:brightness-125">
                ${p.tokenSymbol}
              </Link>
            )}
            <Badges p={p} />
          </div>

          <PostBody p={p} />

          <div className="mt-2 flex flex-wrap items-center gap-3 text-[11px] text-mut">
            <button onClick={like} disabled={busy} className={clsx("transition hover:text-fg", p.liked && "text-acc")}>
              {p.liked ? "Liked" : "Like"} {p.likes > 0 && <b className="num">{p.likes}</b>}
            </button>
            {!reply && (
              <button onClick={() => setShowReply((v) => !v)} className="transition hover:text-fg">
                Reply {p.replies.length > 0 && <b className="num">{p.replies.length}</b>}
              </button>
            )}
            <button onClick={() => setShowReport((v) => !v)} className="transition hover:text-danger">
              Report
            </button>
          </div>

          {showReport && (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <input className="input flex-1 py-1.5 text-xs" placeholder="Why? (optional)" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={140} aria-label="Report reason" />
              <button onClick={report} disabled={busy} className="btn-danger btn-sm">
                Sign report
              </button>
            </div>
          )}

          {showReply && (
            <div className="mt-2">
              <PostComposer
                chain={chain}
                replyTo={p.id}
                onPosted={() => {
                  setShowReply(false);
                  onChanged();
                }}
                onCancel={() => setShowReply(false)}
              />
            </div>
          )}

          {p.replies.length > 0 && (
            <div className="mt-3 flex flex-col gap-3">
              {p.replies.map((r) => (
                <Card key={r.id} p={r} chain={chain} viewer={viewer} onChanged={onChanged} reply />
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export interface FeedProps {
  /** Scope to one token (its page). Omit for the chain-wide feed. */
  token?: string;
  tokenSymbol?: string;
  /** Heading text. Pass "" to render the list with no header. */
  title?: string;
  limit?: number;
}

export function Feed({ token, tokenSymbol, title = "Feed", limit = 30 }: FeedProps) {
  const { chain } = useChain();
  const { address } = useAccount();
  const [sort, setSort] = useState<Sort>("new");

  const q = usePoll<{ posts: PostView[]; pnlOptIn: boolean }>(feedUrl({ chain, token, sort, viewer: address, limit }), { every: 15_000 });
  const posts = q.data?.posts ?? null;
  const pnlOptIn = q.data?.pnlOptIn ?? false;

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {title ? (
          <h2 className="font-display text-lg font-bold">
            {title}
            <span className="ml-2 text-xs font-normal text-mut">{posts?.length ?? 0}</span>
          </h2>
        ) : (
          <span />
        )}
        <div className="flex items-center gap-1.5">
          {SORTS.map((s) => (
            <button key={s.key} onClick={() => setSort(s.key)} className={clsx("chip transition", sort === s.key ? "border-acc/40 bg-acc/10 text-acc" : "border-white/10 bg-white/[0.04] text-mut hover:text-fg")}>
              {s.label}
            </button>
          ))}
          <InfoTip text={SORT_NOTE[sort]} />
        </div>
      </div>

      <PostComposer chain={chain} token={token} tokenSymbol={tokenSymbol} pnlOptIn={pnlOptIn} onPosted={q.refresh} />

      {q.error && (
        <div className="glass p-4 text-sm text-danger" title={String(q.error)}>
          Couldn&apos;t load the feed &mdash; retrying&hellip;
          <div className="mt-1 text-xs text-mut">{String(q.error)}</div>
        </div>
      )}

      {posts === null ? (
        <div className="flex flex-col gap-3">
          <Skeleton className="h-24" />
          <Skeleton className="h-24" />
        </div>
      ) : posts.length === 0 ? (
        <div className="glass p-6 text-center text-sm text-mut">
          <Users size={16} />
          <div className="mt-1">Nothing here yet.</div>
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {posts.map((p) => (
            <Card key={p.id} p={p} chain={chain} viewer={address} onChanged={q.refresh} />
          ))}
        </div>
      )}

      <p className="hint flex items-start gap-1.5">
        <Info size={11} />
        Badges come from chain; posts are opinions.
      </p>
    </div>
  );
}
