"use client";
// STARKPad staged launch access (lib/starknet/launchStage.ts): while a launch is "Creator only" or "Holders only" this
// card says so to everyone, and gives its creator ONE button to open it one stage on (one SNIP-12 signature, no
// transaction, no fee). Renders nothing for a public launch or with the flag off.
import { useCallback, useEffect, useState } from "react";
import { withBase } from "@/lib/basePath";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { signCommunity } from "@/lib/client/communityWallets";
import { walletError } from "@/lib/client/walletError";
import { V2 } from "@/lib/starknet/v2";
import { STAGE_ACTION, STAGE_LABEL, isStage, nextStage, sameWallet, stagedOn, stageTypedData, type LaunchStage } from "@/lib/starknet/launchStage";

interface View { on: boolean; stage: LaunchStage | null; creator: string | null }

export function LaunchStagePanel({ token, className }: { token: string; className?: string }) {
  const { conn, address } = useStarknetWallet();
  const [v, setV] = useState<View | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const load = useCallback(async () => {
    if (!stagedOn()) return; // flag off: no request at all
    try {
      const r = await fetch(withBase(`/api/starknet/launch-stage?token=${token}`), { cache: "no-store" });
      const j = (await r.json()) as View;
      if (r.ok) setV({ on: !!j.on, stage: isStage(j.stage) ? j.stage : null, creator: j.creator ?? null });
    } catch { /* unknown: the card stays hidden */ }
  }, [token]);
  useEffect(() => { void load(); }, [load]);

  if (!v?.on || !v.stage || v.stage === "public") return null;
  // the creator, or STARKPad's owner (the server accepts V2.platformRecipient's signature for any launch)
  const mine = !!address && (sameWallet(address, v.creator) || sameWallet(address, V2.platformRecipient));
  const next = nextStage(v.stage);

  async function open() {
    if (!conn || !next || !v) return;
    setBusy(true);
    setErr("");
    try {
      const at = Date.now();
      const signature = await signCommunity(conn, "", { typed: stageTypedData(token, next, at), nonce: "" });
      const r = await fetch(withBase("/api/starknet/launch-stage"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token, stage: next, at, signature }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j?.error || "couldn't open this launch - try again");
      await load();
    } catch (e) {
      setErr(walletError(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className={className ?? "glass p-4"} data-launch-stage={v.stage}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm font-semibold text-fg">{STAGE_LABEL[v.stage]}</span>
        <span className="text-[11px] text-mut">Not on the main page yet</span>
      </div>
      <p className="mt-1 text-[12px] text-mut">
        {v.stage === "dev" ? "Only the creator can buy on STARKPad for now." : "Only $STARKPAD holders (5,000,000 or more) can buy on STARKPad for now."}
      </p>
      {mine && next && (
        <>
          <button type="button" onClick={open} disabled={busy || !conn}
            className="tap mt-3 min-h-[44px] w-full rounded-lg bg-acc px-4 text-sm font-semibold text-bg disabled:opacity-60">
            {busy ? "Waiting for your signature" : STAGE_ACTION[next]}
          </button>
          <p className="mt-2 text-[11px] text-mut">
            One signature, no fee. It can't be undone.{next === "public" ? " The launch then shows on the main page." : ""} The pool itself is public on chain: this limits STARKPad's pages and routes only.
          </p>
        </>
      )}
      {err && <p className="mt-2 text-[12px] text-red-400" role="alert">{err}</p>}
    </section>
  );
}
