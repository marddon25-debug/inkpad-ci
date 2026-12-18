"use client";
import { useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { getAddress } from "viem";
import { useAccount } from "wagmi";
import { signMessage } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { useChain } from "@/components/ChainProvider";
import { usePoll } from "@/lib/client/poll";
import { withBase } from "@/lib/basePath";
import { Skeleton } from "@/components/ui";
import { Check, Close, Info, Lock, Refresh, ExternalLink, ShieldCheck } from "@/components/icons";
import { shortAddr, timeAgo } from "@/lib/format";
import type { DappListItem, DappStatus, Fingerprint } from "@/lib/server/dappRegistry";

/**
 * dApp source-integrity monitor.
 *
 * A dApp applies with its contract, the platform approves it, and the approval is pinned
 * to a fingerprint of what was actually deployed. Every re-check compares the chain to
 * that pin and fails the badge on its own if anything moved.
 *
 * The message builders below MIRROR lib/server/dappRegistry.ts byte for byte. They cannot
 * be imported (that module is server-only), so a one-character drift here makes every
 * submission 403.
 */
const applyMessage = (chain: string, contract: string, applicant: string) =>
  `0xvault.fun dapp application\nchain: ${chain}\ncontract: ${getAddress(contract)}\napplicant: ${getAddress(applicant)}`;
const reviewMessage = (id: string, decision: "approve" | "reject", codeHash: string, issued: number) =>
  `0xvault.fun dapp review\nid: ${id}\ndecision: ${decision}\ncode: ${codeHash}\nissued: ${issued}`;

async function post(body: any): Promise<any> {
  const r = await fetch(withBase("/api/dapp"), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error ?? `request failed (${r.status})`);
  return j;
}

const STATUS: Record<DappStatus, { label: string; cls: string; Icon: (p: any) => JSX.Element }> = {
  approved: { label: "Approved", cls: "chip-ok", Icon: Check },
  failed: { label: "Code changed", cls: "chip-bad", Icon: Close },
  pending: { label: "Pending", cls: "chip-warn", Icon: Info },
  rejected: { label: "Rejected", cls: "chip-mut", Icon: Close },
};

export default function DappsPage() {
  const { chain, cfg } = useChain();
  const { address, isConnected } = useAccount();
  const q = usePoll<{ dapps: DappListItem[]; owner: string }>(withBase(`/api/dapp?chain=${chain}`), { every: 20000, persist: true });
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [ok, setOk] = useState("");

  const dapps = q.data?.dapps ?? [];
  const isOwner = !!address && !!q.data?.owner && address.toLowerCase() === q.data.owner.toLowerCase();

  const run = async (tag: string, fn: () => Promise<string>) => {
    setBusy(tag);
    setErr("");
    setOk("");
    try {
      setOk(await fn());
      await q.refresh();
    } catch (e: any) {
      setErr(String(e?.message ?? e).slice(0, 200));
    } finally {
      setBusy("");
    }
  };

  const decide = (d: DappListItem, decision: "approve" | "reject") =>
    run(`${decision}:${d.id}`, async () => {
      const codeHash = d.current?.codeHash ?? "none";
      const issued = Date.now();
      const signature = await signMessage(wagmiConfig, { message: reviewMessage(d.id, decision, codeHash, issued) });
      await post({ action: "decide", id: d.id, decision, codeHash, signature, issued });
      return decision === "approve" ? "Approved and fingerprint pinned." : "Rejected.";
    });

  const recheck = (d: DappListItem) =>
    run(`recheck:${d.id}`, async () => {
      const r = await post({ action: "recheck", id: d.id });
      return r?.dapp?.status === "failed" ? "Fingerprint moved - approval failed." : "Fingerprint still matches.";
    });

  return (
    <div className="mx-auto w-full max-w-5xl space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="page-title">dApp monitor</h1>
        </div>
        <div className="flex gap-2">
          <Link href="/scan" className="btn-ghost btn-sm">
            Token scan
          </Link>
          <button
            className="btn-ghost btn-sm"
            disabled={busy === "sweep"}
            onClick={() => run("sweep", async () => `Re-checked ${(await post({ action: "sweep" })).checked}.`)}
          >
            <Refresh size={12} /> Re-check all
          </button>
        </div>
      </header>

      {(err || ok) && (
        <div className={clsx("glass p-3 text-sm", err ? "border-danger/40 text-danger" : "border-up/40 text-up")}>{err || ok}</div>
      )}

      <ApplyForm chain={chain} applicant={address} connected={isConnected} onDone={() => q.refresh()} />

      {q.loading && !dapps.length ? (
        <div className="space-y-2">
          {Array.from({ length: 3 }, (_, i) => (
            <Skeleton key={i} className="h-24 w-full" />
          ))}
        </div>
      ) : dapps.length === 0 ? (
        <div className="glass p-8 text-center">
          <ShieldCheck size={22} className="mx-auto text-mut" />
          <p className="mt-2 text-sm font-semibold">No applications on {cfg.label}</p>
        </div>
      ) : (
        <div className="space-y-2">
          {dapps.map((d) => (
            <Card
              key={d.id}
              d={d}
              explorer={cfg.explorer}
              isOwner={isOwner}
              busy={busy}
              onDecide={decide}
              onRecheck={recheck}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function Card({
  d,
  explorer,
  isOwner,
  busy,
  onDecide,
  onRecheck,
}: {
  d: DappListItem;
  explorer?: string;
  isOwner: boolean;
  busy: string;
  onDecide: (d: DappListItem, decision: "approve" | "reject") => void;
  onRecheck: (d: DappListItem) => void;
}) {
  const [open, setOpen] = useState(false);
  const s = STATUS[d.status];
  const fp = d.current ?? d.approved;

  return (
    <div className={clsx("glass p-4", d.status === "failed" && "border-danger/40")}>
      <div className="flex flex-wrap items-center gap-2">
        <span className={s.cls}>
          <s.Icon size={11} /> {s.label}
        </span>
        <span className="truncate font-display text-sm font-bold">{d.name}</span>
        {d.flagged && <span className="chip-bad">on drainer list</span>}
        {fp?.proxy && <span className="chip-warn">{fp.proxyKind}</span>}
        <span className="hint ml-auto shrink-0">
          {d.checkedAgo >= 0 ? `checked ${d.checkedAgo < 60 ? `${d.checkedAgo}s` : `${Math.round(d.checkedAgo / 60)}m`} ago` : "never checked"}
        </span>
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
        <a
          href={explorer ? `${explorer}/address/${d.address}` : undefined}
          target="_blank"
          rel="noopener noreferrer"
          className="num inline-flex items-center gap-1 text-acc hover:brightness-125"
        >
          {shortAddr(d.address)} <ExternalLink size={10} />
        </a>
        {d.url && (
          <a href={d.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-mut hover:text-fg">
            {d.url.replace(/^https:\/\//, "").slice(0, 40)} <ExternalLink size={10} />
          </a>
        )}
        <span className="hint">applied {timeAgo(Math.floor(d.appliedAt / 1000))}</span>
      </div>

      {d.description && <p className="hint mt-1.5">{d.description}</p>}

      {d.status === "failed" && d.changes?.length ? (
        <ul className="mt-2 space-y-1 text-[11px] text-danger">
          {d.changes.map((ch) => (
            <li key={ch} className="flex items-start gap-1.5">
              <Close size={11} className="mt-px shrink-0" />
              {ch}
            </li>
          ))}
        </ul>
      ) : null}

      <div className="mt-3 flex flex-wrap gap-2">
        <button className="btn-ghost btn-sm" onClick={() => setOpen((v) => !v)}>
          {open ? "Hide fingerprint" : "Fingerprint"}
        </button>
        {(d.status === "approved" || d.status === "failed") && (
          <button className="btn-ghost btn-sm" disabled={busy === `recheck:${d.id}`} onClick={() => onRecheck(d)}>
            <Refresh size={12} /> {busy === `recheck:${d.id}` ? "Checking" : "Re-check"}
          </button>
        )}
        {isOwner && d.status !== "approved" && (
          <button className="btn-primary btn-sm" disabled={busy === `approve:${d.id}`} onClick={() => onDecide(d, "approve")}>
            <Lock size={12} /> {busy === `approve:${d.id}` ? "Signing" : "Approve + pin"}
          </button>
        )}
        {isOwner && d.status === "pending" && (
          <button className="btn-ghost btn-sm" disabled={busy === `reject:${d.id}`} onClick={() => onDecide(d, "reject")}>
            Reject
          </button>
        )}
      </div>

      {open && fp && <Print approved={d.approved} now={fp} explorer={explorer} />}
    </div>
  );
}

function Print({ approved, now, explorer }: { approved?: Fingerprint; now: Fingerprint; explorer?: string }) {
  const rows: { k: string; pinned: string; live: string }[] = [
    { k: "Code hash", pinned: short(approved?.codeHash), live: short(now.codeHash) },
    { k: "Code size", pinned: approved ? `${approved.codeSize}b` : "-", live: `${now.codeSize}b` },
    { k: "Implementation", pinned: short(approved?.implementation), live: short(now.implementation) },
    { k: "Impl code", pinned: short(approved?.implCodeHash), live: short(now.implCodeHash) },
    { k: "Proxy admin", pinned: short(approved?.admin), live: short(now.admin) },
    { k: "Beacon", pinned: short(approved?.beacon), live: short(now.beacon) },
    { k: "Source", pinned: approved ? (approved.sourceVerified ? (approved.sourceMatch ?? "verified") : "unverified") : "-", live: now.sourceVerified ? (now.sourceMatch ?? "verified") : "unverified" },
    { k: "Source hash", pinned: short(approved?.sourceHash), live: short(now.sourceHash) },
    { k: "Entry points", pinned: approved ? String(approved.selectors.length) : "-", live: String(now.selectors.length) },
  ];
  return (
    <div className="mt-3 border-t border-white/[0.06] pt-3">
      <div className="grid grid-cols-[minmax(0,1fr)_auto_auto] gap-x-3 gap-y-1 text-[11px]">
        <span className="label">Field</span>
        <span className="label text-right">Pinned</span>
        <span className="label text-right">Live</span>
        {rows.map((r) => {
          const moved = approved && r.pinned !== "-" && r.pinned !== r.live;
          return (
            <span key={r.k} className="contents">
              <span className="text-mut">{r.k}</span>
              <span className="num text-right text-mut">{r.pinned}</span>
              <span className={clsx("num text-right font-semibold", moved ? "text-danger" : "text-fg")}>{r.live}</span>
            </span>
          );
        })}
      </div>
      {now.implementation && (
        <p className="hint mt-2">
          An upgrade moves the implementation slot, not the proxy&apos;s own bytecode. Pinned:{" "}
          {explorer ? (
            <a href={`${explorer}/address/${now.implementation}`} target="_blank" rel="noopener noreferrer" className="num text-acc">
              {shortAddr(now.implementation)}
            </a>
          ) : (
            <span className="num">{shortAddr(now.implementation)}</span>
          )}
          .
        </p>
      )}
      {!approved && <p className="hint mt-2">Nothing pinned until approval.</p>}
    </div>
  );
}

const short = (v?: string | null): string => (!v ? "-" : v.length > 20 ? `${v.slice(0, 8)}..${v.slice(-4)}` : v);

function ApplyForm({
  chain,
  applicant,
  connected,
  onDone,
}: {
  chain: string;
  applicant?: string;
  connected: boolean;
  onDone: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ address: "", name: "", url: "", description: "" });
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");

  const set = (k: keyof typeof f) => (e: React.ChangeEvent<HTMLInputElement>) => setF((s) => ({ ...s, [k]: e.target.value }));

  const submit = async () => {
    setBusy(true);
    setErr("");
    setMsg("");
    try {
      if (!connected || !applicant) throw new Error("connect the wallet that owns this contract");
      if (!/^0x[0-9a-fA-F]{40}$/.test(f.address.trim())) throw new Error("a valid contract address is required");
      const address = getAddress(f.address.trim());
      const signature = await signMessage(wagmiConfig, { message: applyMessage(chain, address, getAddress(applicant)) });
      await post({ action: "apply", chain, address, applicant, name: f.name, url: f.url, description: f.description, signature });
      setMsg("Submitted. The platform reviews it and pins the fingerprint on approval.");
      setF({ address: "", name: "", url: "", description: "" });
      onDone();
    } catch (e: any) {
      setErr(String(e?.message ?? e).slice(0, 200));
    } finally {
      setBusy(false);
    }
  };

  if (!open) {
    return (
      <button className="btn-ghost w-full" onClick={() => setOpen(true)}>
        Apply for monitoring
      </button>
    );
  }

  return (
    <div className="glass space-y-3 p-4">
      <div className="flex items-center justify-between">
        <span className="label">Apply</span>
        <button className="hint hover:text-fg" onClick={() => setOpen(false)}>
          close
        </button>
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        <input className="input font-mono text-xs" placeholder="Contract 0x..." value={f.address} onChange={set("address")} spellCheck={false} />
        <input className="input" placeholder="dApp name" value={f.name} onChange={set("name")} maxLength={60} />
        <input className="input" placeholder="https://your.app" value={f.url} onChange={set("url")} maxLength={200} />
        <input className="input" placeholder="What it does" value={f.description} onChange={set("description")} maxLength={300} />
      </div>
      <p className="hint">
        On approval we pin the runtime bytecode hash, the EIP-1967 implementation, beacon and admin slots, the
        implementation&apos;s own code hash and the Sourcify match. Any of those moving fails the badge automatically.
      </p>
      {err && <p className="text-xs text-danger">{err}</p>}
      {msg && <p className="text-xs text-up">{msg}</p>}
      <button className="btn-primary w-full" disabled={busy} onClick={submit}>
        {busy ? "Signing" : connected ? "Sign and submit" : "Connect a wallet"}
      </button>
    </div>
  );
}
