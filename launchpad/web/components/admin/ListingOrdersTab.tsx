"use client";
// /dev/admin, Get listed: the owner's queue of paid listing orders (lib/server/listing/orders.ts).
// Reading the queue needs a fresh owner signature (orders carry the creators' contacts); every
// change is its own signed message binding the order, the site, the new state and the note:
// a site's outcome, an add-on bought (with its receipt), or a refund paid (with its tx).
import { useState } from "react";
import { useAccount } from "wagmi";
import { signMessage } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { withBase } from "@/lib/basePath";
import { getChain } from "@/lib/chains";
import { shortAddr, fmtUsd } from "@/lib/format";
import { ownerListMessage, ownerSiteMessage, refundDueUsd, type SiteState } from "@/lib/listing/order";
import { packageText, type SitePackage } from "@/lib/listing/package";
import { siteById, type SiteId } from "@/lib/listing/sites";
import { ConnectWallet } from "@/components/ConnectWallet";
import { useToast } from "@/components/Toast";
import type { ListingOrder } from "@/lib/server/listing/orders";

const STATES: SiteState[] = ["needs_creator", "ready", "submitted", "listed", "rejected", "not_eligible", "failed_ours"];

async function post<T>(body: unknown): Promise<T> {
  const r = await fetch(withBase("/api/listing"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), cache: "no-store" });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j?.error) throw new Error(j?.error ?? `request failed (${r.status})`);
  return j as T;
}

const txHref = (o: ListingOrder) => {
  if (o.family === "starknet") return `https://voyager.online/tx/${o.payment.txHash}`;
  try {
    const ex = getChain(o.chain).explorer;
    return ex ? `${ex}/tx/${o.payment.txHash}` : undefined;
  } catch {
    return undefined;
  }
};

export function ListingOrdersTab() {
  const { address, isConnected } = useAccount();
  const toast = useToast();
  const [orders, setOrders] = useState<ListingOrder[] | null>(null);
  const [open, setOpen] = useState<"open" | "all">("open");
  const [busy, setBusy] = useState("");
  const [pk, setPk] = useState<Record<string, SitePackage[]>>({});
  const loadPk = (id: string) =>
    fetch(withBase(`/api/listing?action=packages&id=${encodeURIComponent(id)}`), { cache: "no-store" })
      .then((r) => r.json()).then((j: { packages?: SitePackage[]; error?: string }) => { if (j.error) throw new Error(j.error); setPk((x) => ({ ...x, [id]: j.packages ?? [] })); })
      .catch((e: Error) => toast({ kind: "err", text: e.message }));
  const [edit, setEdit] = useState<Record<string, { state?: SiteState; note?: string }>>({});

  async function load() {
    if (!address) return;
    setBusy("list");
    try {
      const issuedAt = Math.floor(Date.now() / 1000);
      const signature = await signMessage(wagmiConfig, { message: ownerListMessage(issuedAt) });
      const j = await post<{ orders: ListingOrder[] }>({ action: "list", owner: address, issuedAt, signature });
      setOrders(j.orders);
    } catch (e) {
      toast({ kind: "err", text: (e as Error).message });
    } finally {
      setBusy("");
    }
  }

  /** Sign and record one change; the server answers with the updated public order. */
  async function act(o: ListingOrder, site: string, state: string, note: string, refund = false) {
    if (!address) return;
    const key = `${o.id}:${site}`;
    setBusy(key);
    try {
      const signature = await signMessage(wagmiConfig, { message: ownerSiteMessage(o.id, site, state, note) });
      const upd = await post<Omit<ListingOrder, "details">>(refund
        ? { action: "refund", id: o.id, txHash: note, owner: address, signature }
        : { action: "site", id: o.id, site, state, note, owner: address, signature });
      setOrders((xs) => xs?.map((x) => (x.id === o.id ? { ...x, ...upd, details: x.details } : x)) ?? null);
      setEdit((e) => ({ ...e, [key]: {} }));
      toast({ kind: "ok", text: "Recorded" });
    } catch (e) {
      toast({ kind: "err", text: (e as Error).message });
    } finally {
      setBusy("");
    }
  }

  const copy = (s: string) => navigator.clipboard?.writeText(s).then(() => toast({ kind: "ok", text: "Copied" }), () => {});
  const shown = (orders ?? []).filter((o) => open === "all" || !(o.status === "done" || o.status === "refunded"));

  return (
    <div className="glass space-y-3 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="label">Get listed orders</div>
          <p className="text-[12px] text-mut">Paid listing tasks: send what is ready, buy paid add-ons, record outcomes and refunds.</p>
        </div>
        <div className="flex items-center gap-2">
          <div className="seg">
            {(["open", "all"] as const).map((f) => (
              <button key={f} type="button" className="seg-btn" aria-pressed={open === f} onClick={() => setOpen(f)}>{f === "open" ? "Open" : "All"}</button>
            ))}
          </div>
          {isConnected ? (
            <button type="button" className="btn-primary btn-sm" disabled={busy === "list"} onClick={load}>{busy === "list" ? "Sign…" : orders ? "Reload" : "Load (sign)"}</button>
          ) : (
            <ConnectWallet />
          )}
        </div>
      </div>

      {orders && shown.length === 0 && <p className="text-[12px] text-mut">No {open === "open" ? "open " : ""}orders.</p>}

      {shown.map((o) => {
        const pkgs = pk[o.id] ?? [];
        const refund = refundDueUsd({
          baseUsd: o.baseUsd, addons: o.addons,
          sites: Object.entries(o.sites).map(([s, r]) => ({ site: s as SiteId, state: r!.state, applied: (o.picked ?? []).includes(s as SiteId) })),
          confirmedAt: o.createdAt, deliveredAt: o.deliveredAt, nowSec: Math.floor(Date.now() / 1000),
        });
        return (
          <details key={o.id} className="rounded-xl border border-white/10 bg-black/20 p-3 text-[12px]" onToggle={(ev) => { if ((ev.target as HTMLDetailsElement).open && !pk[o.id]) loadPk(o.id); }}>
            <summary className="cursor-pointer">
              <span className="font-semibold text-fg">{o.tokenSymbol}</span> <span className="text-mut">{o.chain} · {fmtUsd(o.payment.usd)} · {o.status} · {new Date(o.createdAt * 1000).toISOString().slice(0, 16).replace("T", " ")}</span>
            </summary>
            <div className="mt-2 space-y-1 text-mut">
              <div>Token <span className="font-mono text-fg">{o.token}</span> <button type="button" className="btn-ghost btn-sm" onClick={() => copy(o.token)}>Copy</button></div>
              <div>Creator <span className="font-mono text-fg">{shortAddr(o.creator)}</span> · Paid <a className="underline" href={txHref(o)} target="_blank" rel="noreferrer">{o.payment.amount} USDC</a></div>
              <div>Contact {o.details.contactEmail || "-"} · {o.details.contactTelegram || "-"} <span className="text-[10px]">(packages show these as placeholders: paste them in)</span></div>
            </div>

            <div className="mt-3 space-y-2">
              {Object.entries(o.sites).map(([site, r]) => {
                const key = `${o.id}:${site}`;
                const e = edit[key] ?? {};
                const pkg = pkgs.find((p) => p.site === site);
                return (
                  <div key={site} className="rounded-lg border border-white/[0.06] p-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-fg">{siteById(site as SiteId).name}{(o.picked ?? []).includes(site as SiteId) ? "" : " (tracked)"}</span>
                      <span className="text-mut">{r!.state}{r!.note ? ` · ${r!.note}` : ""}</span>
                    </div>
                    {pkg && (
                      <div className="mt-1 flex gap-2">
                        <button type="button" className="btn-ghost btn-sm" onClick={() => copy(packageText(pkg))}>Copy package</button>
                        <a className="btn-ghost btn-sm" href={pkg.url} target="_blank" rel="noreferrer">Open site</a>
                      </div>
                    )}
                    <div className="mt-1 flex flex-wrap gap-2">
                      <select className="input w-auto text-xs" value={e.state ?? ""} onChange={(ev) => setEdit((x) => ({ ...x, [key]: { ...e, state: ev.target.value as SiteState } }))}>
                        <option value="">Set state…</option>
                        {STATES.map((s) => <option key={s} value={s}>{s}</option>)}
                      </select>
                      <input className="input flex-1 text-xs" placeholder="Note / reason / reference" value={e.note ?? ""} onChange={(ev) => setEdit((x) => ({ ...x, [key]: { ...e, note: ev.target.value } }))} />
                      <button type="button" className="btn-ghost btn-sm" disabled={!e.state || busy === key} onClick={() => act(o, site, e.state!, (e.note ?? "").trim())}>{busy === key ? "Sign…" : "Save"}</button>
                    </div>
                  </div>
                );
              })}

              {o.addons.map((a) => {
                const key = `${o.id}:addon:${a.id}`;
                const e = edit[key] ?? {};
                return (
                  <div key={a.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-white/[0.06] p-2">
                    <span className="text-fg">{a.label}</span>
                    <span className="text-mut">site {fmtUsd(a.costUsd)} · {a.purchased ? `bought (${a.ref})` : "to buy"}</span>
                    {!a.purchased && (
                      <>
                        <input className="input flex-1 text-xs" placeholder="Receipt / order id" value={e.note ?? ""} onChange={(ev) => setEdit((x) => ({ ...x, [key]: { note: ev.target.value } }))} />
                        <button type="button" className="btn-ghost btn-sm" disabled={(e.note ?? "").trim().length < 3 || busy === key} onClick={() => act(o, `addon:${a.id}`, "submitted", (e.note ?? "").trim())}>Mark bought</button>
                      </>
                    )}
                  </div>
                );
              })}

              {refund.usd > 0 && o.status !== "refunded" && (
                <div className="rounded-lg border border-warn/30 p-2">
                  <div className="text-warn">Refund due {fmtUsd(refund.usd)} to {shortAddr(o.creator)}: {refund.reasons.join("; ")}</div>
                  <div className="mt-1 flex gap-2">
                    <input className="input flex-1 font-mono text-xs" placeholder="0x… refund tx hash" value={edit[`${o.id}:refund`]?.note ?? ""} onChange={(ev) => setEdit((x) => ({ ...x, [`${o.id}:refund`]: { note: ev.target.value.trim() } }))} />
                    <button type="button" className="btn-ghost btn-sm" disabled={!/^0x[0-9a-fA-F]{1,64}$/.test(edit[`${o.id}:refund`]?.note ?? "") || busy === `${o.id}:refund`}
                      onClick={() => act(o, "refund", "refunded", edit[`${o.id}:refund`]!.note!, true)}>Record refund</button>
                  </div>
                </div>
              )}
              {o.refund && <div className="text-mut">Refunded {fmtUsd(o.refund.usd)} ({o.refund.txHash})</div>}

              <details className="text-mut">
                <summary className="cursor-pointer">History</summary>
                {o.events.map((ev, i) => <div key={i}>{new Date(ev.at * 1000).toISOString().slice(0, 16).replace("T", " ")} · {ev.text}</div>)}
              </details>
            </div>
          </details>
        );
      })}
    </div>
  );
}
