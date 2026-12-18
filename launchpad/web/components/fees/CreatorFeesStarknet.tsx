"use client";
// Starknet token pages (/terminal/<token>?chain=starknet for locker launches, /starknet/curve/<token>
// for the curve pad): the creator's fees from /api/fees?chain=starknet, claimed as ONE multicall
// (STARKPad locker collect(id) / curve pad collect_lp_fees(token), built server-side).
import { useMemo } from "react";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { connectStarknet, useStarknetWallet } from "@/lib/client/starknetWallet";
import { voyager } from "@/lib/starknet/constants";
import type { ChainFees } from "@/lib/fees";
import { fromFeeRow } from "@/lib/client/creatorFees/feeRow";
import { runStarknetClaims } from "@/lib/client/creatorFees/runStarknet";
import { CreatorFeesCard } from "./CreatorFeesCard";

export function CreatorFeesStarknet({ token }: { token: string }) {
  const sn = useStarknetWallet();
  const q = usePoll<ChainFees>(sn.address ? withBase(`/api/fees?chain=starknet&token=${token.toLowerCase()}`) : null, { every: 60_000, stamp: (d) => d?.at ?? 0 });
  const row = q.data?.rows[0];
  const view = useMemo(() => (row && sn.address ? fromFeeRow(row, { wallet: sn.address }) : null), [row, sn.address]);
  return (
    <CreatorFeesCard
      view={view}
      loading={q.loading}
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
