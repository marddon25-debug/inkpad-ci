"use client";
// The bundle desk's "where is my arrangement kept" line, beside Reset layout (lib/client/deskPrefs.ts): on the signed-in
// wallet, or this browser only (with the existing sign-in offered when a wallet is connected).
import { useEffect, useState } from "react";
import { useDeskPrefsStatus } from "@/lib/client/deskPrefs";
import { DESK_PREFS_TEXT_BROWSER, DESK_PREFS_TEXT_WALLET } from "@/lib/starknet/deskPrefs";
import { walletError } from "@/lib/client/walletError";

export function DeskPrefsStatus() {
  const { state, signIn, clearNote } = useDeskPrefsStatus();
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  useEffect(() => {
    if (!state.note) return;
    const t = setTimeout(clearNote, 8_000);
    return () => clearTimeout(t);
  }, [state.note]); // eslint-disable-line react-hooks/exhaustive-deps
  const onWallet = state.mode === "wallet" && !state.offline && !state.tooBig;
  const text = state.loading ? "Reading your wallet's saved desk…"
    : onWallet ? DESK_PREFS_TEXT_WALLET
    : state.tooBig ? "Saved in this browser (too large to keep on your wallet)"
    : state.offline ? "Saved in this browser (couldn't reach the server; saved to your wallet on the next change)"
    : DESK_PREFS_TEXT_BROWSER;
  const canSign = !onWallet && !state.loading && !state.offline && !state.tooBig && !!signIn;
  return (
    <span className="inline-flex flex-wrap items-center gap-2" data-desk-prefs-status={onWallet ? "wallet" : "browser"} aria-live="polite">
      <span className={onWallet ? "text-up" : undefined}>{text}</span>
      {state.note && <span className="font-semibold text-fg" data-desk-prefs-note>{state.note}</span>}
      {canSign && (
        <button type="button" disabled={busy} className="underline decoration-dotted hover:text-fg disabled:opacity-50" data-desk-prefs-signin
          onClick={async () => { setBusy(true); setErr(""); try { await signIn!(); } catch (e) { setErr(walletError(e)); } finally { setBusy(false); } }}>
          {busy ? "Sign in your wallet…" : "Sign in"}
        </button>
      )}
      {err && <span className="text-down">{err}</span>}
    </span>
  );
}
