"use client";
import { useMemo, useState } from "react";
import { useAccount } from "wagmi";
import clsx from "clsx";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { useToast } from "@/components/Toast";
import { ConnectWallet } from "@/components/ConnectWallet";
import { postClient, sanitizeBody, MAX_BODY, MAX_REPLY_BODY } from "@/lib/client/feed";
import { InfoTip } from "@/components/ui";

interface TokenLite {
  address: string;
  symbol: string;
}

export interface PostComposerProps {
  chain: string;
  /** Locks the attachment to one token (the per-token feed). */
  token?: string;
  tokenSymbol?: string;
  /** Reply mode: compact, no token picker. */
  replyTo?: string;
  /** Whether this wallet has PnL sharing on. Server decides again on submit. */
  pnlOptIn?: boolean;
  onPosted: () => void;
  onCancel?: () => void;
}

export function PostComposer({ chain, token, tokenSymbol, replyTo, pnlOptIn, onPosted, onCancel }: PostComposerProps) {
  const toast = useToast();
  const { address, isConnected } = useAccount();
  const [body, setBody] = useState("");
  const [pick, setPick] = useState(token ?? "");
  const [position, setPosition] = useState(false);
  const [busy, setBusy] = useState(false);

  const max = replyTo ? MAX_REPLY_BODY : MAX_BODY;
  const attached = token ?? pick;

  // Only the free-standing composer needs the picker; a reply inherits its parent's token,
  // and a disconnected viewer never gets as far as the picker - so neither one pays for the
  // token scan behind /api/tokens.
  const tq = usePoll<{ tokens: TokenLite[] }>(withBase(`/api/tokens?chain=${chain}`), {
    every: 120_000,
    persist: true,
    enabled: isConnected && !replyTo && !token,
  });
  const tokens = useMemo(() => (tq.data?.tokens ?? []).slice(0, 200), [tq.data]);

  const clean = sanitizeBody(body, max);
  const left = max - clean.length;

  async function submit() {
    if (!address || !clean || busy) return;
    setBusy(true);
    try {
      await postClient({ author: address, chain, body: clean, token: attached || undefined, replyTo, position: position && !!attached });
      setBody("");
      setPosition(false);
      onPosted();
    } catch (e: any) {
      toast({ kind: "err", text: e?.message ?? "Could not post." });
    } finally {
      setBusy(false);
    }
  }

  if (!isConnected || !address) {
    return (
      <div className={clsx("flex flex-wrap items-center justify-between gap-3", replyTo ? "" : "glass p-4")}>
        <div>
          <div className="text-sm font-semibold">Connect to post</div>
          
        </div>
        <ConnectWallet />
      </div>
    );
  }

  return (
    <div className={clsx(replyTo ? "" : "glass p-4")}>
      <textarea
        className="input min-h-[76px] resize-y"
        placeholder={replyTo ? "Reply" : "Share something"}
        value={body}
        onChange={(e) => setBody(e.target.value.slice(0, max * 2))}
        maxLength={max * 2}
        aria-label={replyTo ? "Reply text" : "Post text"}
      />

      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        {!replyTo &&
          (token ? (
            <span className="chip border-acc/30 bg-acc/10 text-acc">${tokenSymbol || "token"}</span>
          ) : (
            <select
              className="input w-auto py-1.5 text-xs"
              value={pick}
              onChange={(e) => {
                setPick(e.target.value);
                if (!e.target.value) setPosition(false);
              }}
              aria-label="Attach a token"
            >
              <option value="">No token</option>
              {tokens.map((t) => (
                <option key={t.address} value={t.address}>
                  ${t.symbol}
                </option>
              ))}
            </select>
          ))}

        {!replyTo && (
          <label
            className={clsx("chip cursor-pointer select-none", position ? "border-acc/40 bg-acc/10 text-acc" : "border-white/10 bg-white/[0.04] text-mut", (!pnlOptIn || !attached) && "cursor-not-allowed opacity-45")}
            title={!pnlOptIn ? "Turn on PnL sharing in your profile first" : !attached ? "Attach a token first" : "Read on-chain and stamped on the post"}
          >
            <input
              type="checkbox"
              className="sr-only"
              checked={position}
              disabled={!pnlOptIn || !attached}
              onChange={(e) => setPosition(e.target.checked)}
            />
            Attach position
          </label>
        )}
        {!replyTo && <InfoTip text="Read from chain at post time, so it can't be inflated. Attached only if you opted into PnL sharing." />}

        <span className="ml-auto flex items-center gap-2">
          <span className={clsx("num text-[11px]", left < 0 ? "text-danger" : "text-mut")}>{left}</span>
          {onCancel && (
            <button onClick={onCancel} className="btn-ghost btn-sm">
              Cancel
            </button>
          )}
          <button onClick={submit} disabled={busy || !clean || left < 0} className="btn-primary btn-sm">
            {busy ? "Signing" : replyTo ? "Reply" : "Post"}
          </button>
        </span>
      </div>
      {!replyTo && <p className="hint mt-2">Plain text only. Links aren’t clickable until you confirm the destination.</p>}
    </div>
  );
}
