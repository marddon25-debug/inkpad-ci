"use client";
// Holder rewards across every STARKPad launch the wallet holds (lib/server/starknet/rewards.ts holderRewards), claimed
// in ONE transaction: Arc's "collect all" for holders. Each claim pays the wallet's own rewards, nothing else.
import { useState } from "react";
import { useToast } from "@/components/Toast";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { executeStarknet } from "@/lib/client/communityWallets";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { fmtUnits, waitStarknetTx } from "@/lib/client/starknetTx";
import { walletError } from "@/lib/client/walletError";
import { fmtUsd } from "@/lib/format";
import { voyager } from "@/lib/starknet/constants";

interface Row { token: string; symbol: string; quote: { symbol: string; decimals: number }; claimable: string; usd: number }
type Call = { contract_address: string; entry_point: string; calldata: string[] };

export function ClaimAllRewards() {
  const toast = useToast();
  const { conn, address } = useStarknetWallet();
  const [bump, setBump] = useState(0);
  const [busy, setBusy] = useState(false);
  const q = usePoll<{ rows: Row[]; calls: Call[]; usd: number }>(address ? withBase(`/api/starknet/rewards?holder=${address}&r=${bump}`) : null, { every: 60_000 });
  const rows = q.data?.rows ?? [];
  if (!address || !rows.length) return null;

  async function claim() {
    if (!conn || busy || !q.data?.calls.length) return;
    setBusy(true);
    try {
      const hash = await executeStarknet(conn, q.data.calls);
      const r = await waitStarknetTx(hash);
      if (r.state === "succeeded") { toast({ kind: "ok", text: `Claimed your rewards from ${rows.length} token${rows.length === 1 ? "" : "s"}.` }); setBump((b) => b + 1); }
      else if (r.state === "reverted") toast({ kind: "err", text: `Reverted${r.reason ? `: ${r.reason}` : ""}. Nothing was claimed.` });
      else toast({ kind: "info", text: `Still pending: ${voyager("tx", hash)}` });
    } catch (e) {
      const m = walletError(e);
      toast({ kind: "err", text: /reject|denied|cancel|abort/i.test(m) ? "Cancelled." : m });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mb-4 rounded-2xl border border-[#3ee08f]/25 bg-[#3ee08f]/[0.05] p-3" data-testid="sn-claim-all">
      <div className="mb-2 flex items-baseline justify-between">
        <span className="text-xs uppercase tracking-wide text-mut">Holder rewards to claim</span>
        <span className="num font-bold text-[#3ee08f]" title={q.data?.usd ? undefined : "USD value unavailable"}>{q.data?.usd ? fmtUsd(q.data.usd) : "-"}</span>
      </div>
      <ul className="mb-2.5 space-y-1 text-xs">
        {rows.slice(0, 8).map((r) => (
          <li key={r.token} className="flex justify-between gap-2">
            <span className="truncate">${r.symbol}</span>
            <span className="num text-mut">{fmtUnits(r.claimable, r.quote.decimals, 6)} {r.quote.symbol}{r.usd > 0 ? ` · ${fmtUsd(r.usd)}` : ""}</span>
          </li>
        ))}
        {rows.length > 8 && <li className="text-mut">…and {rows.length - 8} more</li>}
      </ul>
      <button type="button" disabled={busy || !conn} onClick={() => void claim()} className="min-h-[44px] w-full rounded-xl bg-[#3ee08f] py-2 text-sm font-bold text-[#04210f] disabled:opacity-50">
        {busy ? "Confirm in your wallet…" : `Claim all · ${rows.length} token${rows.length === 1 ? "" : "s"} · 1 transaction`}
      </button>
    </div>
  );
}
