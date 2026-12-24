"use client";
// "Several": a pasted list of wallets, each its own transfer from the connected wallet, signed one after another. The list is
// kept in this browser until a new one is begun; who was paid is read from the transfers themselves, so a reload or a stop
// half way pays nobody twice. The list cannot be changed while it is being sent.
import { useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { Check, Info } from "@/components/icons";
import { openWalletSheet } from "@/lib/client/wallets/hub";
import { recipientBlockReason } from "@/lib/recipientSafety";
import { chainOf, coinOf, coinSeen, isNative, sameAddr, type Addr } from "@/lib/inkpad/bridge/chains";
import { gasOf, gasUsd, leaveWallet, NOBODY, quotes, runner, visible } from "@/lib/inkpad/bridge/engine";
import { isNo, line } from "@/lib/inkpad/bridge/errors";
import type { Pair } from "@/lib/inkpad/bridge/links";
import { LIST_MAX, paidBefore, readList, readLooks, sentOf, whyNever } from "@/lib/inkpad/bridge/list";
import { agreedTo, lostLine, lostOf, worst } from "@/lib/inkpad/bridge/lost";
import { askOf, haltLine, left, manyStep, sum, type Plan } from "@/lib/inkpad/bridge/many";
import { holding } from "@/lib/inkpad/bridge/sent";
import { amount as show, brings, cost, short, usd, worth, type Prices } from "@/lib/inkpad/bridge/show";
import { whyOf } from "@/lib/inkpad/bridge/send";
import { LIST_KEY as KEY } from "@/lib/inkpad/bridge/store";
import { isOffer, type Offer, type Refusal, type Why } from "@/lib/inkpad/bridge/types";
import { switchTo } from "@/lib/inkpad/bridge/wallet";
import { inkIsSecret } from "@/lib/inkpad/secrets";
import { commaOf } from "@/lib/inkpad/typing";
import { useBook, useClock, useDock, useLooks, useRunner } from "./hooks";
import { Fact } from "./parts";
import { chipOf, day } from "./Track";

const STAGE = { quote: "Pricing", busy: "Bridge is busy", approve: "Approve it", check: "Checking", wallet: "In your wallet" } as const;
const group = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()));
const never = (a: string) => { const r = recipientBlockReason(a); return r ? whyNever(r) : null; };
/** A figure is asked for again when it is this old; one question at a time, with a rest between them. */
const OLD_MS = 45_000, REST_MS = 700;
/** The first press only shows what the list loses; a double click is one press. */
const TWICE_MS = 700;

export function Many({ pair, each, owner, walletChain, held, gasHeld, gasNow, prices, onOut, onOpen }: {
  pair: Pair; /** the amount typed above: for every line that names none */ each: bigint | null;
  owner: Addr | null; walletChain: number | undefined; held: bigint | null; gasHeld: bigint | null; gasNow: bigint | null; prices: Prices;
  /** what arrives in all, for the figure above */ onOut: (total: bigint | null) => void;
  onOpen: (id: string) => void;
}) {
  const coin = coinOf(pair.from, pair.coin)!, get = coinOf(pair.to, pair.get)!, chain = chainOf(pair.from)!;
  const [saved, setSaved] = useState({ text: "", group: "" }), all = useBook(), run = useRunner();
  const [note, setNote] = useState(""), [turning, setTurning] = useState(false), [slow, setSlow] = useState(false), [ticked, setTicked] = useState(""), [yes, setYes] = useState<{ key: string; bps: number | null; at: number } | null>(null), now = useClock(60_000);
  useEffect(() => { let was: { text?: unknown; group?: unknown } = {}; try { was = JSON.parse(localStorage.getItem(KEY) ?? "{}"); } catch { /* begins empty */ }
    const kept = typeof was.text === "string" ? was.text : "", key = inkIsSecret(kept); // (a wallet's key, put here by mistake: not kept a day longer)
    if (key) try { localStorage.removeItem(KEY); } catch { /* nothing is kept */ }
    setSaved({ text: key ? "" : kept, group: typeof was.group === "string" && was.group ? was.group : group() });
  }, []);
  const save = (s: { text: string; group: string }) => { setSaved(s); setNote(""); runner.clear(); try { localStorage.setItem(KEY, JSON.stringify(inkIsSecret(s.text) ? { ...s, text: "" } : s)); } catch { /* kept on the page only */ } };
  const list = useMemo(() => readList(saved.text, coin, each, commaOf(typeof navigator === "undefined" ? undefined : navigator.language), never), [saved.text, coin, each]);
  const plan: Plan = { group: saved.group, from: pair.from, coin: pair.coin, to: pair.to, get: pair.get, owner: owner ?? NOBODY, rows: list.rows };
  const todo = left(plan, all), total = sum(todo);
  // who stands at the addresses still to be paid: a contract is ticked first, a coin's own is refused
  const looks = useLooks(pair.to, todo.map((x) => x.row.recipient)), seen = readLooks(todo.map((x) => ({ line: x.row.line, look: looks(x.row.recipient) })), chainOf(pair.to)!.name);
  const problem = list.problem ?? seen.stop, tickKey = seen.mind ? `${saved.group}${seen.mind}` : "";

  // ── what arrives, asked once for each different amount ──
  const figs = useRef(new Map<string, { route: Offer | null; why: Why | null; at: number }>()), [, beat] = useState(0);
  const pairKey = `${pair.from}${pair.coin}${pair.to}${pair.get}`, amounts = [...new Set(todo.map((x) => String(x.row.amount)))].join();
  const fig = (n: bigint) => figs.current.get(`${pairKey}${n}`)?.route ?? null;
  useEffect(() => {
    if (!amounts) return;
    let on = true, timer: ReturnType<typeof setTimeout>;
    const next = async () => {
      const due = visible() && !runner.get().on ? amounts.split(",").find((n) => { const f = figs.current.get(`${pairKey}${n}`); return !f || performance.now() - f.at > (!f.route ? (f.why === "busy" ? 5_000 : 60_000) : f.route.by === "lifi" ? 300_000 : OLD_MS); }) : undefined;
      if (due) {
        // (LI.FI counts its questions: it is left out once another bridge had an answer)
        const was = figs.current.get(`${pairKey}${due}`)?.route ?? null, skip = was && was.by !== "lifi" ? (["lifi"] as const) : [];
        const x = await quotes.glance({ from: pair.from, coin: pair.coin, to: pair.to, get: pair.get, amount: BigInt(due), owner: owner ?? NOBODY, recipient: owner ?? NOBODY }, skip);
        if (!on) return;
        const got = !Array.isArray(x) && isOffer(x as Offer) ? (x as Offer) : null, why = got ? null : whyOf(x as readonly Refusal[]);
        // (a figure stays up while nobody answers; a real no takes it away)
        figs.current.set(`${pairKey}${due}`, { route: got ?? (why === "busy" ? was : null), why, at: performance.now() });
        beat((n) => n + 1);
      }
      if (on) timer = setTimeout(() => void next(), due ? REST_MS : 2_000);
    };
    timer = setTimeout(() => void next(), 500);
    return () => { on = false; clearTimeout(timer); };
  }, [amounts, pairKey, owner]); // eslint-disable-line react-hooks/exhaustive-deps

  const routes = todo.map((x) => ({ a: askOf(plan, x.row), r: fig(x.row.amount) })), priced = routes.every((x) => x.r), stuck = todo.map((x) => figs.current.get(`${pairKey}${x.row.amount}`)).find((f) => f && !f.route)?.why ?? null;
  const costs = routes.map(({ a, r }) => (r ? cost(a, r, gasUsd(a, r), prices) : null)), whole = costs.length && costs.every((c) => c !== null) ? costs.reduce<number>((s, c) => s + c!, 0) : null;
  // the line that loses the most of its money on the way
  const lines = run.on ? [] : routes.flatMap(({ a, r }, k) => (r ? [{ ...lostOf(a, r, prices), i: todo[k].i }] : [])), lost = worst(lines), at = lines.find((l) => l === lost)?.i ?? 0;
  const lostKey = `${saved.group}${pairKey}${amounts}`, sure = !!yes && !!lost && yes.key === lostKey && lost.verdict === "ask" && agreedTo(yes.bps, lost);
  const gas = routes.length && gasNow !== null ? routes.reduce((s, { a, r }) => s + (gasOf(a, r) ?? 0n), 0n) : null;
  // (a wallet that was paid shows what was sent to it, in the coin and from the network it was sent in, whatever stands on the
  // page by now; the sum above counts what comes as the coin that stands there)
  const rows = list.rows.map((r) => {
    const s = sentOf(all, saved.group, r), before = !!now && !run.on && paidBefore(s, plan, r, now), f = s ? null : fig(r.amount), x = (s && coinSeen(s.from, s.coin)) || coin, y = s ? coinSeen(s.to, s.get) : get;
    const gets = s && brings(s), comes = gets ? `${gets.text}${gets.least ? " or more" : ""}` : f && `${show(f.out, get.decimals)} ${get.symbol}`;
    const text = `${show(s ? BigInt(s.amount) : r.amount, x.decimals)} ${before && s ? `${x.symbol} on ${day(s.askedAt)}` : comes ? `${x.symbol === y?.symbol ? "" : `${x.symbol} `}to ${comes}` : x.symbol}`;
    return { r, s, before, text, out: !s ? f?.out ?? null : s.to !== pair.to || !sameAddr(s.get, pair.get) ? 0n : BigInt(s.came?.units && sameAddr(s.came.coin, s.get) ? s.came.units : s.out) };
  });
  const again = rows.filter((x) => x.before).length, anew = () => save({ text: saved.text, group: group() });
  // those whose own cards say what can be done: not sent after all, or on the way back; and the next one, made before outside this list
  const gone = rows.filter(({ s }) => (s?.at === "unknown" || s?.at === "sent") && s.absent), back = rows.filter(({ s }) => s?.at === "refunding"), twin = todo.length && !run.on ? holding(all, askOf(plan, todo[0].row)) : undefined;
  const arrives = rows.length ? rows.reduce<bigint | null>((n, x) => (n === null || x.out === null ? null : n + x.out), 0n) : null;
  useEffect(() => { onOut(arrives); }, [arrives]); // eslint-disable-line react-hooks/exhaustive-deps
  const step = manyStep({ on: run.on, turning, owner: !!owner, onChain: walletChain === pair.from, rows: list.rows.length, left: todo.length, again, gone: gone.length, back: back.length, twin: !!twin?.absent, problem: !!problem, looking: seen.looking, tick: !!tickKey && ticked !== tickKey, priced, stuck, total, held, gas, gasHeld, native: isNative(pair.coin), coin: coin.symbol, chain: chain.name, gasCoin: chain.gas, halt: run.halt, lost, sure });

  useEffect(() => { setSlow(false); if (run.stage !== "wallet" && run.stage !== "approve") return; const t = setTimeout(() => setSlow(true), 15_000); return () => clearTimeout(t); }, [run.stage, run.row]);
  const go = async () => {
    setNote("");
    if (step.act === "connect") return openWalletSheet({ network: "evm", view: "connect" });
    if (step.act === "new") return save({ text: "", group: group() });
    if (step.act === "anew") return anew();
    if (step.act === "see") { const s = todo.length ? twin : (gone[0] ?? back[0])?.s; return s && onOpen(s.id); }
    if (step.act === "again") { for (const [k, f] of figs.current) if (!f.route) figs.current.delete(k); return beat((n) => n + 1); }
    if (step.act === "switch") { setTurning(true); try { await switchTo(pair.from); } catch (e) { setNote(isNo(e) ? "You kept your network. Nothing was sent." : line(e)); } return setTurning(false); }
    if (step.act !== "go") return;
    if (lost?.verdict === "ask" && !sure) return setYes({ key: lostKey, bps: lost.bps, at: Date.now() });
    if (lost?.verdict === "ask" && Date.now() - yes!.at < TWICE_MS) return;
    await runner.run(plan, (n) => { const r = fig(n); return r && { out: r.out, least: r.least }; });
  };
  // the figure of a row that got worse is on the page before the next press
  useEffect(() => { const h = run.halt; if (h?.why !== "worse") return; const n = list.rows[h.row]?.amount; if (n) { figs.current.set(`${pairKey}${n}`, { route: h.route, why: null, at: performance.now() }); beat((x) => x + 1); } }, [run.halt]); // eslint-disable-line react-hooks/exhaustive-deps

  const dock = useRef<HTMLDivElement>(null), idle = !!owner && !list.rows.length, up = useDock(dock, idle), bad = !!run.halt && !run.on, more = !!todo.length || step.act === "see";
  const stopping = run.stage === "busy" ? <button type="button" className="ib-link" onClick={() => { runner.leave(); leaveWallet(); }}>The bridge is busy. Asking again. Stop waiting</button> : slow ? <button type="button" className="ib-link" onClick={() => { runner.leave(); leaveWallet(); }}>No answer from your wallet? Stop waiting</button> : null, words = note || (bad ? haltLine(run.halt!, chain.name, get, todo.length < list.rows.length) : again ? `${again} of them ${again === 1 ? "was" : "were"} paid before.` : "");

  return (
    <div className="ib-many" data-ink-bridge-many={run.on ? "on" : ""}>
      <div className="ib-top"><label htmlFor="ib-list">Wallets</label><span>{list.rows.length || "Up to"} {list.rows.length ? "of " : ""}{LIST_MAX}</span></div>
      <textarea id="ib-list" className="input ib-list" rows={4} value={saved.text} disabled={run.on} onChange={(e) => save({ ...saved, text: e.target.value })} placeholder={"0x... 0.05\n0x... 0.1"} spellCheck={false} autoCapitalize="none" autoCorrect="off" autoComplete="off" aria-invalid={!!problem} aria-describedby="ib-list-say" />
      {problem ? <span id="ib-list-say" className="ib-hint" role="status" data-bad="">{problem}</span> : null}
      {list.rows.length ? (
        <>
          <ol className="ib-rows ib-sends" aria-label="Transfers">
            {rows.map(({ r, s, before, text }, i) => {
              const here = run.on && run.row === i, tone = s ? (s.at === "arrived" ? "good" : "go") : here ? "go" : undefined;
              return (
                <li key={r.recipient} data-row={s?.at ?? (here ? run.stage : "left")}>
                  <button type="button" className="ib-line" disabled={!s} onClick={() => s && onOpen(s.id)}>
                    <i className="ib-no lq-num">{i + 1}</i>
                    <span className="ib-what"><b>{short(r.recipient)}</b><small>{text}</small></span>
                    <span className="ib-how" data-tone={tone}><b>{before ? "Paid before" : s ? chipOf(s) : here && run.stage ? STAGE[run.stage] : "Waiting"}</b></span>
                  </button>
                </li>
              );
            })}
          </ol>
          {todo.length ? <div className="ib-facts"><Fact k="Still to send">{show(total, coin.decimals)} <span>{coin.symbol}</span></Fact><Fact k="Worth">{usd(worth(coin, total, prices))}</Fact><Fact k="Cost">{usd(whole)}</Fact></div> : null}
          {seen.mind && !seen.stop ? <label className="ib-tick"><input type="checkbox" checked={ticked === tickKey} disabled={run.on} onChange={(e) => setTicked(e.target.checked ? tickKey : "")} /><i aria-hidden><Check size={15} /></i><span>{seen.mind}</span></label> : null}
        </>
      ) : null}
      {lost && lost.verdict !== "fine" ? <p id="ib-lost" className={clsx("ink-told", lost.verdict === "stop" && "ink-told-no")} role="note" data-ink-lost={lost.verdict}><Info size={14} aria-hidden className="mt-0.5 shrink-0" /><span>{lostLine(lost, usd, `Wallet ${at + 1}: `)}</span></p> : null}
      <div ref={dock} className="ib-do" data-idle={idle ? "" : undefined} data-up={up || undefined}>
        {up && stopping ? <div className="ib-peek">{stopping}</div> : up && words ? <div className="ib-peek" data-bad={bad || again ? "" : undefined} aria-hidden>{words}</div> : null}
        <button type="button" className="btn-primary btn-lg ib-go" onClick={() => void go()} disabled={step.act === "none"} aria-busy={step.busy} data-ink-bridge-go={step.act}>{step.busy ? <i className="ib-spin" aria-hidden /> : null}{step.label}</button>
        {run.on ? <button type="button" className="btn-ghost ib-stop" onClick={() => runner.stop()}>Stop after this one</button> : again && more ? <button type="button" className="btn-ghost ib-stop" onClick={anew}>New list with all {list.rows.length}</button> : more && todo.length < list.rows.length ? <button type="button" className="btn-ghost ib-stop" onClick={() => save({ text: "", group: group() })}>New list</button> : null}
      </div>
      <div className="ib-say" role="status" data-bad={bad || again ? "" : undefined}>{stopping ? (up ? null : stopping) : words ? <span>{words}</span> : null}</div>
    </div>
  );
}
