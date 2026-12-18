"use client";
// One S- order's live status timeline (states of design §11.3, words from ./timeline.ts). Owner rule: nothing reads as
// bought, sold or refunded before its success receipt; "Sent" and "On its way" are statuses here, never rows. The
// refund and rescue states (§7) say what happens next and what the user can do; the rescue form (§5.7) shows why it is
// open, when it can run and that a pending request pauses the order, then checks the server's calls against the message
// this browser builds (rescue number included) before the wallet opens. A buy may instead send its box's USDG to the
// user's own Starknet wallet through Layerswap (action 2): the swap is read from Layerswap and the box and whitelist
// from Robinhood Chain before signing; when Layerswap holds the money there is nothing to sign, only where it is.
import { useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { Check, Copy, ExternalLink } from "@/components/icons";
import { useToast } from "@/components/Toast";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { executeStarknet, watchStarknetAsset } from "@/lib/client/communityWallets";
import { withBase } from "@/lib/basePath";
import { stockLogoPngPath } from "@/lib/stockLogo";
import { walletError } from "@/lib/client/walletError";
import { voyager } from "@/lib/starknet/constants";
import { usePoll } from "@/lib/client/poll";
import { normalizeOrder, rescueHolding, stocksOrderUrl, stocksRescue, stocksRescueLayerswap, StocksApiError, type OrderView, type RescueAnswer, type RescueHolding } from "@/lib/client/stocksApi";
import { downloadOrder, readRescueSeq, savedOrders, verifyLsRescue, verifyRescue, type SavedOrder } from "@/lib/client/stocksVerify";
import { fmtDate } from "@/lib/format";
import { PLATFORM_FEE_LABEL, platformFee } from "./quoteLines";
import { useT } from "@/lib/i18n/client";
import { rescueActionOf, showResult, simpleInfo, simpleRows, stateInfo, timelineRows, type Tone } from "./timeline";
import { stocksBConfig } from "./gate";
import {
  delayWords, EARLY_WORDS, FREE_WORDS, fmt6, HOW_LABEL, HOW_WORDS, KEEPER_WORDS, LS_HELD_WORDS, LS_REFUND_RISK, LS_SEND_BY_WORDS, lsRescueView, orderEndS, PAUSE_WORDS, PENDING_WORDS,
  REPLACE_WORDS, rescueChoices, rescueOffer, runsIn, sendByIn, WHY_WORDS, type RescueHow,
} from "./rescue";

/** The delivery's proof: a Starknet transaction (Voyager), or, when another relayer delivered first and only the
 *  Hyperlane message is known ("delivered:<id>[,<id>]"), that message on Hyperlane's explorer (2026-12-14: the page
 *  linked "voyager.online/tx/delivered:0x…", a dead link). */
export const receiptHref = (receipt: string, wallet?: string | null): string | null => {
  if (!receipt.startsWith("delivered:")) return voyager("tx", receipt);
  // owner 2026-12-14: no other chain's name on the page, so not the bridge's explorer: the wallet, where it arrived
  return wallet ? voyager("contract", wallet) : null;
};
const txHref = (chain: string | undefined, tx: string) =>
  chain === "starknet" || !chain ? voyager("tx", tx) : null; // owner 2026-12-14: no link into the stock chain's explorer

const TONE: Record<Tone, string> = {
  progress: "border-white/[0.08] bg-white/[0.02]",
  done: "border-emerald-400/30 bg-emerald-400/[0.06]",
  wait: "border-amber-400/30 bg-amber-400/[0.06]",
  refund: "border-sky-400/30 bg-sky-400/[0.06]",
  rescue: "border-violet-400/30 bg-violet-400/[0.06]",
  ended: "border-white/[0.08] bg-white/[0.02]",
};

export function StatusTimeline({ order, symbol }: { order: OrderView; symbol: string }) {
  const { conn } = useStarknetWallet();
  const resultHref = order.receipt ? receiptHref(order.receipt, conn?.address) : null;
  const { t } = useT();
  const info = stateInfo(order.side, order.state, rescueActionOf(order));
  const ls = lsRescueView(order.lsRescue);
  const like = { side: order.side, state: order.state, history: order.steps, receipt: order.receipt, showRow: order.showRow };
  // the normal path is three plain steps; a refund, return or rescue shows every step
  const rows = simpleRows(like) ?? timelineRows(like);
  const plain = order.rescuePending ? null : simpleInfo(order.side, order.state);
  const t0 = rows.find((r) => r.at)?.at ?? 0;
  const done = showResult({ side: order.side, state: order.state, receipt: order.receipt, showRow: order.showRow });
  const saved = savedOrders().find((o) => o.hash.toLowerCase() === order.hash.toLowerCase()) ?? null;
  const offer = rescueOffer(order.side, order.state, saved ? orderEndS(saved.side, saved.order) : null);
  return (
    <div className="space-y-3" data-testid="sn-stocks-b-timeline" data-state={order.state}>
      <ol className="space-y-0">
        {rows.map((r, i) => (
          <li key={`${r.state}-${i}`} className="relative flex gap-3 pb-3 last:pb-0" data-step={r.state} data-status={r.status}>
            {i < rows.length - 1 && <span aria-hidden className={clsx("absolute left-[9px] top-5 h-[calc(100%-12px)] w-px", r.status === "done" ? "bg-emerald-400/40" : "bg-white/10")} />}
            <span aria-hidden className={clsx("relative z-10 mt-0.5 grid h-[19px] w-[19px] shrink-0 place-items-center rounded-full border",
              r.status === "done" ? "border-emerald-400/60 bg-emerald-400/20 text-emerald-200" : r.status === "now" ? "border-[#EC796B]/70 bg-[#EC796B]/15" : "border-white/15 bg-transparent")}>
              {r.status === "done" ? <Check size={11} /> : r.status === "now" ? <span className="h-2 w-2 animate-pulse rounded-full bg-[#EC796B]" /> : null}
            </span>
            <span className="flex min-w-0 flex-1 items-baseline justify-between gap-2">
              <span className={clsx("text-[13px]", r.status === "todo" ? "text-mut" : "text-fg", r.status === "now" && "font-semibold")}>{r.title}</span>
              <span className="flex shrink-0 items-center gap-2 text-[11px] text-mut">
                {r.at && t0 ? <span className="num">+{Math.max(0, Math.round((r.at - t0) / 1000))}s</span> : null}
                {r.tx && txHref(r.chain, r.tx) ? (
                  <a href={txHref(r.chain, r.tx)!} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 hover:text-fg" aria-label="Open the transaction">
                    tx<ExternalLink size={10} aria-hidden />
                  </a>
                ) : null}
              </span>
            </span>
          </li>
        ))}
      </ol>

      <div className={clsx("rounded-xl border px-3 py-2.5 text-[12px]", TONE[info.tone])} data-testid="sn-stocks-b-now" data-tone={info.tone}>
        <p className="font-semibold text-fg">{plain?.title ?? info.title}</p>
        <p className="mt-0.5 text-mut">{plain?.detail ?? info.detail}</p>
        {order.rescuePending ? (
          <p className="mt-1 text-violet-200" data-testid="sn-stocks-b-rescue-pending"><span className="font-semibold">Rescue pending:</span> {order.note || PENDING_WORDS}</p>
        ) : order.note ? <p className="mt-1 text-mut" data-testid="sn-stocks-b-note">{order.note}</p> : null}
        {order.rescue && (order.state === "rescue_requested" || order.state === "rescue_ready") && (
          <p className="mt-1 text-mut" data-testid="sn-stocks-b-rescue-when">
            Can run after: <span className="num">{order.rescue.notBefore === null ? "-" : fmtDate(order.rescue.notBefore, { time: true })}</span> ({runsIn(order.rescue.notBefore)}).
          </p>
        )}
        {info.action.text !== "-" && <p className="mt-1.5 text-fg/90"><span className="font-semibold">{t("What you can do")}:</span> {info.action.text}</p>}
        {done && order.receipt && resultHref && (
          <p className="mt-1.5" data-testid="sn-stocks-b-result">
            <a href={resultHref} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-acc hover:underline">
              {order.state === "returned" ? `${symbol} back in your wallet` : order.state === "refunded" ? "S-USDG in your wallet" : order.side === "buy" ? `${symbol} in your wallet` : "USDC in your wallet"}
              <ExternalLink size={11} aria-hidden />
            </a>
            {order.side === "buy" && order.state === "delivered" && <AddToWallet ticker={order.ticker} symbol={symbol} />}
          </p>
        )}
      </div>

      {/* the fee this order signed: its rate and that rate's dollars at the order's floor (unknown = "-") */}
      <p className="flex items-center justify-between gap-2 px-1 text-[12px] text-mut" data-testid="sn-stocks-b-order-fee">
        <span>{PLATFORM_FEE_LABEL}</span><span className="num text-fg/90">{platformFee(order.quote?.costs)}</span>
      </p>

      {ls && (
        <div className="space-y-1 rounded-xl border border-violet-400/25 px-3 py-2.5 text-[12px]" data-testid="sn-stocks-b-ls-rescue">
          <p className="font-semibold">Layerswap rescue</p>
          <p className="text-mut">Amount: <span className="num text-fg">{ls.amount}</span></p>
          <CopyField label="Layerswap swap id" value={ls.swapId} />
          <CopyField label="Deposit id" value={ls.lsId} />
          <CopyField label="Deposit transaction" value={ls.tx} />
          {ls.support && <SupportLink href={ls.support} />}
        </div>
      )}

      {offer !== "none" && <RescuePanel order={order} saved={saved} offer={offer} />}
    </div>
  );
}

/** A value the user may need to hand to support: shown whole, with a copy button; unknown = "-" (nothing to copy). */
/** "Add S-SPY to your wallet": wallets show a bridged-in token as "Unknown token" until they track it (2026-12-14). */
function AddToWallet({ ticker, symbol }: { ticker: string; symbol: string }) {
  const { conn } = useStarknetWallet();
  const [state, setState] = useState<"idle" | "added" | "no">("idle");
  const s = stocksBConfig()?.stocks?.[ticker];
  if (!conn || conn.wallet.local || !s) return null;
  if (state === "added") return <span className="ml-3 text-[11px] text-mut">{symbol} added to your wallet</span>;
  return (
    <button type="button" className="ml-3 text-[11px] text-acc hover:underline"
      onClick={async () => setState((await watchStarknetAsset(conn, { address: s.sToken, symbol, decimals: s.decimals, name: `S-${s.name}`, image: `${location.origin}${withBase(stockLogoPngPath(ticker))}` })) ? "added" : "no")}>
      {state === "no" ? "Your wallet didn't add it: add the token address by hand" : `Add ${symbol} to your wallet`}
    </button>
  );
}

function CopyField({ label, value, href = null }: { label: string; value: string; href?: string | null }) {
  const [copied, setCopied] = useState(false);
  return (
    <p className="flex min-w-0 items-center gap-1.5 text-mut" data-testid="sn-stocks-b-copy-field">
      <span className="shrink-0">{label}:</span>
      {href ? (
        <a href={href} target="_blank" rel="noreferrer" className="num min-w-0 truncate font-mono text-fg hover:underline">{value}</a>
      ) : <span className="num min-w-0 truncate font-mono text-fg">{value}</span>}
      {value !== "-" && (
        <button type="button" aria-label={`Copy the ${label.toLowerCase()}`} className="inline-flex shrink-0 items-center gap-0.5 text-[11px] text-acc hover:underline"
          onClick={() => void navigator.clipboard?.writeText(value).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1_500); }, () => undefined)}>
          <Copy size={11} aria-hidden />{copied ? "Copied" : "Copy"}
        </button>
      )}
    </p>
  );
}

/** Layerswap's own help page (only ever LS_SUPPORT_URL: the normalisers drop anything else). */
function SupportLink({ href }: { href: string }) {
  return (
    <p className="text-mut">
      If it stays stuck, contact{" "}
      <a href={href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-0.5 text-acc hover:underline" data-testid="sn-stocks-b-ls-support">
        Layerswap support<ExternalLink size={10} aria-hidden />
      </a>{" "}
      with the swap id and the transaction.
    </p>
  );
}

/** §5.7: the user asks for the box's funds from Starknet themselves (one signature, no Hyperlane fee). Open after the
 *  deadline, or before it when deliveries to Starknet stall (the server answers 409 with its reason otherwise). Two
 *  steps: check (why, when it can run, the pause) then sign what this browser rebuilt. A buy picks where the money goes:
 *  a Robinhood Chain address (pay), or its own Starknet wallet through Layerswap (layerswap; a 409 / 503 then says where
 *  the money is and how to reach Layerswap, and nothing is signed). */
function RescuePanel({ order, saved, offer }: { order: OrderView; saved: SavedOrder | null; offer: "open" | "check" }) {
  const { conn } = useStarknetWallet();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const choices = rescueChoices(order.side);
  const [how, setHow] = useState<RescueHow>("pay");
  const [payTo, setPayTo] = useState("");
  const [busy, setBusy] = useState<"" | "check" | "sign">("");
  const [ans, setAns] = useState<RescueAnswer | null>(null);
  const [closed, setClosed] = useState<string | null>(null);
  const [hold, setHold] = useState<RescueHolding | null>(null);
  const config = stocksBConfig();
  const to = payTo.trim();
  const reset = () => { setAns(null); setClosed(null); setHold(null); };

  async function check() {
    setBusy("check"); reset();
    try {
      if (how === "layerswap") setAns(await stocksRescueLayerswap(order.hash));
      else setAns(await stocksRescue(order.hash, to));
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      // Layerswap's 409 / 503: where the money is, nothing to sign
      const held = how === "layerswap" ? rescueHolding(e) : null;
      if (held) setHold(held);
      // 409 = not open yet: the server's reason, shown in place
      else if (e instanceof StocksApiError && e.status === 409) setClosed(m); else toast({ kind: "err", text: m });
    } finally {
      setBusy("");
    }
  }

  async function sign() {
    if (!conn || !saved || !config || !ans) return;
    setBusy("sign");
    try {
      const rescueSeq = await readRescueSeq(config, saved.side, saved.order);
      const ok = ans.action === "layerswap"
        ? (await verifyLsRescue({ config, side: saved.side, order: saved.order, wallet: conn.address, answer: ans, rescueSeq })).calls
        : verifyRescue({ config, side: saved.side, order: saved.order, payTo: to, calls: ans.calls, seq: ans.seq, rescueSeq });
      await executeStarknet(conn, ok);
      toast({ kind: "ok", text: "Rescue requested. Once it reaches the stock chain, the order pauses until the rescue runs." });
      setAns(null); setOpen(false);
    } catch (e) {
      const m = walletError(e);
      toast({ kind: "err", text: /reject|denied|cancel|abort/i.test(m) ? "Cancelled: nothing was sent." : m });
    } finally {
      setBusy("");
    }
  }

  const lane = ans?.lane;
  const lsa = ans?.action === "layerswap" ? ans.layerswap : null;
  return (
    <div className={clsx("space-y-2 rounded-xl border px-3 py-2.5 text-[12px]", offer === "open" ? "border-violet-400/25" : "border-white/[0.07]")} data-testid="sn-stocks-b-rescue" data-offer={offer}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-semibold">{order.state === "rescue_requested" ? "Change your rescue" : offer === "open" ? "Rescue from Starknet" : "Stuck? Rescue from Starknet"}</p>
        {saved && <button type="button" className="text-[11px] text-acc hover:underline" onClick={() => downloadOrder(saved)}>Download your order</button>}
      </div>
      <p className="text-mut">
        {order.state === "rescue_requested" ? "A newer request replaces the pending one, for example to fix the address it pays. " : offer === "check" ? `${EARLY_WORDS} ` : "Only needed if the automatic refund stalls. "}
        Your wallet sends one message, with no Hyperlane fee; after {delayWords(how, ans && ans.action === how ? ans.delayS : null)} {HOW_WORDS[how]}
      </p>
      {!saved ? (
        <p className="text-mut">This browser doesn&apos;t hold this order. Use the browser you signed it in, or the order file you downloaded.</p>
      ) : !open ? (
        <button type="button" className="btn-ghost rounded-lg px-3 py-1.5 text-[12px] font-semibold" onClick={() => setOpen(true)}>{offer === "open" ? "Start a rescue" : "Check for a rescue"}</button>
      ) : (
        <>
          {choices.length > 1 && (
            <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Where the rescue sends the funds" data-testid="sn-stocks-b-rescue-how">
              {choices.map((c) => (
                <button key={c} type="button" role="radio" aria-checked={how === c} disabled={!!busy} data-how={c}
                  onClick={() => { setHow(c); reset(); }}
                  className={clsx("rounded-lg border px-2.5 py-1 text-[12px]", how === c ? "border-violet-400/50 bg-violet-400/[0.08] font-semibold text-fg" : "border-white/[0.08] text-mut hover:text-fg")}>{HOW_LABEL[c]}</button>
              ))}
            </div>
          )}
          <div className="flex flex-col gap-2 sm:flex-row">
            {how === "pay" && <input value={payTo} onChange={(e) => { setPayTo(e.target.value); reset(); }} placeholder="Your EVM address 0x..." aria-label="EVM address to pay" className="input min-w-0 flex-1 font-mono text-[12px]" />}
            <button type="button" disabled={!!busy || (how === "pay" && !/^0x[0-9a-fA-F]{40}$/.test(to))} onClick={() => void check()}
              className="btn-ghost rounded-lg px-3 py-1.5 text-[12px] font-semibold disabled:opacity-50">{busy === "check" ? "Checking..." : "Check"}</button>
          </div>
          {closed && <p className="rounded-lg border border-amber-400/30 bg-amber-400/[0.06] px-2.5 py-2 text-fg/90" data-testid="sn-stocks-b-rescue-closed">Not open yet: {closed}</p>}
          {hold && (
            <div className="space-y-1 rounded-lg border border-amber-400/30 bg-amber-400/[0.06] px-2.5 py-2 text-fg/90" data-testid="sn-stocks-b-rescue-held" data-where={hold.where}>
              <p><span className="font-semibold">{LS_HELD_WORDS}</span> {hold.note}</p>
              {hold.support && (
                <>
                  <SupportLink href={hold.support} />
                  <CopyField label="Swap id" value={hold.swapId ?? "-"} />
                  <CopyField label="Transaction" value={hold.tx ?? "-"} />
                </>
              )}
            </div>
          )}
          {ans && (
            <div className="space-y-1.5 rounded-lg border border-violet-400/25 bg-violet-400/[0.05] px-2.5 py-2" data-testid="sn-stocks-b-rescue-review" data-why={ans.why ?? "-"} data-action={ans.action}>
              <p><span className="font-semibold">Why it&apos;s open:</span> {ans.why ? WHY_WORDS[ans.why] : "-"}</p>
              {lane && <p className="text-mut">Deliveries waiting: <span className="num">{lane.waiting}</span>, the oldest for <span className="num">{lane.oldestWaitingMs === null ? "-" : `${Math.round(lane.oldestWaitingMs / 60_000)} min`}</span>.</p>}
              <p data-testid="sn-stocks-b-rescue-runs"><span className="font-semibold">Can run after:</span> <span className="num">{ans.runsAfter === null ? "-" : fmtDate(ans.runsAfter, { time: true })}</span> ({runsIn(ans.runsAfter)}). The relay adds a few minutes.</p>
              {ans.pending && ans.pendingNotBefore !== null && <p className="text-mut" data-testid="sn-stocks-b-rescue-pending-when">The request already on the box can run after: <span className="num">{fmtDate(ans.pendingNotBefore, { time: true })}</span> ({runsIn(ans.pendingNotBefore)}).</p>}
              {lsa && (
                <>
                  <p data-testid="sn-stocks-b-rescue-ls-amount">
                    <span className="font-semibold">Sends:</span> <span className="num">{fmt6(lsa.lsAmount, "USDG")}</span> from your buy box to your Starknet wallet, as USDC
                    (Layerswap quotes about <span className="num">{fmt6(lsa.receive6, "USDC")}</span>, at least <span className="num">{fmt6(lsa.minReceive6, "USDC")}</span>).
                  </p>
                  <CopyField label="Layerswap swap id" value={lsa.swapId || "-"} />
                  <p data-testid="sn-stocks-b-rescue-send-by"><span className="font-semibold">Send by:</span> <span className="num">{lsa.sendBy === null ? "-" : fmtDate(lsa.sendBy, { time: true })}</span> ({sendByIn(lsa.sendBy)}). {LS_SEND_BY_WORDS}</p>
                  {(ans.risks.length ? ans.risks : [LS_REFUND_RISK]).map((r) => <p key={r} className="text-amber-200" data-testid="sn-stocks-b-rescue-risk">{r}</p>)}
                </>
              )}
              <p className="text-fg/90" data-testid="sn-stocks-b-rescue-pause">{PAUSE_WORDS}</p>
              {ans.pending && <p className="text-amber-200">{REPLACE_WORDS}</p>}
              <p className="text-mut">{FREE_WORDS} {KEEPER_WORDS}</p>
              <button type="button" disabled={!!busy || !conn} onClick={() => void sign()}
                className="btn-primary rounded-lg px-3 py-1.5 text-[12px] font-semibold disabled:opacity-50">{busy === "sign" ? "Checking..." : "Sign the rescue"}</button>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** Follows one order (1 s while it moves; stops at a final state). The page never adds a row or a balance here. */
/** `signed`: this browser's wallet already returned the transaction (owner 2026-12-15: a sale showed "Waiting for
 *  your signature" after he had signed, because the server's record stays at "confirmed" until it reads the burn). */
export const signedView = (o: OrderView, signed: boolean): OrderView => (signed && o.state === "confirmed" ? { ...o, state: "submitted" } : o);
export function OrderTracker({ hash, symbol, onFinal, onStep }: { hash: string; symbol: string; onFinal?: () => void; onStep?: () => void }) {
  // the order kept in this browser holds the transaction once the wallet returned it
  const signed = !!savedOrders().find((x) => x.hash.toLowerCase() === hash.toLowerCase())?.snTx;
  // a final order is kept here and the poll stops (usePoll drops its data once disabled)
  const [kept, setKept] = useState<OrderView | null>(null);
  const p = usePoll<unknown>(stocksOrderUrl(hash), { every: 1_000, enabled: !kept });
  const o: OrderView | null = kept ?? (p.data ? normalizeOrder(p.data) : null);
  const isFinal = !!o && (o.final || stateInfo(o.side, o.state).final);
  useEffect(() => { if (isFinal && o && !kept) { setKept(o); onFinal?.(); } }, [isFinal, o, kept, onFinal]);
  // owner 2026-12-15 "it still shows that i own the stock": the wallet's tokens move at a middle step (a sale's tokens
  // leave at "released", a buy's arrive at "delivered"), so every step change refreshes the holdings, not only the end
  const step = o ? String((o as { state?: unknown }).state ?? "") : "";
  const stepFn = useRef(onStep);
  stepFn.current = onStep; // the caller's function may be new each render: only a new step calls it
  useEffect(() => { if (step) stepFn.current?.(); }, [step]);
  if (!o) return <p className="text-[12px] text-mut">{p.error ? "Status unavailable, retrying..." : "Sent from your wallet. Waiting for the first status..."}</p>;
  return <StatusTimeline order={signedView(o, signed)} symbol={symbol} />;
}
