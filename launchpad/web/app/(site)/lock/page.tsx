"use client";
import { Suspense, useEffect } from "react";
import { useSearchParams } from "next/navigation";
import { Skeleton } from "@/components/ui";
import { LockPanel } from "@/components/LockPanel";
import { useChain } from "@/components/ChainProvider";
import { CHAINS } from "@/lib/chains";

// /lock                 -> lock LP, look one up, list your own
// /lock?token=0x…       -> proof for a launch's LP position (the launchpad's own locker)
// /lock?id=7            -> proof for a lock in the standalone public locker
// /lock?locker=0x…      -> READ a lock in a specific standalone deployment (see below)
//
// Query parameters rather than a path segment: one route serves both kinds of lock, and a
// proof link stays a plain shareable URL that survives being pasted into a Telegram group.
//
// WHICH IS ALSO THE HAZARD, AND WHY `?locker=` IS READ-ONLY. That same shareability means a
// link can name the contract this page then quotes, on our domain, to a reader who came for
// evidence. The parameter is kept because the standalone locker can be live on a chain before
// this app's deployment record catches up, and it is the only way to check such a lock at all.
// It is bounded instead: `LockPanel` sends it to the lookup and NEVER to the lock form, and
// `readPublicLock` stamps any address that is not this platform's own deployment as
// unverified. See `isKnownLocker` in lib/client/lockRead.ts.

const isAddr = (a: string) => /^0x[0-9a-fA-F]{40}$/.test(a);

function LockRoute() {
  const params = useSearchParams();
  const { setChain } = useChain();
  // Validated here, not in the panel: an unparseable id would otherwise reach BigInt() and
  // throw inside a read, which renders as "could not read this lock" and blames the chain
  // for a typo in the URL.
  const rawToken = params.get("token") ?? "";
  const rawId = params.get("id") ?? "";
  const token = isAddr(rawToken) ? rawToken : "";
  const id = /^\d{1,20}$/.test(rawId) ? rawId : "";
  // Validated here with the other two rather than only at the point of use, so "what this
  // route accepts" is one list in one place. A malformed value falls back to the configured
  // locker; a well-formed one is still not a trusted one, which is the panel's job.
  const rawLocker = params.get("locker") ?? "";
  const lockerOverride = isAddr(rawLocker) ? rawLocker : "";

  // A proof link is shared with strangers, whose saved chain is whatever they browsed last.
  // Without this the link would resolve the SAME lock id against a different network and
  // report it missing, which is the one wrong answer a page of evidence must not give.
  const chainParam = params.get("chain") ?? "";
  useEffect(() => {
    if (chainParam && CHAINS.some((c) => c.key === chainParam)) setChain(chainParam);
  }, [chainParam, setChain]);

  return <LockPanel token={token} id={id} lockerOverride={lockerOverride} />;
}

// useSearchParams opts the tree out of static rendering, so it needs a Suspense boundary
export default function LockPage() {
  return (
    <Suspense fallback={<div className="mx-auto max-w-3xl space-y-3"><Skeleton className="h-9 w-48 rounded-xl" /><Skeleton className="h-64 rounded-2xl" /></div>}>
      <LockRoute />
    </Suspense>
  );
}
