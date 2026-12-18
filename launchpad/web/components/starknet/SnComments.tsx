"use client";
// Token comments on STARKPad pages: the same thread as UniPad's (/api/comments), posted with a Starknet wallet's
// SNIP-12 signature (lib/starknet/comments.ts) instead of an EVM personal_sign. No gas, no transaction.
import { useCallback, useEffect, useState } from "react";
import { Avatar } from "@/components/ui";
import { useToast } from "@/components/Toast";
import { timeAgo, shortAddr } from "@/lib/format";
import { withBase } from "@/lib/basePath";
import { MAX_COMMENT } from "@/lib/comments";
import { snCommentTypedData } from "@/lib/starknet/comments";
import { signCommunity } from "@/lib/client/communityWallets";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { walletError } from "@/lib/client/walletError";
import { StarknetConnect } from "./StarknetConnect";

interface Comment { id: string; author: string; text: string; at: number }
const isAddr = (a: string) => /^0x[0-9a-fA-F]{40,64}$/.test(a);

export function SnComments({ token }: { token: string }) {
  const toast = useToast();
  const { conn, address } = useStarknetWallet();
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
    const t = setInterval(() => { if (!document.hidden) load(); }, 12_000);
    return () => clearInterval(t);
  }, [load]);

  async function post() {
    const body = text.trim();
    if (!body || !conn || !address || busy) return;
    setBusy(true);
    try {
      const at = Date.now();
      const sig = await signCommunity(conn, "", { typed: snCommentTypedData({ token, text: body, at, wallet: address }), nonce: "" });
      const res = await fetch(withBase("/api/comments"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token, author: address, text: body, sig: Array.isArray(sig) ? sig.map(String) : sig, at, chain: "starknet" }),
      }).then((r) => r.json());
      if (res.error) throw new Error(res.error);
      setText("");
      load();
    } catch (e) {
      const m = walletError(e);
      toast({ kind: "err", text: /reject|denied|cancel|abort/i.test(m) ? "Signature cancelled." : m === "duplicate" ? "You just said that." : m });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="rounded-2xl border border-white/[0.07] bg-white/[0.015] p-4" data-testid="sn-comments">
      <div className="mb-3 flex items-center justify-between">
        <h3 className="font-display text-base font-semibold">Community</h3>
        <span className="text-xs text-mut">{items === null ? "…" : `${items.length} comment${items.length === 1 ? "" : "s"}`}</span>
      </div>
      {conn && address ? (
        <div className="mb-3 flex items-center gap-2">
          <Avatar address={address} symbol={address.slice(-4, -2)} size={28} />
          <input className="input flex-1" placeholder="Say something…" value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void post()} maxLength={MAX_COMMENT} aria-label="Comment text" />
          <button type="button" onClick={() => void post()} disabled={busy || !text.trim()} className="btn-primary px-4">{busy ? "…" : "Post"}</button>
        </div>
      ) : (
        <div className="mb-3 flex flex-col items-center gap-2 rounded-xl border border-white/[0.06] bg-white/[0.02] py-4 text-center">
          <p className="text-sm text-mut">Connect a Starknet wallet to join the discussion.</p>
          <StarknetConnect />
        </div>
      )}
      {items === null ? (
        <p className="py-5 text-center text-sm text-mut">{loadErr ? "Couldn't load comments, retrying…" : "Loading…"}</p>
      ) : items.length === 0 ? (
        <p className="py-5 text-center text-sm text-mut">{loadErr ? "Couldn't load comments, retrying…" : "No comments yet."}</p>
      ) : (
        <div className="flex max-h-[420px] flex-col gap-3 overflow-y-auto">
          {items.map((c) => (
            <div key={c.id} className="flex gap-2.5">
              <Avatar address={isAddr(c.author) ? c.author : c.author + c.id} symbol={(isAddr(c.author) ? c.author.slice(-4, -2) : c.author.slice(0, 2)) || "?"} size={28} />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate font-mono text-xs font-semibold">{isAddr(c.author) ? shortAddr(c.author) : c.author || "anon"}</span>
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
