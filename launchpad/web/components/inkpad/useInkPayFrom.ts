"use client";
// Buying with what the same wallet holds on another chain: it confirms one payment there, and Relay runs the pad's own buy
// here with that wallet as the one who gets the tokens. The figures of the trade itself are the trade box's; this adds what
// Relay takes for it, the payment, and what became of it.
//
//   - The payment is made by the account it was quoted for, or not at all.
//   - What is signed is a fresh quote: no more than half a percent dearer than the one on the page, and with the least the
//     page showed as its floor.
//   - From the moment the wallet is asked it is followed to its end, also after a reload, and no second payment is offered in
//     between. "Nothing was sent" is said only when that is known.
import { useCallback, useEffect, useRef, useState } from "react";
import type { Address } from "viem";
import { patient, payerFor, quoteBuy, RelayError, relayTransferStatus, signOrigin, type RelayOrigin, type RelayQuote } from "@/lib/client/relay";
import { ended, forgetPaid, holding, keepPaid, keptPaid, nextLook, nowSure, paidFor, UNSEEN_MS, type Fill, type Paid } from "@/lib/inkpad/brought";
import { INKPAD } from "@/lib/inkpad/site";
import type { Said } from "@/lib/inkpad/swap/box";
import { refusedByOwner } from "@/lib/inkpad/swap/refused";
import { originKey } from "@/lib/relayBuy";
import { wagmiConfig } from "@/lib/wagmi";

const TYPING_MS = 250, AGAIN_MS = 25_000, RETRY_MS = 9_000;
/** The payment on its own chain's explorer. */
export const paidUrl = (p: Paid): string => { const at = wagmiConfig.chains?.find((c) => c.id === p.chainId)?.blockExplorers?.default?.url; return at && p.hash.startsWith("0x") ? `${at.replace(/\/$/, "")}/tx/${p.hash}` : ""; };

const words = (e: unknown): string => {
  const m = (e as Error)?.message ?? "";
  if (/rate-limiting|too many requests/i.test(m)) return "Relay is busy right now. Asking again in a moment.";
  if (/failed to fetch|load failed|networkerror|took too long|didn't answer/i.test(m)) return "Relay did not answer. Asking again in a moment.";
  return m || "Relay has no price for this right now.";
};

/** A payment on another chain for `token`, followed until it is known how it ended (`end`): this visit's, or one of an earlier
 *  visit. One that only may have been made is looked for as well: as soon as Relay has seen it, it is one. */
export function useInkPaid(token: string, who: Address | undefined, end: (p: Paid, how: Fill) => void) {
  const [paid, setPaid] = useState<Paid | null>(null), [, look] = useState(0), tell = useRef(end);
  tell.current = end;
  const follow = useCallback((p: Paid) => { keepPaid(p); setPaid(p); }, []);
  const drop = useCallback((request: string) => { forgetPaid(request); setPaid((p) => (p?.request === request ? null : p)); }, []);
  useEffect(() => { setPaid(who ? paidFor(keptPaid(), token, who) : null); }, [token, who]);
  useEffect(() => {
    if (!paid) return;
    let dead = false, timer = 0;
    const watch = async () => {
      const r = await relayTransferStatus(paid.request).catch(() => null), s = (r?.status ?? "unknown") as Fill, now = nowSure(paid, s, r?.inTx);
      if (dead) return;
      if (now !== paid) return follow(now);
      if (paid.unsure ? Date.now() - paid.at > UNSEEN_MS : ended(s)) { drop(paid.request); if (!paid.unsure) tell.current(paid, s); return; }
      look((n) => n + 1); timer = window.setTimeout(() => void watch(), nextLook(Date.now() - paid.at));
    };
    void watch();
    return () => { dead = true; window.clearTimeout(timer); };
  }, [paid, follow, drop]);
  return { paid, follow, drop, holds: holding(paid, Date.now()) };
}

/** Has the wallet make the payment of `q`, and has it followed. Resolves with what is to be said when it was not made; null: it
 *  was, or it may have been, and the line under the button says so. */
export async function payThere(q: RelayQuote, user: string, was: Pick<Paid, "chain" | "chainId" | "coin" | "token" | "symbol" | "who">, o: { follow: (p: Paid) => void; drop: (request: string) => void; step: (s: string) => void; stopped?: () => boolean }): Promise<Said | null> {
  let kept: Paid | null = null;
  const made = (hash: string): Paid => (kept = { ...was, request: q.requestId, hash, at: Date.now(), ...(hash ? {} : { unsure: true }) });
  try {
    await signOrigin(q, o.step, user, (hash) => o.follow(made(hash)), () => {
      if (o.stopped?.()) throw new Error("Stopped.");
      if (!kept) keepPaid(made(""));
    });
    return null;
  } catch (e) {
    const p = kept as Paid | null, kind = e instanceof RelayError ? e.kind : undefined, no = refusedByOwner(e) || kind === "rejected", m = (e as Error)?.message ?? "";
    if (p?.hash && kind !== "reverted" && kind !== "cancelled") return null; // (it was sent, and only the line broke)
    if (p?.unsure && !no && kind !== "unsent") { o.follow(made("")); return null; }
    if (p) o.drop(p.request);
    if (p?.hash) return { kind: "err", stays: true, text: `The payment did not go through on ${was.chain}. Nothing was paid.`, url: paidUrl(p) };
    if (no) return { kind: "info", stays: false, text: "Cancelled in your wallet. Nothing was sent." };
    if (/insufficient funds|exceeds the balance/i.test(m)) return { kind: "err", stays: true, text: `Not enough on ${was.chain} for this and its network fee. Nothing was sent.` };
    return { kind: "err", stays: true, text: m || "It did not go through. Nothing was sent." };
  }
}

export interface PayFrom {
  /** what it costs over there, for exactly this amount */ quote: RelayQuote | null; loading: boolean; /** why there is no price */ no: string | null;
  /** what the wallet is doing now; "" = nothing */ busy: string; /** the visitor stops waiting for the wallet */ stop: () => void; pay: () => void;
  /** sent (or maybe sent), and not known to have ended */ paid: Paid | null; /** no other payment is offered yet */ holds: boolean; dismiss: () => void;
}

export function useInkPayFrom(o: {
  token: string; symbol: string; from: RelayOrigin | null; who: Address | undefined; /** ETH to buy with on Ink */ amount: bigint; /** the least the page shows */ least: bigint;
  /** the wallet has no ETH on Ink: a little comes along, so that it can sell again */ gas: boolean;
  tell: (s: Said) => void; onBought: () => void;
}): PayFrom {
  const { token, symbol, from, who, amount, gas } = o, user = from ? payerFor(from) : null, ready = o.least > 0n;
  const key = from && user && who && amount > 0n ? `${token}:${originKey(from)}:${amount}:${gas ? 1 : 0}:${user}:${who}` : "";
  const [got, setGot] = useState<{ key: string; q: RelayQuote } | null>(null), [no, setNo] = useState<{ key: string; text: string } | null>(null), [turn, setTurn] = useState(0);
  const [busy, setBusy] = useState("");
  const now = useRef(o), run = useRef<{ stopped: boolean } | null>(null);
  now.current = o;
  useEffect(() => () => { if (run.current) run.current.stopped = true; }, []); // (the box is gone: the wallet is not asked for its token any more)
  const { paid, holds, follow, drop } = useInkPaid(token, who, (p, s) => {
    if (s === "success") now.current.onBought();
    else now.current.tell({ kind: "err", stays: true, text: `Nothing was bought: the price moved past your limit, or the token's market changed. Your ${p.coin} is sent back to you on ${p.chain}.`, url: paidUrl(p) });
  });
  const quote = got && got.key === key ? got.q : null;

  /** Without `maxIn` only the figures, as often as the page wants them; with it the payment itself, which Relay tells one address
   *  a few times a minute: it is asked for at the press. */
  const ask = useCallback((c: typeof o, maxIn?: string) => {
    return quoteBuy({ chain: INKPAD.chainKey, token: c.token, amountIn: c.amount, minOut: c.least, origin: c.from!, user: payerFor(c.from!)!, recipient: c.who!, ...(maxIn ? { maxIn } : { look: true }), ...(c.gas ? { gas: true } : {}) });
  }, []);
  // (the floor moves every few seconds with the pool; Relay's own price does not, and is asked for once per amount)
  useEffect(() => {
    if (!key || !ready || busy) return;
    let dead = false, timer = 0;
    const next = (ms: number) => { timer = window.setTimeout(() => { if (document.visibilityState === "visible") go(); else next(2_000); }, ms); };
    const go = () => { ask(now.current).then((q) => { if (!dead) { setGot({ key, q }); setNo(null); next(AGAIN_MS); } }, (e) => { if (!dead) { setNo({ key, text: words(e) }); next(RETRY_MS); } }); };
    timer = window.setTimeout(go, TYPING_MS);
    return () => { dead = true; window.clearTimeout(timer); };
  }, [key, ready, busy, turn, ask]);

  /** (what is paid for is what stood on the page as the button was pressed, with the least it showed then: a word typed while the
   *  price is asked for changes nothing any more) */
  async function pay() {
    if (!from || !who || !user || !quote || run.current) return;
    const mine = { stopped: false }, was = now.current, step = (s: string) => { if (!mine.stopped) setBusy(s); };
    run.current = mine; step("Getting the price…");
    try {
      const most = ((BigInt(quote.in.amount) * 1_005n) / 1_000n).toString();
      const fresh = await patient(() => ask(was, most), () => step("Relay is busy. Asking again…"), () => !mine.stopped);
      if (mine.stopped) return;
      const said = await payThere(fresh, user, { chain: from.chain, chainId: from.chainId, coin: from.symbol, token, symbol, who }, { follow, drop, step, stopped: () => mine.stopped });
      if (!said) return;
      if (said.url || !mine.stopped) now.current.tell(said);
      setTurn((n) => n + 1);
    } catch (e) {
      if (!mine.stopped) now.current.tell({ kind: "err", stays: true, text: e instanceof RelayError && e.busy ? "Relay is busy just now. Nothing was sent. Try again in a minute." : words(e) });
      setTurn((n) => n + 1);
    } finally { if (run.current === mine) { run.current = null; setBusy(""); } }
  }
  const stop = () => { if (run.current) run.current.stopped = true; run.current = null; setBusy(""); }; // (should the wallet send after all, it is followed like any other)

  return {
    quote, loading: !!key && !quote && !(no && no.key === key), no: no && no.key === key && !quote ? no.text : from && !user ? `Your wallet does not work on ${from.chain}.` : null,
    busy, stop, pay: () => void pay(), paid, holds, dismiss: () => { if (paid) drop(paid.request); },
  };
}
