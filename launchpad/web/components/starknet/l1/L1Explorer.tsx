"use client";
// Starknet L1 explorer home (dark prototype): the network, the tip, the last 20 blocks, a search box and the
// delayed-transfer queue panel. All reads go through /api/starknet/l1; nothing is signed or sent.
import { useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { withBase } from "@/lib/basePath";
import { DASH, fmtDuration, fmtInt, shortAddr, timeAgo } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import { l1AccountHref, l1BlockHref, l1TxHref } from "@/lib/starknet/l1/flag";
import { blockBurned, type L1Block, type L1Network, type L1Tip } from "@/lib/starknet/l1/rpc";
import { DelayedQueue } from "./DelayedQueue";
import { Card, Field, Hash, L1Error, L1Shell, Units, useL1 } from "./L1Ui";

export function L1Search() {
  const { t } = useT();
  const router = useRouter();
  const [q, setQ] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const go = async (e: FormEvent) => {
    e.preventDefault();
    if (!q.trim() || busy) return;
    setBusy(true);
    setMsg("");
    try {
      const r = await fetch(withBase(`/api/starknet/l1?m=find&q=${encodeURIComponent(q.trim())}`), { cache: "no-store" });
      const j = (await r.json()) as { data?: { kind: string; value: string }; error?: string };
      if (!j.data) { setMsg(j.error ?? "Could not reach the node"); return; }
      const { kind, value } = j.data;
      router.push(kind === "block" ? l1BlockHref(value) : kind === "tx" ? l1TxHref(value) : l1AccountHref(value));
    } catch {
      setMsg("Could not reach the node");
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={go} className="flex flex-col gap-1.5" role="search">
      <div className="flex gap-2">
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("Height, block or transaction hash, or address")} aria-label={t("Search Starknet L1")}
          className="min-w-0 flex-1 rounded-lg border border-white/[0.1] bg-black/20 px-3 py-2 font-mono text-[13px] text-fg outline-none focus:border-[#EC796B]/60" spellCheck={false} autoComplete="off" />
        <button type="submit" disabled={busy} className="rounded-lg bg-[#EC796B] px-3 py-2 text-[13px] font-semibold text-black disabled:opacity-60">{t("Search")}</button>
      </div>
      {msg ? <p className="text-[12px] text-mut" role="status">{t(msg)}</p> : null}
    </form>
  );
}

export function L1Explorer() {
  const { t } = useT();
  const net = useL1<L1Network>("m=network", 60_000);
  const every = Math.min(Math.max((net.data?.blockIntervalSecs ?? 10) * 500, 3_000), 10_000);
  const feed = useL1<{ tip: L1Tip; from: number; blocks: L1Block[] }>("m=blocks&n=20", every);
  const tip = feed.data?.tip ?? null;
  const blocks = feed.data?.blocks ?? null;
  const span = blocks && blocks.length > 1 ? blocks[0].timestamp - blocks[blocks.length - 1].timestamp : null;
  const pace = span != null && blocks ? span / (blocks.length - 1) : null;
  const txs = blocks ? blocks.reduce((a, b) => a + b.txHashes.length, 0) : null;
  return (
    <L1Shell title="Starknet L1 explorer">
      <L1Search />
      <L1Error error={feed.error || net.error} />
      <div className="grid min-w-0 gap-4 md:grid-cols-2">
        <Card title="Tip">
          <Field label="Height">{tip ? <Link href={l1BlockHref(tip.height)} className="num text-acc hover:underline">{fmtInt(tip.height)}</Link> : DASH}</Field>
          <Field label="Hash"><Hash value={tip?.hash} href={tip ? l1BlockHref(tip.hash) : undefined} /></Field>
          <Field label="Block time">{tip ? timeAgo(tip.timestamp) || DASH : DASH}</Field>
          <Field label="Next base price"><Units value={tip?.nextBasePrice} /></Field>
          <Field label="Average block interval">{pace != null ? fmtDuration(pace) : DASH}</Field>
          <Field label="Transactions in the last 20 blocks">{txs != null ? fmtInt(txs) : DASH}</Field>
        </Card>
        <Card title="Network">
          <Field label="Network id">{net.data ? fmtInt(net.data.networkId) : DASH}</Field>
          <Field label="Signature scheme">{net.data?.scheme ?? DASH}</Field>
          <Field label="Block interval">{net.data ? fmtDuration(net.data.blockIntervalSecs) : DASH}</Field>
          <Field label="API version">{net.data?.apiVersion ?? DASH}</Field>
          <Field label="Funded devnet accounts">{net.data?.fundedAccounts != null ? fmtInt(net.data.fundedAccounts) : DASH}</Field>
          <Field label="Node build">{net.data?.nodeCommit ?? DASH}</Field>
          <Field label="Genesis"><Hash value={net.data?.genesisHash} href={net.data ? l1BlockHref(0) : undefined} /></Field>
        </Card>
      </div>
      <Card title="Latest blocks">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[640px] text-left text-[12.5px]" data-l1-blocks>
            <thead className="text-mut">
              <tr>
                <th className="py-1 pr-2 font-medium">{t("Height")}</th>
                <th className="py-1 pr-2 font-medium">{t("Hash")}</th>
                <th className="py-1 pr-2 font-medium">{t("Age")}</th>
                <th className="py-1 pr-2 text-right font-medium">{t("Txns")}</th>
                <th className="py-1 pr-2 text-right font-medium">{t("Gas")}</th>
                <th className="py-1 pr-2 text-right font-medium">{t("Base price")}</th>
                <th className="py-1 pr-2 text-right font-medium">{t("Burned")}</th>
                <th className="py-1 font-medium">{t("Producer")}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.05]">
              {blocks ? blocks.map((b) => (
                <tr key={b.hash}>
                  <td className="num py-1.5 pr-2"><Link href={l1BlockHref(b.height)} className="text-acc hover:underline">{fmtInt(b.height)}</Link></td>
                  <td className="py-1.5 pr-2 font-mono"><Link href={l1BlockHref(b.hash)} className="hover:underline">{shortAddr(b.hash)}</Link></td>
                  <td className="py-1.5 pr-2 text-mut">{timeAgo(b.timestamp) || DASH}</td>
                  <td className="num py-1.5 pr-2 text-right">{fmtInt(b.txHashes.length)}</td>
                  <td className="num py-1.5 pr-2 text-right">{fmtInt(b.gas)}</td>
                  <td className="num py-1.5 pr-2 text-right">{fmtInt(b.basePrice)}</td>
                  <td className="num py-1.5 pr-2 text-right">{fmtInt(blockBurned(b))}</td>
                  <td className="py-1.5 font-mono"><Link href={l1AccountHref(b.rewardAddress)} className="hover:underline">{shortAddr(b.rewardAddress)}</Link></td>
                </tr>
              )) : (
                <tr><td colSpan={8} className="py-2 text-mut">{feed.error ? DASH : t("Reading…")}</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>
      <DelayedQueue blocks={blocks} />
    </L1Shell>
  );
}
