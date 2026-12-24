"use client";
// One transfer while it is under way: a drop of ink on its arc from one network to the other, three steps that light up only
// when they were proven, and what to do when it takes too long. Below it the same transfers as short rows.
import Link from "next/link";
import { useEffect, useState, type ReactNode } from "react";
import clsx from "clsx";
import { ArrowRight, Check, ExternalLink } from "@/components/icons";
import { chainOf, coinSeen, INK_ID, isNative } from "@/lib/inkpad/bridge/chains";
import { follower } from "@/lib/inkpad/bridge/engine";
import { lookUrl, txUrl } from "@/lib/inkpad/bridge/net";
import { late, paidOut, settled, steps, type Sent } from "@/lib/inkpad/bridge/sent";
import { amount, brings, HELP, took, wordsOf } from "@/lib/inkpad/bridge/show";
import { INKPAD } from "@/lib/inkpad/site";
import { keep, useClock } from "./hooks";
import { OnNet } from "./parts";

const Out = ({ href, children }: { href: string; children: ReactNode }) => <a href={href} target="_blank" rel="noreferrer" className="ib-link">{children}<ExternalLink size={13} /></a>;

const Step = ({ on, now, label, children }: { on: boolean; now: boolean; label: string; children?: ReactNode }) => (
  <li data-on={on ? "" : undefined} data-now={now ? "" : undefined}><i aria-hidden>{on ? <Check size={14} /> : null}</i><b>{label}<span className="sr-only">{on ? ", done" : now ? ", under way" : ", not yet"}</span></b>{children}</li>
);
/** Where the drop is: at rest before it leaves, on its way, or landed. */
const flight = (s: Sent): "wait" | "fly" | "back" | "down" | "no" => (s.at === "arrived" ? "down" : s.at === "crossing" ? "fly" : s.at === "refunding" || s.at === "refunded" ? "back" : s.at === "reverted" || s.at === "dropped" ? "no" : "wait");

export function Arc({ s }: { s: Sent }) {
  return (
    <div className="ib-arc" data-fly={flight(s)} aria-hidden>
      {["", "ib-arc-on"].map((c) => <svg key={c} className={c} viewBox="0 0 100 100" preserveAspectRatio="none"><path d="M0 100 Q50 -100 100 100" /></svg>)}
      <i className="ib-drop"><i /></i>
      <OnNet chainId={s.from} coin={s.coin} size={54} /><OnNet chainId={s.to} coin={s.get} size={54} />
    </div>
  );
}

export function Track({ s, onMore }: { s: Sent; onMore: () => void }) {
  const done = settled(s), now = useClock(done ? null : 1000), w = wordsOf(s, now), at = steps(s), slow = late(s, now), help = HELP[s.by];
  const x = coinSeen(s.from, s.coin), gets = brings(s), from = chainOf(s.from)?.name, to = chainOf(s.to)?.name;
  // (the chain a refund landed on; Relay may take either)
  const home = s.back?.chain ?? (s.by === "relay" ? undefined : s.from);
  const [letting, setLetting] = useState(false), [over, setOver] = useState(false), gone = (s.at === "unknown" || s.at === "sent") && s.absent;
  const age = s.sentAt ? took((s.endedAt ?? (now || s.sentAt)) - s.sentAt) : null;
  const listed = !!s.group && keep.get("who") === "many"; // (opened from the list it belongs to)
  const stayed = s.at === "dropped" || s.at === "reverted", back = s.at === "refunding" || s.at === "refunded";
  return (
    <section className="glass ib-card ib-track" aria-label="Your transfer" data-ink-bridge-track={s.at} data-id={s.id}>
      <Arc s={s} />
      <div className="ib-sum"><span><b className="lq-num">{amount(BigInt(s.amount), x?.decimals ?? 18)} {x?.symbol}</b><small>{from}</small></span><ArrowRight size={18} aria-hidden /><span><b className="lq-num">{gets.text[0].toUpperCase() + gets.text.slice(1)}</b><small>{gets.least ? `or more, on ${to}` : to}</small></span></div>
      <div className="ib-state" role="status" data-tone={w.tone}><h2 className="lq-h3" tabIndex={-1}>{w.title}</h2><span>{w.line}</span></div>
      {stayed ? null : (
        <ol className="ib-steps">
          <Step on={at.sent} now={!at.sent} label="Sent">{s.hash ? <Out href={txUrl(s.from, s.hash)}>{from}</Out> : null}</Step>
          {back ? <Step on={s.at === "refunded"} now={s.at === "refunding"} label="Refunded">{s.refund && home ? <Out href={txUrl(home, s.refund)}>{chainOf(home)?.name}</Out> : null}</Step> : (
            <>
              <Step on={at.seen} now={at.sent && !at.seen} label="Seen by the bridge" />
              <Step on={at.arrived} now={at.seen && !at.arrived} label="Arrived">{at.arrived && s.fill ? <Out href={txUrl(s.to, s.fill)}>{to}</Out> : age && !done ? <span className="ib-age lq-num">{age}</span> : null}</Step>
            </>
          )}
        </ol>
      )}
      <div className="ib-links">
        {s.hash && s.by !== "own" ? <Out href={lookUrl[s.by](s.hash)}>{s.via} status</Out> : null}
        {(slow || s.at === "refunding") && help ? <Out href={help.url}>{help.name}</Out> : null}
        {s.at === "reverted" && s.hash ? <Out href={txUrl(s.from, s.hash)}>{from}</Out> : null}
        {s.by === "own" && s.odd && s.fill && !done ? <Out href={txUrl(s.to, s.fill)}>{to}</Out> : null}
        {s.at === "sent" && slow && !gone ? <span className="ib-note">Speed it up or cancel it in your wallet</span> : null}
      </div>
      {/* (two requests for the same money in one wallet are paid twice: the first has to be gone there) */}
      {gone ? <label className="ib-tick"><input type="checkbox" checked={over} onChange={(e) => setOver(e.target.checked)} /><i aria-hidden><Check size={15} /></i><span>{s.hash ? "I cancelled it in my wallet, or it is gone there" : "I declined it in my wallet, or it is gone there"}</span></label> : null}
      {gone ? <button type="button" className="btn-primary btn-lg w-full" disabled={letting || !over} onClick={() => { setLetting(true); void follower.letGo(s.id).then((gone) => { setLetting(false); if (gone) onMore(); }); }}>{letting ? "Looking once more" : "Not sent. Start over"}</button> : null}
      {s.at === "arrived" && s.to === INK_ID ? (
        <div className="ib-next">
          <Link href={`${INKPAD.home}/terminal`} prefetch={false} className="btn-primary btn-lg">Trade</Link>
          {isNative(s.get) ? <Link href={`${INKPAD.home}/launch`} prefetch={false} className="btn-ghost btn-lg">Launch</Link> : null}
        </div>
      ) : null}
      <button type="button" className={clsx("w-full", stayed ? "btn-primary btn-lg" : "btn-ghost min-h-[48px]")} onClick={onMore} data-ink-bridge-more>{listed ? "Back to the list" : stayed ? "Try again" : "Bridge more"}</button>
    </section>
  );
}

const CHIP: Record<Sent["at"], string> = { asking: "In your wallet", unknown: "Checking", sent: "Sending", crossing: "On its way", refunding: "Coming back", arrived: "Arrived", refunded: "Refunded", reverted: "Failed", dropped: "Not sent" };
export const chipOf = (s: Sent): string => ((s.at === "sent" || s.at === "unknown") && s.absent ? "Not sent" : s.at === "crossing" && s.by === "own" && s.odd ? "Stopped" : paidOut(s) ? "Paid out" : CHIP[s.at]);
export const day = (t: number) => new Date(t).toLocaleDateString("en-US", { month: "short", day: "numeric" });
/** How long ago, or the day. Nothing in the first picture (the server has another clock). */
function When({ t }: { t: number }) {
  const [on, set] = useState(false);
  useEffect(() => set(true), []);
  const m = on ? Math.max(0, Date.now() - t) / 60_000 : null;
  return <small>{m === null ? "" : m < 1 ? "just now" : m < 60 ? `${Math.floor(m)} min ago` : m < 1440 ? `${Math.floor(m / 60)} h ago` : day(t)}</small>;
}
export function Rows({ list, label, onOpen, on }: { list: readonly Sent[]; label: string; onOpen: (id: string) => void; on?: string | null }) {
  return (
    <ul className="ib-rows" aria-label={label}>
      {list.map((s) => {
        const x = coinSeen(s.from, s.coin), tone = s.at === "arrived" || s.at === "refunded" ? "good" : s.at === "reverted" || s.at === "dropped" ? "bad" : "go";
        return (
          <li key={s.id}>
            <button type="button" className="ib-line" onClick={() => onOpen(s.id)} aria-pressed={on === s.id} data-ink-bridge-row={s.at}>
              <span className="ib-two"><OnNet chainId={s.from} coin={s.coin} size={34} /><OnNet chainId={s.to} coin={s.get} size={34} /></span>
              <span className="ib-what"><b className="lq-num">{amount(BigInt(s.amount), x?.decimals ?? 18)} {x?.symbol}</b><small>{chainOf(s.from)?.name} to {chainOf(s.to)?.name}</small></span>
              <span className="ib-how" data-tone={tone}><b>{chipOf(s)}</b><When t={s.askedAt} /></span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
