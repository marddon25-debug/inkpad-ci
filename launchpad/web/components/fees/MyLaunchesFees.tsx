"use client";
// "My launches": the connected wallet's launches on one chain with what each has waiting for it, and
// ONE "Claim all" that sends every launch's claims in one flow (EVM: EIP-5792 batches of at most 10,
// one by one otherwise; Starknet: one multicall). Mounted on the owner's own profile (/u/<address>),
// which already lists the wallet's launches per chain. Unknown figures print "-", never $0.
import { useMemo, useState } from "react";
import Link from "next/link";
import { useAccount } from "wagmi";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { connectStarknet, useStarknetWallet } from "@/lib/client/starknetWallet";
import { voyager } from "@/lib/starknet/constants";
import type { ChainFees } from "@/lib/fees";
import { Unknown } from "@/components/ui";
import { fmtUsdCompact } from "@/lib/format";
import { fromFeeRow, isFeeRecipient } from "@/lib/client/creatorFees/feeRow";
import { runEvmClaims } from "@/lib/client/creatorFees/runEvm";
import { runStarknetClaims } from "@/lib/client/creatorFees/runStarknet";
import { claimActions, claimableUsd, sumUsdOrNull, type ClaimAction, type ClaimResult, type CreatorFeesView } from "@/lib/client/creatorFees/types";
import { amountText, ClaimResults } from "./CreatorFeesCard";

/** Every launch's claim actions, each once (two rows can never share one, but a resend must not double). */
export function allActions(views: CreatorFeesView[]): ClaimAction[] {
  const seen = new Set<string>();
  return views.flatMap((v) => claimActions(v.items)).filter((a) => (seen.has(a.id) ? false : (seen.add(a.id), true)));
}

function LaunchFeesList({ views, rows, loading, error, run, txUrl, onDone }: {
  views: CreatorFeesView[]; rows: { href: string }[]; loading: boolean; error: string;
  run: (actions: ClaimAction[]) => Promise<ClaimResult[]>; txUrl: (r: ClaimResult) => string | null; onDone: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [results, setResults] = useState<ClaimResult[]>([]);
  const actions = allActions(views);
  const total = sumUsdOrNull(views.map((v) => claimableUsd(v)));

  async function claimAll() {
    if (busy || !actions.length) return;
    setBusy(true);
    setResults([]);
    setNote(`${actions.length} claim${actions.length === 1 ? "" : "s"}: confirm in your wallet…`);
    try {
      setResults(await run(actions));
    } finally {
      setBusy(false);
      setNote("");
      onDone();
    }
  }

  return (
    <section className="glass space-y-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <span className="label">My launches: creator fees</span>
        <span className="num text-xs text-mut">{loading ? "…" : total === null ? <Unknown why="Part of this has no USD price right now" /> : fmtUsdCompact(total)}</span>
      </div>
      {error && !views.length && <p className="text-[11px] text-warn">Could not read the fees right now. They are not zero.</p>}
      {!loading && !error && views.length === 0 && <p className="hint">No launches on this chain pay creator fees to this wallet.</p>}
      {views.length > 0 && (
        <ul className="divide-y divide-white/[0.05] text-[12px]">
          {views.map((v, i) => {
            const usd = claimableUsd(v);
            const n = v.items.length;
            return (
              <li key={`${v.chain}:${v.token}`} className="flex items-baseline justify-between gap-3 py-1.5">
                <span className="min-w-0">
                  <Link href={rows[i]?.href ?? "#"} className="font-semibold hover:underline">${v.symbol}</Link>
                  <span className="block truncate text-[11px] text-mut" title={v.whyNothing ?? undefined}>
                    {n ? v.items.map((it) => amountText(it.amountRaw, it.decimals, it.symbol) ?? "-").join(" + ") : v.readable ? (v.whyNothing ?? "") : `Not read: ${v.unread.join(", ")}`}
                  </span>
                </span>
                <span className="num shrink-0 text-right">{usd === null ? <Unknown why={v.readable ? "No USD price for part of this" : "Part of this could not be read. It is not zero."} /> : n ? fmtUsdCompact(usd) : <span className="text-mut">0</span>}</span>
              </li>
            );
          })}
        </ul>
      )}
      {actions.length > 0 && (
        <button type="button" onClick={claimAll} disabled={busy} className="btn-primary w-full py-2 text-[13px] disabled:opacity-40" title={`${actions.length} claims across ${views.filter((v) => v.items.length).length} launches`}>
          {busy ? "Confirm in your wallet…" : `Claim all (${actions.length})`}
        </button>
      )}
      {note && <p className="text-[11px] text-mut">{note}</p>}
      <ClaimResults results={results} txUrl={txUrl} />
    </section>
  );
}

/** EVM chains (`kind` "evm"; a Move chain ("move") only says there is never anything to claim). */
export function MyLaunchesFees({ chain, chainId, explorer, kind }: { chain: string; chainId?: number; explorer?: string; kind?: string }) {
  const { address } = useAccount();
  const q = usePoll<ChainFees>(kind === "evm" && address ? withBase(`/api/fees?chain=${encodeURIComponent(chain)}`) : null, { every: 120_000, stamp: (d) => d?.at ?? 0 });
  const mine = useMemo(() => (q.data?.rows ?? []).filter((r) => isFeeRecipient(r, address)), [q.data, address]);
  const views = useMemo(() => mine.map((r) => fromFeeRow(r, { wallet: address, chainId: q.data?.chainId ?? chainId })), [mine, address, q.data?.chainId, chainId]);
  if (kind === "move") {
    return (
      <section className="glass p-4 text-[12px] text-mut">
        <span className="label">My launches: creator fees</span>
        <p className="mt-2">On Sui and Aptos your creator fee is paid to you inside every trade. Nothing waits to be claimed.</p>
      </section>
    );
  }
  if (kind !== "evm" || !address) return null;
  return (
    <LaunchFeesList
      views={views} rows={mine} loading={q.loading} error={q.error}
      run={(actions) => runEvmClaims(actions)}
      txUrl={(r) => (r.hash && explorer ? `${explorer}/tx/${r.hash}` : null)}
      onDone={() => void q.refresh()}
    />
  );
}

/** Starknet (STARKPad lockers + curve pad): one multicall for every launch. */
export function MyLaunchesFeesStarknet() {
  const sn = useStarknetWallet();
  const q = usePoll<ChainFees>(sn.address ? withBase("/api/fees?chain=starknet") : null, { every: 120_000, stamp: (d) => d?.at ?? 0 });
  const mine = useMemo(() => (q.data?.rows ?? []).filter((r) => isFeeRecipient(r, sn.address)), [q.data, sn.address]);
  const views = useMemo(() => mine.map((r) => fromFeeRow(r, { wallet: sn.address })), [mine, sn.address]);
  if (!sn.address) return null;
  return (
    <LaunchFeesList
      views={views} rows={mine} loading={q.loading} error={q.error}
      run={async (actions) => {
        let conn = sn.conn;
        if (!conn) {
          const w = sn.wallets[0];
          if (!w) return actions.map((a) => ({ id: a.id, label: a.label, ok: false, hash: "", error: "No Starknet wallet found." }));
          conn = await connectStarknet(w);
        }
        return runStarknetClaims(conn, actions);
      }}
      txUrl={(r) => (r.hash ? voyager("tx", r.hash) : null)}
      onDone={() => void q.refresh()}
    />
  );
}
