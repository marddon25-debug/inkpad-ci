"use client";
// STARKPad bundle desk: "Fees & rewards" (owner 2026-12-12: "for bundle wallets, we need to claim fees for them as
// well"). Check reads what every selected desk wallet can claim for this token, by type (lib/starknet/deskClaims.ts),
// in tokens, STRK and USD. Claim all signs each wallet's claim with its own key in this tab, in parallel lanes like
// Sell and Collect (lib/client/bundle/starknetAdapter.ts claimRewards); a claim shows as done only after its success
// receipt. Optional: the claimed STRK, exactly what each receipt shows arrived, sent on to the connected wallet.
import { useState } from "react";
import { formatUnits } from "viem";
import type { BundleWallet, LegResult, RunTiming } from "@/lib/bundle/adapter";
import { CLAIM_KIND_LABEL, NOT_FROM_DESK, claimSkip, claimSummary, type ClaimItem, type WalletClaims } from "@/lib/starknet/deskClaims";
import { fmtAmount, fmtUsd } from "@/lib/format";

type SnMod = typeof import("@/lib/client/bundle/starknetAdapter");
type Check = Awaited<ReturnType<SnMod["readClaims"]>>;

const short = (a: string) => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
const units = (v: bigint, d: number) => fmtAmount(Number(formatUnits(v, d)));
const strkOf = (v: bigint | null) => (v === null ? "-" : `${units(v, 18)} STRK`);
const usdOf = (v: number | null) => (v === null ? "-" : fmtUsd(v));
const same = (a: string, b: string) => { try { return BigInt(a) === BigInt(b); } catch { return false; } };
const itemText = (i: ClaimItem) => `${units(i.raw, i.asset.decimals)} ${i.asset.symbol}`;
const phaseText = (l: LegResult | undefined) => !l ? "-" : l.phase === "done" ? "claimed" : l.phase === "sent" ? "confirming" : l.phase === "queued" ? "queued" : l.phase;

export function DeskClaims(p: {
  /** inside a desk section (its header is the section's) */
  bare?: boolean;
  sn: SnMod; token: { address: string; symbol: string }; isCurve: boolean; picked: BundleWallet[]; owner: string | null;
  busy: string; setBusy: (b: string) => void; bulkLock: { current: boolean };
  onLeg: (ls: LegResult[]) => void; onTiming: (t: RunTiming) => void;
  finish: (what: string, res: LegResult[], retry?: (ws: BundleWallet[]) => Promise<LegResult[]>) => void; refresh: () => Promise<void> | void;
}) {
  const [check, setCheck] = useState<Check | null>(null);
  const [checkErr, setCheckErr] = useState("");
  const [collect, setCollect] = useState(false);
  const [claimLegs, setClaimLegs] = useState<LegResult[]>([]);
  const [collectLegs, setCollectLegs] = useState<LegResult[]>([]);
  const [timing, setTiming] = useState<{ readMs: number; run?: RunTiming } | null>(null);
  const { sn, token, picked, owner, busy } = p;
  const sum = check ? claimSummary(check.wallets) : null;

  async function runCheck() {
    if (p.bulkLock.current || !picked.length) return;
    p.bulkLock.current = true;
    p.setBusy("claims-check");
    setCheckErr("");
    try {
      const c = await sn.readClaims({ token: token.address, wallets: picked.map((w) => w.address), curve: p.isCurve });
      setCheck(c);
      setTiming({ readMs: c.readMs });
    } catch (e) {
      setCheckErr(String((e as Error)?.message ?? e).slice(0, 200));
    } finally { p.setBusy(""); p.bulkLock.current = false; }
  }

  // the same run for some wallets again (the desk's gas top-up calls it with the wallets it topped up)
  const claimFor = async (ws: BundleWallet[]): Promise<LegResult[]> => {
    const t0 = Date.now();
    const box: { run?: RunTiming } = {};
    const r = await sn.claimRewards({
      token: token.address, wallets: ws, curve: p.isCurve, collectTo: collect && owner ? owner : null,
      onLeg: (ls) => { setClaimLegs(ls); p.onLeg(ls); }, onCollectLeg: (ls) => setCollectLegs(ls),
      onTiming: (t) => { box.run = t; p.onTiming(t); }, onCheck: (c) => { setCheck(c); setTiming({ readMs: c.readMs }); },
    });
    setTiming({ readMs: r.check?.readMs ?? Date.now() - t0, ...(box.run ? { run: box.run } : {}) });
    if (r.collect && r.collect.length) p.finish("Collect claimed STRK", r.collect);
    return r.claim;
  };

  async function claimAll() {
    if (p.bulkLock.current || !picked.length) return;
    p.bulkLock.current = true;
    p.setBusy("claims");
    setCollectLegs([]);
    try { p.finish("Claim", await claimFor(picked), claimFor); await p.refresh(); }
    catch (e) { setCheckErr(String((e as Error)?.message ?? e).slice(0, 200)); }
    finally { p.setBusy(""); p.bulkLock.current = false; }
  }

  const legOf = (ls: LegResult[], a: string) => ls.find((l) => same(l.address, a));
  const rows: WalletClaims[] = check?.wallets ?? [];
  const claimable = rows.filter((w) => claimSkip(w) === null).length;

  return (
    <section className={p.bare ? "space-y-3" : "glass space-y-3 p-4"} data-desk-claims aria-label="Fees and rewards">
      <div className="flex flex-wrap items-center gap-2">
        {!p.bare && <h3 className="font-display text-sm font-bold">Fees &amp; rewards</h3>}
        <span className="text-mut">for the {picked.length} selected wallet{picked.length === 1 ? "" : "s"} on ${token.symbol}</span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => void runCheck()} disabled={!!busy || !picked.length} className="rounded-lg border border-white/10 px-3 py-1 hover:text-fg disabled:opacity-40" data-desk-claims-check>
            {busy === "claims-check" ? "Checking…" : "Check"}
          </button>
          <label className="flex items-center gap-1.5 text-mut" title={owner ? "After each claim lands, send exactly the STRK its receipt shows arrived to your connected wallet (the wallet's own STRK stays for gas)" : "Connect your Starknet wallet to collect"}>
            <input type="checkbox" checked={collect && !!owner} disabled={!owner || !!busy} onChange={(e) => setCollect(e.target.checked)} data-desk-claims-collect />
            Collect claimed STRK to my wallet
          </label>
          <button type="button" onClick={() => void claimAll()} disabled={!!busy || !picked.length || (!!check && claimable === 0)} className="btn btn-primary !min-h-9 px-4 text-[12px] disabled:opacity-40" data-desk-claims-claim>
            {busy === "claims" ? "Claiming…" : check ? `Claim all · ${claimable} wallet${claimable === 1 ? "" : "s"}` : "Claim all"}
          </button>
        </div>
      </div>

      {checkErr && <p className="text-[11px] text-down" role="alert">{checkErr}</p>}

      {sum && (
        <div className="space-y-1" data-desk-claims-summary>
          <p className="font-mono">
            Claimable: <b>{strkOf(sum.strk)}</b> · {usdOf(sum.usd)} · {sum.withClaims} wallet{sum.withClaims === 1 ? "" : "s"} with something
            {sum.empty ? ` · ${sum.empty} with nothing (skipped)` : ""}{sum.unread ? ` · ${sum.unread} unread` : ""}
          </p>
          {sum.kinds.length ? (
            <ul className="space-y-0.5 font-mono text-[11px]">
              {sum.kinds.map((k) => (
                <li key={k.kind}>{CLAIM_KIND_LABEL[k.kind]}: {k.byAsset.map((a) => `${units(a.raw, a.asset.decimals)} ${a.asset.symbol}`).join(" + ")} · {strkOf(k.strk)} · {usdOf(k.usd)} · {k.wallets} wallet{k.wallets === 1 ? "" : "s"}</li>
              ))}
            </ul>
          ) : <p className="text-mut">Nothing to claim for these wallets on ${token.symbol} right now.</p>}
          {check && !check.sources.holder && !check.sources.community && !check.sources.creator && (
            <p className="text-[11px] text-mut">This token has no STARKPad holder rewards, community share or creator fees a desk wallet can claim.</p>
          )}
        </div>
      )}

      {rows.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-[11px]" data-desk-claims-table>
            <thead className="text-mut"><tr><th className="py-1 pr-2 font-normal">Wallet</th><th className="pr-2 font-normal">Claimable</th><th className="pr-2 font-normal">STRK</th><th className="pr-2 font-normal">USD</th><th className="pr-2 font-normal">Claim</th>{collect && <th className="font-normal">Collect</th>}</tr></thead>
            <tbody className="font-mono">
              {rows.map((w) => {
                const its = w.items.filter((i) => i.raw > 0n);
                const s = its.reduce<bigint | null>((a, i) => (a === null || i.strk === null ? null : a + i.strk), 0n);
                const u = its.reduce<number | null>((a, i) => (a === null || i.usd === null ? null : a + i.usd), 0);
                const cl = legOf(claimLegs, w.address), co = legOf(collectLegs, w.address);
                const skip = claimSkip(w);
                return (
                  <tr key={w.address} className="border-t border-white/5 align-top">
                    <td className="py-1 pr-2">{short(w.address)}</td>
                    <td className="pr-2">{its.length ? its.map((i) => <div key={`${i.kind}:${i.note ?? ""}:${i.asset.address}`}>{CLAIM_KIND_LABEL[i.kind]}: {itemText(i)}</div>) : <span className="text-mut">{skip ?? "-"}</span>}</td>
                    <td className="pr-2">{its.length ? strkOf(s) : "-"}</td>
                    <td className="pr-2">{its.length ? usdOf(u) : "-"}</td>
                    <td className={`pr-2 ${cl?.phase === "failed" ? "text-down" : cl?.phase === "done" ? "text-up" : "text-mut"}`} title={cl?.note}>{phaseText(cl)}{cl?.phase === "done" && cl.moved ? ` · +${units(cl.moved.native, 18)} STRK` : ""}{cl?.note && cl.phase !== "done" ? ` · ${cl.note}` : ""}</td>
                    {collect && <td className={co?.phase === "failed" ? "text-down" : co?.phase === "done" ? "text-up" : "text-mut"} title={co?.note}>{co ? (co.phase === "done" ? "collected" : co.phase) : "-"}{co?.note && co.phase !== "done" ? ` · ${co.note}` : ""}</td>}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {timing && (
        <p className="font-mono text-[11px] text-mut" data-desk-claims-timing>
          read {(timing.readMs / 1000).toFixed(1)} s{timing.run ? ` · planned ${(timing.run.plannedMs / 1000).toFixed(1)} s · sent ${(timing.run.sentMs / 1000).toFixed(1)} s · confirmed ${(timing.run.confirmedMs / 1000).toFixed(1)} s` : ""}
        </p>
      )}

      <details className="text-[11px] text-mut" data-desk-claims-not-here>
        <summary className="cursor-pointer">Not claimable from the desk</summary>
        <ul className="mt-1 space-y-0.5">
          {NOT_FROM_DESK.map((n) => <li key={n.what}><b className="text-fg">{n.what}</b>: {n.why}</li>)}
        </ul>
      </details>
    </section>
  );
}
