"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useAccount } from "wagmi";
import { signMessage } from "wagmi/actions";
import { getAddress, isAddress } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { useChain } from "@/components/ChainProvider";
import { useToast } from "@/components/Toast";
import { ConnectWallet } from "@/components/ConnectWallet";
import { BadgeChips } from "@/components/BadgeChip";
import { ArrowLeft, Info } from "@/components/icons";
import { shortAddr } from "@/lib/format";
import { APPROVAL_NOTE, kolApplyMessage, normHandle, loadKolMine, submitKolApplication, type KolView } from "@/lib/client/kol";
import { recipientBlockReason } from "@/lib/recipientSafety";

// Applying is signed by the creator's own wallet: a handle is somebody's livelihood, and
// anyone could otherwise file an application in their name.
//
// We ask for a handle, a link we can open, self-reported reach, past work, a rate and a
// payout address. Nothing else - no email, no legal name, no documents. Identity checking
// is the KYC badge's job and lives in its own module with its own consent.

const STEP: Record<string, { chip: string; text: string }> = {
  pending: { chip: "chip-warn", text: "In the queue. We book a call before anyone is approved." },
  "call-scheduled": { chip: "chip-warn", text: "Call booked. Approval happens after we speak." },
  approved: { chip: "chip-ok", text: "Approved and listed. Projects can add you to campaigns." },
  rejected: { chip: "chip-bad", text: "Not approved. You can apply again." },
};

export default function KolApplyPage() {
  const { chain } = useChain();
  const { address, isConnected } = useAccount();
  const toast = useToast();

  const [mine, setMine] = useState<KolView | null>(null);
  const [busy, setBusy] = useState(false);
  const [handle, setHandle] = useState("");
  const [profileUrl, setProfileUrl] = useState("");
  const [reach, setReach] = useState("");
  const [past, setPast] = useState("");
  const [rateUsd, setRateUsd] = useState("");
  const [payout, setPayout] = useState("");

  const load = useCallback(async () => {
    if (!address) return setMine(null);
    try {
      const d = await loadKolMine(address);
      setMine(d.application);
      if (d.application) {
        setHandle(d.application.handle);
        setProfileUrl(d.application.profileUrl);
        setReach(String(d.application.reach || ""));
        setPast(d.application.past);
        setRateUsd(String(d.application.rateUsd || ""));
        setPayout(d.application.payout);
      }
    } catch {
      /* an empty form is the right fallback */
    }
  }, [address]);

  useEffect(() => {
    load();
  }, [load]);

  async function submit() {
    if (!address) return;
    const h = normHandle(handle);
    const pay = payout.trim() || address;
    if (!h) return toast({ kind: "err", text: "Add your handle" });
    if (!/^https:\/\//i.test(profileUrl.trim())) return toast({ kind: "err", text: "Profile link must be an https URL" });
    if (!isAddress(pay)) return toast({ kind: "err", text: "Payout must be a 0x address" });
    { const blocked = recipientBlockReason(pay); if (blocked) return toast({ kind: "err", text: blocked }); }
    setBusy(true);
    try {
      const p = getAddress(pay);
      const signature = await signMessage(wagmiConfig, { message: kolApplyMessage(address, h, p) });
      await submitKolApplication(
        {
          wallet: address,
          handle: h,
          profileUrl: profileUrl.trim(),
          reach: Math.floor(Number(reach) || 0),
          past: past.trim(),
          rateUsd: Math.floor(Number(rateUsd) || 0),
          payout: p,
          chain,
        },
        signature,
      );
      toast({ kind: "ok", text: "Application in. We will book a call." });
      await load();
    } catch (e: any) {
      toast({ kind: "err", text: e?.shortMessage ?? e?.message ?? "Failed" });
    } finally {
      setBusy(false);
    }
  }

  const step = mine ? STEP[mine.status] : null;

  return (
    <div className="mx-auto max-w-2xl">
      <Link href="/kol" className="mb-4 inline-flex items-center gap-1.5 text-sm text-mut transition hover:text-acc">
        <ArrowLeft size={14} /> KOL desk
      </Link>
      <h1 className="page-title">Apply as a creator</h1>
      <p className="mb-4 text-sm text-mut">Sign, then a call. No call, no approval.</p>

      {mine && step && (
        <div className="glass mb-4 flex flex-wrap items-center gap-2 p-4 text-sm">
          <span className={step.chip}>{mine.status}</span>
          <BadgeChips state={mine.badges} />
          <span className="hint">{step.text}</span>
          {mine.call && (
            <span className="hint w-full">
              Call {new Date(mine.call.at * 1000).toUTCString()}
              {mine.call.heldAt ? " - held" : ""}
              {mine.call.url && (
                <>
                  {" · "}
                  <a href={mine.call.url} target="_blank" rel="noopener noreferrer" className="text-acc hover:underline">
                    booking link
                  </a>
                </>
              )}
            </span>
          )}
          {mine.note && <span className="hint w-full">Note: {mine.note}</span>}
        </div>
      )}

      <div className="glass grid gap-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="label">Applying as</div>
            <div className="num text-sm">{address ? shortAddr(address) : "not connected"}</div>
          </div>
          {!isConnected && <ConnectWallet />}
        </div>

        <div className="grid gap-2 sm:grid-cols-2">
          <label className="grid gap-1">
            <span className="label">Handle</span>
            <input value={handle} onChange={(e) => setHandle(e.target.value)} maxLength={40} placeholder="@yourhandle" className="input text-xs" />
          </label>
          <label className="grid gap-1">
            <span className="label">Profile link</span>
            <input value={profileUrl} onChange={(e) => setProfileUrl(e.target.value)} maxLength={200} placeholder="https://x.com/yourhandle" className="input text-xs" />
          </label>
          <label className="grid gap-1">
            <span className="label">Audience</span>
            <input value={reach} onChange={(e) => setReach(e.target.value)} inputMode="numeric" placeholder="48000" className="input num text-xs" />
          </label>
          <label className="grid gap-1">
            <span className="label">Rate (USD)</span>
            <input value={rateUsd} onChange={(e) => setRateUsd(e.target.value)} inputMode="numeric" placeholder="1500" className="input num text-xs" />
          </label>
          <label className="grid gap-1 sm:col-span-2">
            <span className="label">Past campaigns</span>
            <input value={past} onChange={(e) => setPast(e.target.value)} maxLength={600} placeholder="Who you worked with, and links" className="input text-xs" />
          </label>
          <label className="grid gap-1 sm:col-span-2">
            <span className="label">Payout address</span>
            <input value={payout} onChange={(e) => setPayout(e.target.value)} placeholder={address ?? "0x…"} className="input num text-xs" />
          </label>
        </div>

        <p className="hint flex items-start gap-1.5">
          <Info size={11} className="mt-px shrink-0" />
          Audience and rate are published as self-reported. The profile link is what we check.
        </p>
        <p className="hint">{APPROVAL_NOTE}</p>

        <button onClick={submit} disabled={!isConnected || busy} className="btn-primary btn-sm justify-self-start">
          {busy ? "…" : mine ? "Update application" : "Sign and apply"}
        </button>
      </div>
    </div>
  );
}
