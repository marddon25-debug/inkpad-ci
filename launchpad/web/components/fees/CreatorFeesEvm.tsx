"use client";
// EVM token pages (every EVM chain, Arc v4 launches included): the creator's fees from /api/fees
// (lib/server/fees.ts, the same reads as /dev/fees and the "Fees waiting" row), claimed in one flow
// through lib/client/walletBatch.ts (EIP-5792 batches of at most 10, one by one otherwise).
import { useMemo } from "react";
import { useAccount } from "wagmi";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import type { ChainFees } from "@/lib/fees";
import { fromFeeRow } from "@/lib/client/creatorFees/feeRow";
import { runEvmClaims } from "@/lib/client/creatorFees/runEvm";
import { CreatorFeesCard } from "./CreatorFeesCard";

export function CreatorFeesEvm({ chain, chainId, explorer, token }: { chain: string; chainId: number | undefined; explorer?: string; token: string }) {
  const { address } = useAccount();
  // Only a connected wallet can be the creator: a visitor without one never pays for the read.
  const q = usePoll<ChainFees>(address ? withBase(`/api/fees?chain=${encodeURIComponent(chain)}&token=${token.toLowerCase()}`) : null, { every: 60_000, stamp: (d) => d?.at ?? 0 });
  const row = q.data?.rows[0];
  const view = useMemo(() => (row && address ? fromFeeRow(row, { wallet: address, chainId: q.data?.chainId ?? chainId }) : null), [row, address, q.data?.chainId, chainId]);
  return (
    <CreatorFeesCard
      view={view}
      loading={q.loading}
      run={(actions) => runEvmClaims(actions)}
      txUrl={(r) => (r.hash && explorer ? `${explorer}/tx/${r.hash}` : null)}
      onDone={() => void q.refresh()}
    />
  );
}
