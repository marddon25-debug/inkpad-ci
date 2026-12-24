"use client";
// The card itself: from, to, how much, what arrives, what it costs, and one button that always says the next thing to do.
// Which route is taken, and every check before the wallet is asked, is decided in lib/inkpad/bridge.
import dynamic from "next/dynamic";
import clsx from "clsx";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { getAddress, isAddress } from "viem";
import { ArrowUpDown, CaretDown, Check, Info, Wallet } from "@/components/icons";
import { openWalletSheet } from "@/lib/client/wallets/hub";
import { chainOf, coinOf, INK_ID, isNative, NATIVE, type Addr } from "@/lib/inkpad/bridge/chains";
import { gasOf, gasUsd, leaveWallet, NOBODY, quotes, send } from "@/lib/inkpad/bridge/engine";
import { isNo, line } from "@/lib/inkpad/bridge/errors";
import { flip, withFar, withNear, type Pair } from "@/lib/inkpad/bridge/links";
import { agreedTo, lostLine, lostOf, lostShort } from "@/lib/inkpad/bridge/lost";
import type { View } from "@/lib/inkpad/bridge/race";
import type { Stage } from "@/lib/inkpad/bridge/send";
import { holding } from "@/lib/inkpad/bridge/sent";
import { lessSure, shownOf, standing, type Worse } from "@/lib/inkpad/bridge/sign";
import { about, amount as show, cost, mostOf, nextStep, plain, short, usd, worth } from "@/lib/inkpad/bridge/show";
import { BY_NAME, keyOf, type Ask } from "@/lib/inkpad/bridge/types";
import { allowance, switchTo, useWalletChain } from "@/lib/inkpad/bridge/wallet";
import { unitsOf } from "@/lib/inkpad/spend";
import { part } from "@/lib/inkpad/parts";
import { FAR_FIRST, useBook, useDock, useFit, useGas, useHeld, useKept, useLook, useOwner, usePrices, useRunner, useView } from "./hooks";
import { Bead, CoinMark, Fact, Net, Roll } from "./parts";

const Wait = () => <div className="ib-hold" aria-hidden />;
const Pick = dynamic(() => part(() => import("./Pick")).then((m) => m.Pick), { ssr: false });
const Many = dynamic(() => part(() => import("./Many")).then((m) => m.Many), { ssr: false, loading: Wait });

type Who = "me" | "other" | "many";
const WHO = [["me", "My wallet"], ["other", "Another"], ["many", "Several"]] as const;
/** After this long the person may stop waiting for the wallet. */
const PATIENCE_MS = 15_000;
/** The first press only shows what the transfer loses; a double click is one press. */
const TWICE_MS = 700;
const capital = (s: string) => s[0].toUpperCase() + s.slice(1);

export function Form({ pair, setPair, onSent, onSolana, onTouch }: {
  pair: Pair; setPair: (p: Pair) => void;
  /** a transfer was made, or the wallet gave no clear answer about it */
  onSent: (id: string) => void;
  onSolana: () => void;
  /** the person typed or picked something: nothing is chosen for them any more */
  onTouch: () => void;
}) {
  const id = useId(), owner = useOwner(), walletChain = useWalletChain();
  const out = pair.from === INK_ID, far = out ? pair.to : pair.from;
  const chain = chainOf(pair.from)!, dest = chainOf(pair.to)!, coin = coinOf(pair.from, pair.coin)!, get = coinOf(pair.to, pair.get)!;
  const [typed, setTyped] = useKept("amount"), [who, setWho] = useKept("who"), [toText, setToText] = useKept("to");
  const mode: Who = who === "other" || who === "many" ? who : "me", many = mode === "many";
  const [picking, setPicking] = useState<{ side: "from" | "to"; what: "net" | "coin" } | null>(null), [openRoutes, setOpenRoutes] = useState(false);
  const [ticked, setTicked] = useState(""), [stage, setStage] = useState<Stage | "switch" | null>(null), [slow, setSlow] = useState(false);
  const [note, setNote] = useState<{ key: string; text: string; bad?: boolean } | null>(null);
  const [worse, setWorse] = useState<Worse | null>(null);
  // a transfer that loses a good part of the money: for which one, and for how much of it, the person pressed once
  const [yes, setYes] = useState<{ key: string; bps: number | null; at: number } | null>(null);
  const button = useRef<HTMLButtonElement>(null), figure = useRef<HTMLSpanElement>(null), dock = useRef<HTMLDivElement>(null), field = useRef<HTMLInputElement>(null);

  const chains = useMemo(() => [...new Set([...FAR_FIRST, far])], [far]);
  const held = useHeld(owner, chains), gasNow = useGas(pair.from), prices = usePrices([pair.from], [coin, get].flatMap((c) => (c.usd === "BTC" ? ["BTC"] : c.usd === null ? [c.symbol] : [])));
  const all = useBook(), view = useView(), sending = useRunner().on, [arrives, setArrives] = useState<bigint | null>(null);

  // ── where it goes ──
  const text = toText.trim(), other = mode === "other" && /^0x[0-9a-fA-F]{40}$/.test(text) && isAddress(text) ? getAddress(text) : null;
  const look = useLook(pair.to, mode === "other" ? other : owner), mine = useLook(pair.from, mode === "other" ? null : owner);
  const stop = look.state === "read" ? look.stop : null;
  const warn = look.state !== "read" ? null : look.mind ?? (mode === "other" ? (look.contract ? `A contract on ${dest.name}, not a wallet. Coins sent to it can be lost.` : null)
    : mine.state === "read" && mine.contract && !look.contract ? `Your wallet is a contract on ${chain.name} and is not on ${dest.name}: nobody could open it there.` : null);
  const badRecipient = !!stop || (mode === "other" && (!other || look.state === "asking"));
  const hint = stop ? capital(stop) : mode !== "other" || !text ? null : !other ? "That is not a wallet address." : look.state === "asking" ? "Checking the address" : look.state === "unread" ? `${dest.name} did not answer. Check it yourself.` : look.state === "read" && look.blank && !warn ? `Never used on ${dest.name} yet.` : null;

  // ── what is asked ──
  const units = unitsOf(typed, coin.decimals) ?? 0n;
  const ask = useMemo<Ask | null>(() => (units > 0n ? { from: pair.from, coin: pair.coin, to: pair.to, get: pair.get, amount: units, owner: owner ?? NOBODY, recipient: other ?? owner ?? NOBODY } : null), [pair, units, owner, other]);
  const key = ask ? keyOf(ask) : "";
  useEffect(() => { quotes.want(many ? null : ask); }, [key, many]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => quotes.want(null), []);
  // what the page stands on right now: the press compares it before every step, the last time as the wallet opens
  const now = useRef<string | null>(null);
  useLayoutEffect(() => { now.current = owner && !badRecipient && !many ? key : null; });
  useEffect(() => () => { now.current = null; }, []); // (gone from the page before the wallet opened: it does not open)
  // the card goes while its press is under way: nobody is left here to stop waiting for the wallet, so that is done for them.
  // (an answer that comes later is written down all the same; the page does not jump to it)
  const run = useRef(0), pressed = useRef(false); // (run counts the presses: an answer to one that was given up says nothing here)
  useEffect(() => () => { run.current++; if (pressed.current) leaveWallet(); }, []);
  const current: View = view.key === key ? view : { ...view, state: "asking", best: null, routes: [], limit: null };
  const { route, was } = standing(worse, key, current.best);
  const tickKey = warn ? `${pair.from}${pair.to}${other ?? owner}${warn}` : "";
  useEffect(() => { setNote((n) => (n && n.key !== key ? null : n)); }, [key]);

  // ── what the coin's contract lets the bridge take already ──
  const mayKey = owner && route?.spender ? `${owner}${pair.from}${pair.coin}${route.spender}` : "", [may, setMay] = useState<{ key: string; v: bigint | null }>({ key: "", v: null });
  const readMay = useCallback(() => { if (mayKey && ask && route?.spender) void allowance(ask, route.spender).then((v) => setMay({ key: mayKey, v })); }, [mayKey]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(readMay, [readMay]);

  const has = held.of(pair.from, pair.coin), gas = ask ? gasOf(ask, route) : null;
  const lost = ask && route ? lostOf(ask, route, prices) : null, sure = !!yes && !!lost && yes.key === key && lost.verdict === "ask" && agreedTo(yes.bps, lost);
  const step = nextStep({ stage, owner, walletChain, ask, badRecipient, tick: !!warn && ticked !== tickKey, held: has, gasHeld: held.of(pair.from, NATIVE), gas, view: current, same: ask && owner ? holding(all, ask) : undefined, route, was, lost, sure, allowed: may.key === mayKey ? may.v : null });

  // ── the press ──
  useEffect(() => { setSlow(false); if (stage !== "wallet" && stage !== "approve" && stage !== "switch") return; const t = setTimeout(() => setSlow(true), PATIENCE_MS); return () => clearTimeout(t); }, [stage]);
  const say = (t: string, bad = false) => setNote({ key, text: t, bad });
  // what stands under the button: what the last press came to, or why the button names another figure (as long as that is so)
  const told: { text: string; bad?: boolean } | null = note ?? (was && route && !stage ? { text: lessSure(route, was) ? "The least that arrives is lower now." : "The price moved. This is the new figure.", bad: true } : null);
  const go = async () => {
    if (stage) return;
    setNote(null);
    if (step.act === "connect") return openWalletSheet({ network: "evm", view: "connect" });
    if (step.act === "again") return quotes.again(true);
    if (step.act === "most") return setTyped(plain(current.limit ?? 0n, coin.decimals));
    if (step.act === "last") { const s = ask && holding(all, ask); return s ? onSent(s.id) : undefined; }
    const turn = ++run.current, still = () => run.current === turn;
    if (step.act === "switch") {
      setStage("switch");
      try { await switchTo(pair.from); } catch (e) { if (still()) say(isNo(e) ? "You kept your network. Nothing was sent." : line(e), true); }
      if (still()) setStage(null);
      return;
    }
    if (step.act !== "go" || !ask || !route) return;
    if (lost?.verdict === "ask" && !sure) return setYes({ key, bps: lost.bps, at: Date.now() });
    if (lost?.verdict === "ask" && Date.now() - yes!.at < TWICE_MS) return;
    const shown = shownOf(ask, route), alone = current.routes.every((r) => r.by === "relay");
    setWorse((w) => (w && w.key === key ? { ...w, was: shown } : null)); // (agreed to by this press)
    setStage("quote"); pressed.current = true;
    const o = await send(ask, shown, { agreed: !!warn && ticked === tickKey, key: () => now.current, say: (s) => { if (still()) setStage(s); } }).catch((e): { k: "wallet"; note: string } => ({ k: "wallet", note: line(e) }));
    if (!still()) return;
    setStage(null); pressed.current = false;
    switch (o.k) {
      case "sent": case "lost": setTyped(""); setWorse(null); setYes(null); return onSent(o.id);
      case "worse": quotes.stay(o.route, route, o.failed); return setWorse({ key, route: o.route, seen: quotes.get().best, was: shown });
      case "approved": setWorse(null); readMay(); return say(`${coin.symbol} approved, only this amount.`);
      case "refused": return say("Cancelled in your wallet. Nothing was sent.");
      case "changed": return say("Something changed. Nothing was sent.", true);
      case "poor": return say(`Not enough ${coin.symbol} on ${chain.name}${isNative(pair.coin) ? ", gas included" : `, or ${chain.gas} for gas`}.`, true);
      case "held": return say("Already on its way. Nothing more was sent.", true);
      case "nobody": return say(`Your wallet is a contract on ${chain.name}. It has to be on ${dest.name} too, or nobody can open it there.`, true);
      case "quiet": return say(`${chain.name} did not answer. Nothing was sent.`, true);
      case "none": return say(o.why !== "busy" ? "No bridge took it just now. Nothing was sent." : alone ? "Relay is busy just now, and no other bridge takes this pair. Nothing was sent. Try again in a minute." : "The bridges did not answer. Nothing was sent.", true);
      case "wallet": return say(o.note, true);
    }
  };
  const giveUp = () => { run.current++; setStage(null); pressed.current = false; const it = leaveWallet(); if (it) onSent(it); };

  // ── typing ──
  const max = has === null || !isNative(pair.coin) ? has : gasNow === null ? null : mostOf(has, gasNow, chain, route?.gas);
  const put = (v: string) => { onTouch(); setTyped(v); };
  // the text "Max" put in, and how many times it may still be lowered: the route it finds can take more gas than was kept back
  const full = useRef({ text: "", turns: 0 });
  useEffect(() => { const f = full.current; if (stage || !max || !f.turns || f.text !== typed || units <= max) return; full.current = { text: plain(max, coin.decimals), turns: f.turns - 1 }; setTyped(full.current.text); }, [max, typed]); // eslint-disable-line react-hooks/exhaustive-deps
  const part = (pct: number) => { if (has === null || max === null) return; const v = pct === 100 ? max : (has * BigInt(pct)) / 100n, cut = coin.decimals > 8 && pct !== 100 ? 10n ** BigInt(coin.decimals - 8) : 1n, text = plain(v - (v % cut), coin.decimals); full.current = { text: pct === 100 ? text : "", turns: 4 }; put(text); };
  const change = (v: string) => { const x = v.replace(/[^\d.]/g, ""); if (/^\d*\.?\d*$/.test(x) && x.length <= 40) put(x); };
  // Enter goes on to the button, and the next Enter presses it (a phone's "Done" puts the pad away: lib/inkpad/typing.ts)
  const enter = (e: KeyboardEvent) => { if (e.key !== "Enter" || matchMedia("(pointer: coarse)").matches) return; e.preventDefault(); if (e.type === "keyup" && step.act !== "none") button.current?.focus(); };
  const pick = (chainId: number, c?: Addr) => { onTouch(); setPicking(null); setPair(chainId === INK_ID && c ? withNear(pair, c) : withFar(pair, chainId, c)); };
  const turnRound = () => { onTouch(); setNote(null); setPair(flip(pair)); };
  const idle = !!owner && !ask, up = useDock(dock, idle || many, figure);
  // what there is to say about the press: under the button, or right above it while the button floats
  const stopping = stage === "busy" ? <button type="button" className="ib-link" onClick={giveUp}>The bridge is busy. Asking again. Stop waiting</button>
    : slow && (stage === "wallet" || stage === "approve" || stage === "switch") ? <button type="button" className="ib-link" onClick={giveUp}>No answer from your wallet? Stop waiting</button> : null;
  const locked = !!stage || sending, waiting = !many && !!ask && !route && current.state === "asking";
  const gets = many ? arrives : route?.out ?? null, getsText = gets === null ? "" : show(gets, get.decimals);
  useFit(field, `${typed}${coin.symbol}`); useFit(figure, `${getsText}${get.symbol}`);

  const head = (side: "from" | "to") => {
    const cid = side === "from" ? pair.from : pair.to, net = chainOf(cid)!, h = held.of(cid, side === "from" ? pair.coin : pair.get);
    const face = <><Net id={cid} size={26} /><b>{net.name}</b></>;
    return (
      <div className="ib-top">
        <span className="ib-dir">{side === "from" ? "From" : "To"}</span>
        {cid === INK_ID ? <span className="ib-net-pill">{face}</span>
          : <button type="button" className="ib-net-pill" onClick={() => setPicking({ side, what: "net" })} disabled={locked} aria-haspopup="dialog" aria-label={`${side === "from" ? "From" : "To"} ${net.name}. Change the network`} data-ink-bridge-net={cid}>{face}<CaretDown size={13} aria-hidden /></button>}
        {side === "to" && mode !== "me" ? null : <span className="ib-bal" title="Your balance"><Wallet size={14} aria-hidden /><span className="sr-only">Balance</span><b className="lq-num" data-ink-bridge-held={side}>{owner ? show(h, (side === "from" ? coin : get).decimals) : "-"}</b></span>}
      </div>
    );
  };
  const coinPill = (side: "from" | "to") => {
    const c = side === "from" ? coin : get;
    return <button type="button" className="ib-pick" onClick={() => setPicking({ side, what: "coin" })} disabled={locked} aria-haspopup="dialog" aria-label={`${side === "from" ? "Send" : "Receive"} ${c.symbol}. Change the coin`} data-ink-bridge-coin={c.symbol}><CoinMark coin={c} size={32} /><b>{c.symbol}</b><CaretDown size={13} aria-hidden /></button>;
  };

  return (
    <section className="glass ib-card" aria-label="Bridge" data-ink-bridge-form>
      <Bead name="Direction" value={out ? "out" : "in"} options={[["in", "Into Ink"], ["out", "Out of Ink"]]} disabled={locked} onChange={(v) => { if ((v === "out") !== out) turnRound(); }} />

      <div className="ib-pair">
        <div className="ib-box">
          {head("from")}
          <div className="ib-row">
            <input ref={field} id={`${id}a`} type="text" inputMode="decimal" autoComplete="off" autoCorrect="off" spellCheck={false} enterKeyHint="done" placeholder="0.0" value={typed} disabled={locked} onChange={(e) => change(e.target.value)} onKeyDown={enter} onKeyUp={enter} aria-label={many ? `${coin.symbol} for each wallet` : `How much ${coin.symbol} to send`} aria-describedby={`${id}s`} className="ib-in lq-num" data-ink-bridge-amount />
            {coinPill("from")}
          </div>
          <div className="ib-foot">
            <span className="ib-usd">{many ? "each" : ask ? usd(worth(coin, units, prices)) : ""}</span>
            <span className="ib-quick" role="group" aria-label="Part of your balance">{[25, 50, 75, 100].map((p) => <button key={p} type="button" disabled={locked || !has || max === null || max <= 0n} onClick={() => part(p)}>{p === 100 ? "Max" : `${p}%`}</button>)}</span>
          </div>
        </div>
        <button type="button" className="ib-turn" onClick={turnRound} disabled={locked} aria-label="Turn the direction round" data-ink-bridge-turn><ArrowUpDown size={19} aria-hidden /></button>
        <div className="ib-box ib-gets">
          {head("to")}
          <div className="ib-row">
            {/* (one line for a reader that hears the page; the big figure is the same one) */}
            <span className="sr-only" role="status">{route && !many ? `You receive ${show(route.out, get.decimals)} ${get.symbol}` : ""}</span>
            <span ref={figure} className="ib-in lq-num" aria-hidden data-wait={waiting ? "" : undefined} data-none={gets === null ? "" : undefined} data-ink-bridge-out>{getsText ? <Roll text={getsText} /> : waiting ? <i className="ib-think"><i /><i /><i /></i> : ask && !many ? "-" : "0.0"}</span>
            {coinPill("to")}
          </div>
          <div className="ib-foot"><span className="ib-usd">{gets !== null ? `${usd(worth(get, gets, prices))}${many ? " in all" : ""}` : ""}</span>{route && !many && show(route.least, get.decimals) !== show(route.out, get.decimals) ? <span className="ib-least">at least <b className="lq-num">{show(route.least, get.decimals)}</b></span> : null}</div>
        </div>
      </div>

      <div className="ib-to">
        <div className="ib-chips" role="group" aria-label="Who receives it">
          {WHO.map(([v, label]) => <button key={v} type="button" className="ink-pick" aria-pressed={mode === v} disabled={locked} onClick={() => { setWho(v); setNote(null); }} data-ink-bridge-who={v}>{label}</button>)}
        </div>
        {mode === "other" ? (
          <input type="text" value={toText} disabled={locked} onChange={(e) => setToText(e.target.value)} placeholder={`0x... wallet on ${dest.name}`} aria-label={`Wallet address on ${dest.name}`} aria-invalid={!!stop || (!!text && !other)} aria-describedby={`${id}h`} autoComplete="off" autoCapitalize="none" autoCorrect="off" spellCheck={false} className="input ib-addr" data-ink-bridge-to />
        ) : null}
        {hint ? <span id={`${id}h`} className="ib-hint" role="status" data-bad={stop || (text && !other) ? "" : undefined}>{hint}</span> : null}
        {warn && !stop ? <label className="ib-tick"><input type="checkbox" checked={ticked === tickKey} disabled={locked} onChange={(e) => setTicked(e.target.checked ? tickKey : "")} /><i aria-hidden><Check size={15} /></i><span>{warn}</span></label> : null}
      </div>

      {many ? <Many pair={pair} each={units > 0n ? units : null} owner={owner} walletChain={walletChain} held={has} gasHeld={held.of(pair.from, NATIVE)} gasNow={gasNow} prices={prices} onOut={setArrives} onOpen={onSent} /> : (
        <>
          <div className="ib-facts">
            <Fact k="Cost" title="Everything it costs, gas included">{ask && route ? usd(cost(ask, route, gasUsd(ask, route), prices)) : "-"}</Fact>
            <Fact k="Time">{route ? about(route.seconds) : "-"}</Fact>
            <button type="button" className="ib-fact ib-via" onClick={() => setOpenRoutes((v) => !v)} disabled={!current.routes.length} aria-expanded={openRoutes && current.routes.length > 0} data-ink-bridge-routes><small>{current.routes.length > 1 ? `${current.routes.length} routes` : "Route"}</small><b>{route ? BY_NAME[route.by] : "-"}{current.routes.length ? <CaretDown size={13} aria-hidden /> : null}</b></button>
          </div>
          {openRoutes && ask && current.routes.length ? (
            <div className="ib-routes" role="group" aria-label="Routes">
              {current.routes.map((r, i) => (
                <button key={r.by} type="button" aria-pressed={r.by === route?.by} disabled={locked} onClick={() => quotes.choose(i === 0 ? null : r.by)} data-route={r.by}>
                  <span><b>{r.via}</b><small>{about(r.seconds)}, cost {usd(cost(ask, r, gasUsd(ask, r), prices))}</small></span>
                  <span><b className="lq-num">{show(r.out, get.decimals)}</b><small>{i === 0 ? "Best" : get.symbol}</small></span>
                </button>
              ))}
            </div>
          ) : null}
          {lost && lost.verdict !== "fine" && !stage ? <p id={`${id}l`} className={clsx("ink-told", lost.verdict === "stop" && "ink-told-no")} role="note" data-ink-lost={lost.verdict}><Info size={14} aria-hidden className="mt-0.5 shrink-0" /><span>{lostLine(lost, usd)}</span></p> : null}
          <div ref={dock} className="ib-do" data-idle={idle ? "" : undefined} data-up={up || undefined}>
            {!up ? null : stopping ? <div className="ib-peek">{stopping}</div> : told ? <div className="ib-peek" data-bad={told.bad ? "" : undefined} aria-hidden>{told.text}</div>
              : lost && lost.verdict !== "fine" && !stage ? <div className="ib-peek" data-bad="" aria-hidden>{lostShort(lost)}</div>
              : up === "over" && route ? <div className="ib-peek" aria-hidden>You get <b className="lq-num">{show(route.out, get.decimals)} {get.symbol}</b></div> : null}
            <button ref={button} type="button" className="btn-primary btn-lg ib-go" onClick={() => void go()} disabled={step.act === "none"} aria-busy={step.busy} aria-describedby={lost && lost.verdict !== "fine" ? `${id}l` : undefined} data-ink-bridge-go={step.act}>{step.busy ? <i className="ib-spin" aria-hidden /> : null}{step.label}</button>
          </div>
          <div id={`${id}s`} className="ib-say" role="status" data-bad={told?.bad ? "" : undefined}>
            {stopping ? (up ? null : stopping) : told ? <span>{told.text}</span> : owner && ask && (mode === "me" || other) ? <span>To {short(other ?? owner)} on {dest.name}</span> : null}
          </div>
        </>
      )}
      {picking ? <Pick {...picking} chainId={picking.side === "from" ? pair.from : pair.to} other={picking.side === "from" ? pair.to : pair.from} coin={picking.side === "from" ? pair.coin : pair.get} owner={owner} onNet={pick} onCoin={pick} onSolana={() => { setPicking(null); onSolana(); }} onClose={() => setPicking(null)} /> : null}
    </section>
  );
}
