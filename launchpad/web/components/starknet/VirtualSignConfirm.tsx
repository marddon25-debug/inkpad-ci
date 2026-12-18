"use client";
// The STARKPad account's confirm sheet (audit 2026-12-07 H1). The account signs in the tab with no wallet popup, so a
// transaction outside the signing guard's known shapes (lib/starknet/signPolicy.ts) is shown here, call by call, and
// is sent only when the user accepts. Mounted on demand by lib/client/virtualStarknet.ts; resolves true / false.
import { useEffect } from "react";
import { createRoot } from "react-dom/client";
import { CORE_TOKENS } from "@/lib/starknet/constants";
import { shortAddr, unitsToInput } from "@/lib/format";
import type { CallReview } from "@/lib/starknet/signPolicy";

const tokenOf = (a?: string) => { try { return a ? CORE_TOKENS.find((t) => BigInt(t.address) === BigInt(a)) : undefined; } catch { return undefined; } };
/** An amount in the token's own units when STARKPad knows the token, else the raw number and the token's address; "-" when unreadable. */
export function amountText(raw: bigint, token?: string): string {
  if (raw < 0n) return "-";
  const t = tokenOf(token);
  return t ? `${unitsToInput(raw, t.decimals)} ${t.symbol}` : `${raw.toString()}${token ? ` (token ${shortAddr(token)})` : ""}`;
}
/** What a step does, in words (the function name stays below it for anyone who wants it). */
const STEP: Record<string, string> = {
  transfer: "Send tokens", approve: "Allow a contract to spend", increase_allowance: "Allow a contract to spend", watch: "Link the deposit to a Layerswap bridge",
  multi_route_swap: "Swap on AVNU", swap: "Swap", clear: "Take back what is left", clear_minimum_to_recipient: "Receive the swap's output",
  buy_exact_in: "Buy", sell: "Sell", buy_exact_in_bundle: "Bundle buy", deposit_for_burn_with_hook: "Bridge with Circle", receive_message: "Receive Circle's transfer",
  deploy_contract: "Create the token", launch: "Open the pool", claim: "Claim", collect: "Collect fees", set_creator: "Set who receives creator fees",
};
/** The plain list of what is unusual (each reason once), for the top of the sheet. */
export function unusualSteps(reviews: readonly CallReview[]): string[] {
  return [...new Set(reviews.filter((r) => !r.ok).map((r) => r.why || "-"))];
}

function Sheet({ reviews, done }: { reviews: CallReview[]; done: (ok: boolean) => void }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === "Escape") done(false); };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [done]);
  const unusual = unusualSteps(reviews);
  return (
    <div className="fixed inset-0 z-[1000] grid place-items-center bg-black/70 p-3" role="dialog" aria-modal="true" aria-labelledby="sn-confirm-title" data-virtual-confirm>
      <div className="max-h-[85vh] w-full max-w-md overflow-y-auto rounded-2xl border border-white/10 bg-[#0d0d48] p-4 text-left text-xs shadow-2xl">
        <p id="sn-confirm-title" className="text-sm font-semibold">One more look before sending</p>
        <p className="mt-1 text-mut">STARKPad signs its own trades, bridges and claims for you. This transaction has {unusual.length === 1 ? "a step" : "steps"} it doesn&apos;t sign on its own, so it waits for your OK.</p>
        <div className="mt-2 rounded-xl border border-white/10 bg-white/5 p-2" data-virtual-confirm-unusual>
          <p className="font-semibold">What&apos;s different</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-4">{unusual.map((w) => <li key={w}>{w}</li>)}</ul>
        </div>
        <ol className="mt-3 space-y-2">
          {reviews.map((r, i) => (
            <li key={i} className={r.ok ? "rounded-xl border border-white/10 p-2" : "rounded-xl border border-danger/50 bg-danger/5 p-2"}>
              <p className="font-semibold">{i + 1}. {STEP[r.entry] ?? r.entry}</p>
              <p className="break-all font-mono text-[10.5px] text-mut">{r.entry} · {r.contract || "-"}</p>
              {r.amounts.map((a, j) => (
                <p key={j} className="break-all"><span className="text-mut">{a.label}:</span> <span className="num">{amountText(a.raw, a.token)}</span></p>
              ))}
              {!r.ok && <p className="mt-1 text-danger">{r.why}</p>}
            </li>
          ))}
        </ol>
        <div className="mt-3 grid grid-cols-2 gap-2">
          <button type="button" autoFocus onClick={() => done(false)} className="rounded-xl border border-white/15 px-2 py-2 font-semibold hover:border-white/30">Cancel</button>
          <button type="button" onClick={() => done(true)} className="rounded-xl border border-[#EC796B]/60 px-2 py-2 font-semibold text-[#EC796B] hover:bg-[#EC796B]/10" data-virtual-confirm-accept>Sign and send</button>
        </div>
      </div>
    </div>
  );
}

/** Shows the sheet; true only when the user presses "Sign and send". */
export function confirmVirtualCalls(reviews: CallReview[]): Promise<boolean> {
  return new Promise((resolve) => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
      setTimeout(() => { root.unmount(); host.remove(); }, 0);
    };
    root.render(<Sheet reviews={reviews} done={done} />);
  });
}

// ── network fee in another token (lib/starknet/paymaster.ts) ──────────────────────────────────
function GasSheet({ symbol, max, done }: { symbol: string; max: string; done: (ok: boolean) => void }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === "Escape") done(false); };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [done]);
  return (
    <div className="fixed inset-0 z-[1000] grid place-items-center bg-black/70 p-3" role="dialog" aria-modal="true" aria-labelledby="sn-gas-title" data-virtual-gas-confirm>
      <div className="w-full max-w-sm rounded-2xl border border-white/10 bg-[#0d0d48] p-4 text-left text-xs shadow-2xl">
        <p id="sn-gas-title" className="text-sm font-semibold">Pay the network fee in {symbol}?</p>
        <p className="mt-1 text-mut">Your Starknet account has no STRK for this transaction&apos;s network fee. It can be paid in {symbol} instead, through AVNU&apos;s fee service.</p>
        <p className="mt-2">At most <span className="num font-semibold">{max}</span>. The real fee is usually about a third of that; the rest comes back to your account in the same transaction.</p>
        <p className="mt-2 text-mut">This is the network&apos;s fee, not a platform fee. You are asked once per token in this tab.</p>
        <div className="mt-3 grid grid-cols-2 gap-2">
          <button type="button" onClick={() => done(false)} className="rounded-xl border border-white/15 px-2 py-2 font-semibold hover:border-white/30">Cancel</button>
          <button type="button" autoFocus onClick={() => done(true)} className="rounded-xl border border-[#EC796B]/60 px-2 py-2 font-semibold text-[#EC796B] hover:bg-[#EC796B]/10" data-virtual-gas-accept>Pay in {symbol}</button>
        </div>
      </div>
    </div>
  );
}

/** Asks before a network fee is paid in a token other than STRK; true only on "Pay in …". */
export function confirmGasPayment(symbol: string, max: string): Promise<boolean> {
  return new Promise((resolve) => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
      setTimeout(() => { root.unmount(); host.remove(); }, 0);
    };
    root.render(<GasSheet symbol={symbol} max={max} done={done} />);
  });
}
