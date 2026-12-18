"use client";
// Create page → Advanced → "Keep supply aside" (Arc launcher). The passkey only unlocks the
// EDITOR; what gets kept aside is always disclosed: `SupplyAsideSummary` sits beside the launch
// button for anyone looking at the draft, and every allocation is emitted on chain.
import { useState } from "react";
import { withBase } from "@/lib/basePath";
import {
  ARC_ALLOC_DEFAULT_CAP_BPS, ARC_ALLOC_MAX, arcAllocTotalBps, describeArcLock, fmtAllocPct,
  type ArcAllocation, type ArcAllocationDraft, type ArcAllocationPermit, parsePermitJson,
} from "@/lib/arcAllocations";
import { RecipientCheck } from "@/components/RecipientCheck";
import { DurationSelect } from "@/components/DurationSelect";
import { daysText, isoDay, presetUnlockDay, resolveDuration, valueFromDays, type DurationValue } from "@/lib/duration";

const blank = (): ArcAllocationDraft => ({ recipient: "", pct: "", lock: "none", cliffDate: "", durationDays: "" });

/** Ask the server whether the passkey is right (no signature is made for this). */
export async function checkSupplyAsidePasskey(passkey: string, creator?: string): Promise<"ok" | "refused" | "limited" | "off"> {
  const r = await fetch(withBase("/api/launch/allocation-permit"), {
    method: "POST", headers: { "content-type": "application/json" }, cache: "no-store",
    body: JSON.stringify({ passkey, check: true, ...(creator ? { creator } : {}) }),
  }).catch(() => null);
  if (!r) return "refused";
  return r.ok ? "ok" : r.status === 429 ? "limited" : r.status === 503 ? "off" : "refused";
}

/** The permit, fetched right before the launch is signed (lib/client/arcLaunch.ts calls this). */
export async function fetchSupplyAsidePermit(passkey: string, q: { creator: string; allocations: ArcAllocation[]; name: string; symbol: string; deadline: bigint }): Promise<ArcAllocationPermit> {
  const salt = `0x${Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("")}`;
  const r = await fetch(withBase("/api/launch/allocation-permit"), {
    method: "POST", headers: { "content-type": "application/json" }, cache: "no-store",
    body: JSON.stringify({
      passkey, chainId: 5042, creator: q.creator, name: q.name, symbol: q.symbol, tokenSalt: salt, deadline: q.deadline.toString(),
      allocations: q.allocations.map((a) => ({ recipient: a.recipient, bps: a.bps, lock: a.lock, cliff: a.cliff.toString(), duration: a.duration.toString() })),
    }),
  });
  if (r.status === 429) throw new Error("Too many passkey attempts - wait 15 minutes and try again.");
  if (!r.ok) throw new Error("The allocation permit was refused. Unlock again with the passkey and retry.");
  return parsePermitJson(await r.json());
}

export function KeepSupplyAside({
  drafts, setDrafts, unlocked, onUnlocked, creator, capBps = ARC_ALLOC_DEFAULT_CAP_BPS, error,
}: {
  drafts: ArcAllocationDraft[];
  setDrafts: (d: ArcAllocationDraft[]) => void;
  unlocked: boolean;
  onUnlocked: (passkey: string) => void;
  creator?: string;
  capBps?: number;
  error?: string;
}) {
  const [passkey, setPasskey] = useState("");
  const [state, setState] = useState<"idle" | "checking" | "refused" | "limited" | "off">("idle");
  const edit = (i: number, patch: Partial<ArcAllocationDraft>) => setDrafts(drafts.map((d, k) => (k === i ? { ...d, ...patch } : d)));
  // Dropdown picks per row, so "Custom" stays open while typing; the draft still holds the same
  // yyyy-mm-dd unlock day and day count it always did (lib/arcAllocations parses those).
  const [picks, setPicks] = useState<Record<string, DurationValue>>({});
  const unlockPick = (i: number, d: ArcAllocationDraft): DurationValue => picks[`u${i}`] ?? (d.cliffDate ? { kind: "custom-date", date: d.cliffDate } : { kind: "preset", days: 180 });
  const lengthPick = (i: number, d: ArcAllocationDraft): DurationValue => picks[`l${i}`] ?? valueFromDays(Number(d.durationDays || 365), { maxDays: 9999 });
  const pickUnlock = (i: number) => (v: DurationValue) => {
    setPicks((p) => ({ ...p, [`u${i}`]: v }));
    const at = resolveDuration(v, { baseSec: Math.floor(Date.now() / 1000), presetAt: "utc-midnight" }).unlockAt;
    edit(i, { cliffDate: at ? isoDay(at) : "" });
  };
  const pickLength = (i: number) => (v: DurationValue) => { setPicks((p) => ({ ...p, [`l${i}`]: v })); edit(i, { durationDays: daysText(v) }); };

  if (!unlocked) {
    return (
      <div className="space-y-2">
        <p className="text-[12px] leading-relaxed text-mut">
          Keep part of the supply out of the pool for a team, treasury, airdrop or marketing wallet - unlocked, locked to a date, or vesting.
          Up to {fmtAllocPct(capBps)} of supply. Turning this on needs the platform passkey; what you keep aside is shown publicly before anyone buys.
        </p>
        <form
          className="flex gap-2"
          onSubmit={async (e) => {
            e.preventDefault();
            if (!passkey) return;
            setState("checking");
            const r = await checkSupplyAsidePasskey(passkey, creator);
            if (r === "ok") { onUnlocked(passkey); setPasskey(""); setState("idle"); } else setState(r);
          }}
        >
          <input type="password" autoComplete="off" className="input min-w-0 flex-1 py-1.5 text-sm" placeholder="Passkey" aria-label="Supply-aside passkey" value={passkey} onChange={(e) => setPasskey(e.target.value)} />
          <button type="submit" className="btn-primary shrink-0 rounded-lg px-3 py-1.5 text-sm" disabled={!passkey || state === "checking"}>{state === "checking" ? "Checking…" : "Unlock"}</button>
        </form>
        {state === "refused" && <p className="text-[11px] text-warn">Passkey not accepted.</p>}
        {state === "limited" && <p className="text-[11px] text-warn">Too many attempts - wait 15 minutes.</p>}
        {state === "off" && <p className="text-[11px] text-warn">Keeping supply aside isn&apos;t configured on this deployment.</p>}
      </div>
    );
  }

  const shown = drafts.length ? drafts : [];
  const total = shown.reduce((s, d) => s + (Number(d.pct) || 0), 0);
  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between text-[11px] text-mut">
        <span>Wallets ({shown.length}/{ARC_ALLOC_MAX}) · % of total supply</span>
        <span className={total * 100 > capBps ? "text-warn" : "text-fg"}>{total.toFixed(2).replace(/\.00$/, "")}% of {fmtAllocPct(capBps)}</span>
      </div>
      {shown.map((d, i) => (
        <div key={i} className="space-y-1.5 rounded-xl border border-white/[0.08] p-2">
          <div className="flex gap-2">
            <input className="input min-w-0 flex-1 py-1.5 font-mono text-xs" placeholder="0x… wallet" aria-label={`Allocation ${i + 1} wallet`} value={d.recipient} onChange={(e) => edit(i, { recipient: e.target.value.trim() })} />
            <input className="input w-20 py-1.5 text-right text-xs" inputMode="decimal" placeholder="%" aria-label={`Allocation ${i + 1} percent of supply`} value={d.pct} onChange={(e) => edit(i, { pct: e.target.value.trim() })} />
            <button type="button" className="shrink-0 rounded-lg border border-line px-2 text-xs text-mut transition hover:text-fg" aria-label={`Remove allocation ${i + 1}`} onClick={() => { setPicks({}); setDrafts(drafts.filter((_, k) => k !== i)); }}>×</button>
          </div>
          <RecipientCheck addresses={[d.recipient]} chainId={5042} />
          <div className="flex flex-wrap items-start gap-2 text-xs">
            <select className="input w-auto py-1 text-xs" aria-label={`Allocation ${i + 1} lock`} value={d.lock} onChange={(e) => {
              const lock = e.target.value as ArcAllocationDraft["lock"];
              // Fill what the dropdown shows by default, so the draft never hides a blank field behind it.
              setPicks((p) => { const n = { ...p }; delete n[`u${i}`]; delete n[`l${i}`]; return n; });
              edit(i, lock === "cliff" ? { lock, cliffDate: presetUnlockDay(Math.floor(Date.now() / 1000), 180) } : lock === "linear" ? { lock, cliffDate: "", durationDays: d.durationDays || "365" } : { lock });
            }}>
              <option value="none">Unlocked</option>
              <option value="cliff">Locked until a date</option>
              <option value="linear">Vesting</option>
            </select>
            {d.lock === "cliff" && (
              <DurationSelect className="w-44" compact label={`Allocation ${i + 1} locked for`} value={unlockPick(i, d)} onChange={pickUnlock(i)} custom="date" presetAt="utc-midnight" />
            )}
            {d.lock === "linear" && (
              <label className="flex items-center gap-1 text-mut">
                starts
                <input type="date" className="input w-auto py-1 text-xs" aria-label={`Allocation ${i + 1} vesting start date`} value={d.cliffDate} onChange={(e) => edit(i, { cliffDate: e.target.value })} />
              </label>
            )}
            {d.lock === "linear" && (
              <div className="flex items-start gap-1 text-mut">
                <span className="pt-1.5">over</span>
                <DurationSelect className="w-40" compact label={`Allocation ${i + 1} vesting length`} value={lengthPick(i, d)} onChange={pickLength(i)} maxDays={9999} custom="days" summary="length" />
              </div>
            )}
          </div>
        </div>
      ))}
      {shown.length < ARC_ALLOC_MAX && (
        <button type="button" className="w-full rounded-xl border border-dashed border-line py-1.5 text-xs text-mut transition hover:text-fg" onClick={() => setDrafts([...drafts, blank()])}>
          + Add a wallet
        </button>
      )}
      {error && <p className="text-[11px] text-warn">{error}</p>}
      <p className="text-[11px] leading-relaxed text-mut">
        Locked and vesting shares sit in the allocation vault; only that wallet can claim them, on schedule. Nothing here is exempt from the token&apos;s tax or limits, and none of it touches the locked LP.
      </p>
    </div>
  );
}

/** Public disclosure beside the launch button: every allocation, its share and its lock. */
export function SupplyAsideSummary({ allocations, nowSec }: { allocations: ArcAllocation[]; nowSec: bigint }) {
  if (!allocations.length) return null;
  const total = arcAllocTotalBps(allocations);
  return (
    <div className="rounded-xl border border-warn/30 bg-warn/[0.05] px-3 py-2 text-[11px] leading-relaxed" aria-label="Supply kept aside">
      <div className="mb-1 flex items-center justify-between font-medium text-fg">
        <span>Supply kept aside</span>
        <span className="font-mono">{fmtAllocPct(total)} · {fmtAllocPct(10_000 - total)} to the pool</span>
      </div>
      <ul className="space-y-0.5 text-mut">
        {allocations.map((a) => (
          <li key={a.recipient} className="flex flex-wrap justify-between gap-x-2">
            <span className="font-mono text-fg">{a.recipient.slice(0, 6)}…{a.recipient.slice(-4)} · {fmtAllocPct(a.bps)}</span>
            <span>{describeArcLock(a, nowSec)}</span>
          </li>
        ))}
      </ul>
      <p className="mt-1 text-mut">Shown publicly on the token page and on chain. Buyers see this before they buy.</p>
    </div>
  );
}
