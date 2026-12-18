"use client";
// Starknet referrals in the browser (rules: lib/starknet/referral.ts). A Starknet referral code (?ref=0x…felt) is
// captured first-touch here; an EVM code is UniPad's own (lib/client/referral.ts getRef). A trader is bound once, by
// one SNIP-12 signature on its first referred trade; every later trade is just reported (the server reads the receipt).
import { withBase } from "@/lib/basePath";
import { getRef } from "@/lib/client/referral";
import { signCommunity, type Connected } from "@/lib/client/communityWallets";
import { refKey, snReferralBindTypedData } from "@/lib/starknet/referral";
import { snFelt } from "@/lib/starknet/comments";
import { SN_REF_KEY } from "@/lib/client/starknetRefCapture";
export { captureSnRef } from "@/lib/client/starknetRefCapture";

/** The referral code that brought this browser here: a Starknet one first, else UniPad's EVM one. */
export function currentSnReferrer(): string {
  try { return refKey(localStorage.getItem(SN_REF_KEY) || getRef()); } catch { return refKey(getRef()); }
}

const bound = new Map<string, Promise<boolean>>();
/** Binds `trader` to the current referrer once (one signature, remembered); false when there is none or it's declined. */
export function ensureSnBound(conn: Connected, trader: string): Promise<boolean> {
  const ref = currentSnReferrer(), t = snFelt(trader);
  if (!ref || !t || ref === t) return Promise.resolve(false);
  const mark = `unipad.sn-ref-bound.${t}`;
  try { if (localStorage.getItem(mark)) return Promise.resolve(localStorage.getItem(mark) === "1"); } catch { /* ignore */ }
  let p = bound.get(t);
  if (!p) {
    p = (async () => {
      try {
        const sig = await signCommunity(conn, "", { typed: snReferralBindTypedData(t, ref), nonce: "" });
        const r = await fetch(withBase("/api/starknet/referral"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "bind", trader: t, referrer: ref, sig: Array.isArray(sig) ? sig.map(String) : sig }) }).then((x) => x.json());
        try { localStorage.setItem(mark, r?.referrer ? "1" : "0"); } catch { /* ignore */ }
        return !!r?.referrer;
      } catch {
        try { localStorage.setItem(mark, "0"); } catch { /* ignore */ } // declined: never asked again on this browser
        return false;
      }
    })().finally(() => bound.delete(t));
    bound.set(t, p);
  }
  return p;
}

/** After a trade landed: bind if needed, then report it (the server credits 20% of the fee its receipt shows). */
export function reportSnTrade(conn: Connected | null | undefined, trader: string | null | undefined, txHash: string): void {
  // Trading points (lib/server/starknet/points.ts): only the hash is sent; the server reads the receipt and credits
  // its sender, by the platform fee it paid. Every landed trade, referred or not.
  if (txHash) void fetch(withBase("/api/starknet/points"), { method: "POST", headers: { "content-type": "application/json" }, keepalive: true, body: JSON.stringify({ action: "record", txHash }) }).catch(() => {});
  if (!conn || !trader || !txHash || !currentSnReferrer()) return;
  void ensureSnBound(conn, trader).then((ok) => {
    if (!ok) return;
    return fetch(withBase("/api/starknet/referral"), { method: "POST", headers: { "content-type": "application/json" }, keepalive: true, body: JSON.stringify({ action: "record", trader, txHash }) });
  }).catch(() => {});
}
