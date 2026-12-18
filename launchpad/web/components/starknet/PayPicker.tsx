"use client";
// PAY WITH / RECEIVE IN, collapsed: one pill ("[logo] STRK · 124.5") that opens a picker on demand (a bottom sheet on
// phones, a popover on desktop). Pay mode lists what the connected wallets hold (Starknet + EVM chains + Solana), by
// USD value, zero balances hidden, STRK (the default) always first-class; a coin that can't be routed stays, greyed,
// with the reason (lib/starknet/payRows.ts). Search reaches every other coin. Other-chain balances come from ONE
// batched, cached server read in the background (lib/client/payBalances.ts): the terminal never waits on them.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { fmtAmount, fmtUsd } from "@/lib/format";
import { withBase } from "@/lib/basePath";
import { usePayBalances } from "@/lib/client/payBalances";
import { useHub } from "@/lib/client/wallets/useWallets";
import { STARKNET_LOGO } from "@/lib/starknet/logos";
import { ALL_CHAIN_SOURCES, ALL_PAY_CHAINS, DEFAULT_PAY_KEY, PAY_CHAINS, PAY_SOURCES, RECEIVE_IN, isMeasuredSource, paySource, searchedSource, type PaySource } from "@/lib/starknet/payWith";
import { buildPayRows, chainAmount, type PayRow, type PayRowIn } from "@/lib/starknet/payRows";
import { type PickTok } from "./TokenPicker";
import { CoinLogo, LogoImg } from "@/components/CoinLogo";

type ChainSrc = Extract<PaySource, { where: "chain" }>;
const CORE_SN = ["STRK", "ETH", "USDC", "USDT"];
const lc64 = (a: string) => { try { return "0x" + BigInt(a).toString(16).padStart(64, "0"); } catch { return a.toLowerCase(); } };

/** Held other-chain coins the route planner answers "no route" for (a definite empty answer; errors, timeouts and rate
 *  limits count as unknown and stay available). Probed once the picker opens, ~$50 (or the whole balance when less)
 *  into the page's token, two at a time, each answer cached 30 min per browser. */
const DEAD_KEY = "starkpad:pay-dead:v2";
const DEAD_TTL = 1_800_000;
const PROBE_SN = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d"; // quote-only: any valid address
type DeadMap = Record<string, { t: number; dead: boolean }>;
let deadMem: DeadMap | null = null;
function readDead(): DeadMap {
  if (deadMem) return deadMem;
  try { const v = JSON.parse(localStorage.getItem(DEAD_KEY) ?? "{}"); deadMem = v && typeof v === "object" ? v : {}; } catch { deadMem = {}; }
  return deadMem!;
}
const fresh = (m: DeadMap, k: string) => !!m[k] && Date.now() - m[k].t < DEAD_TTL;
export function useDeadSources(on: boolean, held: { s: ChainSrc; amount: number; price?: number }[], opts: { to?: string; receiveTo?: string; evm?: string; sol?: string }): Set<string> {
  const [dead, setDead] = useState<Set<string>>(() => new Set(typeof window === "undefined" ? [] : Object.entries(readDead()).filter(([k, v]) => fresh(readDead(), k) && v.dead).map(([k]) => k)));
  const busy = useRef(new Set<string>());
  const sig = held.map((h) => h.s.key).join(",");
  useEffect(() => {
    if (!on) return;
    const m = readDead();
    const todo = held.filter((h) => !fresh(m, h.s.key) && !busy.current.has(h.s.key) && h.amount > 0);
    if (!todo.length) return;
    let alive = true;
    todo.forEach((h) => busy.current.add(h.s.key));
    const one = async (h: (typeof todo)[number]) => {
      const size = h.price ? Math.min(h.amount, 50 / h.price) : h.amount;
      const amount = String(+size.toPrecision(4));
      const to = opts.to ?? PROBE_SN;
      const rx = opts.receiveTo ?? PROBE_SN;
      try {
        const r = await fetch(withBase("/api/starknet/route"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ plan: { from: h.s.chain, token: h.s.address, amount, to, starknetAddress: rx, evmAddress: opts.evm ?? "0x000000000000000000000000000000000000dEaD", solanaAddress: opts.sol ?? "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", refuel: false } }) });
        if (r.status === 400) { m[h.s.key] = { t: Date.now(), dead: true }; return; } // the planner refused this source
        if (!r.ok) return; // unknown: stays available, asked again next open
        const j = (await r.json()) as { routes?: unknown[] };
        if (Array.isArray(j.routes)) m[h.s.key] = { t: Date.now(), dead: j.routes.length === 0 };
      } catch { /* unknown */ } finally { busy.current.delete(h.s.key); }
    };
    (async () => {
      const q = [...todo];
      await Promise.all([0, 1].map(async () => { for (let h = q.shift(); h; h = q.shift()) await one(h); }));
      try { localStorage.setItem(DEAD_KEY, JSON.stringify(m)); } catch { /* private mode */ }
      if (alive) setDead(new Set(Object.entries(m).filter(([k, v]) => fresh(m, k) && v.dead).map(([k]) => k)));
    })();
    return () => { alive = false; };
  }, [on, sig]); // eslint-disable-line react-hooks/exhaustive-deps
  return dead;
}

export interface PickRow { key: string; symbol: string; chain: string; chainLogo: string; logo?: string; address?: string; amount?: number; usd?: number }

function Coin({ r, size = 28 }: { r: Pick<PickRow, "logo" | "symbol" | "chainLogo" | "address">; size?: number }) {
  return <CoinLogo src={r.logo} symbol={r.symbol} address={r.address} chainLogo={r.chainLogo} size={size} />;
}

/**
 * `snList` / `snHoldings`: the Starknet token list and the Starknet wallet's holdings (the swap box has both).
 * Keys: "sn:STRK" | "sn:ETH" | "sn:USDC" for the core tokens, "sn:0x…" for any other Starknet token, "x:CHAIN:TOKEN"
 * for another chain (lib/starknet/payWith.ts). `receiveTo`: where a cross-chain payment lands (the connected Starknet
 * wallet, a linked Starknet address, or a pasted one): one pluggable input, used for the route probes. `to`: the
 * token being bought. `onHeld` gets the other-chain balances (raw; null = unread).
 */
export function PayPicker({ mode, value, onPick, snList, snHoldings, evm, receiveTo, to, onHeld, className }: {
  mode: "pay" | "receive";
  value: string;
  onPick: (key: string) => void;
  snList: PickTok[];
  snHoldings: { address: string; symbol: string; amount: number; usd?: number }[];
  evm?: string;
  receiveTo?: string;
  to?: string;
  onHeld?: (held: Record<string, bigint | null>) => void;
  className?: string;
}) {
  const pay = mode === "pay";
  const sol = useHub().conns.solana?.address ?? undefined;
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  // Live search on every source chain (any coin its routers know, by ticker or address): the planner quotes the pick.
  const [live, setLive] = useState<ChainSrc[]>([]);
  useEffect(() => {
    const term = q.trim();
    if (!pay || !open || term.length < 2) { setLive([]); return; }
    let alive = true;
    const t = setTimeout(async () => {
      const lists = await Promise.all(PAY_CHAINS.map((c) =>
        fetch(withBase(`/api/starknet/route?tokens=${c.key}&q=${encodeURIComponent(term)}`))
          .then((r) => (r.ok ? r.json() : { tokens: [] }))
          .then((j) => ((j.tokens ?? []) as { address: string; symbol: string; decimals: number; logo?: string }[]).slice(0, 8).map((x) => searchedSource(c.key, x)).filter((x): x is ChainSrc => !!x))
          .catch(() => [] as ChainSrc[])));
      if (alive) setLive(lists.flat());
    }, 350);
    return () => { alive = false; clearTimeout(t); };
  }, [q, pay, open]);
  // other-chain balances: one batched read, in the background, from the first render (the pill shows the pick's balance)
  const bal = usePayBalances(pay ? evm : null, pay ? sol : null);
  useEffect(() => {
    if (!onHeld || !bal.data) return;
    onHeld(Object.fromEntries(bal.data.rows.map((r) => [r.key, r.raw === null ? null : BigInt(r.raw)])));
  }, [bal.data]); // eslint-disable-line react-hooks/exhaustive-deps

  const snBy = useMemo(() => new Map(snHoldings.map((h) => [lc64(h.address), h])), [snHoldings]);
  const snRow = useCallback((t: PickTok): PayRowIn => {
    const h = snBy.get(lc64(t.address));
    const core = CORE_SN.includes(t.symbol) && PAY_SOURCES.some((s) => s.where === "starknet" && lc64(s.token) === lc64(t.address));
    return { key: core && t.symbol !== "USDT" ? `sn:${t.symbol}` : `sn:${lc64(t.address)}`, symbol: t.symbol, chain: "Starknet", chainKey: "STARKNET", chainLogo: STARKNET_LOGO, logo: t.logo, address: t.address, amount: h?.amount, usd: h?.usd };
  }, [snBy]);
  const chainRow = useCallback((s: ChainSrc): PayRowIn => {
    const c = ALL_PAY_CHAINS.find((x) => x.key === s.chain)!;
    const b = bal.byKey.get(s.key);
    const amount = b ? chainAmount(b.raw, s.decimals) : undefined;
    return { key: s.key, symbol: s.symbol, chain: c.name, chainKey: s.chain, chainLogo: c.logo, logo: s.logo, address: s.address, amount, usd: amount !== undefined && b?.priceUsd ? amount * b.priceUsd : undefined };
  }, [bal.byKey]);

  // the held other-chain coins, for the route probe (measured ones too: a route can disappear)
  const heldChain = useMemo(() => ALL_CHAIN_SOURCES.map((s) => ({ s, b: bal.byKey.get(s.key) })).filter((x) => x.b && x.b.raw !== null && x.b.raw !== "0")
    .map(({ s, b }) => ({ s, amount: chainAmount(b!.raw, s.decimals) ?? 0, price: b!.priceUsd })), [bal.byKey]);
  const dead = useDeadSources(open && pay, heldChain, { to, receiveTo, evm, sol });

  const strkTok = useMemo(() => snList.find((t) => t.symbol === "STRK" && PAY_SOURCES.some((s) => s.key === DEFAULT_PAY_KEY && s.where === "starknet" && lc64(s.token) === lc64(t.address))), [snList]);
  const payRows: PayRow[] = useMemo(() => {
    if (!pay) return [];
    const snIn = snHoldings.filter((h) => h.amount > 0).map((h) => snRow(snList.find((t) => lc64(t.address) === lc64(h.address)) ?? { address: h.address, symbol: h.symbol, name: h.symbol, decimals: 18, logo: "" }));
    return buildPayRows({ starknet: snIn, other: ALL_CHAIN_SOURCES.map(chainRow), dead, defaultRow: strkTok ? snRow(strkTok) : undefined, current: value });
  }, [pay, snHoldings, snList, snRow, chainRow, dead, strkTok, value]);

  // search: every Starknet token and every other-chain coin, by chain (availability carried from the held rows)
  const groups = useMemo(() => {
    const ql = q.trim().toLowerCase();
    if (pay && !ql) return [];
    const byKey = new Map(payRows.map((r) => [r.key, r]));
    const match = (r: PayRowIn, name = "") => !ql || r.symbol.toLowerCase().includes(ql) || r.chain.toLowerCase().includes(ql) || name.toLowerCase().includes(ql) || (ql.startsWith("0x") && !!r.address && lc64(r.address) === lc64(ql));
    const snCore = CORE_SN.map((sym) => snList.find((x) => x.symbol === sym)).filter((t): t is PickTok => !!t);
    const snAll = (ql ? snList : snCore).map((t) => ({ r: snRow(t), name: t.name })).filter((x) => match(x.r, x.name)).map((x) => x.r).slice(0, 40);
    const as = (r: PayRowIn): PayRow => byKey.get(r.key) ?? { ...r, available: true };
    const out: { name: string; logo: string; rows: PayRow[] }[] = [{ name: "Starknet", logo: STARKNET_LOGO, rows: snAll.map(as) }];
    for (const c of ALL_PAY_CHAINS) {
      const rows: PayRowIn[] = pay
        ? ALL_CHAIN_SOURCES.filter((s) => s.chain === c.key && (isMeasuredSource(s.key) || byKey.has(s.key))).map(chainRow)
        : RECEIVE_IN.filter((r) => r.where === "chain" && r.network === c.key).map((r) => ({ key: r.key, symbol: r.symbol, chain: c.name, chainKey: c.key, chainLogo: c.logo, logo: (ALL_CHAIN_SOURCES.find((s) => s.symbol === r.symbol))?.logo }));
      const listed = rows.filter((r) => match(r));
      // + the live search's coins on this chain (matched by the chain's own search, address included)
      const extra = pay ? live.filter((s) => s.chain === c.key && !listed.some((r) => r.key === s.key || (r.address ?? "").toLowerCase() === s.address.toLowerCase())).map(chainRow) : [];
      out.push({ name: c.name, logo: c.logo, rows: [...listed, ...extra].map((r) => (dead.has(r.key) ? { ...r, available: false, reason: `No route from ${c.name} to Starknet right now` } : as(r))) });
    }
    return out.filter((g) => g.rows.length);
  }, [q, pay, payRows, snList, snRow, chainRow, dead, live]);

  const current: PayRowIn | undefined = useMemo(() => {
    if (value.startsWith("x:")) {
      const s = ALL_CHAIN_SOURCES.find((x) => x.key === value) ?? ((p) => (p?.where === "chain" ? p : undefined))(paySource(value));
      if (s) return chainRow(s);
      const r = RECEIVE_IN.find((x) => x.key === value);
      if (r && r.where === "chain") { const c = ALL_PAY_CHAINS.find((x) => x.key === r.network)!; return { key: r.key, symbol: r.symbol, chain: c.name, chainKey: c.key, chainLogo: c.logo, logo: ALL_CHAIN_SOURCES.find((s2) => s2.symbol === r.symbol)?.logo }; }
      return undefined;
    }
    const core = PAY_SOURCES.find((s) => s.key === value);
    const addr = value.startsWith("sn:0x") ? value.slice(3) : core?.where === "starknet" ? core.token : undefined;
    const t = addr ? snList.find((x) => lc64(x.address) === lc64(addr)) : undefined;
    return t ? snRow(t) : undefined;
  }, [value, snList, snRow, chainRow]);

  // closing: Escape, the backdrop, or a pick. The panel is absolutely placed (popover) / fixed (sheet): nothing moves.
  const searchRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (!open) return;
    const k = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("keydown", k);
    // the keyboard only on desktop (a phone's keyboard would cover the sheet)
    if (window.matchMedia("(min-width: 640px)").matches) searchRef.current?.focus();
    return () => document.removeEventListener("keydown", k);
  }, [open]);
  const choose = (r: PayRow) => { if (!r.available) return; onPick(r.key); setOpen(false); setQ(""); };
  const Row = ({ r }: { r: PayRow }) => (
    <button type="button" onClick={() => choose(r)} aria-pressed={value === r.key} aria-disabled={!r.available} disabled={!r.available}
      title={r.reason} className={clsx("flex min-h-12 w-full items-center gap-3 rounded-xl px-2.5 py-1.5 text-left transition", r.available ? "hover:bg-white/[0.06]" : "cursor-not-allowed opacity-50", value === r.key && "bg-white/[0.06]")}
      data-pick-key={r.key} data-pick-unavailable={r.available ? undefined : ""}>
      <Coin r={r} />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5 truncate text-sm font-semibold">{r.symbol}{r.isDefault && <span className="rounded-full bg-white/[0.08] px-1.5 text-[10px] font-medium text-mut" data-pick-default>Default</span>}</span>
        <span className={clsx("block truncate text-[11px]", r.reason ? "text-warn" : "text-mut")}>{r.reason ?? r.chain}</span>
      </span>
      {pay && (
        <span className="shrink-0 text-right">
          <span className="num block text-sm">{r.amount === undefined ? "-" : fmtAmount(r.amount)}</span>
          <span className="num block text-[11px] text-mut">{r.usd === undefined ? "-" : fmtUsd(r.usd)}</span>
        </span>
      )}
    </button>
  );
  const noWallet = pay && !evm && !sol;
  const unread = (bal.data?.unread ?? []).map((k) => ALL_PAY_CHAINS.find((c) => c.key === k)?.name ?? k);

  return (
    <div className={clsx("relative min-w-0", className)} data-pay-picker={mode}>
      <button type="button" onClick={() => setOpen((x) => !x)} aria-expanded={open} aria-haspopup="dialog"
        className="tap flex min-h-11 max-w-full items-center gap-2 rounded-full border border-white/[0.1] bg-white/[0.06] py-1 pl-1.5 pr-3 text-sm font-semibold transition hover:border-white/25" data-pay-pill>
        {current ? <Coin r={current} size={24} /> : null}
        <span className="truncate">{current?.symbol ?? "Choose"}</span>
        {pay && current?.amount !== undefined && <span className="num truncate text-xs font-normal text-mut">· {fmtAmount(current.amount)}</span>}
        {current && current.chain !== "Starknet" && <span className="truncate text-[11px] font-normal text-mut">on {current.chain}</span>}
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden className="shrink-0 text-mut"><path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" strokeWidth="1.5" /></svg>
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-40 bg-black/50 sm:bg-transparent" onClick={() => setOpen(false)} aria-hidden />
          <div role="dialog" aria-label={pay ? "Pay with" : "Receive in"}
            className="fixed inset-x-0 bottom-0 z-50 flex max-h-[80vh] flex-col rounded-t-2xl border border-white/10 bg-[#0d0d48] p-3 shadow-2xl sm:absolute sm:inset-x-auto sm:bottom-auto sm:right-0 sm:top-full sm:mt-1.5 sm:max-h-[26rem] sm:w-[22rem] sm:rounded-2xl">
            <div className="mb-2 flex items-center gap-2">
              <input ref={searchRef} className="input min-h-10 w-full min-w-0 py-2 text-sm" placeholder={pay ? "Search any coin or chain" : "Search coin or chain"} value={q} onChange={(e) => setQ(e.target.value)} aria-label="Search coin or chain" />
              <button type="button" onClick={() => setOpen(false)} className="tap min-h-10 px-2 text-xs text-mut hover:text-fg sm:hidden">Close</button>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
              {pay && !q.trim() && (
                <section className="mb-2" data-pick-held>
                  <p className="px-2.5 pb-1 text-[11px] font-semibold uppercase tracking-wide text-mut">Your balances</p>
                  {payRows.map((r) => <Row key={`m:${r.key}`} r={r} />)}
                  {noWallet && <p className="px-2.5 py-2 text-[11px] text-mut">Connect a Starknet, EVM or Solana wallet to pay with what you hold on any chain.</p>}
                  {!noWallet && (evm || sol) && !bal.data && <p className="px-2.5 py-2 text-[11px] text-mut" role="status">Reading your other wallets…</p>}
                  {unread.length > 0 && <p className="px-2.5 py-1 text-[11px] text-mut" role="status">Couldn&apos;t read {unread.join(", ")} right now: shown as soon as it answers.</p>}
                  <p className="px-2.5 pt-1 text-[11px] text-mut">Search to pay with any other coin.</p>
                </section>
              )}
              {groups.map((g) => (
                <section key={g.name} className="mb-2" data-pick-chain={g.name}>
                  <p className="flex items-center gap-1.5 px-2.5 pb-1 text-[11px] font-semibold uppercase tracking-wide text-mut">
                    <LogoImg src={g.logo} size={14} /> {g.name}
                  </p>
                  {g.rows.map((r) => <Row key={r.key} r={r} />)}
                </section>
              ))}
              {q.trim() && !groups.length && <p className="py-6 text-center text-xs text-mut">Nothing matches</p>}
            </div>
          </div>
        </>
      )}
    </div>
  );
}
