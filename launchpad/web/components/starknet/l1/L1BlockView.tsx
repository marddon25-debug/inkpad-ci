"use client";
// One Starknet L1 block (dark prototype): its header, what it burned, and its transactions with their transfers.
import Link from "next/link";
import { DASH, fmtDate, fmtInt, shortAddr, timeAgo } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import { l1AccountHref, l1BlockHref, l1TxHref } from "@/lib/starknet/l1/flag";
import { blockBurned, blockGasBreakdown, bodyTotal, type L1Block } from "@/lib/starknet/l1/rpc";
import { DelayedQueue } from "./DelayedQueue";
import { Card, Field, Hash, L1Error, L1Shell, Units, useL1 } from "./L1Ui";

export function L1BlockView({ id }: { id: string }) {
  const { t } = useT();
  const q = useL1<L1Block | null>(`m=block&id=${encodeURIComponent(id)}&bodies=1`, /^0x/.test(id) ? 60_000 : 5_000);
  const b = q.data;
  const gas = b ? blockGasBreakdown(b) : null;
  return (
    <L1Shell title="Block">
      <L1Error error={q.error} />
      {!q.loading && !q.error && !b ? <p className="text-sm text-mut" role="status">{t("The node does not hold this block.")}</p> : null}
      <Card title="Header" right={b ? (
        <span className="flex gap-2 text-[12px] font-semibold">
          {b.height > 0 ? <Link href={l1BlockHref(b.height - 1)} className="text-mut hover:text-acc">{t("Previous")}</Link> : null}
          <Link href={l1BlockHref(b.height + 1)} className="text-mut hover:text-acc">{t("Next")}</Link>
        </span>
      ) : null}>
        <Field label="Height">{b ? <span className="num">{fmtInt(b.height)}</span> : DASH}</Field>
        <Field label="Hash"><Hash value={b?.hash} full /></Field>
        <Field label="Parent"><Hash value={b?.parentHash} href={b && b.height > 0 ? l1BlockHref(b.parentHash) : undefined} /></Field>
        <Field label="Time">{b ? `${fmtDate(b.timestamp, { time: true })} (${timeAgo(b.timestamp) || DASH})` : DASH}</Field>
        <Field label="Transactions">{b ? fmtInt(b.txHashes.length) : DASH}</Field>
        <Field label="Gas">{b ? fmtInt(b.gas) : DASH}</Field>
        <Field label="Base price"><Units value={b?.basePrice} /></Field>
        <Field label="Burned"><Units value={b ? blockBurned(b).toString() : null} /></Field>
        <Field label="Accounts created">{gas?.recordsCreated != null ? fmtInt(gas.recordsCreated) : DASH}</Field>
        <Field label="Producer"><Hash value={b?.rewardAddress} href={b ? l1AccountHref(b.rewardAddress) : undefined} /></Field>
        <Field label="Transaction list commitment"><Hash value={b?.txListCommitment} /></Field>
      </Card>
      <Card title="Transactions">
        {b && b.transactions === null ? <p className="text-[12.5px] text-mut">{t("The node does not hold every body of this block.")}</p> : null}
        <div className="overflow-x-auto">
          <table className="w-full min-w-[620px] text-left text-[12.5px]">
            <thead className="text-mut">
              <tr>
                <th className="py-1 pr-2 font-medium">#</th>
                <th className="py-1 pr-2 font-medium">{t("Transaction")}</th>
                <th className="py-1 pr-2 font-medium">{t("Sender")}</th>
                <th className="py-1 pr-2 font-medium">{t("To")}</th>
                <th className="py-1 pr-2 text-right font-medium">{t("Amount")}</th>
                <th className="py-1 text-right font-medium">{t("Nonce")}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.05]">
              {b && b.txHashes.length ? b.txHashes.map((h, i) => {
                const body = b.transactions?.[i] ?? null;
                return (
                  <tr key={h}>
                    <td className="num py-1.5 pr-2 text-mut">{i}</td>
                    <td className="py-1.5 pr-2 font-mono"><Link href={l1TxHref(h)} className="text-acc hover:underline">{shortAddr(h)}</Link></td>
                    <td className="py-1.5 pr-2 font-mono">{body ? <Link href={l1AccountHref(body.sender)} className="hover:underline">{shortAddr(body.sender)}</Link> : DASH}</td>
                    <td className="py-1.5 pr-2 font-mono">
                      {!body ? DASH : body.transfers.length === 1
                        ? <Link href={l1AccountHref(body.transfers[0].recipient)} className="hover:underline">{shortAddr(body.transfers[0].recipient)}</Link>
                        : t("{n} recipients", { n: body.transfers.length })}
                    </td>
                    <td className="num py-1.5 pr-2 text-right">{body ? fmtInt(bodyTotal(body)) : DASH}</td>
                    <td className="num py-1.5 text-right">{body ? fmtInt(body.nonce) : DASH}</td>
                  </tr>
                );
              }) : (
                <tr><td colSpan={6} className="py-2 text-mut">{b ? t("No transactions in this block.") : DASH}</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>
      {b ? <DelayedQueue blocks={[b]} /> : null}
    </L1Shell>
  );
}
