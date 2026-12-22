"use client";
// The fee wallet bridges with no UniPad fee to ANY address once it is signed in (lib/bridge/feeWaiver.ts): the sign-in
// session is the wallet's own signature, so the server knows the quote really is the fee wallet's. Shown only to the
// fee wallet, only while its quote still carries the fee (e.g. sending to an address that isn't an owner wallet).
import { useState } from "react";
import { useSession } from "@/lib/client/account";
import { isFeeFree } from "@/lib/bulk/feeFree";
import { useSiteName } from "@/components/starknet/brand";

export function FeeWalletFree({ waived, onSignedIn }: { waived: boolean | undefined; onSignedIn: () => void }) {
  const { address, signedIn, busy, signIn } = useSession();
  const [err, setErr] = useState("");
  const site = useSiteName();
  if (waived || signedIn || site === "INK Launcher" /* no accounts there */ || !isFeeFree(address)) return null;
  return (
    <p className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-acc/30 bg-acc/[0.06] px-2.5 py-2 text-[11px] text-fg">
      <span className="min-w-0 flex-1">Fee wallet: sign in to bridge to any address with no UniPad fee.</span>
      <button type="button" disabled={busy} onClick={() => { setErr(""); signIn().then(onSignedIn, (e: any) => setErr(e?.shortMessage ?? e?.message ?? "Sign-in failed")); }}
        className="tap shrink-0 rounded-md border border-acc/40 px-2 py-0.5 font-semibold text-acc hover:bg-acc/10">{busy ? "Signing…" : "Sign in"}</button>
      {err && <span className="w-full text-danger">{err}</span>}
    </p>
  );
}
