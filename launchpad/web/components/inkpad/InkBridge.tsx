"use client";
// INK Launcher's bridge: money into Ink and out again. Several bridges are asked at the same time and the best answer is
// taken (lib/inkpad/bridge/race.ts); every answer is checked against what was asked before the wallet sees it; a transfer is
// followed until its payment was seen on the other chain. The parts are in components/inkpad/bridge, the work in
// lib/inkpad/bridge. What few people need (several wallets, Solana, the old lists) is loaded when it is opened.
import dynamic from "next/dynamic";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft } from "@/components/icons";
import { coinSeen, INK_ID, NATIVE, sameAddr } from "@/lib/inkpad/bridge/chains";
import { book, mine, nowOwner, open, runner } from "@/lib/inkpad/bridge/engine";
import { FIRST_PAIR, linkOf, pairOf, withFar, type Pair } from "@/lib/inkpad/bridge/links";
import { free, settled, type Sent } from "@/lib/inkpad/bridge/sent";
import { plain } from "@/lib/inkpad/bridge/show";
import { INKPAD } from "@/lib/inkpad/site";
import { part } from "@/lib/inkpad/parts";
import { Form } from "./bridge/Form";
import { FAR_FIRST, keep, useBook, useHeld, useOwner, useRunner, useWide } from "./bridge/hooks";
import { Clock } from "./bridge/parts";
import { Rows, Track } from "./bridge/Track";
import { InkPageHead } from "./InkPageHead";

const Hold = () => <div className="glass ib-card ib-hold" aria-hidden />;
const Past = dynamic(() => part(() => import("./bridge/Past")).then((m) => m.Past), { ssr: false, loading: Hold });
const Sol = dynamic(() => part(() => import("./bridge/Sol")).then((m) => m.Sol), { ssr: false, loading: Hold });
const Sky = dynamic(() => part(() => import("./bridge/Sky")).then((m) => m.Sky), { ssr: false, loading: () => <div className="ib-sky" aria-hidden /> });
const OlderOpen = dynamic(() => part(() => import("./bridge/OlderOpen")).then((m) => m.OlderOpen), { ssr: false });

/** Solana as links of this site name it. */
const SOLANA = "792703809:";
/** Finished transfers stay beside the card this long. */
const RECENT_MS = 600_000;
const FAR = FAR_FIRST.filter((id) => id !== INK_ID);

export function InkBridge() {
  // (the server and the first picture know no link: both show the opening pair)
  const [pair, setPair] = useState<Pair>(FIRST_PAIR), [ready, setReady] = useState(false);
  const [at, setAt] = useState<"bridge" | "past" | "solana">("bridge"), [shown, setShown] = useState<string | null>(null), [older, setOlder] = useState(false);
  const touched = useRef(false), all = useBook(), owner = useOwner(), wide = useWide(), sending = useRunner().on;

  useEffect(() => {
    const q = new URLSearchParams(window.location.search), from = q.get("from"), to = q.get("to");
    if (from || to) { touched.current = true; setPair(pairOf(from, to)); if (from?.startsWith(SOLANA) || to?.startsWith(SOLANA)) setAt("solana"); }
    if (keep.get("amount")) touched.current = true;
    // the last transfer of this tab is on the page again, unless it was put away after it was made
    const close = open(), last = keep.get("shown"), m = mine();
    if (last && !last.startsWith("-")) setShown(last); else if (m && m.askedAt > Number(last.slice(1) || 0)) setShown(m.id);
    setReady(true);
    // the old bridge's own list (Solana goes through it still): shown here only while one of it is under way
    let on = true;
    void import("@/lib/client/bridgeHistory").then((m) => { if (on) setOlder(m.loadBridgeHistory().some((e) => e.status === "pending" && Date.now() - e.at < 7 * 86_400_000)); }).catch(() => {});
    return () => { on = false; close(); };
  }, []);
  // a list that is being sent stands on the wallet connected now, and stops with the page: nobody signs what they cannot see
  useEffect(() => { nowOwner(() => owner); }, [owner]);
  useEffect(() => () => { runner.stop(); nowOwner(() => null); }, []);
  // the address bar names what is on the page, so a reload and a shared link open the same
  useEffect(() => {
    if (!ready || at === "solana") return;
    const q = new URLSearchParams(window.location.search), l = linkOf(pair);
    if (q.get("from") === l.from && q.get("to") === l.to) return;
    q.set("from", l.from); q.set("to", l.to);
    window.history.replaceState(window.history.state, "", `${window.location.pathname}?${q.toString().replace(/%3A/g, ":")}${window.location.hash}`);
  }, [ready, pair, at]);

  // a wallet with ETH on another chain than Base starts from there, unless a link or the person said something else
  const held = useHeld(owner, FAR_FIRST), known = FAR.filter((id) => held.knows(id)).length;
  useEffect(() => {
    if (!ready || !owner || touched.current || !known) return;
    const choose = () => {
      if (touched.current) return;
      const best = FAR.map((id) => ({ id, eth: held.of(id, NATIVE) ?? 0n })).sort((a, b) => (b.eth > a.eth ? 1 : b.eth < a.eth ? -1 : 0))[0];
      touched.current = true;
      if (best.eth > 10n ** 14n) setPair((p) => withFar(p, best.id, NATIVE));
    };
    if (known === FAR.length) return choose();
    const t = setTimeout(choose, 2_500); // (one node that does not answer holds nobody up)
    return () => clearTimeout(t);
  }, [ready, owner, known]); // eslint-disable-line react-hooks/exhaustive-deps

  // (the pressed button leaves the page together with its card: the keyboard goes on from the card that took its place)
  const main = useRef<HTMLDivElement>(null), turned = useRef(false);
  const show = useCallback((id: string | null) => { turned.current = true; setShown(id); keep.set("shown", id ?? `-${Date.now()}`); if (id) setAt("bridge"); }, []);
  const it = shown && at === "bridge" ? all.find((s) => s.id === shown) : undefined;
  useEffect(() => {
    if (!turned.current) return;
    turned.current = false;
    if (document.activeElement && document.activeElement !== document.body) return;
    const next = main.current?.querySelector<HTMLElement>("h2[tabindex]") ?? (matchMedia("(pointer: coarse)").matches ? null : main.current?.querySelector<HTMLElement>("[data-ink-bridge-amount]"));
    next?.focus({ preventScroll: true });
  }, [it?.id, at]);
  // (once its end was seen, the next visit opens on the card again and this one stands beside it)
  const ended = it && settled(it) ? it.id : null;
  useEffect(() => { if (ended) keep.set("shown", `-${Date.now()}`); }, [ended]);
  const more = (id: string) => {
    // one that never left (or came back) is on the card again, amount and wallet and all; one of a list stays in its list
    const s: Sent | undefined = book.all().find((x) => x.id === id);
    if (s && free(s) && !(s.group && keep.get("who") === "many")) {
      const own = sameAddr(s.recipient, s.owner);
      touched.current = true; keep.set("amount", plain(BigInt(s.amount), coinSeen(s.from, s.coin)?.decimals ?? 18)); keep.set("who", own ? "me" : "other"); if (!own) keep.set("to", s.recipient);
      setPair({ from: s.from, coin: s.coin, to: s.to, get: s.get });
    }
    show(null);
  };
  const [, beat] = useState(0);
  useEffect(() => { const t = setInterval(() => beat((n) => n + 1), 60_000); return () => clearInterval(t); }, []);
  const near = useMemo(() => (ready ? all.filter((s) => s.id !== it?.id && (!settled(s) || Date.now() - (s.endedAt ?? s.askedAt) < RECENT_MS)) : []), [ready, all, it?.id]);
  const past = at === "past", out = pair.from === INK_ID;

  return (
    <div className="ib-page" data-ink-bridge={at}>
      <div className="ib-head">
        <InkPageHead icon="bridge" title="Bridge" accent={past ? "history." : `${out && at === "bridge" ? "from" : "to"} ${INKPAD.chainLabel}.`}>
          <button type="button" onClick={() => setAt(past ? "bridge" : "past")} aria-pressed={past} aria-label={past ? "Back to the bridge" : "History"} title={past ? "Bridge" : "History"} className="btn-ghost ib-past" data-ink-bridge-past>
            {past ? <ArrowLeft aria-hidden size={17} /> : <Clock />}<span>{past ? "Bridge" : "History"}</span>
          </button>
        </InkPageHead>
      </div>
      <div className="ib-main" ref={main}>
        {past ? <Past onOpen={show} /> : at === "solana" ? <Sol out={out} onBack={() => setAt("bridge")} onHistory={() => setAt("past")} />
          : it ? <Track key={it.id} s={it} onMore={() => more(it.id)} />
            : <Form pair={pair} setPair={setPair} onSent={show} onSolana={() => setAt("solana")} onTouch={() => { touched.current = true; }} />}
      </div>
      <div className="ib-side">
        {wide && !past ? <Sky far={at === "solana" ? 0 : it ? (it.from === INK_ID ? it.to : it.from) : out ? pair.to : pair.from} out={(it ?? pair).from === INK_ID} locked={sending} onPick={(id) => { touched.current = true; setAt("bridge"); show(null); setPair((p) => withFar(p, id)); }} onSolana={() => setAt("solana")} /> : null}
        {!past && near.length ? <section className="glass ib-card" aria-label="Your transfers" data-ink-bridge-near><Rows list={near.slice(0, 5)} label="Your transfers" onOpen={show} /></section> : null}
        {older && at === "bridge" ? <OlderOpen onHistory={() => setAt("past")} /> : null}
        {/* What happens when a transfer is not filled (measured 2026-12-19 on Robinhood Chain to Ink: 34 of the last 40
            transfers on the Across route arrived in 1 to 8 seconds; 6 were not filled and were refunded after the route's
            fill deadline, about 2.5 hours). */}
        <p className="px-1 text-[12px] leading-5 text-mut" data-ink-bridge-refund>
          Most transfers arrive in seconds. One that is not filled is refunded, usually to your wallet on the chain you sent from; on some routes that takes about 2.5 hours.
        </p>
      </div>
    </div>
  );
}
