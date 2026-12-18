"use client";
import { useCallback, useEffect, useState } from "react";
import { useAccount, useSignMessage } from "wagmi";
import { Avatar } from "./ui";
import { ConnectWallet } from "./ConnectWallet";
import { useChain } from "./ChainProvider";
import { useToast } from "./Toast";
import { timeAgo, shortAddr } from "@/lib/format";
import { withBase } from "@/lib/basePath";
import { commentMessage, MAX_COMMENT } from "@/lib/comments";

interface Comment {
  id: string;
  author: string;
  text: string;
  at: number;
}

// An author string is a wallet address for anything posted since discussions went wallet-gated;
// older rows may hold a free-typed handle. Show an address in its short form, a handle as-is.
const isAddr = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);
const nameOf = (a: string) => (isAddr(a) ? shortAddr(a) : a || "anon");

export function Comments({ token, chain }: { token: string; chain?: string }) {
  const toast = useToast();
  const { address, isConnected } = useAccount();
  const { cfg } = useChain();
  const { signMessageAsync } = useSignMessage();
  const chainKey = chain ?? cfg.key;
  const isMove = cfg.kind === "move"; // Sui/Aptos: the EVM wallet isn't the trading wallet here.
  const [items, setItems] = useState<Comment[] | null>(null);
  const [loadErr, setLoadErr] = useState(false);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(() =>
    fetch(withBase(`/api/comments?token=${encodeURIComponent(token)}`), { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => { setItems(d.comments ?? []); setLoadErr(false); })
      .catch(() => setLoadErr(true)), [token]);

  useEffect(() => {
    load();
    const t = setInterval(() => { if (!document.hidden) load(); }, 12000);
    return () => clearInterval(t);
  }, [load]);

  async function post() {
    const body = text.trim();
    if (!body) return;
    if (!isConnected || !address) {
      toast({ kind: "err", text: "Connect your wallet to post." });
      return;
    }
    setBusy(true);
    try {
      // Sign the comment with the wallet (SIWE-style, no gas) so the server can prove this
      // address said it. The server rebuilds and verifies this exact message.
      const at = Date.now();
      const message = commentMessage({ token, chain: chainKey, text: body, at, wallet: address });
      let sig: string;
      try {
        sig = await signMessageAsync({ message });
      } catch {
        toast({ kind: "err", text: "Signature cancelled." });
        return;
      }
      const res = await fetch(withBase("/api/comments"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token, author: address, text: body, sig, at, chain: chainKey }),
      }).then((r) => r.json());
      if (res.error) throw new Error(res.error);
      setText("");
      load();
    } catch (e: any) {
      toast({ kind: "err", text: e?.message === "duplicate" ? "You just said that." : "Couldn't post comment." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="glass mt-4 p-4">
      <div className="mb-3 flex items-center justify-between">
        <h2 className="font-display font-bold">Community</h2>
        <span className="text-xs text-mut">{items?.length ?? 0} comments</span>
      </div>

      {isMove ? (
        <div className="mb-3 rounded-xl border border-white/[0.06] bg-white/[0.02] px-4 py-3 text-center text-sm text-mut">
          Commenting uses an EVM wallet and isn’t available for Sui/Aptos tokens yet.
        </div>
      ) : isConnected && address ? (
        <div className="mb-3 flex items-center gap-2">
          <Avatar address={address} symbol={address.slice(2, 4)} size={28} />
          <input
            className="input flex-1"
            placeholder="Say something…"
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && post()}
            maxLength={MAX_COMMENT}
            aria-label="Comment text"
          />
          <button onClick={post} disabled={busy || !text.trim()} className="btn-primary px-4">
            {busy ? "…" : "Post"}
          </button>
        </div>
      ) : (
        <div className="mb-3 flex flex-col items-center gap-2 rounded-xl border border-white/[0.06] bg-white/[0.02] py-5 text-center">
          <p className="text-sm text-mut">Connect your wallet to join the discussion.</p>
          <ConnectWallet />
        </div>
      )}

      {items === null ? (
        <div className="py-6 text-center text-sm text-mut">{loadErr ? "Couldn't load comments, retrying…" : "loading…"}</div>
      ) : items.length === 0 ? (
        <div className="py-6 text-center text-sm text-mut">{loadErr ? "Couldn't load comments, retrying…" : "No comments yet."}</div>
      ) : (
        <div className="flex flex-col gap-3">
          {items.map((c) => (
            <div key={c.id} className="flex gap-2.5">
              <Avatar address={isAddr(c.author) ? c.author : c.author + c.id} symbol={(isAddr(c.author) ? c.author.slice(2, 4) : c.author.slice(0, 2)) || "?"} size={28} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate font-mono text-xs font-semibold">{nameOf(c.author)}</span>
                  <span className="text-[10px] text-mut">{timeAgo(Math.floor(c.at / 1000))}</span>
                </div>
                <p className="whitespace-pre-wrap break-words text-sm text-fg/90">{c.text}</p>
              </div>
            </div>
          ))}
        </div>
      )}
      <p className="mt-3 text-[10px] text-mut">Each post is signed by your wallet. No gas, no transaction.</p>
    </div>
  );
}
