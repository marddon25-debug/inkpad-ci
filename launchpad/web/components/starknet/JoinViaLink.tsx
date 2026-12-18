"use client";
// JOIN THROUGH A FRIEND'S LINK WITHOUT TRADING (the weekly referral race, lib/starknet/referralRace.ts). A visitor who
// arrived on a Starknet ?ref= link and whose wallet has not joined yet gets one quiet strip: one signature, no gas, no
// trade. Shown to nobody else, and gone for good once joined or dismissed. The signature is the same SNIP-12 bind the
// first referred trade would ask for (lib/client/starknetReferral.ts), so a wallet that joins here is never asked again.
import { useEffect, useState } from "react";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { currentSnReferrer, ensureSnBound } from "@/lib/client/starknetReferral";
import { snFelt } from "@/lib/starknet/comments";
import { useToast } from "@/components/Toast";

const HIDE_KEY = "unipad.sn-ref-join-hidden";
const boundKey = (t: string) => `unipad.sn-ref-bound.${t}`;

export function JoinViaLink() {
  const toast = useToast();
  const { conn, address } = useStarknetWallet();
  const [ref, setRef] = useState("");
  const [state, setState] = useState<"ask" | "busy" | "gone">("gone");
  const me = address ? snFelt(address) : "";
  useEffect(() => {
    const r = currentSnReferrer();
    setRef(r);
    let hidden = false, joined = false;
    try { hidden = !!localStorage.getItem(HIDE_KEY); joined = !!me && localStorage.getItem(boundKey(me)) === "1"; } catch { /* private mode */ }
    setState(!r || r.length <= 42 || hidden || joined || r === me ? "gone" : "ask");
  }, [me]);
  if (state === "gone" || !ref) return null;

  async function join() {
    if (!conn || !me || state === "busy") return;
    setState("busy");
    try { localStorage.removeItem(boundKey(me)); } catch { /* ignore */ } // an earlier "not now" must not block an explicit tap
    const ok = await ensureSnBound(conn, me);
    if (ok) { toast({ kind: "ok", text: "You joined through your friend's link." }); setState("gone"); }
    else { toast({ kind: "err", text: "Not joined. Sign the message in your wallet to join." }); setState("ask"); }
  }
  function hide() {
    try { localStorage.setItem(HIDE_KEY, "1"); } catch { /* ignore */ }
    setState("gone");
  }

  return (
    <div role="status" className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-acc/30 bg-acc/[0.06] px-3 py-2 text-sm">
      <span className="min-w-0 flex-1">A friend invited you to STARKPad. {conn ? "Join through their link: one signature, no gas, no trade." : "Connect your Starknet wallet to join through their link."}</span>
      {conn && <button type="button" className="btn-primary min-h-11" disabled={state === "busy"} onClick={() => void join()}>{state === "busy" ? "Sign in your wallet…" : "Join"}</button>}
      <button type="button" className="min-h-11 px-2 text-xs text-mut hover:text-fg" onClick={hide}>Not now</button>
    </div>
  );
}
