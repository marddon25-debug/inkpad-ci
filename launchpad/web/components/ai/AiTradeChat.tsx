"use client";
// The AI trade chat: type a trade in plain words, get the site's own ticket (Market / Limit /
// Advanced) filled in on the token's trade panel. A floating button on every page; on a token or
// terminal page the chat knows which token "this" is. It never signs or sends: the filled ticket
// shows its usual "You get" / "Min received" summary and the user signs in their own wallet.
// Dark unless NEXT_PUBLIC_AI_CHAT=1 (lib/ai/tradeIntent.ts).
import { Suspense, useEffect, useRef, useState } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { useAccount } from "wagmi";
import { useChain } from "@/components/ChainProvider";
import { withBase } from "@/lib/basePath";
import { shortAddr, fmtUsdCompact } from "@/lib/format";
import { LIVE_ORDERS_ENABLED } from "@/lib/live/flag";
import { AI_CHAT_ENABLED, aiChainAllowed, intentToTicket, type MarketFacts, type TicketPlan, type TradeIntent } from "@/lib/ai/tradeIntent";
import { parkTicket, sendTicket } from "@/lib/client/aiTicket";
import { Close, Robot } from "@/components/icons";

interface Candidate { chain: string; address: string; symbol: string; name: string; liquidityUsd: number | null; ours: boolean }
interface Msg {
  role: "user" | "assistant";
  text: string;
  ticket?: { plan: TicketPlan; href: string | null; sent?: boolean };
  candidates?: Candidate[];
  error?: boolean;
}
const EXAMPLES = ["buy $50 of this", "sell half at 2x", "stop at -30%", "limit buy if mcap hits 1M"];
const Spinner = () => <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />;

export function AiTradeChat() {
  const ready = useChatReady();
  if (!AI_CHAT_ENABLED || !ready) return null;
  return <Suspense fallback={null}><Chat /></Suspense>;
}

/** Asked once per page load: no chat button while the server key is missing or rejected. */
let readyAsk: Promise<boolean> | null = null;
function useChatReady(): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (!AI_CHAT_ENABLED) return;
    readyAsk ??= fetch(withBase("/api/ai/chat"), { cache: "no-store" }).then((r) => r.json()).then((j) => j?.ready === true).catch(() => false);
    let live = true;
    void readyAsk.then((ok) => { if (live) setReady(ok); });
    return () => { live = false; };
  }, []);
  return ready;
}

/** The token the current page trades, if any (/token/[address], /terminal/[address]). */
function usePageToken(): { chain: string; token: string } | null | "other" {
  const path = usePathname() || "";
  const q = useSearchParams();
  const { chain } = useChain();
  const m = /^\/(token|terminal)\/([^/?#]+)/.exec(path);
  if (!m) return null;
  const c = q?.get("chain") || chain;
  // Arc only for now: another chain's token page shows no chat (it could not trade that token).
  return aiChainAllowed(c) ? { chain: c, token: decodeURIComponent(m[2]) } : "other";
}

function Chat() {
  const [open, setOpen] = useState(false);
  const [msgs, setMsgs] = useState<Msg[]>([]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const pageToken = usePageToken();
  const page = pageToken === "other" ? null : pageToken;
  const { address } = useAccount();
  const router = useRouter();
  const end = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { end.current?.scrollIntoView({ block: "end" }); }, [msgs, busy]);
  useEffect(() => { if (open) input.current?.focus(); }, [open]);

  async function send(raw: string) {
    const message = raw.trim();
    if (!message || busy) return;
    const history = msgs.filter((m) => !m.error).map((m) => ({ role: m.role, text: m.ticket ? `${m.text} [ticket: ${m.ticket.plan.ok ? m.ticket.plan.title : "-"}]` : m.text }));
    setMsgs((v) => [...v, { role: "user", text: message }]);
    setText("");
    setBusy(true);
    try {
      const r = await fetch(withBase("/api/ai/chat"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message, history, wallet: address ?? null, page }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j?.error || `The chat failed (${r.status}).`);
      const msg: Msg = { role: "assistant", text: String(j.reply || "") };
      if (j.plan?.intent) {
        // Mapped here as well, with this page's own order switches (the server checked it maps).
        const market: MarketFacts = { ...(j.plan.market as MarketFacts), ordersEnabled: LIVE_ORDERS_ENABLED };
        msg.ticket = { plan: intentToTicket(j.plan.intent as TradeIntent, market, `${Date.now()}`), href: j.plan.href ?? null };
      }
      if (Array.isArray(j.candidates) && j.candidates.length) msg.candidates = j.candidates;
      setMsgs((v) => [...v, msg]);
    } catch (e: any) {
      setMsgs((v) => [...v, { role: "assistant", text: e?.message || "The chat failed.", error: true }]);
    } finally {
      setBusy(false);
    }
  }

  function fill(i: number) {
    const t = msgs[i]?.ticket;
    if (!t || !t.plan.ok) return;
    const p = t.plan.prefill;
    const here = !!page && page.token.toLowerCase() === p.token.toLowerCase();
    if (!(here && sendTicket(p))) {
      // Another page (or no panel for it here): park the ticket and open the token's page.
      parkTicket(p);
      router.push(t.href || `/terminal/${encodeURIComponent(p.token)}?chain=${p.chain}`);
    }
    setMsgs((v) => v.map((m, k) => (k === i && m.ticket ? { ...m, ticket: { ...m.ticket, sent: true } } : m)));
    setOpen(false); // out of the way of the filled ticket; the chat keeps its history
  }

  if (pageToken === "other") return null;
  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} aria-label="Open the trade chat" className="fixed bottom-20 right-3 z-40 flex h-12 items-center gap-2 rounded-full border border-acc/40 bg-[var(--bg)]/95 px-4 text-[13px] font-semibold text-acc shadow-lg backdrop-blur transition hover:bg-acc/10 lg:bottom-5 lg:right-5">
        <Robot size={18} /> Trade chat
      </button>
    );
  }
  return (
    <section aria-label="Trade chat" className="fixed inset-x-3 bottom-3 z-50 flex max-h-[min(640px,80vh)] flex-col rounded-2xl border border-white/[0.08] bg-[var(--bg)]/[0.97] shadow-2xl backdrop-blur sm:left-auto sm:right-5 sm:w-[380px]">
      <header className="flex items-center justify-between border-b border-white/[0.06] px-4 py-2.5">
        <div className="flex items-center gap-2 text-[14px] font-semibold"><Robot size={16} className="text-acc" /> Trade chat</div>
        <button type="button" onClick={() => setOpen(false)} aria-label="Close the trade chat" className="rounded-md p-1 text-mut hover:text-white"><Close size={16} /></button>
      </header>
      <div className="min-h-[120px] flex-1 space-y-2.5 overflow-y-auto px-4 py-3 text-[13px]" aria-live="polite">
        {!msgs.length && (
          <div className="space-y-2 text-mut">
            <p>Type a trade on an Arc token and I fill in the ticket. You check it and sign in your wallet.</p>
            <div className="flex flex-wrap gap-1.5">
              {EXAMPLES.map((x) => <button key={x} type="button" className="btn-ghost btn-sm text-[12px]" onClick={() => { setText(page || !x.includes("this") ? x : "buy $50 of "); input.current?.focus(); }}>{x}</button>)}
            </div>
          </div>
        )}
        {msgs.map((m, i) => (
          <div key={i} className={m.role === "user" ? "flex justify-end" : ""}>
            <div className={m.role === "user" ? "max-w-[85%] rounded-xl bg-acc/15 px-3 py-2 text-white" : `max-w-[95%] whitespace-pre-wrap ${m.error ? "text-danger" : "text-white/90"}`}>{m.text}</div>
            {m.ticket && <TicketCard plan={m.ticket.plan} sent={!!m.ticket.sent} onFill={() => fill(i)} />}
            {m.candidates && (
              <div className="mt-1.5 space-y-1">
                {m.candidates.map((c) => (
                  <button key={c.chain + c.address} type="button" disabled={busy} className="flex w-full items-center justify-between gap-2 rounded-lg border border-white/[0.06] bg-white/[0.02] px-2.5 py-1.5 text-left text-[12px] hover:border-acc/40" onClick={() => void send(`Use ${c.symbol} on ${c.chain}, contract ${c.address}.`)}>
                    <span><b>${c.symbol}</b> <span className="text-mut">{c.chain} · {shortAddr(c.address)}{c.ours ? " · UniPad" : ""}</span></span>
                    <span className="num text-mut">liq {fmtUsdCompact(c.liquidityUsd)}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        ))}
        {busy && <div className="flex items-center gap-2 text-mut"><Spinner /> Working it out…</div>}
        <div ref={end} />
      </div>
      <form className="border-t border-white/[0.06] p-3" onSubmit={(e) => { e.preventDefault(); void send(text); }}>
        <div className="flex items-end gap-2">
          <textarea ref={input} rows={1} maxLength={600} value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void send(text); } }} placeholder={page ? "e.g. buy $50 of this" : "e.g. buy $50 of TOKEN"} aria-label="Type a trade" className="input max-h-24 min-h-[40px] flex-1 resize-none py-2 text-[13px]" />
          <button type="submit" className="btn-primary btn-sm min-h-[40px]" disabled={busy || !text.trim()}>Send</button>
        </div>
        <p className="mt-1.5 text-[11px] text-mut">Fills tickets only. You review and sign every trade. Facts, not investment advice.</p>
      </form>
    </section>
  );
}

function TicketCard({ plan, sent, onFill }: { plan: TicketPlan; sent: boolean; onFill: () => void }) {
  if (!plan.ok) return <p className="mt-1.5 rounded-lg border border-warn/30 bg-warn/[0.06] px-2.5 py-2 text-[12px] text-warn">{plan.error}</p>;
  return (
    <div className="mt-1.5 space-y-1.5 rounded-xl border border-acc/30 bg-acc/[0.05] p-3 text-[12px]" aria-label="Ticket from the chat">
      <div className="font-semibold text-white">{plan.title}</div>
      {plan.lines.map(([k, v]) => <div key={k} className="flex justify-between gap-2"><span className="text-mut">{k}</span><b className="num text-right">{v}</b></div>)}
      {plan.notes.map((n) => <p key={n} className="text-mut">{n}</p>)}
      <button type="button" className="btn-primary btn-sm w-full" onClick={onFill}>{sent ? "Fill the ticket again" : "Fill the ticket"}</button>
      <p className="text-center text-[11px] text-mut">Opens the trade panel filled in. Nothing is sent until you sign.</p>
    </div>
  );
}
