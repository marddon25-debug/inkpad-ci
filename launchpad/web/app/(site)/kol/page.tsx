"use client";
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useAccount } from "wagmi";
import { signMessage } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { useChain } from "@/components/ChainProvider";
import { useToast } from "@/components/Toast";
import { BadgeChips } from "@/components/BadgeChip";
import { badgeMessage, submitBadgeDecision } from "@/lib/client/badges";
import { KolCard } from "@/components/KolCard";
import { CampaignCard, CampaignPanel, PaidPromoBanner } from "@/components/CampaignPanel";
import { KolSupplyQueue } from "@/components/kol/KolSupplyQueue";
import { KolMyTokens } from "@/components/kol/KolMyTokens";
import { Skeleton } from "@/components/ui";
import { seesDeployerTools, useViewerRole } from "@/lib/client/viewerRole";
import { ExternalLink, Info, Users } from "@/components/icons";
import { shortAddr, fmtCompact, fmtUsd, timeAgo } from "@/lib/format";
import {
  APPROVAL_NOTE,
  kolReviewMessage,
  campaignActionMessage,
  campaignAct,
  loadKolBrowse,
  loadKolConsole,
  loadKolMine,
  submitKolReview,
  type KolReviewAction,
  type KolView,
  type CampaignView,
} from "@/lib/client/kol";

// The KOL desk. Three audiences on one page:
//   anyone   - approved creators + the campaigns running right now, labelled as paid.
//   projects - build a campaign from approved creators (CampaignPanel).
//   platform - the review queue, with the call gate (owner wallet only).

/** <input type="datetime-local"> is LOCAL wall time; we store the absolute instant. */
const toEpoch = (v: string) => (v ? Math.floor(new Date(v).getTime() / 1000) : 0);

const STATUS_TONE: Record<string, string> = {
  pending: "chip-warn",
  "call-scheduled": "chip border-acc2/40 bg-acc2/10 text-acc2",
  approved: "chip-ok",
  rejected: "chip-bad",
};

/** One row of the review queue. The approve button is dead until a call is recorded as
 *  HELD - and the server refuses the same transition, so the gate is not just UI. */
function ReviewRow({
  a,
  busy,
  onReview,
  onVetted,
}: {
  a: KolView;
  busy: string;
  onReview: (a: KolView, action: KolReviewAction, slot?: string, url?: string, note?: string) => void;
  onVetted: (a: KolView, grant: boolean, note?: string) => void;
}) {
  const [slot, setSlot] = useState("");
  const [url, setUrl] = useState("");
  const [note, setNote] = useState("");
  const held = !!a.call?.heldAt;
  const canApprove = a.status === "call-scheduled" && held;

  return (
    <div className="glass p-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
        <span className="font-display text-sm font-bold">{a.handle}</span>
        <span className={STATUS_TONE[a.status] ?? "chip-mut"}>{a.status}</span>
        <BadgeChips state={a.badges} />
        <a href={a.profileUrl} target="_blank" rel="noopener noreferrer nofollow" className="inline-flex items-center gap-1 text-xs text-acc hover:underline">
          profile <ExternalLink size={10} />
        </a>
        <span className="ml-auto hint">
          <span className="num text-fg">{fmtCompact(a.reach)}</span> reach (self-reported) · <span className="num text-fg">{fmtUsd(a.rateUsd)}</span> rate · {timeAgo(a.createdAt)}
        </span>
      </div>
      <div className="mt-1 hint">
        <span className="num">{shortAddr(a.wallet)}</span> · pays to <span className="num">{shortAddr(a.payout)}</span> · delivered {a.stats.delivered}/{a.stats.campaigns}
        {a.past && <> · {a.past}</>}
      </div>
      {a.call && (
        <div className="mt-1 hint">
          Call {new Date(a.call.at * 1000).toUTCString()} {held ? "· held" : "· not held yet"}
          {a.call.url && (
            <>
              {" · "}
              <a href={a.call.url} target="_blank" rel="noopener noreferrer" className="text-acc hover:underline">
                link
              </a>
            </>
          )}
        </div>
      )}

      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        <input type="datetime-local" value={slot} onChange={(e) => setSlot(e.target.value)} className="input min-w-[11rem] flex-1 py-1.5 text-xs" />
        <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="Booking link (https)" className="input min-w-[10rem] flex-1 py-1.5 text-xs" />
        <button onClick={() => onReview(a, "schedule", slot, url, note)} disabled={busy !== ""} className="btn-ghost btn-sm">
          {busy === `${a.id}:schedule` ? "…" : a.call ? "Re-book" : "Book call"}
        </button>
      </div>
      <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
        <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Note (public)" maxLength={200} className="input min-w-[10rem] flex-1 py-1.5 text-xs" />
        <button onClick={() => onReview(a, "call-held", "", "", note)} disabled={busy !== "" || a.status !== "call-scheduled" || held} className="btn-ghost btn-sm">
          {busy === `${a.id}:call-held` ? "…" : "Call held"}
        </button>
        <button onClick={() => onReview(a, "approve", "", "", note)} disabled={busy !== "" || !canApprove} className="btn-primary btn-sm" title={canApprove ? "" : "Approval needs a completed call"}>
          {busy === `${a.id}:approve` ? "…" : "Approve"}
        </button>
        <button onClick={() => onReview(a, "reject", "", "", note)} disabled={busy !== "" || a.status === "rejected"} className="btn-ghost btn-sm">
          {busy === `${a.id}:reject` ? "…" : "Reject"}
        </button>
        {/* The SAME Vetted badge the badge console grants - one registry, one signed
            message, reused from lib/client/badges. Approving is not a badge, so this is a
            separate signature on purpose. */}
        {a.status === "approved" && (
          <button onClick={() => onVetted(a, !a.badges.vetted, note)} disabled={busy !== ""} className="btn-ghost btn-sm">
            {busy === `${a.id}:vetted` ? "…" : a.badges.vetted ? "Revoke Vetted" : "Grant Vetted"}
          </button>
        )}
      </div>
      {!canApprove && a.status !== "approved" && a.status !== "rejected" && (
        <p className="hint mt-1.5">{a.status === "pending" ? "Book a call first - pending cannot be approved." : "Mark the call held to unlock approve."}</p>
      )}
    </div>
  );
}

/** The desk is a deployer tool: token creators, approved KOLs and the owner see it. Everyone else
 *  gets the way in for creators who want to be paid (apply) and nothing else. It only decides what
 *  SHOWS: every action on the desk still checks its own signature server-side. */
export default function KolPage() {
  const role = useViewerRole();
  const { isConnected } = useAccount();
  if (isConnected && !role.loaded) return <div className="mx-auto max-w-xl p-5"><Skeleton className="h-24" /></div>;
  if (seesDeployerTools(role)) return <KolDesk />;
  return (
    <div className="glass mx-auto mt-6 max-w-xl space-y-3 p-5 text-sm">
      <h1 className="font-display text-lg font-bold">KOL desk</h1>
      <p className="text-mut">
        This desk is for token deployers and approved KOLs. {isConnected ? "This wallet has not launched a token and is not an approved KOL." : "Connect the wallet you launched with."}
      </p>
      <p className="text-mut">
        Post about tokens and want to be paid for disclosed promotion? <Link href="/kol/apply" className="text-acc hover:underline">Apply as a KOL</Link>.
      </p>
    </div>
  );
}

function KolDesk() {
  const { chain } = useChain();
  const { address, isConnected } = useAccount();
  const toast = useToast();

  const [kols, setKols] = useState<KolView[] | null>(null);
  const [campaigns, setCampaigns] = useState<CampaignView[]>([]);
  const [owner, setOwner] = useState("");
  const [queue, setQueue] = useState<KolView[]>([]);
  const [mineCampaigns, setMineCampaigns] = useState<CampaignView[]>([]);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");

  const isOwner = !!(isConnected && address && owner && address.toLowerCase() === owner.toLowerCase());

  const load = useCallback(async () => {
    try {
      const d = await loadKolBrowse(chain);
      setOwner(d.owner);
      setKols(d.kols);
      setCampaigns(d.campaigns);
      setErr("");
    } catch (e: any) {
      setErr(e?.message ?? "could not load the desk");
      setKols([]);
    }
  }, [chain]);

  const loadMine = useCallback(async () => {
    if (!address) return setMineCampaigns([]);
    try {
      setMineCampaigns((await loadKolMine(address)).campaigns);
    } catch {
      /* the public half already rendered */
    }
  }, [address]);

  const loadQueue = useCallback(async () => {
    if (!isOwner) return setQueue([]);
    try {
      setQueue((await loadKolConsole()).applications);
    } catch {
      /* reviewer-only surface */
    }
  }, [isOwner]);

  useEffect(() => {
    load();
  }, [load]);
  useEffect(() => {
    loadMine();
  }, [loadMine]);
  useEffect(() => {
    loadQueue();
  }, [loadQueue]);

  const refresh = useCallback(() => {
    load();
    loadMine();
    loadQueue();
  }, [load, loadMine, loadQueue]);

  const live = useMemo(() => campaigns.filter((c) => c.phase === "live"), [campaigns]);
  const past = useMemo(() => campaigns.filter((c) => c.phase !== "live"), [campaigns]);
  const pending = queue.filter((a) => a.status === "pending" || a.status === "call-scheduled").length;

  /** Every review decision goes through here: sign the exact transition, then post it. */
  async function review(a: KolView, action: KolReviewAction, slot?: string, url?: string, note?: string) {
    if (!isOwner || !address) return;
    const slotAt = action === "schedule" ? toEpoch(slot ?? "") : 0;
    if (action === "schedule" && !(slotAt > 0)) return toast({ kind: "err", text: "Pick a call slot" });
    const key = `${a.id}:${action}`;
    setBusy(key);
    try {
      // The slot rides in the signed bytes, so this blob cannot be replayed to move the call.
      const signature = await signMessage(wagmiConfig, { message: kolReviewMessage(action, a.id, action === "schedule" ? String(slotAt) : "") });
      await submitKolReview({ id: a.id, review: action, owner: address, signature, chain, slotAt, url: url?.trim() || undefined, note: note?.trim() || undefined });
      toast({ kind: "ok", text: `Marked ${action}` });
      refresh();
    } catch (e: any) {
      toast({ kind: "err", text: e?.shortMessage ?? e?.message ?? "Failed" });
    } finally {
      setBusy("");
    }
  }

  /** Vetted, via the existing badge module - no second badge system lives here. */
  async function vetted(a: KolView, grant: boolean, note?: string) {
    if (!isOwner || !address) return;
    const key = `${a.id}:vetted`;
    setBusy(key);
    try {
      const issued = Date.now();
      const signature = await signMessage(wagmiConfig, { message: badgeMessage("vetted", a.wallet, grant, issued) });
      await submitBadgeDecision({ badge: "vetted", subject: a.wallet, grant, owner: address, signature, issued, chain, reason: note?.trim() || undefined });
      toast({ kind: "ok", text: grant ? "Vetted granted" : "Vetted revoked" });
      // The badge blob is read through a short TTL cache, so the chip can lag a beat.
      refresh();
    } catch (e: any) {
      toast({ kind: "err", text: e?.shortMessage ?? e?.message ?? "Failed" });
    } finally {
      setBusy("");
    }
  }

  return (
    <div>
      <div className="mb-1 flex flex-wrap items-center gap-2">
        <Users size={18} className="text-acc" />
        <h1 className="page-title">KOL desk</h1>
        <Link href="/kol/apply" className="btn-primary btn-sm ml-auto">
          Apply as a creator
        </Link>
      </div>
      <p className="hint mb-4 flex items-start gap-1.5">
        <Info size={11} className="mt-px shrink-0" />
        {APPROVAL_NOTE}
      </p>

      {err && (
        <div className="glass mb-4 border-danger/40 p-4 text-sm text-danger">
          {err}{" "}
          <button onClick={load} className="underline">
            Retry
          </button>
        </div>
      )}

      {/* ---- live campaigns ---- */}
      <h2 className="mb-2 font-display font-bold">
        Live campaigns {kols !== null && <span className="num text-sm font-normal text-mut">{live.length}</span>}
      </h2>
      {kols === null ? (
        <Skeleton className="h-[86px] rounded-xl" />
      ) : live.length === 0 ? (
        <div className="glass p-8 text-center text-sm text-mut">No campaigns running on this network.</div>
      ) : (
        <>
        {/* The disclosure sits with the campaigns it describes; above an empty desk it read as
            a claim about nothing in particular. */}
        <PaidPromoBanner className="mb-2" />
        <div className="grid gap-2 lg:grid-cols-2">
          {live.map((c) => (
            <CampaignCard key={c.id} c={c} />
          ))}
        </div>
        </>
      )}

      {/* ---- KOL supply deals: deployers open budgets, approved KOLs find offers (dark flag) ---- */}
      <KolMyTokens />

      {/* ---- approved creators ---- */}
      <h2 className="mb-2 mt-6 font-display font-bold">
        Approved creators {kols !== null && <span className="num text-sm font-normal text-mut">{kols.length}</span>}
      </h2>
      {kols === null ? (
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 3 }).map((_, i) => (
            // one row of placeholders at every width (a second row collapsing to the empty state was a 0.19 shift)
            <Skeleton key={i} className={i === 0 ? "h-44 rounded-xl" : i === 1 ? "hidden h-44 rounded-xl sm:block" : "hidden h-44 rounded-xl lg:block"} />
          ))}
        </div>
      ) : kols.length === 0 ? (
        <div className="glass p-8 text-center text-sm text-mut">Nobody approved yet.</div>
      ) : (
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {kols.map((k) => (
            <KolCard key={k.id} kol={k} />
          ))}
        </div>
      )}

      {/* ---- project side ---- */}
      <div className="mt-6">
        <CampaignPanel kols={kols ?? []} mineCampaigns={mineCampaigns} onDone={refresh} />
      </div>

      {/* ---- reviewer side ---- */}
      {isOwner && (
        <div className="mt-6">
          <h2 className="mb-1 font-display font-bold">
            Review queue <span className="num text-sm font-normal text-mut">{pending} open</span>
          </h2>
          {queue.length === 0 ? (
            <div className="glass p-8 text-center text-sm text-mut">No applications yet.</div>
          ) : (
            <div className="grid gap-2">
              {queue.map((a) => (
                <ReviewRow key={a.id} a={a} busy={busy} onReview={review} onVetted={vetted} />
              ))}
            </div>
          )}

          {/* Funding gate: the platform is the one that puts a paid campaign live. */}
          <h2 className="mb-1 mt-5 font-display font-bold">Campaigns waiting on funding checks</h2>
          <OwnerCampaigns owner={address!} chain={chain} onDone={refresh} />
          {/* KOL deals paid in token supply: posts to check, tranches to release, refunds (dark flag). */}
          <KolSupplyQueue />
        </div>
      )}

      {past.length > 0 && (
        <>
          <h2 className="mb-2 mt-6 font-display font-bold">Past campaigns</h2>
          <div className="grid gap-2 lg:grid-cols-2">
            {past.map((c) => (
              <CampaignCard key={c.id} c={c} />
            ))}
          </div>
        </>
      )}
    </div>
  );
}

/** Owner-only: the go-live gate. A campaign cannot be put live until the project has
 *  recorded a funding transaction - the server enforces that same rule, so this button is
 *  a convenience, not the control. */
function OwnerCampaigns({ owner, chain, onDone }: { owner: string; chain: string; onDone: () => void }) {
  const toast = useToast();
  const [rows, setRows] = useState<CampaignView[]>([]);
  const [busy, setBusy] = useState("");

  const load = useCallback(async () => {
    try {
      setRows((await loadKolConsole()).campaigns.filter((c) => c.status === "draft" || c.status === "funded"));
    } catch {
      /* nothing to review */
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);

  async function golive(c: CampaignView) {
    setBusy(c.id);
    try {
      const signature = await signMessage(wagmiConfig, { message: campaignActionMessage("golive", c.id, "") });
      await campaignAct({ id: c.id, act: "golive", signer: owner, signature, chain });
      toast({ kind: "ok", text: "Campaign live" });
      await load();
      onDone();
    } catch (e: any) {
      toast({ kind: "err", text: e?.shortMessage ?? e?.message ?? "Failed" });
    } finally {
      setBusy("");
    }
  }

  if (rows.length === 0) return <div className="glass p-8 text-center text-sm text-mut">Nothing waiting.</div>;
  return (
    <div className="grid gap-2">
      {rows.map((c) => (
        <CampaignCard
          key={c.id}
          c={c}
          actions={
            <div className="flex flex-wrap items-center gap-2 border-t border-white/[0.06] pt-2.5">
              <button onClick={() => golive(c)} disabled={busy !== "" || c.status !== "funded"} className="btn-primary btn-sm">
                {busy === c.id ? "…" : "Put live"}
              </button>
              <span className="hint">
                {c.status === "funded" ? "Check the funding tx above before you sign." : "No funding recorded - the project has to do that first."}
              </span>
            </div>
          }
        />
      ))}
    </div>
  );
}
