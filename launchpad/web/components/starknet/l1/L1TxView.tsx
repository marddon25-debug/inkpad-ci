"use client";
// One Starknet L1 transaction (dark prototype): where the node holds it (unknown / pool / waiting / included, with its
// depth), and for an included one its body from the block and what it paid. The API serves no body of a pool
// transaction, so those fields stay "-" until a block includes it.
import Link from "next/link";
import { DASH, fmtDate, fmtInt, timeAgo } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import { l1AccountHref, l1BlockHref } from "@/lib/starknet/l1/flag";
import { blockGasBreakdown, bodyTotal, txFee, txGasBounds, type L1Block, type L1TxView as TxData } from "@/lib/starknet/l1/rpc";
import { Card, Field, Hash, L1Error, L1Shell, Units, useL1 } from "./L1Ui";

const STATUS: Record<string, string> = {
  unknown: "Unknown to this node",
  pool: "In the pool",
  waiting: "Waiting behind another of its account",
  included: "Included",
};

export function L1TxView({ hash }: { hash: string }) {
  const { t } = useT();
  const q = useL1<TxData>(`m=tx&hash=${encodeURIComponent(hash)}`, 5_000);
  const v = q.data;
  const st = v?.status ?? null;
  const blk = useL1<L1Block | null>(st?.blockHash ? `m=block&id=${st.blockHash}&bodies=1` : null, 60_000);
  const body = v?.body ?? null;
  const bounds = body ? txGasBounds(body) : null;
  const exact = blk.data && st?.position != null ? blockGasBreakdown(blk.data)?.exactGas[st.position] ?? null : null;
  const fee = body && v?.block && exact != null ? txFee(exact, body.price, body.priority, v.block.basePrice) : null;
  return (
    <L1Shell title="Transaction">
      <L1Error error={q.error} />
      <Card title="Status">
        <Field label="Hash"><Hash value={hash} full /></Field>
        <Field label="Status">{st ? <span className={st.status === "included" ? "text-[#6FCF97]" : st.status === "unknown" ? "text-mut" : "text-[#F2C94C]"}>{t(STATUS[st.status])}</span> : DASH}</Field>
        {st?.status === "pool" ? <Field label="Price below the next base price">{st.priceBelowBase == null ? DASH : st.priceBelowBase ? t("Yes") : t("No")}</Field> : null}
        <Field label="Block">{st?.blockHash ? <Link href={l1BlockHref(st.blockHash)} className="num text-acc hover:underline">{st.height != null ? fmtInt(st.height) : DASH}</Link> : DASH}</Field>
        <Field label="Position in block">{st?.position != null ? fmtInt(st.position) : DASH}</Field>
        <Field label="Confirmations">{st?.depth != null ? fmtInt(st.depth) : DASH}</Field>
        <Field label="Time">{v?.block ? `${fmtDate(v.block.timestamp, { time: true })} (${timeAgo(v.block.timestamp) || DASH})` : DASH}</Field>
        <Field label="Read at tip">{st ? <Link href={l1BlockHref(st.tip.hash)} className="num hover:underline">{fmtInt(st.tip.height)}</Link> : DASH}</Field>
      </Card>
      <Card title="Body">
        <Field label="Sender"><Hash value={body?.sender} href={body ? l1AccountHref(body.sender) : undefined} /></Field>
        <Field label="Nonce">{body ? fmtInt(body.nonce) : DASH}</Field>
        <Field label="Total sent"><Units value={body ? bodyTotal(body).toString() : null} /></Field>
        <Field label="Max price per gas"><Units value={body?.price} /></Field>
        <Field label="Max priority per gas"><Units value={body?.priority} /></Field>
        <Field label="Gas">{exact != null ? fmtInt(exact) : bounds ? `${fmtInt(bounds.min)} - ${fmtInt(bounds.max)}` : DASH}</Field>
        <Field label="Burned"><Units value={fee ? fee.burned.toString() : null} /></Field>
        <Field label="To the producer"><Units value={fee ? fee.toProducer.toString() : null} /></Field>
        <Field label="Account definition">{body?.definition ? <Hash value={body.definition} /> : DASH}</Field>
      </Card>
      <Card title="Transfers">
        <ul className="divide-y divide-white/[0.05] text-[12.5px]">
          {body?.transfers.length ? body.transfers.map((x, i) => (
            <li key={`${x.recipient}:${i}`} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
              <Hash value={x.recipient} href={l1AccountHref(x.recipient)} />
              <Units value={x.amount} />
            </li>
          )) : <li className="py-1.5 text-mut">{DASH}</li>}
        </ul>
      </Card>
    </L1Shell>
  );
}
