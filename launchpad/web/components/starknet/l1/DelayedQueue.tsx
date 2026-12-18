"use client";
// The delayed-transfer queue of Starknet L1's account design (ACCOUNT_TX_DESIGN.md parts 2 and 4): transfers that wait
// in public for their account's delay, then are released, rescheduled by a watchtower's alert, or dropped. No node runs
// these rules yet and the API serves no queue, so this panel shows the outcomes a node reports in a block's `releases`
// (when one does) and otherwise says plainly that there is nothing to read: every value is "-", never an empty "0".
import Link from "next/link";
import { DASH, fmtDate, shortAddr } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import { l1TxHref } from "@/lib/starknet/l1/flag";
import type { L1Block } from "@/lib/starknet/l1/rpc";
import { Card } from "./L1Ui";

const OUTCOME: Record<string, string> = { released: "Released", rescheduled: "Rescheduled", dropped: "Dropped" };

export function DelayedQueue({ blocks, address }: { blocks: L1Block[] | null; address?: string }) {
  const { t } = useT();
  // Only a node on the account design serves `releases`; today's devnet nodes answer without the field.
  const served = !!blocks?.some((b) => b.releases !== undefined);
  const rows = (blocks ?? []).flatMap((b) => (b.releases ?? []).map((r) => ({ ...r, height: b.height, timestamp: b.timestamp })))
    .filter((r) => !address || r.sender === address);
  return (
    <Card title="Delayed transfers">
      {!served ? (
        <p className="text-[12.5px] leading-relaxed text-mut" data-l1-queue="not-served">
          {t("Not served by the node yet. In the account design an account can make every outgoing transfer wait in public for a delay it sets, so the owner can stop one they did not sign; a watchtower's alert can lengthen the wait. Today every transfer on this network pays in its block.")}
        </p>
      ) : null}
      <div className="mt-2 overflow-x-auto">
        <table className="w-full min-w-[520px] text-left text-[12.5px]">
          <thead className="text-mut">
            <tr>
              <th className="py-1 pr-2 font-medium">{t("Block")}</th>
              <th className="py-1 pr-2 font-medium">{t("Transaction")}</th>
              <th className="py-1 pr-2 font-medium">{t("Sender")}</th>
              <th className="py-1 pr-2 font-medium">{t("Outcome")}</th>
              <th className="py-1 font-medium">{t("Release time")}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-white/[0.05]">
            {rows.length ? rows.map((r) => (
              <tr key={`${r.height}:${r.hash}:${r.outcome}`}>
                <td className="num py-1.5 pr-2">{r.height}</td>
                <td className="py-1.5 pr-2"><Link href={l1TxHref(r.hash)} className="font-mono text-acc hover:underline">{shortAddr(r.hash)}</Link></td>
                <td className="py-1.5 pr-2 font-mono">{shortAddr(r.sender)}</td>
                <td className="py-1.5 pr-2">{t(OUTCOME[r.outcome] ?? r.outcome)}{r.reason ? ` (${t(r.reason === "canceled" ? "canceled" : "insufficient funds")})` : ""}</td>
                <td className="py-1.5">{r.releaseTime ? fmtDate(r.releaseTime, { time: true }) : DASH}</td>
              </tr>
            )) : (
              <tr><td className="py-1.5 pr-2 text-mut">{DASH}</td><td className="py-1.5 pr-2 text-mut">{DASH}</td><td className="py-1.5 pr-2 text-mut">{DASH}</td><td className="py-1.5 pr-2 text-mut">{DASH}</td><td className="py-1.5 text-mut">{DASH}</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
