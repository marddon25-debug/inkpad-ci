"use client";
import { useState } from "react";
import { buildCommand, parseBuy, xComposeUrl, xShareLink, X_HANDLE, type XCurve, type XMode } from "@/lib/starknet/xLaunch";

/**
 * "Launch from X" (docs/STARKPAD_LAUNCH_FROM_X_PLAN.md 4A-0), rendered only with NEXT_PUBLIC_STARKPAD_X_LAUNCH=1: the X
 * compose box with the /launch command pre-written, and a link that opens this form prefilled. No X API, no server
 * call, no key: both are plain links built here. Nothing launches from either; the form's Review step still decides.
 */
export function XLaunchHelper({ name, symbol, curve, mode = "curve" }: { name: string; symbol: string; curve?: XCurve; mode?: XMode }) {
  const [buyText, setBuyText] = useState("");
  const [copied, setCopied] = useState("");
  const b = buyText.trim() ? parseBuy(buyText.trim()) : null;
  const buy = b?.ok ? b.value : null;
  const buyErr = b && !b.ok ? b.error : "";
  const cmd = symbol && !buyErr ? buildCommand({ name, ticker: symbol, buy }, curve, mode) : null;
  const why = !symbol ? "Add a name and ticker above first." : buyErr || (!cmd ? "This name, ticker or first buy can't be posted as a command." : "");

  async function copy() {
    // built at click time from this page's own address (never during render: same markup on server and client)
    const link = cmd ? xShareLink(window.location.origin + window.location.pathname, { name, ticker: symbol, buy }, curve, mode) : null;
    if (!link) return;
    try {
      await navigator.clipboard.writeText(link);
      setCopied("Link copied");
    } catch {
      setCopied("Copy failed. Select the link and copy it.");
    }
  }

  return (
    <section aria-label="Launch from X" data-x-launch className="rounded-xl border border-white/[0.08] px-3 py-3">
      <h3 className="mb-1 text-[13.5px] font-semibold text-fg">Launch from X <span className="font-normal text-mut">(optional)</span></h3>
      <p className="mb-2 text-[11.5px] text-mut">Post the command to @{X_HANDLE}, or share a link that opens this form filled in. Nothing launches until the form is reviewed and confirmed in a wallet.</p>
      <label className="mb-2 block text-[11.5px] text-mut">
        First buy in the post (optional, for example 5% or 10 STRK)
        <input className="mt-1 w-full rounded-lg border border-white/[0.09] bg-transparent px-2.5 py-1.5 text-[13px] text-fg" maxLength={24} autoComplete="off" value={buyText} onChange={(e) => { setBuyText(e.target.value); setCopied(""); }} aria-invalid={!!buyErr} />
      </label>
      {cmd ? <p className="mb-2 break-words rounded-lg bg-white/[0.04] px-2.5 py-1.5 font-mono text-[12px] text-fg">{cmd}</p> : <p className="mb-2 text-[11.5px] text-warn">{why}</p>}
      <div className="flex flex-wrap gap-2">
        {cmd ? (
          <a className="rounded-lg border border-[#EC796B]/60 px-3 py-1.5 text-[12.5px] font-semibold text-[#EC796B] hover:bg-[#EC796B]/10" href={xComposeUrl(cmd)} target="_blank" rel="noopener noreferrer">Post on X</a>
        ) : (
          <span className="rounded-lg border border-white/[0.08] px-3 py-1.5 text-[12.5px] text-mut opacity-50">Post on X</span>
        )}
        <button type="button" className="rounded-lg border border-white/[0.08] px-3 py-1.5 text-[12.5px] text-fg hover:border-white/20 disabled:opacity-50" disabled={!cmd} onClick={copy}>Copy prefilled link</button>
      </div>
      {copied && <p className="mt-1.5 text-[11px] text-mut" aria-live="polite">{copied}</p>}
    </section>
  );
}
