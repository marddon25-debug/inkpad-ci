"use client";
// The creator page (owner 2026-12-06: "make ui and ux simple, not too loaded and not too complicated"): the tokens the
// connected Starknet wallet created (STARKPad launches + Launchy-factory tokens), what each pays now and one Claim
// button each; "Claim all" when two or more have fees. Every amount is the claim's dry run from that wallet (unknown =
// "-"), every claim pays the connected wallet, "Claimed" shows only after the receipt (components/starknet/useCreatorFees).
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useToast } from "@/components/Toast";
import { setStarkpadTitle } from "@/components/starknet/StarkpadTheme";
import { StarknetConnect } from "@/components/starknet/StarknetConnect";
import { TokenLogo } from "@/components/starknet/TokenPicker";
import { BuybackRun } from "@/components/starknet/BuybackRun";
import { V7 } from "@/lib/starknet/v7";
import { claimable, claimCalls, feeAmounts, sendClaims, useCreatorFees, type CreatorFeesJson, type SnCallJson } from "@/components/starknet/useCreatorFees";
import { usePoll } from "@/lib/client/poll";
import { TopCreatorsWeek } from "@/components/starknet/TopCreatorsWeek";
import { withBase } from "@/lib/basePath";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { walletError } from "@/lib/client/walletError";
import { fmtUsd } from "@/lib/format";
import { starknetTokenHref } from "@/lib/starknet/deployments";
import { voyager } from "@/lib/starknet/constants";

interface Tok { token: string; symbol: string; name: string; logo: string; source: "starkpad" | "factory" | "qubyt" | "curve" }

function Row({ t, bump, onState }: { t: Tok; bump: number; onState: (token: string, f: CreatorFeesJson | null) => void }) {
  const { f, conn, busy, done, claim } = useCreatorFees(t.token, bump);
  useEffect(() => { onState(t.token, f); }, [t.token, f, onState]);
  const ready = claimable(f);
  const value = !f ? "-" : !f.eligible ? "Paid to another address" : f.pending ? "Reading…" : f.note ? f.note : f.usd !== null && f.usd > 0 ? fmtUsd(f.usd) : feeAmounts(f);
  return (
    <>
    <li className="flex items-center gap-3 rounded-xl border border-white/[0.07] px-3 py-2.5" data-creator-row={t.token}>
      <TokenLogo src={t.logo} symbol={t.symbol} address={t.token} size={32} />
      <div className="min-w-0 flex-1">
        <Link href={starknetTokenHref(t.token)} className="block truncate text-sm font-semibold hover:underline">${t.symbol}</Link>
        <p className="num truncate text-xs text-mut" title={f ? feeAmounts(f) : undefined}>{value}</p>
        {done && <a href={voyager("tx", done.hash)} target="_blank" rel="noreferrer" className="block truncate text-[11px] text-[#3ee08f] underline">{done.text}</a>}
      </div>
      <button type="button" disabled={!ready || busy || !conn} onClick={() => void claim()} className="min-h-[44px] shrink-0 rounded-xl bg-[#F2C94C] px-4 text-sm font-bold text-[#2a1e00] disabled:opacity-40">
        {busy ? "Confirm…" : "Claim"}
      </button>
    </li>
    {/* STARKPad v7 launches: anyone can run the buyback (nothing renders and nothing is fetched while v7 is off). */}
    {V7 && t.source === "starkpad" && <li className="list-none"><BuybackRun token={t.token} symbol={t.symbol} /></li>}
    </>
  );
}

export default function StarknetCreatorPage() {
  const toast = useToast();
  const { address, conn } = useStarknetWallet();
  useEffect(() => { setStarkpadTitle("Creator · STARKPad"); return () => setStarkpadTitle(""); }, []);
  const [complete, setComplete] = useState(true);
  const q = usePoll<{ tokens: Tok[]; complete: boolean }>(address ? withBase(`/api/starknet/creator?account=${address}`) : null, { every: complete ? 120_000 : 10_000 });
  const tokens = q.data?.tokens;
  if (q.data && q.data.complete !== complete) setComplete(q.data.complete);
  const [states, setStates] = useState<Record<string, CreatorFeesJson | null>>({});
  const onState = useCallback((token: string, f: CreatorFeesJson | null) => setStates((s) => (s[token] === f ? s : { ...s, [token]: f })), []);
  const ready = useMemo(() => (tokens ?? []).map((t) => states[t.token]).filter(claimable), [tokens, states]);
  const [bump, setBump] = useState(0);
  const [busyAll, setBusyAll] = useState(false);

  async function claimAll() {
    if (!conn || busyAll || ready.length < 2) return;
    setBusyAll(true);
    try {
      const r = await sendClaims(conn, ready.flatMap((f) => claimCalls(f as CreatorFeesJson & { call: SnCallJson })));
      if (r.state === "succeeded") { toast({ kind: "ok", text: `Claimed creator fees from ${ready.length} tokens.` }); setBump((b) => b + 1); }
      else if (r.state === "reverted") toast({ kind: "err", text: `Reverted${r.reason ? `: ${r.reason}` : ""}. Nothing was claimed.` });
      else toast({ kind: "info", text: `Still pending: ${voyager("tx", r.hash)}` });
    } catch (e) {
      const m = walletError(e);
      toast({ kind: "err", text: /rejected in your wallet|abort/i.test(m) ? "Cancelled." : m });
    } finally {
      setBusyAll(false);
    }
  }

  return (
    <div className="mx-auto max-w-xl space-y-4" data-creator-page>
      <section className="glass space-y-3 p-4">
        <div className="flex items-center justify-between gap-3">
          <h1 className="font-display text-lg font-semibold">Creator fees</h1>
          {address && <StarknetConnect compact />}
        </div>
        {!address ? (
          <div className="space-y-3 py-2 text-center">
            <p className="text-sm text-mut">Connect the wallet you launched with to see and claim your creator fees.</p>
            <div className="flex justify-center"><StarknetConnect /></div>
          </div>
        ) : tokens === undefined ? (
          <p className="text-sm text-mut" role="status">Reading your tokens…</p>
        ) : !tokens.length && complete ? (
          <div className="space-y-2 py-2 text-center" data-creator-empty>
            <p className="text-sm text-mut">No tokens created by this wallet.</p>
            <Link href="/starknet#launch" className="text-sm font-semibold text-acc hover:underline">Launch a token</Link>
          </div>
        ) : (
          <>
            <ul className="space-y-2">{tokens.map((t) => <Row key={t.token} t={t} bump={bump} onState={onState} />)}</ul>
            {!complete && <p className="text-xs text-mut" role="status">Still looking for more of your tokens…</p>}
            {ready.length >= 2 && (
              <button type="button" disabled={busyAll || !conn} onClick={() => void claimAll()} className="min-h-[44px] w-full rounded-xl bg-[#F2C94C] py-2 text-sm font-bold text-[#2a1e00] disabled:opacity-50" data-claim-all>
                {busyAll ? "Confirm in your wallet…" : `Claim all · ${ready.length} tokens · 1 transaction`}
              </button>
            )}
            {/* fee earnings waiting, summed over the rows that priced (unknown = "-") */}
            <p className="text-sm" data-creator-total>Waiting to claim: <span className="num font-semibold">{(() => { const v = Object.values(states).reduce((a, f) => a + (f && f.eligible && f.usd ? f.usd : 0), 0); return v > 0 ? fmtUsd(v) : "-"; })()}</span></p>
            <p className="text-[11px] text-mut">Amounts are what a claim pays your connected wallet right now. Each claim is sent from that wallet.</p>
          </>
        )}
      </section>
      <TopCreatorsWeek me={address} />
    </div>
  );
}
