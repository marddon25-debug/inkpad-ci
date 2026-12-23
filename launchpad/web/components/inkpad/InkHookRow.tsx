"use client";
// The contract that takes the fees of every pool, on the docs page's list. Its address is the pool venue's own answer.
import { useEffect, useState } from "react";
import type { Address } from "viem";
import { venueHookOf } from "@/lib/client/v4Venue";
import { inkChain } from "./inkChain";
import { InkContractRow } from "./InkContractRow";

export function InkHookRow({ explorer }: { explorer: string }) {
  const cfg = inkChain(), router = cfg?.contracts.router;
  const [hook, setHook] = useState<string | null>(null);
  useEffect(() => {
    if (!cfg || !router) return;
    let live = true, again: ReturnType<typeof setTimeout> | undefined;
    const ask = (tries: number) => void venueHookOf(cfg.chainId, router as Address).then((h) => { if (live) setHook(h); }, () => { if (live && tries < 5) again = setTimeout(() => ask(tries + 1), 3_000); });
    ask(0);
    return () => { live = false; clearTimeout(again); };
  }, [cfg, router]);
  return <InkContractRow name="Pool fees" address={hook} what="Takes the platform fee and the creator tax of every trade in a token's pool, and keeps the tax of buys until it is collected" explorer={explorer} />;
}
