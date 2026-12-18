"use client";
// Owner: Starknet's side of "Tax & fees waiting". Every STARKPad v2 launch whose locked position has fees
// waiting (platform fee, creator tax, holders' rewards: one `collect` pays every share), with a Distribute per
// launch and one that collects every launch with $100+ waiting in ONE transaction (a Starknet multicall).
// Signed by the platform's Starknet account (v2.json platformRecipient), the only wallet offered the buttons.
import { useState } from "react";
import Link from "next/link";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { executeStarknet } from "@/lib/client/communityWallets";
import { fmtUnits, waitStarknetTx } from "@/lib/client/starknetTx";
import { walletError } from "@/lib/client/walletError";
import { useToast } from "@/components/Toast";
import { StarknetConnect } from "@/components/starknet/StarknetConnect";
import { ClaimCreatorFees } from "@/components/starknet/ClaimCreatorFees";
import { OwnerStarknetVetting } from "@/components/owner/OwnerStarknetVetting";
import { OwnerStarknetSoon } from "@/components/owner/OwnerStarknetSoon";
import { OwnerStarknetPoints } from "@/components/owner/OwnerStarknetPoints";
import { STARKPAD_TOKEN } from "@/lib/starknet/featuredScrub";
import { V2 } from "@/lib/starknet/v2";
import { sameAddress } from "@/lib/starknet/encode";
import { fmtUsd, shortAddr } from "@/lib/format";

type Call = { contract_address: string; entry_point: string; calldata: string[] };
type Row = { token: string; symbol: string; creator: string; quote: { symbol: string; decimals: number }; pending: { quote: string; token: string }; pendingUsd: number; taxBps: number; holdersBps: number; collect: Call[] };
const POOL_MIN_USD = 100;

export function OwnerStarknetPanel() {
  const { conn, address } = useStarknetWallet();
  const toast = useToast();
  const [bump, setBump] = useState(0);
  const [busy, setBusy] = useState("");
  const q = usePoll<{ rows: Row[] }>(withBase(`/api/starknet/rewards?waiting=1&r=${bump}`), { every: 60_000 });
  const rows = q.data?.rows ?? null;
  const total = (rows ?? []).reduce((a, r) => a + r.pendingUsd, 0);
  const isOwner = !!address && sameAddress(address, V2.platformRecipient);
  const big = (rows ?? []).filter((r) => r.pendingUsd >= POOL_MIN_USD);

  async function run(id: string, calls: Call[], label: string) {
    if (!conn || !calls.length) return;
    setBusy(id);
    try {
      const tx = await executeStarknet(conn, calls);
      const r = await waitStarknetTx(tx);
      if (r.state !== "succeeded") throw new Error(r.state === "reverted" ? `Reverted${r.reason ? `: ${r.reason}` : ""}` : "Still pending");
      toast({ kind: "ok", text: label });
      setBump((b) => b + 1);
    } catch (e) {
      const m = walletError(e);
      toast({ kind: "err", text: /reject|denied|cancel|abort/i.test(m) ? "Cancelled - nothing was sent." : m });
    } finally {
      setBusy("");
    }
  }

  return (
    <div className="glass mb-4 space-y-3 p-4">
      <div className="flex items-center justify-between">
        <h3 className="font-display font-bold">Starknet fees waiting</h3>
        <span className="font-mono text-sm text-fg">{rows === null ? "…" : `$${total.toLocaleString("en-US", { maximumFractionDigits: 2 })}`}</span>
      </div>
      {/* $STARKPAD's own LP fees (a Launchy-factory launch): shown when its creator wallet is connected */}
      <ClaimCreatorFees token={STARKPAD_TOKEN} />
      <p className="text-[12px] text-mut">Fees each STARKPad launch&apos;s locked liquidity has earned. One collect pays the platform fee, the creator&apos;s tax and the holders&apos; rewards. Token-side fees are shown in tokens (not priced).</p>
      <div className="flex flex-wrap items-center gap-2">
        <StarknetConnect compact />
        {conn && !isOwner && <span className="text-[11px] text-warn">This Starknet wallet is not the platform account ({shortAddr(V2.platformRecipient)}).</span>}
        {isOwner && big.length > 0 && (
          <button type="button" disabled={!!busy} onClick={() => run("all", big.flatMap((r) => r.collect), `Collected ${big.length} launch${big.length > 1 ? "es" : ""} in one transaction`)}
            className="ml-auto rounded-xl px-3 py-2 text-xs font-bold text-[#1a0b08] disabled:opacity-40" style={{ background: "linear-gradient(90deg,#EC796B,#F4A48B)" }}>
            {busy === "all" ? "Confirm in your wallet…" : `Distribute all $${POOL_MIN_USD}+ (${big.length}) · 1 tx`}
          </button>
        )}
      </div>
      {rows !== null && rows.length === 0 && <p className="text-[12px] text-mut">Nothing waiting.</p>}
      {q.error && rows === null && <p className="text-[12px] text-danger">{q.error}</p>}
      <ul className="divide-y divide-white/[0.05] text-[12px]">
        {(rows ?? []).slice(0, 30).map((r) => (
          <li key={r.token} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
            <Link prefetch={false} href={`/terminal/${r.token}?chain=starknet`} className="font-semibold text-acc hover:underline">${r.symbol}</Link>
            <span className="num text-mut">
              {fmtUnits(r.pending.quote, r.quote.decimals, 4)} {r.quote.symbol}{BigInt(r.pending.token) > 0n ? ` + ${fmtUnits(r.pending.token, 18, 0)} $${r.symbol}` : ""}
              {r.pendingUsd > 0 ? ` · ${fmtUsd(r.pendingUsd)}` : ""}{r.taxBps ? ` · tax ${r.taxBps / 100}%` : ""} · holders {r.holdersBps / 100}%
            </span>
            {(isOwner || (!!address && sameAddress(address, r.creator))) && (
              <button type="button" disabled={!!busy} onClick={() => run(r.token, r.collect, `$${r.symbol}: fees collected and shared`)} className="rounded-lg border border-white/15 px-2.5 py-1 text-[11px] font-semibold text-mut hover:text-fg disabled:opacity-40">
                {busy === r.token ? "…" : "Distribute"}
              </button>
            )}
          </li>
        ))}
      </ul>
      <OwnerSnReferralPayouts />
      <OwnerStarknetVetting />
      <OwnerStarknetSoon />
      <OwnerStarknetPoints />
    </div>
  );
}

/** Starknet referral payouts (lib/server/starknet/referrals.ts): what each referrer's payout account is owed, paid in
 *  ONE transaction from the platform account; that transaction's own receipt then marks the amounts paid. */
function OwnerSnReferralPayouts() {
  const { conn, address } = useStarknetWallet();
  const toast = useToast();
  const [bump, setBump] = useState(0);
  const [busy, setBusy] = useState(false);
  const q = usePoll<{ rows: { payout: string; owed: { symbol: string; decimals: number; raw: string }[] }[]; calls: Call[] }>(withBase(`/api/starknet/referral?owed=1&r=${bump}`), { every: 120_000 });
  const rows = q.data?.rows ?? [];
  const isOwner = !!address && sameAddress(address, V2.platformRecipient);
  async function pay() {
    if (!conn || busy || !q.data?.calls.length) return;
    setBusy(true);
    try {
      const tx = await executeStarknet(conn, q.data.calls);
      const r = await waitStarknetTx(tx);
      if (r.state !== "succeeded") throw new Error(r.state === "reverted" ? `Reverted${r.reason ? `: ${r.reason}` : ""}` : "Still pending: mark it paid once it lands");
      const m = await fetch(withBase("/api/starknet/referral"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "paid", txHash: tx }) }).then((x) => x.json());
      if (m.error) throw new Error(m.error);
      toast({ kind: "ok", text: `Paid ${rows.length} referrer${rows.length === 1 ? "" : "s"}.` });
      setBump((b) => b + 1);
    } catch (e) {
      toast({ kind: "err", text: walletError(e) });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="mt-4 border-t border-white/[0.06] pt-3">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Starknet referral payouts</h3>
        {rows.length > 0 && (isOwner
          ? <button type="button" disabled={busy} onClick={() => void pay()} className="min-h-[36px] rounded-lg bg-[#3ee08f] px-3 text-[12px] font-bold text-[#04210f] disabled:opacity-50">{busy ? "Confirm in your wallet…" : `Pay all · ${rows.length} · 1 tx`}</button>
          : <span className="text-[11px] text-mut">Connect the platform Starknet account to pay</span>)}
      </div>
      {!q.data && !q.error ? <p className="text-[11px] text-mut">Reading…</p> : q.error && !q.data ? <p className="text-[11px] text-danger">Couldn&apos;t read referral payouts. Retrying…</p> : !rows.length ? <p className="text-[11px] text-mut">Nothing owed to referrers.</p> : (
        <ul className="space-y-1 text-[11px]">
          {rows.map((r) => <li key={r.payout} className="flex justify-between gap-2"><span className="font-mono">{shortAddr(r.payout)}</span><span className="num text-mut">{r.owed.map((o) => `${fmtUnits(o.raw, o.decimals, 6)} ${o.symbol}`).join(" + ")}</span></li>)}
        </ul>
      )}
    </div>
  );
}
