"use client";
// The LIVE "Advanced" ticket: server-watched conditional orders (stop / limit / TP-SL / trailing /
// % move / DCA). The watcher re-prices armed orders every ~1.5 s; when one hits, the trade ticket opens
// prefilled and the user signs. Nothing executes on its own; UniPad never holds keys.
import { useEffect, useMemo, useState } from "react";
import { useAccount } from "wagmi";
import { readContract } from "wagmi/actions";
import { erc20Abi, formatUnits } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { getChain } from "@/lib/chains";
import { toInputDecimal } from "@/lib/format";
import { limitReceive } from "@/lib/tradeFees";
import { useToast } from "@/components/Toast";
import { ConnectWallet } from "@/components/ConnectWallet";
import { DCA_INTERVALS, DCA_INTERVAL_LABEL, ORDER_EXPIRIES, orderKindLabel, orderTrigger, type OrderSide } from "@/lib/live/orders";
import { validateCondition, LAUNCH_SUPPLY, type ConditionBasis, type ConditionKind, type ConditionOrder } from "@/lib/live/conditionTypes";
import { triggersNow, defaultTrigger } from "@/lib/live/conditionWatch";
import {
  placeCondition,
  cancelCondition,
  useConditions,
  useWatchedQuoteState,
  refreshConditions,
  requestExecute,
  isExecutable,
  dcaRoundDue,
  conditionErrorText,
  ensureConditionAuth,
  cachedConditionAuth,
} from "@/lib/client/conditions";
import type { TicketPrefill } from "@/lib/ai/tradeIntent";
import { InstantBar } from "@/components/orders/Instant";
import { INSTANT_CHAIN } from "@/lib/client/instant";

const ADV: ConditionKind[] = ["stop", "limit", "bracket", "trailing", "move", "dca"];
const ADV_LABEL: Record<ConditionKind, string> = { stop: "Stop", limit: "Limit", bracket: "TP/SL", trailing: "Trail", move: "% Move", dca: "DCA" };
const HAS_BASIS = new Set<ConditionKind>(["stop", "limit", "bracket", "move"]);
const EXIT_ONLY = new Set<ConditionKind>(["bracket", "trailing"]);
const EXPIRY_LABEL: Record<number, string> = { 3600000: "1h", 86400000: "24h", 604800000: "7d" };
const cap = (n: number) => (Number.isFinite(n) && n > 0 ? "$" + n.toLocaleString("en-US", { notation: "compact", maximumSignificantDigits: 4 }) : "-");
const usd = (n: number) => (!Number.isFinite(n) || n <= 0 ? "-" : n < 1 ? "$" + n.toLocaleString("en-US", { maximumSignificantDigits: 4 }) : n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 }));
const units = (n: number) => n.toLocaleString("en-US", { maximumSignificantDigits: 6 });
const Spinner = () => <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />;
const pill = "shrink-0 rounded-full border border-white/[0.09] bg-white/[0.05] px-2.5 py-1 font-mono text-[12px] font-semibold text-white";
const chipRow = (n: number) => `grid gap-1.5 ${n === 4 ? "grid-cols-4" : n === 5 ? "grid-cols-5" : n === 6 ? "grid-cols-6" : "grid-cols-3"}`;

function Field({ label, aside, value, onChange, unit, aria }: { label: string; aside?: string; value: string; onChange: (v: string) => void; unit: string; aria: string }) {
  return (
    <label className="block">
      <span className="mb-1 flex justify-between text-[12px] text-mut"><span>{label}</span>{aside && <span className="num text-[11px]">{aside}</span>}</span>
      <div className="amount-box"><input className="amount-input" inputMode="decimal" type="number" min="0" step="any" aria-label={aria} value={value} onChange={(e) => onChange(e.target.value)} /><span className={pill}>{unit}</span></div>
    </label>
  );
}

export function ConditionTicket({ chain, token, symbol, priceUsd, onDone, prefill, initialKind = "stop", initialSide = "sell" }: { chain: string; token: string; symbol: string; priceUsd?: number; onDone?: () => void;
  /** A ticket typed in the AI trade chat: fills kind / side / levels / amount once; the user still reviews and arms it. */
  prefill?: TicketPrefill | null;
  /** The swap opens on Limit, on the side its pair already points to. */
  initialKind?: ConditionKind; initialSide?: OrderSide }) {
  const cfg = getChain(chain);
  const available = !!cfg.mainnet;
  const { address: wallet, isConnected } = useAccount();
  // Instant mode: orders are placed BY the in-tab trading wallet (its funds trade when they fire); otherwise by the wallet.
  const [instantMaker, setInstantMaker] = useState<string | null>(null);
  const address = (instantMaker ?? wallet) as `0x${string}` | undefined;
  const toast = useToast();
  // The watcher's own price (every 3 s), so "now" here is exactly what a trigger is checked against.
  const { q: wq, answered: priceAnswered } = useWatchedQuoteState(available ? chain : "", token, 3000);
  const market = wq?.priceUsd || (Number(priceUsd) > 0 ? Number(priceUsd) : 0);
  // The watcher's own market cap when it answered (a stock mirror with nothing minted is truly 0, not price x 1B launch
  // supply); the launch-supply estimate only stands in before it answers.
  const marketCap = wq ? wq.mcapUsd : market * LAUNCH_SUPPLY;

  const [kind, setKind] = useState<ConditionKind>(initialKind);
  const [side, setSide] = useState<OrderSide>(EXIT_ONLY.has(initialKind) ? "sell" : initialSide);
  const [amount, setAmount] = useState("");
  const [trigger, setTrigger] = useState("");
  const [tp, setTp] = useState("");
  const [sl, setSl] = useState("");
  const [trail, setTrail] = useState("10");
  const [basis, setBasis] = useState<ConditionBasis>("price");
  const [movePct, setMovePct] = useState("-20");
  const [dcaEvery, setDcaEvery] = useState(86400000);
  const [dcaRounds, setDcaRounds] = useState(5);
  const [exp, setExp] = useState(86400000);
  const [placing, setPlacing] = useState(false);
  const [balance, setBalance] = useState<number | null>(null);
  const [touched, setTouched] = useState(false);

  const ref = basis === "mcap" ? marketCap : market;
  const fmtRef = (n: number) => (basis === "mcap" ? cap(n) : usd(n));
  const unit = basis === "mcap" ? "MC" : "USD";
  // Seed the trigger a little away from the market (a trigger AT the market fired on the first tick),
  // and re-seed on a kind / side / basis change until the user types their own.
  useEffect(() => {
    if (!(ref > 0) || touched) return;
    if (kind === "stop" || kind === "limit") setTrigger(toInputDecimal(defaultTrigger(kind, side, ref)));
    setTp(toInputDecimal(ref * 1.5));
    setSl(toInputDecimal(ref * 0.8));
  }, [ref, kind, side, basis, touched]);
  const edit = (set: (v: string) => void) => (v: string) => { set(v); setTouched(true); };

  useEffect(() => {
    setBalance(null);
    if (!address || !available) return;
    let dead = false;
    const t = token as `0x${string}`;
    Promise.all([
      readContract(wagmiConfig, { chainId: cfg.chainId, address: t, abi: erc20Abi, functionName: "balanceOf", args: [address] }),
      readContract(wagmiConfig, { chainId: cfg.chainId, address: t, abi: erc20Abi, functionName: "decimals" }).catch(() => 18),
    ])
      .then(([b, d]) => { if (!dead) setBalance(Number(formatUnits(b as bigint, Number(d)))); })
      .catch(() => { if (!dead) setBalance(null); });
    return () => { dead = true; };
  }, [address, token, cfg.chainId, available, placing]);

  // The chat's ticket: applied once per fill (its id). touched = the levels are the user's now, so
  // the market re-seed above leaves them alone.
  const [fillFrac, setFillFrac] = useState<number | null>(null);
  useEffect(() => {
    if (!prefill || prefill.mode !== "advanced" || !prefill.kind) return;
    const k = prefill.kind as ConditionKind;
    setKind(k);
    setSide(EXIT_ONLY.has(k) ? "sell" : prefill.side);
    if (prefill.basis) setBasis(prefill.basis);
    if (prefill.trigger) setTrigger(toInputDecimal(prefill.trigger));
    if (prefill.tp) setTp(toInputDecimal(prefill.tp));
    if (prefill.sl) setSl(toInputDecimal(prefill.sl));
    if (prefill.trail) setTrail(String(prefill.trail));
    setTouched(true);
    setAmount(prefill.amount ?? "");
    setFillFrac(prefill.side === "sell" && !prefill.amount && prefill.fraction != null ? prefill.fraction : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefill?.id]);
  useEffect(() => {
    if (fillFrac == null || balance == null) return;
    setAmount(toInputDecimal(balance * fillFrac, 12));
    setFillFrac(null);
  }, [fillFrac, balance]);

  function chooseKind(next: ConditionKind) {
    setKind(next);
    setTouched(false);
    if (EXIT_ONLY.has(next)) setSide("sell");
  }
  function chooseSide(next: OrderSide) {
    if (EXIT_ONLY.has(kind) || next === side) return;
    setSide(next);
    setAmount("");
    setTouched(false);
  }
  // A buy is paid in what the token's trade ticket spends: USDC on Arc (its native coin), the native coin elsewhere (it said
  // "USDC" on every chain, while the BSC / Monad / Elysium tickets that execute it spend BNB / MON / HYPE).
  const inSym = side === "buy" ? cfg.nativeSymbol || "USDC" : symbol;
  const n = Number(amount);

  const input = useMemo(
    () => ({
      maker: address || "0x0000000000000000000000000000000000000000",
      chain,
      token,
      symbol,
      side,
      kind,
      amount: String(n || 0),
      slippageBps: 300,
      ...(HAS_BASIS.has(kind) ? { basis } : {}),
      ...(kind === "stop" ? { trigger: side === "sell" ? ("below" as const) : ("above" as const), limitPrice: Number(trigger) } : {}),
      ...(kind === "limit" ? { limitPrice: Number(trigger) } : {}),
      ...(kind === "move" ? { movePct: Number(movePct) } : {}),
      ...(kind === "bracket" ? { tpPrice: Number(tp), slPrice: Number(sl) } : {}),
      ...(kind === "trailing" ? { trail: Number(trail) } : {}),
      ...(kind === "dca" ? { dca: { everyMs: dcaEvery, rounds: dcaRounds } } : {}),
      ...(kind !== "dca" ? { durationMs: exp } : {}),
    }),
    [address, chain, token, symbol, side, kind, n, trigger, tp, sl, trail, dcaEvery, dcaRounds, exp, basis, movePct],
  );
  const validationErr = address ? validateCondition(input) : null;
  const overBalance = side === "sell" && balance != null && n > balance * (1 + 1e-9);
  const firesNow = !validationErr && triggersNow(input, market, marketCap);
  // a price order with no live price could never fire (audit R5T-4): say so instead of arming it. DCA is time-based.
  const noPrice = kind !== "dca" && !((kind === "move" && basis === "mcap" ? marketCap : market) > 0);
  const canPlace = !!address && !placing && n > 0 && !validationErr && !overBalance && !noPrice;

  async function place() {
    if (!canPlace || !address) return;
    setPlacing(true);
    try {
      const placed = await placeCondition(input);
      refreshConditions();
      setAmount("");
      setTouched(false);
      // Placed past its trigger: the server fired it in the same write, so open the trade at once (no wait for the stream).
      if (placed.status === "triggered") { toast({ kind: "ok", text: `${orderKindLabel({ side, kind })} hit · $${symbol}` }); if (!instantMaker) requestExecute(placed); }
      else toast({ kind: "ok", text: `${orderKindLabel({ side, kind })} armed · $${symbol}` });
      onDone?.();
    } catch (e) {
      toast({ kind: "err", text: conditionErrorText(e) });
    } finally {
      setPlacing(false);
    }
  }

  if (!available) return <p className="rounded-xl border border-white/[0.06] bg-black/20 p-3 text-[12px] text-mut" role="status">Advanced orders run on Arc only.</p>;

  const tpN = Number(tp), slN = Number(sl), trailN = Number(trail);
  const pctOf = (v: number) => (ref > 0 && v > 0 ? `${v >= ref ? "+" : ""}${((v / ref - 1) * 100).toFixed(0)}%` : "");
  const trigLabel = kind === "stop" ? (side === "sell" ? "Sell if ≤" : "Buy if ≥") : side === "buy" ? "Buy if ≤" : "Sell if ≥";
  const trigChips = kind === "stop" ? (side === "sell" ? [-30, -20, -10, -5] : [5, 10, 20, 50]) : side === "buy" ? [-30, -20, -10, -5] : [10, 25, 50, 100];

  return (
    <div className="space-y-2.5" aria-label="Advanced conditional order">
      <div className="grid grid-cols-6 gap-1" role="group" aria-label="Advanced order type">
        {ADV.map((k) => (
          <button key={k} type="button" aria-pressed={kind === k} onClick={() => chooseKind(k)} className={`min-h-[30px] rounded-lg px-0 text-[12px] font-semibold ${kind === k ? "bg-white/[0.08] text-white" : "text-mut"}`}>{ADV_LABEL[k]}</button>
        ))}
      </div>
      <div className="flex gap-1.5">
        <div className="flex flex-1 rounded-xl border border-white/[0.06] bg-black/25 p-1" role="group" aria-label="Side">
          {(["buy", "sell"] as const).map((s) => (
            <button key={s} type="button" aria-pressed={side === s} disabled={EXIT_ONLY.has(kind) && s === "buy"} onClick={() => chooseSide(s)} className={`min-h-[30px] flex-1 rounded-lg text-[13px] font-bold capitalize transition disabled:opacity-30 ${side === s ? (s === "buy" ? "bg-acc/15 text-acc" : "bg-danger/15 text-danger") : "text-mut"}`}>{s}</button>
          ))}
        </div>
        {HAS_BASIS.has(kind) && (
          <div className="flex rounded-xl border border-white/[0.06] bg-black/25 p-1 text-[12px]" role="group" aria-label="Trigger on">
            {(["price", "mcap"] as const).map((b) => (
              <button key={b} type="button" aria-pressed={basis === b} title={b === "price" ? "Price" : "Market cap"} onClick={() => { if (b !== basis) { setBasis(b); setTouched(false); } }} className={`rounded-lg px-2.5 font-semibold ${basis === b ? "bg-white/[0.08] text-white" : "text-mut"}`}>{b === "price" ? "$" : "MC"}</button>
            ))}
          </div>
        )}
      </div>

      {(kind === "stop" || kind === "limit") && (
        <>
          <Field label={trigLabel} aside={ref > 0 ? `now ${fmtRef(ref)} · ${pctOf(Number(trigger))}` : undefined} value={trigger} onChange={edit(setTrigger)} unit={unit} aria={basis === "mcap" ? "Trigger market cap" : "Trigger price"} />
          {ref > 0 && <div className={chipRow(4)}>{trigChips.map((d) => <button key={d} type="button" className="btn-ghost btn-sm px-0 text-[12px]" onClick={() => edit(setTrigger)(toInputDecimal(ref * (1 + d / 100)))}>{d > 0 ? "+" : ""}{d}%</button>)}</div>}
        </>
      )}
      {kind === "move" && (
        <>
          <Field label={`${side === "buy" ? "Buy" : "Sell"} on move`} aside={ref > 0 && Number(movePct) ? `at ${fmtRef(ref * (1 + Number(movePct) / 100))}` : undefined} value={movePct} onChange={setMovePct} unit="%" aria="Percent move" />
          <div className={chipRow(6)}>{[-50, -25, -10, 25, 50, 100].map((v) => <button key={v} type="button" className="btn-ghost btn-sm px-0 text-[12px]" aria-pressed={Number(movePct) === v} onClick={() => setMovePct(String(v))}>{v > 0 ? "+" : ""}{v}%</button>)}</div>
        </>
      )}
      {kind === "bracket" && (
        <div className="grid grid-cols-2 gap-2">
          <Field label="Take-profit ≥" aside={pctOf(tpN)} value={tp} onChange={edit(setTp)} unit={unit} aria="Take-profit price" />
          <Field label="Stop-loss ≤" aside={pctOf(slN)} value={sl} onChange={edit(setSl)} unit={unit} aria="Stop-loss price" />
        </div>
      )}
      {kind === "trailing" && (
        <>
          <Field label="Below peak" aside={market > 0 && trailN > 0 ? `stop ≈ ${usd(market * (1 - trailN / 100))}` : undefined} value={trail} onChange={setTrail} unit="%" aria="Trailing distance percent" />
          <div className={chipRow(5)}>{[5, 10, 15, 20, 25].map((v) => <button key={v} type="button" className="btn-ghost btn-sm px-0 text-[12px]" aria-pressed={trailN === v} onClick={() => setTrail(String(v))}>{v}%</button>)}</div>
        </>
      )}
      {kind === "dca" && (
        <div className="grid grid-cols-2 gap-2">
          <label className="block text-[12px] text-mut">Every<select className="input mt-1 w-full" aria-label="Recurring interval" value={dcaEvery} onChange={(e) => setDcaEvery(Number(e.target.value))}>{DCA_INTERVALS.map((ms) => <option key={ms} value={ms}>{DCA_INTERVAL_LABEL[ms]}</option>)}</select></label>
          <label className="block text-[12px] text-mut">Rounds<input className="input mt-1 w-full" type="number" min="2" max="100" step="1" aria-label="Number of rounds" value={dcaRounds} onChange={(e) => setDcaRounds(Number(e.target.value))} /></label>
        </div>
      )}

      <Field label={kind === "dca" ? "Per round" : "Amount"} aside={side === "sell" ? `${balance == null ? "-" : units(balance)} held` : undefined} value={amount} onChange={setAmount} unit={inSym} aria="Order amount" />
      <div className={side === "buy" ? chipRow(4) : chipRow(3)}>
        {side === "buy"
          ? [10, 25, 50, 100].map((v) => <button key={v} type="button" className="btn-ghost btn-sm px-0 text-[12px]" onClick={() => setAmount(String(v))}>{v}</button>)
          : [0.25, 0.5, 1].map((f) => <button key={f} type="button" className="btn-ghost btn-sm px-0 text-[12px] disabled:opacity-40" disabled={!balance} onClick={() => setAmount(toInputDecimal((balance || 0) * f, 12))}>{f === 1 ? "Max" : f * 100 + "%"}</button>)}
      </div>

      {/* Always on screen: what the order gets if it fills at its trigger (USD per token; a market-cap
          trigger is converted with the live supply). The swap's own slippage floor applies when it fires. */}
      {(() => {
        const toPrice = (v: number) => (basis === "mcap" ? (marketCap > 0 && market > 0 ? (v * market) / marketCap : 0) : v);
        const at = (v: number) => limitReceive(side, n, toPrice(v));
        const show = (x: number | null) => (x == null ? "-" : `≈ ${units(x)} ${side === "buy" ? symbol : cfg.nativeSymbol || "USDC"}`);
        const rows: [string, string][] =
          kind === "bracket" ? [["At take-profit", show(at(tpN))], ["At stop-loss", show(at(slN))]]
          : kind === "trailing" ? [["At the stop now", show(market > 0 && trailN > 0 ? limitReceive(side, n, market * (1 - trailN / 100)) : null)]]
          : kind === "move" ? [["At the move", show(ref > 0 ? at(ref * (1 + Number(movePct) / 100)) : null)]]
          : kind === "dca" ? [["Each round, at today's price", show(limitReceive(side, n, market))]]
          : [["At the trigger", show(at(Number(trigger)))]];
        return (
          <div className="space-y-1 rounded-xl border border-white/[0.06] bg-black/20 px-3 py-2 text-[12px]" aria-live="polite" data-you-get={n > 0 ? "amount" : "empty"}>
            <div className="text-mut">You get {n > 0 ? "" : "(enter an amount)"}</div>
            {rows.map(([k, v]) => <div key={k} className="flex justify-between gap-2"><span className="text-mut">{k}</span><b className="num">{v}</b></div>)}
            <div className="flex justify-between gap-2"><span className="text-mut">Min received</span><span className="num">set by your slippage when it fires</span></div>
          </div>
        );
      })()}

      {kind !== "dca" && (
        <div className="flex items-center justify-between text-[12px] text-mut" role="group" aria-label="Order expiry">
          <span>Expires</span>
          <span className="flex gap-1">{ORDER_EXPIRIES.map((ms) => <button key={ms} type="button" aria-pressed={exp === ms} onClick={() => setExp(ms)} className={`rounded-md px-2 py-0.5 font-semibold ${exp === ms ? "bg-white/[0.08] text-white" : ""}`}>{EXPIRY_LABEL[ms]}</button>)}</span>
        </div>
      )}

      {noPrice && !priceAnswered ? (
        <p className="text-[12px] text-mut" role="status">Reading the live price…</p>
      ) : (validationErr && n > 0) || overBalance || firesNow || noPrice ? (
        <p className="text-[12px] text-warn" role="alert">{noPrice ? "This token has no live price right now (no pool or price feed answered), so a price order can't be watched. Swap it at market instead." : validationErr && n > 0 ? validationErr : overBalance ? `More than your ${symbol} balance.` : "Already past the trigger, fires right away."}</p>
      ) : null}

      {chain === INSTANT_CHAIN && wallet && <InstantBar token={token} symbol={symbol} onMaker={setInstantMaker} />}

      {!isConnected ? (
        <ConnectWallet fullWidth />
      ) : (
        <button type="button" className={`btn-lg w-full ${side === "sell" ? "btn-danger" : "btn-primary"}`} disabled={!canPlace} onClick={() => void place()}>{placing ? <span className="flex items-center justify-center gap-2"><Spinner /> Arming…</span> : `Arm ${orderKindLabel({ side, kind }).toLowerCase()}`}</button>
      )}
      <p className="text-center text-[11px] text-mut">{instantMaker ? "Watched live · trades automatically while this tab is open" : "Watched live · you sign when it hits"}</p>

      {address && <TokenConditions maker={address} token={token} symbol={symbol} />}
    </div>
  );
}

/** This token's live conditional orders for the connected wallet, with Sign / Cancel. */
export function TokenConditions({ maker, token, symbol }: { maker: string; token: string; symbol: string }) {
  const l = useConditions(maker, 15000);
  const toast = useToast();
  const [now, setNow] = useState(() => Date.now());
  const [authed, setAuthed] = useState(() => !!cachedConditionAuth(maker));
  const [signing, setSigning] = useState(false);
  useEffect(() => { const i = setInterval(() => setNow(Date.now()), 5000); return () => clearInterval(i); }, []);
  useEffect(() => {
    setAuthed(!!cachedConditionAuth(maker));
    const on = () => setAuthed(!!cachedConditionAuth(maker));
    window.addEventListener("unipad:condauth", on);
    window.addEventListener("unipad:session", on);
    return () => {
      window.removeEventListener("unipad:condauth", on);
      window.removeEventListener("unipad:session", on);
    };
  }, [maker]);
  async function enable() {
    setSigning(true);
    try { await ensureConditionAuth(maker); setAuthed(true); refreshConditions(); }
    catch (e) { toast({ kind: "err", text: conditionErrorText(e) }); }
    finally { setSigning(false); }
  }
  const open = (l.data?.open || []).filter((o) => o.token.toLowerCase() === token.toLowerCase());
  const closed = (l.data?.history || []).filter((o) => o.token.toLowerCase() === token.toLowerCase()).slice(0, 3);
  if (!authed) return <button type="button" className="btn-ghost btn-sm w-full text-[12px]" disabled={signing} onClick={() => void enable()}>{signing ? <Spinner /> : "Show my orders"}</button>;
  if (!open.length && !closed.length && !l.error) return null;
  return (
    <div className="space-y-1.5" aria-label="Your conditional orders for this token">
      {l.error && <p className="text-[12px] text-danger">{l.error}</p>}
      {[...open, ...closed].map((o) => <ConditionRow key={o.id} o={o} maker={maker} symbol={symbol} now={now} />)}
    </div>
  );
}

const STATUS_LABEL: Record<ConditionOrder["status"], string> = { armed: "Armed", triggered: "Hit", done: "Done", cancelled: "Cancelled", expired: "Expired" };
function ConditionRow({ o, maker, symbol, now }: { o: ConditionOrder; maker: string; symbol: string; now: number }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const executable = isExecutable(o, now);
  const live = o.status === "armed" || o.status === "triggered";
  async function cancel() {
    setBusy(true);
    try { await cancelCondition(maker, o.chain, o.id); refreshConditions(); }
    catch (e) { toast({ kind: "err", text: conditionErrorText(e) }); }
    finally { setBusy(false); }
  }
  return (
    <div className={`flex items-center gap-2 rounded-lg border px-2 py-1.5 text-[12px] ${executable ? "border-acc/40 bg-acc/[0.06]" : "border-white/[0.05] bg-white/[0.02]"} ${live ? "" : "opacity-60"}`}>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5"><b className={o.side === "buy" ? "text-acc" : "text-danger"}>{orderKindLabel(o)}</b><span className="text-mut">{STATUS_LABEL[o.status]}{o.kind === "dca" && o.dca ? ` ${o.dca.done}/${o.dca.rounds}` : ""}</span></div>
        <div className="num truncate text-[11px] text-mut">{o.side === "buy" ? `${o.amount} ${getChain(o.chain).nativeSymbol || "USDC"}` : `${o.amount} ${symbol}`} · {orderTrigger(o)}</div>
      </div>
      {executable && <button type="button" className="btn-primary btn-sm text-[11px]" onClick={() => requestExecute(o)}>{dcaRoundDue(o, now) ? "Sign round" : "Sign"}</button>}
      {live && <button type="button" disabled={busy} aria-label="Cancel order" className="btn-ghost btn-sm text-[11px]" onClick={() => void cancel()}>{busy ? <Spinner /> : "Cancel"}</button>}
    </div>
  );
}
