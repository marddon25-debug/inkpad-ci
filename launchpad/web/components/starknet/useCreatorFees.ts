"use client";
// The one creator-fee claim path (lib/server/starknet/creatorFees.ts), shared by the token page's card and the
// creator page (/starknet/creator): the read for the connected wallet, what a claim pays now (its dry run from that
// wallet; "pending" while it reads, never guessed), and the claim, which says "Claimed" only once the receipt landed.
import { useEffect, useMemo, useRef, useState } from "react";
import { useToast } from "@/components/Toast";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { executeStarknet } from "@/lib/client/communityWallets";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { fmtUnits, waitStarknetTx } from "@/lib/client/starknetTx";
import { walletError } from "@/lib/client/walletError";
import { fmtUsd } from "@/lib/format";
import { voyager } from "@/lib/starknet/constants";
import { CLAIM_SETTLE_MS, claimView, markClaimed, type Claimed } from "./creatorFeesClaimState";

export type SnCallJson = { contract_address: string; entry_point: string; calldata: string[] };
export interface CreatorFeesJson {
  token: string;
  source?: "factory" | "starkpad" | "qubyt" | "curve";
  creator: string;
  eligible: boolean;
  receive: { address: string; symbol: string; decimals: number; raw: string; usd: number | null }[] | null;
  usd: number | null;
  call: SnCallJson | null;
  /** sent before `call` in the same transaction (Qubyt: collect_fees) */
  pre?: SnCallJson[];
  pending?: boolean;
  /** why there is nothing to claim by design (a curve launch before graduation) */
  note?: string;
}

/** "X TOKEN + Y STRK", "Reading…" while the dry run reads, "-" when it could not answer, "Nothing waiting". */
export function feeAmounts(f: CreatorFeesJson): string {
  const parts = f.receive ?? [];
  return f.pending ? "Reading what a claim pays now…" : f.receive === null ? "-" : parts.length ? parts.map((r) => `${fmtUnits(r.raw, r.decimals, 4)} ${r.symbol}`).join(" + ") : "Nothing waiting";
}
/** A claim that can be sent now: eligible, the dry run answered (or could not: amounts "-"), something waiting. */
export const claimable = (f: CreatorFeesJson | null | undefined): f is CreatorFeesJson & { call: SnCallJson } =>
  !!f && f.eligible && !!f.call && !f.pending && !(f.receive !== null && !f.receive.length);

/** Everything one claim sends, in order: its `pre` calls (Qubyt's collect_fees), then the claim. */
export const claimCalls = (f: CreatorFeesJson & { call: SnCallJson }): SnCallJson[] => [...(f.pre ?? []), f.call];

/** Sends `calls` from the connected wallet as ONE transaction and waits for the receipt. */
export async function sendClaims(conn: Parameters<typeof executeStarknet>[0], calls: SnCallJson[]): Promise<{ hash: string; state: string; reason?: string }> {
  const hash = await executeStarknet(conn, calls);
  const r = await waitStarknetTx(hash);
  return { hash, state: r.state, reason: r.reason };
}

export function useCreatorFees(token: string, bumpOuter = 0) {
  const toast = useToast();
  const { conn, address } = useStarknetWallet();
  const [bump, setBump] = useState(0);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<{ hash: string; text: string } | null>(null);
  const [known, setKnown] = useState(false);
  const [pending, setPending] = useState(false);
  // After a claim landed (this card's, or "Claim all" bumping `bumpOuter`): the reads ask `fresh=1` (the server drops
  // what it read before the claim) and the card shows the old reading as pending, Claim disabled, until a read with
  // different amounts arrives (components/starknet/creatorFeesClaimState.ts).
  const [claimed, setClaimed] = useState<Claimed<CreatorFeesJson> | null>(null);
  /** the settle window of `claimed` has passed (set by its timer: the render itself reads no clock) */
  const [expiredAt, setExpiredAt] = useState(0);
  const after = bump > 0 || bumpOuter > 0;
  const q = usePoll<{ fees: CreatorFeesJson | null }>(address ? withBase(`/api/starknet/creator-fees?token=${token}&account=${address}&r=${bump}-${bumpOuter}${after ? "&fresh=1" : ""}`) : null, { every: pending || claimed ? 5_000 : known ? 60_000 : 15_000 });
  const raw = q.data?.fees ?? null;
  const shownRef = useRef<CreatorFeesJson | null>(null);
  const outerSeen = useRef(bumpOuter);
  useEffect(() => {
    if (outerSeen.current === bumpOuter) return;
    outerSeen.current = bumpOuter;
    setClaimed(markClaimed(shownRef.current, Date.now()));
  }, [bumpOuter]);
  useEffect(() => {
    if (!claimed) return;
    const t = setTimeout(() => setExpiredAt(claimed.at), Math.max(0, claimed.at + CLAIM_SETTLE_MS - Date.now()));
    return () => clearTimeout(t);
  }, [claimed]);
  // memoised: the shown reading keeps its identity between renders (the creator page keys an effect on it)
  const view = useMemo(() => claimView(raw, claimed, claimed ? claimed.at + (expiredAt === claimed.at ? CLAIM_SETTLE_MS : 0) : 0), [raw, claimed, expiredAt]);
  const f = view.f;
  useEffect(() => { shownRef.current = f; }, [f]);
  useEffect(() => { if (claimed && view.settled) setClaimed(null); }, [claimed, view.settled]);
  if (!!f?.pending !== pending) setPending(!!f?.pending);
  if (!!f !== known) setKnown(!!f); // unknown yet (e.g. a cold server read): ask again sooner

  async function claim() {
    if (!conn || busy || !claimable(f)) return;
    setBusy(true);
    const amounts = feeAmounts(f);
    try {
      const r = await sendClaims(conn, claimCalls(f));
      if (r.state === "succeeded") {
        setDone({ hash: r.hash, text: `Claimed ${amounts}${f.usd ? ` (${fmtUsd(f.usd)})` : ""}` });
        toast({ kind: "ok", text: "Creator fees claimed." });
        setClaimed(markClaimed(f, Date.now()));
        setBump((b) => b + 1);
      } else if (r.state === "reverted") toast({ kind: "err", text: `Reverted${r.reason ? `: ${r.reason}` : ""}. Nothing was claimed.` });
      else toast({ kind: "info", text: `Still pending: ${voyager("tx", r.hash)}` });
    } catch (e) {
      const m = walletError(e);
      toast({ kind: "err", text: /rejected in your wallet|abort/i.test(m) ? "Cancelled." : m });
    } finally {
      setBusy(false);
    }
  }
  return { f, address, conn, busy, done, claim, loading: q.loading };
}
