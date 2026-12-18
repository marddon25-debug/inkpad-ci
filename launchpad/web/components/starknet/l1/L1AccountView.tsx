"use client";
// A Starknet L1 account (dark prototype): its record at the tip (balance, nonce, pool transaction), its movements in
// the last 50 blocks (no node keeps an index by account, so this scans those blocks), and its delayed transfers.
// "My L1 account" is the same panel for an address this browser remembers. Read-only: no key is asked for or held.
import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { DASH, fmtInt, shortAddr, timeAgo } from "@/lib/format";
import { useT } from "@/lib/i18n/client";
import { l1AccountHref, l1BlockHref, l1TxHref } from "@/lib/starknet/l1/flag";
import { movementsOf, normalizeHex32, type L1Account, type L1Block, type L1Tip } from "@/lib/starknet/l1/rpc";
import { DelayedQueue } from "./DelayedQueue";
import { Card, Field, Hash, L1Error, L1Shell, Units, useL1 } from "./L1Ui";

const SCAN = 50;

export function L1AccountPanel({ address }: { address: string }) {
  const { t } = useT();
  const acct = useL1<L1Account>(`m=account&address=${address}`, 5_000);
  const feed = useL1<{ tip: L1Tip; from: number; blocks: L1Block[] }>(`m=blocks&n=${SCAN}`, 10_000);
  const a = acct.data;
  const blocks = feed.data?.blocks ?? null;
  const moves = blocks ? movementsOf(address, blocks) : null;
  const produced = blocks ? blocks.filter((b) => b.rewardAddress === address).length : null;
  return (
    <>
      <L1Error error={acct.error} />
      <Card title="Account">
        <Field label="Address"><Hash value={address} full /></Field>
        <Field label="Balance"><Units value={a?.balance} /></Field>
        <Field label="Nonce">{a ? fmtInt(a.nonce) : DASH}</Field>
        <Field label="Record on chain">{a ? (a.exists ? t("Yes") : t("No: no transfer has reached it yet")) : DASH}</Field>
        <Field label="Transaction in the pool">{a?.poolTx ? <Hash value={a.poolTx} href={l1TxHref(a.poolTx)} /> : DASH}</Field>
        <Field label="Read at tip">{a ? <Link href={l1BlockHref(a.tip.hash)} className="num hover:underline">{fmtInt(a.tip.height)}</Link> : DASH}</Field>
        <Field label="Blocks produced in the last 50">{produced != null ? fmtInt(produced) : DASH}</Field>
      </Card>
      <Card title="Recent activity">
        <p className="mb-2 text-[11.5px] text-mut">{t("Transfers in the last {n} blocks. The node keeps no index by account, so older activity is not listed.", { n: SCAN })}</p>
        <div className="overflow-x-auto">
          <table className="w-full min-w-[560px] text-left text-[12.5px]">
            <thead className="text-mut">
              <tr>
                <th className="py-1 pr-2 font-medium">{t("Block")}</th>
                <th className="py-1 pr-2 font-medium">{t("Age")}</th>
                <th className="py-1 pr-2 font-medium">{t("Transaction")}</th>
                <th className="py-1 pr-2 font-medium">{t("Direction")}</th>
                <th className="py-1 pr-2 font-medium">{t("Counterparty")}</th>
                <th className="py-1 text-right font-medium">{t("Amount")}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.05]">
              {moves && moves.length ? moves.map((m) => (
                <tr key={`${m.tx}:${m.direction}`}>
                  <td className="num py-1.5 pr-2"><Link href={l1BlockHref(m.height)} className="text-acc hover:underline">{fmtInt(m.height)}</Link></td>
                  <td className="py-1.5 pr-2 text-mut">{timeAgo(m.timestamp) || DASH}</td>
                  <td className="py-1.5 pr-2 font-mono"><Link href={l1TxHref(m.tx)} className="hover:underline">{shortAddr(m.tx)}</Link></td>
                  <td className="py-1.5 pr-2">{t(m.direction === "in" ? "In" : m.direction === "out" ? "Out" : "To itself")}</td>
                  <td className="py-1.5 pr-2 font-mono">{m.counterparty ? <Link href={l1AccountHref(m.counterparty)} className="hover:underline">{shortAddr(m.counterparty)}</Link> : t("{n} recipients", { n: m.recipients })}</td>
                  <td className="num py-1.5 text-right">{fmtInt(m.amount)}</td>
                </tr>
              )) : (
                <tr><td colSpan={6} className="py-2 text-mut">{moves ? t("No transfers in these blocks.") : feed.error ? DASH : t("Reading…")}</td></tr>
              )}
            </tbody>
          </table>
        </div>
      </Card>
      <DelayedQueue blocks={blocks} address={address} />
    </>
  );
}

export function L1AccountView({ address }: { address: string }) {
  const { t } = useT();
  const a = normalizeHex32(address);
  return (
    <L1Shell title="Account">
      {a ? <L1AccountPanel address={a} /> : <p className="text-sm text-mut" role="status">{t("Not a valid hash, address or height")}</p>}
    </L1Shell>
  );
}

const KEY = "starkpad.l1.account.v1";

export function L1MyAccount() {
  const { t } = useT();
  const [saved, setSaved] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [bad, setBad] = useState(false);
  useEffect(() => {
    try { setSaved(normalizeHex32(localStorage.getItem(KEY))); } catch { /* private window: nothing remembered */ }
  }, []);
  const save = (e: FormEvent) => {
    e.preventDefault();
    const a = normalizeHex32(text);
    setBad(!a);
    if (!a) return;
    setSaved(a);
    setText("");
    try { localStorage.setItem(KEY, a); } catch { /* private window: shown for this visit only */ }
  };
  const forget = () => {
    setSaved(null);
    try { localStorage.removeItem(KEY); } catch { /* nothing to remove */ }
  };
  return (
    <L1Shell title="My L1 account">
      <Card title="Watch an address">
        <form onSubmit={save} className="flex gap-2">
          <input value={text} onChange={(e) => setText(e.target.value)} placeholder="0x..." aria-label={t("Your Starknet L1 address")} spellCheck={false} autoComplete="off"
            className="min-w-0 flex-1 rounded-lg border border-white/[0.1] bg-black/20 px-3 py-2 font-mono text-[13px] text-fg outline-none focus:border-[#EC796B]/60" />
          <button type="submit" className="rounded-lg bg-[#EC796B] px-3 py-2 text-[13px] font-semibold text-black">{t("Watch")}</button>
          {saved ? <button type="button" onClick={forget} className="rounded-lg border border-white/[0.1] px-3 py-2 text-[13px] font-semibold text-fg">{t("Forget")}</button> : null}
        </form>
        {bad ? <p className="mt-1.5 text-[12px] text-mut" role="status">{t("Not a valid hash, address or height")}</p> : null}
        <p className="mt-2 text-[11.5px] leading-relaxed text-mut">
          {t("Read-only. Only the address is kept, in this browser. STARKPad does not sign Starknet L1 transactions yet: its SLH-DSA signatures need an audited library for the browser first.")}
        </p>
      </Card>
      {saved ? <L1AccountPanel address={saved} /> : null}
    </L1Shell>
  );
}
