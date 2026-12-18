"use client";
// "Get listed" on a token's page, creator only. One server read fills everything from the chain;
// picking sites / boosts is computed here instantly (the pure lib/listing/* the server also runs).
// Paying re-drafts once on the server, which re-checks the price, the package digest and that
// nothing is ordered twice, then verifies the payment on-chain (lib/server/listing/orders.ts).
import { useCallback, useEffect, useMemo, useState } from "react";
import { useWallets } from "@/lib/client/wallets/useWallets";
import { useToast } from "../Toast";
import { Copy, Close } from "../icons";
import { fmtUsd } from "@/lib/format";
import { canon } from "@/lib/kycApply";
import { CREATOR_FIELDS, buildAll, cleanDetails, merge, LABEL, packageText, type CreatorDetails, type SitePackage } from "@/lib/listing/package";
import { ADDONS, siteById, type SiteId } from "@/lib/listing/sites";
import { addonPriceUsd, applicationsUsd } from "@/lib/listing/order";
import { listingAgent, listingDraft, listingOrder, listingOrders, listingPackages, payListingEvm, type ListingDraft, type ListingOrderView } from "@/lib/client/listing";

const STATE_TEXT: Record<string, string> = {
  pending: "Queued", auto: "Auto", ready: "We send", needs_creator: "Ready to send", submitted: "Submitted", listed: "Listed",
  rejected: "Rejected", not_eligible: "Not eligible yet", unsupported: "-", failed_ours: "Refundable",
};
const STATE_TONE: Record<string, string> = { listed: "text-up", rejected: "text-danger", failed_ours: "text-danger", needs_creator: "text-warn" };
const PLACEHOLDER: Partial<Record<(typeof CREATOR_FIELDS)[number], string>> = {
  logoUrl: "https:// square PNG, 512px+", bannerUrl: "https:// 1500×500", description: "40-1000 characters", website: "https://",
  twitter: "https://x.com/…", telegram: "https://t.me/…", discord: "https://discord.gg/…", contactEmail: "team@project.xyz", contactTelegram: "@handle",
};

// Ships dark: on only with NEXT_PUBLIC_GET_LISTED=1 (the server refuses orders without it too).
const ON = process.env.NEXT_PUBLIC_GET_LISTED === "1";

export function GetListedPanel(props: { chain: string; token: string; creator: string; family: "evm" | "starknet" }) {
  return ON ? <Panel {...props} /> : null;
}

function Panel({ chain, token, creator, family }: { chain: string; token: string; creator: string; family: "evm" | "starknet" }) {
  const w = useWallets();
  const toast = useToast();
  const me = family === "evm" ? w.evm : w.starknet;
  const isCreator = !!me && !!creator && canon(me) === canon(creator);

  const [open, setOpen] = useState(false);
  const [snap, setSnap] = useState<ListingDraft | null>(null); // the one server read
  const [form, setForm] = useState<CreatorDetails>({});
  const [editAll, setEditAll] = useState(false);
  const [picks, setPicks] = useState<SiteId[]>([]);
  const [addons, setAddons] = useState<string[]>([]);
  const [orders, setOrders] = useState<ListingOrderView[]>([]);
  const [agree, setAgree] = useState(false);
  const [txHash, setTxHash] = useState("");
  const [busy, setBusy] = useState<"" | "pay" | "submit">("");
  const [err, setErr] = useState("");
  const [edited, setEdited] = useState<string[]>([]); // texts the creator changed by hand: the agent leaves them alone
  const [agent, setAgent] = useState<"" | "busy" | "ai" | "template">("");
  const [pkgs, setPkgs] = useState<{ id: string; packages: SitePackage[]; stale: boolean } | null>(null);

  const loadOrders = useCallback(() => { listingOrders(chain, token).then(setOrders).catch(() => setOrders([])); }, [chain, token]);
  useEffect(() => { if (isCreator) loadOrders(); }, [isCreator, loadOrders]);

  const load = useCallback(() => {
    listingDraft(chain, token, {}, [], [])
      .then((d) => {
        setSnap(d);
        setErr("");
        // Instant fill: everything the chain already has.
        setForm((f) => (Object.keys(f).length ? f : Object.fromEntries(CREATOR_FIELDS.filter((k) => d.base[k]).map((k) => [k, String(d.base[k])]))));
      })
      .catch((e: Error) => setErr(e.message));
  }, [chain, token]);
  useEffect(() => { if (isCreator && open && !snap) load(); }, [isCreator, open, snap, load]);

  const details = useMemo((): { ok: true; v: CreatorDetails } | { ok: false; error: string } => {
    try { return { ok: true, v: cleanDetails(form) }; } catch (e) { return { ok: false, error: (e as Error).message }; }
  }, [form]);

  // The agent writes each picked site's application text (one fast call; template if the model is off).
  const workSites = useMemo(() => [...new Set([...picks, ...addons.map((id) => ADDONS.find((a) => a.id === id)!.site)])].sort(), [picks, addons]);
  useEffect(() => {
    if (!snap || !workSites.length) return;
    const facts: CreatorDetails = { ...form, texts: undefined };
    let alive = true;
    const t = setTimeout(() => {
      setAgent("busy");
      listingAgent(chain, token, facts, workSites)
        .then((r) => {
          if (!alive) return;
          setForm((f) => ({ ...f, texts: { ...Object.fromEntries(Object.entries(r.texts).filter(([k]) => !edited.includes(k))), ...Object.fromEntries(Object.entries(f.texts ?? {}).filter(([k]) => edited.includes(k))) } }));
          setAgent(r.ai ? "ai" : "template");
        })
        .catch(() => alive && setAgent(""));
    }, 400);
    return () => { alive = false; clearTimeout(t); };
    // Re-draft when the picks or the token facts change, not on every text edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snap, workSites.join(","), chain, token, ...CREATOR_FIELDS.map((k) => form[k])]);

  // Everything below is local and instant.
  const fee = snap?.opFeeUsd ?? 19;
  const packages = useMemo(() => (snap ? buildAll(merge(snap.base, details.ok ? details.v : {}), undefined, snap.affiliates) : []), [snap, details]);
  const applicable = useMemo(() => packages.filter((p) => p.supported && siteById(p.site).method !== "auto" && !snap?.applied.includes(p.site)).map((p) => p.site), [packages, snap]);
  const auto = packages.filter((p) => p.supported && siteById(p.site).method === "auto");
  const offered = ADDONS.filter((a) => packages.find((p) => p.site === a.site)?.supported && !snap?.appliedAddons.includes(a.id));
  const total = applicationsUsd(picks.length, fee) + addons.reduce((s, id) => s + addonPriceUsd(ADDONS.find((a) => a.id === id)!.costUsd, fee), 0);
  const missing = [...new Set(packages.filter((p) => picks.includes(p.site) || addons.some((id) => ADDONS.find((a) => a.id === id)?.site === p.site)).flatMap((p) => p.missing))];
  // Shown: what is still missing, and what was filled automatically (the creator confirms it).
  const found = snap?.base.found ?? {};
  const shownFields = editAll ? CREATOR_FIELDS : CREATOR_FIELDS.filter((k) => missing.includes(LABEL[k]) || !form[k] || (found[k] && form[k] === snap?.base[k]));

  if (!isCreator) return null;
  const canPay = !!snap?.pay && agree && details.ok && busy === "" && agent !== "busy" && picks.length + addons.length > 0;

  async function finalize(hash: string, d: ListingDraft) {
    setBusy("submit");
    try {
      await listingOrder({ chain, token, details: details.ok ? details.v : {}, addons, sites: picks, digest: d.digest, txHash: hash });
      setTxHash(""); setOpen(false); setPicks([]); setAddons([]); setSnap(null);
      loadOrders();
      toast({ kind: "ok", text: "Paid. Working on it." });
    } catch (e) {
      toast({ kind: "err", text: (e as Error).message || "Could not verify that payment" });
    } finally {
      setBusy("");
    }
  }

  /** One server re-draft: the exact price + digest for what is picked (and the never-twice check). */
  async function quote(): Promise<ListingDraft | null> {
    if (!details.ok) { toast({ kind: "err", text: details.error }); return null; }
    try {
      const d = await listingDraft(chain, token, details.v, addons, picks);
      if (Math.abs(d.totalUsd - total) > 0.005) { setSnap(d); toast({ kind: "err", text: `Price updated to ${fmtUsd(d.totalUsd)}. Check and pay again.` }); return null; }
      return d;
    } catch (e) {
      toast({ kind: "err", text: (e as Error).message }); return null;
    }
  }

  async function payAndOrder() {
    setBusy("pay");
    const d = await quote();
    if (!d) return setBusy("");
    let hash: string;
    try {
      hash = await payListingEvm(d);
    } catch (e) {
      setBusy("");
      const er = e as { shortMessage?: string; message?: string };
      return toast({ kind: "err", text: er.shortMessage ?? er.message ?? "Payment failed" });
    }
    setTxHash(hash); // the money moved: keep the hash so a failed verification can be retried
    await finalize(hash, d);
  }
  async function submitHash() {
    setBusy("submit");
    const d = await quote();
    if (!d) return setBusy("");
    await finalize(txHash, d);
  }

  const copy = (s: string) => navigator.clipboard?.writeText(s).then(() => toast({ kind: "ok", text: "Copied" }), () => {});
  const showPackages = (id: string) => listingPackages(id).then((r) => setPkgs({ id, packages: r.packages, stale: r.stale })).catch((e: Error) => toast({ kind: "err", text: e.message }));
  const togglePick = (id: SiteId, v: boolean) => setPicks((xs) => (v ? [...new Set([...xs, id])] : xs.filter((x) => x !== id)));
  const toggleAddon = (id: string, v: boolean) => {
    const g = ADDONS.find((a) => a.id === id)?.group;
    setAddons((xs) => (v ? [...xs.filter((x) => !g || ADDONS.find((y) => y.id === x)?.group !== g), id] : xs.filter((x) => x !== id)));
  };

  return (
    <div className="glass p-4" id="get-listed">
      <div className="flex items-center justify-between gap-3">
        <span className="label">Listing agent</span>
        <span className="chip-new">{fmtUsd(fee)} / task</span>
      </div>

      {orders.map((o) => (
        <div key={o.id} className="mt-3 rounded-xl border border-white/10 bg-black/20 p-3 text-[12px]">
          <div className="flex justify-between gap-2"><span className="font-semibold text-fg">Order {o.id.slice(0, 8)}</span><span className="text-mut">{o.status}</span></div>
          <ul className="mt-1.5 space-y-0.5">
            {Object.entries(o.sites).filter(([, r]) => r!.state !== "unsupported").map(([id, r]) => (
              <li key={id} className="flex justify-between gap-2">
                <span>{siteById(id as SiteId).name}</span>
                <span className={STATE_TONE[r!.state] ?? "text-mut"}>{r!.url ? <a href={r!.url} target="_blank" rel="noreferrer" className="underline">{STATE_TEXT[r!.state]}</a> : STATE_TEXT[r!.state]}</span>
              </li>
            ))}
            {o.addons.map((a) => <li key={a.id} className="flex justify-between gap-2"><span>{a.label}</span><span className={a.purchased ? "text-up" : "text-mut"}>{a.purchased ? "Bought" : "Buying"}</span></li>)}
          </ul>
          {o.refundPreview.usd > 0 && o.status !== "refunded" && <p className="mt-1.5 text-warn">Refund due {fmtUsd(o.refundPreview.usd)}</p>}
          <button type="button" onClick={() => showPackages(o.id)} className="btn-ghost btn-sm mt-2 w-full">Packages</button>
          {pkgs?.id === o.id && (
            <div className="mt-2 space-y-1.5">
              {pkgs.stale && <p className="text-warn">Token data changed since payment: check before sending.</p>}
              {pkgs.packages.filter((p) => p.supported).map((p) => (
                <details key={p.site} className="rounded-lg border border-white/[0.06] p-2">
                  <summary className="cursor-pointer font-semibold">{p.name}{p.affiliate ? " · referral link" : ""}</summary>
                  <pre className="mt-1.5 whitespace-pre-wrap break-words font-mono text-[11px] text-fg/85">{packageText(p)}</pre>
                  <button type="button" onClick={() => copy(packageText(p))} className="btn-ghost btn-sm mt-1"><Copy size={11} /> Copy</button>
                </details>
              ))}
            </div>
          )}
        </div>
      ))}

      {!open ? (
        <button type="button" onClick={() => setOpen(true)} className="btn-primary mt-3 w-full text-sm">Rent the listing agent</button>
      ) : (
        <div className="mt-3 space-y-3">
          {err && <p className="text-[12px] text-danger">{err}</p>}
          {!snap && !err && <div className="skeleton h-24 w-full rounded-xl" />}

          {snap && (
            <>
              <div>
                <div className="mb-1 flex items-center justify-between">
                  <span className="label">Apply ({fmtUsd(fee)} per task)</span>
                  {applicable.length > 0 && (
                    <button type="button" className="btn-ghost btn-sm" onClick={() => setPicks(picks.length === applicable.length ? [] : applicable)}>
                      {picks.length === applicable.length ? "None" : "All"}
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-1 gap-x-3 sm:grid-cols-2">
                  {applicable.map((id) => (
                    <label key={id} className="flex items-center gap-2 py-0.5 text-[12px]">
                      <input type="checkbox" checked={picks.includes(id)} onChange={(e) => togglePick(id, e.target.checked)} />
                      <span className="text-fg">{siteById(id).name}</span>
                    </label>
                  ))}
                  {snap.applied.map((id) => <span key={id} className="py-0.5 text-[12px] text-mut">✓ {siteById(id).name} (applied)</span>)}
                </div>
                {auto.length > 0 && <p className="mt-1 text-[11px] text-mut">Free, auto-tracked: {auto.map((p) => p.name).join(", ")}</p>}
              </div>

              {offered.length > 0 && (
                <div>
                  <div className="label mb-1">Boost &amp; paid info <span className="normal-case text-mut">(site price + {fmtUsd(fee)})</span></div>
                  {offered.map((a) => (
                    <label key={a.id} className="flex items-center justify-between gap-2 py-0.5 text-[12px]" title={a.note}>
                      <span className="flex items-center gap-2"><input type="checkbox" checked={addons.includes(a.id)} onChange={(e) => toggleAddon(a.id, e.target.checked)} /><span className="text-fg">{a.label}</span></span>
                      <span className="tabular-nums text-mut">{fmtUsd(addonPriceUsd(a.costUsd, fee))}</span>
                    </label>
                  ))}
                  <p className="mt-1 text-[11px] text-mut">Labelled ads only. No bought votes or fake trending.</p>
                </div>
              )}

              {(picks.length > 0 || addons.length > 0) && (
                <div>
                  <div className="mb-1 flex items-center justify-between">
                    <span className="label">{missing.length ? `Needed: ${missing.length}` : "Details (auto-filled, check them)"}</span>
                    <button type="button" className="btn-ghost btn-sm" onClick={() => setEditAll((v) => !v)}>{editAll ? "Less" : "Edit all"}</button>
                  </div>
                  {shownFields.map((k) => (
                    <label key={k} className="mb-1.5 block">
                      {k === "description" ? (
                        <textarea className="input min-h-[56px] py-1.5 text-xs" value={form[k] ?? ""} onChange={(e) => setForm((f) => ({ ...f, [k]: e.target.value }))}
                          placeholder={`${LABEL[k]}: ${PLACEHOLDER[k] ?? ""}`} maxLength={1000} aria-label={LABEL[k]} />
                      ) : (
                        <input className="input text-xs" value={form[k] ?? ""} onChange={(e) => setForm((f) => ({ ...f, [k]: e.target.value }))}
                          placeholder={`${LABEL[k]}: ${PLACEHOLDER[k] ?? ""}`} spellCheck={false} autoCapitalize="none" aria-label={LABEL[k]} />
                      )}
                      {found[k] && form[k] === snap?.base[k] && <span className="text-[10px] text-mut">{LABEL[k]}: auto-filled from {found[k]}. Check it.</span>}
                    </label>
                  ))}
                  {!details.ok && <p className="text-[11px] text-danger">{details.error}</p>}
                </div>
              )}

              {workSites.length > 0 && (
                <details className="rounded-xl border border-white/10 p-2" open>
                  <summary className="cursor-pointer text-[12px] font-semibold">
                    Applications {agent === "busy" ? "· agent writing…" : agent === "ai" ? "· written by the agent" : agent === "template" ? "· from your facts" : ""}
                  </summary>
                  {workSites.map((id) => (
                    <label key={id} className="mt-2 block">
                      <span className="text-[11px] text-mut">{siteById(id as SiteId).name}</span>
                      <textarea className="input mt-0.5 min-h-[64px] py-1.5 text-[11px]" value={form.texts?.[id as SiteId] ?? ""} maxLength={2000}
                        onChange={(e) => { const v = e.target.value; setEdited((xs) => [...new Set([...xs, id])]); setForm((f) => ({ ...f, texts: { ...(f.texts ?? {}), [id]: v } })); }} />
                    </label>
                  ))}
                </details>
              )}

              {snap.pay ? (
                <div className="flex items-center justify-between rounded-xl border border-white/10 bg-black/20 p-3">
                  <span className="label">Total</span>
                  <span className="font-mono text-lg font-bold tabular-nums text-fg">{total.toFixed(2)} <span className="text-sm text-mut">USDC</span></span>
                </div>
              ) : (
                <p className="text-[12px] text-mut">Not available on this network.</p>
              )}

              <label className="flex items-start gap-2 text-[11px] text-mut">
                <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} className="mt-0.5" />
                <span>Details are accurate; UniPad may submit them. Approval isn&apos;t guaranteed. Our mistakes and late delivery (72 h) are refunded; unbought add-ons in full.</span>
              </label>

              {family === "evm" && snap.pay && (
                <button type="button" onClick={payAndOrder} disabled={!canPay} className="btn-primary w-full text-sm">
                  {busy === "pay" ? "Confirm in wallet…" : busy === "submit" ? "Verifying…" : agent === "busy" ? "Agent writing…" : `Pay ${total.toFixed(2)} USDC`}
                </button>
              )}
              {snap.pay && (
                <div className="flex gap-2">
                  <input value={txHash} onChange={(e) => setTxHash(e.target.value.trim())} placeholder={family === "evm" ? "Paid already? 0x… tx hash" : `Send ${total.toFixed(2)} USDC, paste tx hash`} spellCheck={false} className="input font-mono text-xs" />
                  <button type="button" onClick={submitHash} disabled={!canPay || !/^0x[0-9a-fA-F]{1,64}$/.test(txHash)} className="btn-ghost shrink-0 text-xs">Submit</button>
                </div>
              )}
              {snap.pay && family !== "evm" && <button type="button" onClick={() => copy(snap.pay!.to)} className="btn-ghost btn-sm w-full"><Copy size={11} /> Copy fee wallet</button>}
            </>
          )}
          <button type="button" onClick={() => setOpen(false)} className="btn-ghost btn-sm w-full"><Close size={11} /> Close</button>
        </div>
      )}
    </div>
  );
}
