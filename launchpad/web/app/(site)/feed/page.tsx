"use client";
import { Suspense } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Skeleton } from "@/components/ui";
import { ArrowLeft } from "@/components/icons";
import { Feed } from "@/components/Feed";
import { useChain } from "@/components/ChainProvider";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";

// /feed            -> the chain-wide feed
// /feed?token=0x…  -> one token's feed (the same component the token page embeds)

const isAddr = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);

function FeedPage() {
  const { chain } = useChain();
  const raw = useSearchParams().get("token") ?? "";
  const token = isAddr(raw) ? raw : "";

  const tq = usePoll<{ token: { symbol: string; name: string } | null }>(withBase(`/api/token/${token}?chain=${chain}`), {
    every: 120_000,
    enabled: !!token,
  });
  const symbol = tq.data?.token?.symbol ?? "";

  return (
    <div className="mx-auto w-full max-w-2xl px-4 py-6">
      <header className="mb-4">
        {token && (
          <Link href="/feed" className="mb-2 inline-flex items-center gap-1 text-xs text-mut transition hover:text-fg">
            <ArrowLeft size={12} /> All posts
          </Link>
        )}
        <h1 className="page-title">
          {token ? <span className="text-gradient">${symbol || "token"}</span> : <span className="text-gradient">Feed</span>}
        </h1>
        <p className="hint mt-1">Wallet-signed posts.</p>
      </header>

      <Feed token={token || undefined} tokenSymbol={symbol} title="" />
    </div>
  );
}

// useSearchParams opts the tree out of static rendering, so it needs a Suspense boundary
export default function FeedRoute() {
  return (
    <Suspense
      fallback={
        <div className="mx-auto w-full max-w-2xl space-y-3 px-4 py-6">
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} className="h-28 rounded-2xl" />
          ))}
        </div>
      }
    >
      <FeedPage />
    </Suspense>
  );
}
