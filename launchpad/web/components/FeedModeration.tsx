"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { useAccount, useSignMessage } from "wagmi";
import { Avatar, Skeleton } from "./ui";
import { Check, Close, Info, ExternalLink } from "./icons";
import { useChain } from "./ChainProvider";
import { timeAgo, shortAddr } from "@/lib/format";
import { loadReviewQueue, moderationMessage, submitModeration, type ModerationAction, type ReviewRow } from "@/lib/client/moderation";

/**
 * The feed review queue. Until this existed a report was recorded and then read by nobody,
 * which on a launchpad feed means a drainer link stays up for as long as it likes.
 *
 * Reporter addresses are never fetched or shown. The COUNT is the signal, and naming the
 * people who flagged a token's shill post invites exactly the retaliation that stops anyone
 * reporting a second time.
 */
export function FeedModeration() {
  const { chain } = useChain();
  const { address, isConnected } = useAccount();
  const { signMessageAsync } = useSignMessage();
  const [state, setState] = useState<"open" | "resolved">("open");
  const [rows, setRows] = useState<ReviewRow[] | null>(null);
  const [owner, setOwner] = useState("");
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [note, setNote] = useState<Record<string, string>>({});

  const load = useCallback(() => {
    let on = true;
    setRows(null);
    loadReviewQueue(state)
      .then((d) => { if (on) { setRows(d.reports); setOwner(d.owner); } })
      .catch((e) => on && setErr(String(e?.message ?? e)));
    return () => { on = false; };
  }, [state]);

  useEffect(load, [load]);

  const isOwner = useMemo(
    () => !!address && !!owner && address.toLowerCase() === owner.toLowerCase(),
    [address, owner],
  );

  const decide = async (r: ReviewRow, decision: ModerationAction) => {
    if (!address) return;
    setBusy(r.id);
    setErr("");
    try {
      const why = (note[r.id] ?? "").slice(0, 140);
      const signature = await signMessageAsync({ message: moderationMessage(r.id, decision, why) });
      await submitModeration({ report: r.id, decision, note: why, owner: address, signature, chain });
      load();
    } catch (e: any) {
      setErr(String(e?.shortMessage ?? e?.message ?? e));
    } finally {
      setBusy("");
    }
  };

  return (
    <div className="glass p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="font-display text-lg font-extrabold">Reported posts</h2>
          <p className="hint mt-0.5">
            {isOwner
              ? "Removing hides the post and its replies everywhere. The row stays for the audit trail."
              : "Anyone can read this queue. Only the platform owner can act on it."}
          </p>
        </div>
        <div className="flex rounded-xl border border-white/[0.06] bg-white/[0.02] p-1">
          {(["open", "resolved"] as const).map((s) => (
            <button
              key={s}
              onClick={() => setState(s)}
              aria-pressed={state === s}
              className={clsx(
                "rounded-lg px-3 py-1.5 text-xs font-semibold capitalize transition",
                state === s ? "bg-white/[0.07] text-acc" : "text-mut hover:text-fg",
              )}
            >
              {s}
            </button>
          ))}
        </div>
      </div>

      {err && <p className="mt-3 text-sm text-danger">{err}</p>}

      {!rows && (
        <div className="mt-4 space-y-2">
          {[0, 1].map((i) => <Skeleton key={i} className="h-24 w-full" />)}
        </div>
      )}

      {rows && rows.length === 0 && (
        <p className="mt-6 text-center text-sm text-mut">
          {state === "open" ? "Nothing reported. The queue is clear." : "Nothing has been decided yet."}
        </p>
      )}

      <div className="mt-4 space-y-2">
        {rows?.map((r) => (
          <article key={r.id} className="rounded-xl border border-white/[0.06] bg-white/[0.02] p-3.5">
            <div className="flex flex-wrap items-center gap-2">
              <Avatar address={r.author} symbol={r.tokenSymbol || "?"} size={24} />
              <Link href={`/u/${r.author}`} className="font-mono text-xs text-mut hover:text-acc">
                {shortAddr(r.author)}
              </Link>
              {r.authorKyc && <span className="chip-ok text-[10px]"><Check size={9} /> KYC</span>}
              {r.token && (
                <Link href={`/token/${r.token}?chain=${chain}`} className="chip text-[10px] hover:text-acc">
                  ${r.tokenSymbol}
                </Link>
              )}
              <span className="chip border-warn/30 bg-warn/10 text-[10px] text-warn">
                {r.reports} report{r.reports > 1 ? "s" : ""}
              </span>
              {r.removed && <span className="chip border-danger/30 bg-danger/10 text-[10px] text-danger">removed</span>}
              <span className="ml-auto text-[11px] text-mut">{timeAgo(r.at)}</span>
            </div>

            <p className="mt-2 text-[11px] text-mut">
              Reported as: <span className="text-fg">{r.reason || "no reason given"}</span>
            </p>

            {/* The post body is rendered as TEXT, never markup, exactly as the feed does. A
                reviewer is reading hostile content by definition. */}
            <p className="mt-2 whitespace-pre-wrap break-words rounded-lg bg-black/20 p-2.5 text-sm">
              {r.removed ? <span className="text-mut">Body withheld - this post was removed.</span> : r.body}
            </p>

            {r.links.length > 0 && (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {r.links.map((l) => (
                  <span
                    key={l.href}
                    className={clsx("chip text-[10px]", l.risky ? "border-danger/40 bg-danger/10 text-danger" : "")}
                    title={l.href}
                  >
                    <ExternalLink size={9} /> {l.host}{l.risky ? " (disguised)" : ""}
                  </span>
                ))}
              </div>
            )}

            {r.resolved ? (
              <p className="hint mt-2.5 flex items-start gap-1.5">
                <Info size={11} className="mt-px shrink-0" />
                {r.resolved.action === "remove" ? "Removed" : "Dismissed"} {timeAgo(r.resolved.at)}
                {r.resolved.note ? ` - ${r.resolved.note}` : ""}
              </p>
            ) : isOwner ? (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                <input
                  className="input flex-1 text-xs"
                  placeholder="Note (optional, kept on the record)"
                  maxLength={140}
                  value={note[r.id] ?? ""}
                  onChange={(e) => setNote((n) => ({ ...n, [r.id]: e.target.value }))}
                />
                <button
                  disabled={busy === r.id}
                  onClick={() => decide(r, "dismiss")}
                  className="btn-ghost text-xs"
                >
                  <Check size={12} /> Keep
                </button>
                <button
                  disabled={busy === r.id}
                  onClick={() => decide(r, "remove")}
                  className="btn-ghost text-xs text-danger"
                >
                  <Close size={12} /> Remove
                </button>
              </div>
            ) : (
              <p className="hint mt-2.5">
                {isConnected ? "Connect the platform owner wallet to act on this." : "Connect a wallet to act on this."}
              </p>
            )}
          </article>
        ))}
      </div>
    </div>
  );
}
