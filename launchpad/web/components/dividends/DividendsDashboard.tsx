"use client";
// /dividends — track, claim, pay out and estimate holder dividends on Arc launches. Everything comes from
// ONE cached server answer (/api/arc/dividends, lib/server/arcDividends.ts): per launch the creator tax
// collected, paid to holders, claimed, unclaimed and waiting; every holder's claimable and claim history;
// recent payouts with who sent them; and the auto-payout keeper's status. Claims are the connected
// wallet's own `claim()`; anyone can `claimFor(holder)` (the payout always lands on the holder).
import { useCallback, useEffect, useMemo, useState } from "react";
import { fmtBps } from "@/lib/format";
import { Avatar } from "@/components/ui";
import Link from "next/link";
import { useAccount } from "wagmi";
import { writeContract, waitForTransactionReceipt } from "wagmi/actions";
import { formatUnits, getAddress, isAddress, type Address } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { ensureChain } from "@/lib/client/exec";
import { ARC_MAINNET_CHAIN_ID, getChain } from "@/lib/chains";
import {
  loadDividends, readDividendPositions, estimateDailyUsd, VAULT_ABI, TOTAL_SUPPLY,
  type DivToken, type DivHolder, type KeeperInfo,
} from "@/lib/client/dividends";
import { ConnectWallet } from "@/components/ConnectWallet";
import { useToast } from "@/components/Toast";
import { Coins, Refresh, Close, Bolt, ExternalLink } from "@/components/icons";

const CHAIN_ID: number = ARC_MAINNET_CHAIN_ID;
const EXPLORER = (() => { try { return getChain("arc-mainnet").explorer; } catch { return ""; } })();
const LS_KEY = "dividends:tracked";
const POLL_MS = 8_000;
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const usd = (n: number) => (n === 0 ? "$0" : n < 0.01 ? "<$0.01" : n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 2 }));
const usdc = (v: bigint) => Number(formatUnits(v, 6));
const tok = (v: bigint) => Number(formatUnits(v, 18));
const tokFmt = (v: bigint) => { const n = tok(v); return n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : n.toLocaleString("en-US", { maximumFractionDigits: 2 }); };
const ago = (s: number | null) => {
  if (!s) return "-";
  const d = Math.max(0, Date.now() / 1000 - s);
  return d < 60 ? "just now" : d < 3600 ? `${Math.floor(d / 60)}m ago` : d < 86400 ? `${Math.floor(d / 3600)}h ago` : `${Math.floor(d / 86400)}d ago`;
};
const dateOf = (s: number) => new Date(s * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
// The quote side ("Usdc" fields) is USDC, or the Uni stock a pair trades against: its own decimals, at its USD price.
const qAmt = (t: DivToken, u: bigint) => (t.stats ? Number(formatUnits(u, t.stats.quoteDecimals)) : usdc(u));
const qSym = (t: DivToken) => t.stats?.quoteSymbol ?? "USDC";
const valueOf = (t: DivToken, u: bigint, k: bigint) => qAmt(t, u) * (t.stats?.quoteUsd ?? 1) + tok(k) * t.priceUsd;

export function DividendsDashboard() {
  const { address, isConnected } = useAccount();
  const toast = useToast();
  const [tokens, setTokens] = useState<DivToken[] | null>(null);
  const [keeper, setKeeper] = useState<KeeperInfo | null>(null);
  const [tracked, setTracked] = useState<Address[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState("");
  const [loading, setLoading] = useState(false);
  const [loadedAt, setLoadedAt] = useState(0);

  useEffect(() => {
    try { setTracked(JSON.parse(localStorage.getItem(LS_KEY) || "[]").filter((a: string) => isAddress(a)).map((a: string) => getAddress(a))); } catch { /* none */ }
  }, []);
  const saveTracked = (list: Address[]) => { setTracked(list); try { localStorage.setItem(LS_KEY, JSON.stringify(list)); } catch { /* private window */ } };

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    try {
      const d = await loadDividends();
      setTokens(d.tokens); setKeeper(d.keeper); setLoadedAt(Date.now());
    } catch (e: any) {
      if (!quiet) toast({ kind: "err", text: e?.shortMessage ?? "Couldn't read dividends." });
      setTokens((t) => t ?? []);
    } finally { if (!quiet) setLoading(false); }
  }, [toast]);
  // Opened from a token page (/dividends?token=…): jump to that launch once it renders.
  const [jumped, setJumped] = useState(false);
  useEffect(() => {
    if (jumped || !tokens?.length) return;
    setJumped(true);
    const want = new URLSearchParams(window.location.search).get("token")?.toLowerCase();
    if (want) document.getElementById(`div-${want}`)?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [tokens, jumped]);
  useEffect(() => {
    void load();
    const id = setInterval(() => { if (document.visibilityState === "visible") void load(true); }, POLL_MS);
    return () => clearInterval(id);
  }, [load]);

  // After a transaction: patch the affected holders from the chain at once (the server answer catches
  // up on its next build), so a claim shows as claimed immediately.
  const patch = useCallback(async (t: DivToken, holders: Address[]) => {
    try {
      const fresh = await readDividendPositions([t], holders);
      setTokens((list) => list?.map((x) => x.token !== t.token || !x.holders ? x : {
        ...x,
        holders: x.holders.map((h) => {
          const f = fresh.find((p) => p.holder.toLowerCase() === h.holder.toLowerCase());
          if (!f) return h;
          const paidU = h.claimUsdc > f.claimUsdc ? h.claimUsdc - f.claimUsdc : 0n;
          const paidT = h.claimToken > f.claimToken ? h.claimToken - f.claimToken : 0n;
          return { ...h, claimUsdc: f.claimUsdc, claimToken: f.claimToken, claimedUsdc: h.claimedUsdc + paidU, claimedToken: h.claimedToken + paidT, claims: h.claims + (paidU || paidT ? 1 : 0), lastClaimAt: paidU || paidT ? Math.floor(Date.now() / 1000) : h.lastClaimAt, expiresAt: f.expiresAt || h.expiresAt };
        }),
      }) ?? null);
    } catch { /* the next poll catches up */ }
    setTimeout(() => void load(true), 4_000);
  }, [load]);

  const send = useCallback(async (vault: Address, fn: "claim" | "distribute" | "claimFor" | "sweepExpired", holder?: Address) => {
    await ensureChain(CHAIN_ID); // the wallet may be on another network (e.g. right after bridging)
    const hash = fn === "claimFor" || fn === "sweepExpired"
      ? await writeContract(wagmiConfig, { chainId: CHAIN_ID, account: address as Address, address: vault, abi: VAULT_ABI, functionName: fn, args: [holder as Address] })
      : await writeContract(wagmiConfig, { chainId: CHAIN_ID, account: address as Address, address: vault, abi: VAULT_ABI, functionName: fn });
    const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: CHAIN_ID, hash, pollingInterval: 300 });
    if (rc.status !== "success") throw new Error(`${fn} reverted`);
  }, [address]);

  const act = useCallback(async (key: string, ok: string, fn: () => Promise<void>) => {
    setBusy(key);
    try { await fn(); toast({ kind: "ok", text: ok }); }
    catch (e: any) { toast({ kind: "err", text: e?.shortMessage ?? e?.message?.slice(0, 140) ?? "Transaction failed." }); }
    finally { setBusy(""); }
  }, [toast]);

  const claim = (t: DivToken) => act(t.token, `Claimed $${t.symbol} dividends`, async () => { await send(t.vault, "claim"); await patch(t, [address as Address]); });
  const payOut = (t: DivToken, h: Address) => act(`${t.token}:${h}`, `Paid $${t.symbol} dividends to ${short(h)}`, async () => { await send(t.vault, "claimFor", h); await patch(t, [h]); });
  const sweep = (t: DivToken, h: Address) => act(`${t.token}:${h}`, `Expired $${t.symbol} dividends of ${short(h)} sent to the platform wallet`, async () => { await send(t.vault, "sweepExpired", h); await patch(t, [h]); });
  const distribute = (t: DivToken) => act(`${t.token}:dist`, `$${t.symbol} fees distributed to holders`, async () => { await send(t.vault, "distribute"); await load(true); });
  // Push every holder with something claimable (one claimFor each; the payout always lands on the holder).
  const payAll = (t: DivToken) => act(`${t.token}:all`, `Paid out every $${t.symbol} holder`, async () => {
    const due = (t.holders ?? []).filter((h) => h.claimUsdc > 0n || h.claimToken > 0n).map((h) => h.holder);
    if (!due.length) throw new Error("Nobody has dividends to pay out.");
    for (const h of due) await send(t.vault, "claimFor", h);
    await patch(t, due);
  });

  const holdersSet = useMemo(() => {
    const s = new Set(tracked.map((a) => a.toLowerCase()));
    if (address) s.add(address.toLowerCase());
    return s;
  }, [address, tracked]);

  // Your (and tracked) positions, straight from the holder lists.
  const mine = useMemo(() => (tokens ?? []).flatMap((t) => (t.holders ?? [])
    .filter((h) => holdersSet.has(h.holder.toLowerCase()))
    .map((h) => ({ t, h, isMe: !!address && h.holder.toLowerCase() === address.toLowerCase() }))), [tokens, holdersSet, address]);
  const myClaimable = mine.filter((m) => m.isMe && (m.h.claimUsdc > 0n || m.h.claimToken > 0n));
  const totalMine = myClaimable.reduce((s, m) => s + valueOf(m.t, m.h.claimUsdc, m.h.claimToken), 0);

  const claimAll = () => act("all", "Claimed every dividend", async () => {
    for (const m of myClaimable) await send(m.t.vault, "claim");
    await Promise.all(myClaimable.map((m) => patch(m.t, [address as Address])));
  });

  const addTracked = () => {
    const a = input.trim();
    if (!isAddress(a)) { toast({ kind: "err", text: "Enter a valid 0x address." }); return; }
    const g = getAddress(a);
    if (!tracked.includes(g)) saveTracked([...tracked, g]);
    setInput("");
  };

  const totals = useMemo(() => (tokens ?? []).reduce((s, t) => {
    const st = t.stats;
    if (!st) return s;
    return {
      taxed: s.taxed + valueOf(t, st.taxedUsdc ?? 0n, st.taxedToken ?? 0n),
      paid: s.paid + valueOf(t, st.toHoldersUsdc ?? 0n, st.toHoldersToken ?? 0n),
      claimed: s.claimed + valueOf(t, st.claimedUsdc ?? 0n, st.claimedToken ?? 0n),
      unclaimed: s.unclaimed + valueOf(t, st.unclaimedUsdc, st.unclaimedToken),
    };
  }, { taxed: 0, paid: 0, claimed: 0, unclaimed: 0 }), [tokens]);

  return (
    <div className="mx-auto w-full max-w-6xl space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="page-title flex items-center gap-2"><Coins size={18} className="text-acc" /> Dividends</h1>
          <p className="text-[12px] text-mut">A share of each launch&apos;s creator tax, paid to holders.</p>
        </div>
        <div className="glass flex items-center gap-4 px-4 py-2.5">
          <div><div className="text-[10px] uppercase tracking-wide text-mut">You can claim</div><div className="font-mono text-lg font-bold text-up">{isConnected ? usd(totalMine) : "-"}</div></div>
          {isConnected ? (
            <button onClick={() => void claimAll()} disabled={!!busy || !myClaimable.length} className="btn-primary px-4 py-2 text-[13px] disabled:opacity-40">{busy === "all" ? "Claiming…" : "Claim all"}</button>
          ) : <ConnectWallet />}
        </div>
      </div>

      {/* Platform-wide totals */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {([["Creator tax collected", totals.taxed, ""], ["Paid into dividends", totals.paid, ""], ["Claimed by holders", totals.claimed, ""], ["Waiting to be claimed", totals.unclaimed, "up"]] as const).map(([k, v, tone]) => (
          <div key={k} className="glass px-3.5 py-2.5">
            <div className="text-[10px] uppercase tracking-wide text-mut">{k}</div>
            <div className={`font-mono text-[17px] font-bold ${tone === "up" ? "text-up" : "text-fg"}`}>{tokens ? usd(v) : "…"}</div>
          </div>
        ))}
      </div>

      <WalletLookup tokens={tokens} />

      <AutoPayouts keeper={keeper} />

      {tokens === null ? (
        <div className="glass space-y-3 p-4" aria-busy="true">
          <div className="skeleton h-8 w-56 rounded-lg" />
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">{Array.from({ length: 5 }).map((_, i) => <div key={i} className="skeleton h-[62px] rounded-xl" />)}</div>
          <div className="space-y-2">{Array.from({ length: 5 }).map((_, i) => <div key={i} className="skeleton h-11 rounded-lg" />)}</div>
        </div>
      ) : !tokens.length ? (
        <div className="glass grid h-40 place-items-center text-[12px] text-mut">No launch pays holder dividends yet.</div>
      ) : (
        tokens.map((t) => (
          <TokenSection key={t.token} t={t} me={address} connected={isConnected} busy={busy} tracked={holdersSet}
            onClaim={claim} onPayOut={payOut} onSweep={sweep} onDistribute={distribute} onPayAll={payAll} />
        ))
      )}

      {/* Tracked wallets */}
      <div className="glass space-y-3 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-display text-sm font-bold">Your wallets</span>
          {[...holdersSet].map((h) => (
            <span key={h} className="flex items-center gap-1 rounded-full border border-white/10 px-2 py-0.5 font-mono text-[11px] text-mut">
              {short(h)}{address && h === address.toLowerCase() ? " · you" : (
                <button onClick={() => saveTracked(tracked.filter((x) => x.toLowerCase() !== h))} aria-label={`Stop tracking ${h}`} className="hover:text-fg"><Close size={10} /></button>
              )}
            </span>
          ))}
          <div className="ml-auto flex items-center gap-1.5">
            <input value={input} onChange={(e) => setInput(e.target.value)} onKeyDown={(e) => e.key === "Enter" && addTracked()} placeholder="Track an address 0x…"
              className="w-48 rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 font-mono text-[11px] text-fg outline-none focus:border-acc/50" />
            <button onClick={addTracked} className="btn-ghost btn-sm px-3 text-[12px]">Add</button>
            <button onClick={() => void load()} disabled={loading} aria-label="Refresh" className="btn-ghost btn-sm px-2.5 text-mut"><Refresh size={13} className={loading ? "animate-spin" : ""} /></button>
          </div>
        </div>
        {!holdersSet.size ? (
          <p className="py-3 text-center text-[12px] text-mut">Connect a wallet or add an address to see its dividends.</p>
        ) : !mine.length ? (
          <p className="py-3 text-center text-[12px] text-mut">{tokens === null ? "Reading…" : "These wallets hold no dividend-paying token yet."}</p>
        ) : (
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {mine.map(({ t, h, isMe }) => (
              <div key={`${t.token}-${h.holder}`} className="rounded-xl border border-white/[0.06] bg-black/20 px-3.5 py-3 text-[12px]">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-fg">${t.symbol} <span className="font-mono text-[11px] font-normal text-mut">{short(h.holder)}{isMe ? " · you" : ""}</span></span>
                  <span className="font-mono text-[11px] text-mut">{h.sharePct >= 0.01 ? h.sharePct.toFixed(2) : "<0.01"}% of pool</span>
                </div>
                <div className="mt-1.5 flex items-baseline justify-between">
                  <span className="text-mut">Claimable</span>
                  <span className="font-mono font-bold text-up">{usd(valueOf(t, h.claimUsdc, h.claimToken))}</span>
                </div>
                <div className="flex items-baseline justify-between">
                  <span className="text-mut">Claimed so far</span>
                  <span className="font-mono text-fg">{usd(valueOf(t, h.claimedUsdc, h.claimedToken))}</span>
                </div>
                {h.expiresAt > 0 && (h.claimUsdc > 0n || h.claimToken > 0n) && (
                  <div className={`mt-1 text-[11px] ${h.expiresAt * 1000 < Date.now() ? "text-down" : "text-mut"}`}>{h.expiresAt * 1000 < Date.now() ? "Claim window passed" : `Claim by ${dateOf(h.expiresAt)}`}</div>
                )}
              </div>
            ))}
          </div>
        )}
        {loadedAt > 0 && <p className="text-right text-[10px] text-mut">Updated {ago(Math.floor(loadedAt / 1000))}</p>}
      </div>

      {tokens && tokens.length > 0 && <Calculator tokens={tokens} />}
    </div>
  );
}

/**
 * Check any wallet(s): what each has received in dividends across every launch — claimed so far plus what it
 * can claim now — in each asset and in dollars at today's prices. Read from the same holder lists as the rest
 * of the page; nothing is signed. `?wallet=0x…,0x…` pre-fills it, and a search writes it back so it can be shared.
 */
function WalletLookup({ tokens }: { tokens: DivToken[] | null }) {
  const [query, setQuery] = useState("");
  const [wallets, setWallets] = useState<string[]>([]);
  const parse = (text: string) => [...new Set((text.match(/0x[0-9a-fA-F]{40}/g) ?? []).filter((a) => isAddress(a)).map((a) => a.toLowerCase()))].slice(0, 20);
  useEffect(() => {
    const pre = new URLSearchParams(window.location.search).get("wallet");
    if (pre) { setQuery(pre.replace(/,/g, " ")); setWallets(parse(pre)); }
  }, []);
  const search = () => {
    const found = parse(query);
    setWallets(found);
    try {
      const url = new URL(window.location.href);
      if (found.length) url.searchParams.set("wallet", found.join(",")); else url.searchParams.delete("wallet");
      window.history.replaceState(null, "", url.toString());
    } catch { /* sharing the link is a convenience */ }
  };
  const results = useMemo(() => wallets.map((w) => {
    const rows = (tokens ?? []).flatMap((t) => (t.holders ?? []).filter((h) => h.holder.toLowerCase() === w).map((h) => ({ t, h })));
    const claimed = rows.reduce((sum, { t, h }) => sum + valueOf(t, h.claimedUsdc, h.claimedToken), 0);
    const claimable = rows.reduce((sum, { t, h }) => sum + valueOf(t, h.claimUsdc, h.claimToken), 0);
    return { w, rows, claimed, claimable };
  }), [wallets, tokens]);
  const unread = (tokens ?? []).filter((t) => t.holders == null).map((t) => `$${t.symbol}`);
  const both = (t: DivToken, u: bigint, k: bigint) => [u > 0n ? `${qAmt(t, u).toLocaleString("en-US", { maximumFractionDigits: 4 })} ${qSym(t)}` : "", k > 0n ? `${tokFmt(k)} ${t.symbol}` : ""].filter(Boolean).join(" + ") || "0";
  const grand = results.reduce((s, r) => ({ claimed: s.claimed + r.claimed, claimable: s.claimable + r.claimable }), { claimed: 0, claimable: 0 });
  return (
    <div className="glass space-y-3 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-display text-sm font-bold">Check a wallet&apos;s rewards</span>
        <div className="flex w-full min-w-0 items-center gap-1.5 sm:ml-auto sm:w-auto">
          <input value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => e.key === "Enter" && search()} placeholder="0x… (paste one or more)" aria-label="Wallet addresses to check"
            className="min-w-0 flex-1 rounded-lg border border-white/10 bg-black/30 px-2.5 py-1.5 font-mono text-[12px] text-fg outline-none focus:border-acc/50 sm:w-80" />
          <button onClick={search} className="btn-primary btn-sm shrink-0 px-3 text-[12px]">Check</button>
        </div>
      </div>
      {wallets.length === 0 ? (
        query.trim() ? <p className="text-[12px] text-down">Enter a valid 0x address.</p> : null
      ) : tokens === null ? <p className="text-[12px] text-mut">Reading dividends…</p> : (
        <div className="space-y-2">
          {results.length > 1 && (
            <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1 rounded-xl border border-acc/20 bg-acc/[0.05] px-3.5 py-2 text-[12px]">
              <span className="font-semibold text-fg">All {results.length} wallets</span>
              <span className="text-mut">Received <span className="font-mono font-bold text-fg">{usd(grand.claimed + grand.claimable)}</span></span>
              <span className="text-mut">Claimed <span className="font-mono text-fg">{usd(grand.claimed)}</span></span>
              <span className="text-mut">Claimable now <span className="font-mono text-up">{usd(grand.claimable)}</span></span>
            </div>
          )}
          {results.map(({ w, rows, claimed, claimable }) => (
            <div key={w} className="rounded-xl border border-white/[0.06] bg-black/20 px-3.5 py-3 text-[12px]">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <a href={EXPLORER ? `${EXPLORER}/address/${w}` : undefined} target="_blank" rel="noreferrer" className="font-mono text-[12px] text-fg hover:text-acc">{short(w)}</a>
                <span className="text-mut">Received <span className="font-mono text-[14px] font-bold text-fg">{usd(claimed + claimable)}</span> · claimed <span className="font-mono text-fg">{usd(claimed)}</span> · claimable <span className="font-mono text-up">{usd(claimable)}</span></span>
              </div>
              {!rows.length ? <p className="mt-1.5 text-mut">No dividends on any launch{unread.length ? ` read so far (${unread.join(", ")} still loading)` : ""}.</p> : (
                <div className="mt-2 divide-y divide-white/[0.05]">
                  {rows.map(({ t, h }) => (
                    <div key={t.token} className="grid grid-cols-1 gap-1 py-1.5 sm:grid-cols-[7rem_1fr_1fr_auto] sm:items-baseline sm:gap-3">
                      <span className="font-semibold text-fg">${t.symbol} <span className="font-mono text-[10px] font-normal text-mut">{h.sharePct >= 0.01 ? h.sharePct.toFixed(2) : "<0.01"}%</span></span>
                      <span className="text-mut">Claimed <span className="font-mono text-fg">{both(t, h.claimedUsdc, h.claimedToken)}</span> <span className="font-mono">({usd(valueOf(t, h.claimedUsdc, h.claimedToken))})</span></span>
                      <span className="text-mut">Claimable <span className="font-mono text-up">{both(t, h.claimUsdc, h.claimToken)}</span> <span className="font-mono">({usd(valueOf(t, h.claimUsdc, h.claimToken))})</span></span>
                      <span className="text-[11px] text-mut">{h.claims} claim{h.claims === 1 ? "" : "s"}{h.lastClaimAt ? ` · last ${ago(h.lastClaimAt)}` : ""}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
          <p className="text-[10px] text-mut">Dollar values use today&apos;s prices. Claimed = paid out to the wallet so far; claimable = waiting for it now.</p>
        </div>
      )}
    </div>
  );
}

function AutoPayouts({ keeper }: { keeper: KeeperInfo | null }) {
  const on = !!keeper?.enabled && (keeper.gasUsdc ?? 0) > 0.02;
  return (
    <div className={`glass flex flex-wrap items-center gap-3 px-4 py-3 text-[12px] ${on ? "border-up/25" : ""}`}>
      <span className={`grid h-8 w-8 shrink-0 place-items-center rounded-lg ${on ? "bg-up/15 text-up" : "bg-white/[0.06] text-mut"}`}><Bolt size={15} /></span>
      <div className="min-w-0 flex-1 leading-snug">
        <div className="font-semibold text-fg">Auto payouts {on ? "on" : "off"}</div>
        <div className="text-mut">
          {on
            ? `Every ${keeper!.everyMin >= 60 ? `${keeper!.everyMin / 60} hour${keeper!.everyMin === 60 ? "" : "s"}` : `${keeper!.everyMin} min`}, holders are paid once a pool reaches $${keeper!.poolMinUsd ?? 100}, gas on us. Or claim any time.`
            : "Claim yours below."}
        </div>
      </div>
      {on && (
        // Full width under the text on a phone: beside it, the explanation was squeezed into an
        // 80 px column, one word per line.
        <div className="basis-full pl-11 font-mono text-[11px] text-mut sm:basis-auto sm:pl-0 sm:text-right">
          <div>last run {keeper.lastRunAt ? ago(Math.floor(keeper.lastRunAt / 1000)) : "pending"}{keeper.lastRunAt ? ` · ${keeper.lastPaid} paid` : ""}</div>
          {keeper.address && <a href={`${EXPLORER}/address/${keeper.address}`} target="_blank" rel="noreferrer" className="hover:text-acc">payout wallet {short(keeper.address)} ↗</a>}
        </div>
      )}
    </div>
  );
}

type SectionProps = {
  t: DivToken; me?: string; connected: boolean; busy: string; tracked: Set<string>;
  onClaim: (t: DivToken) => void; onPayOut: (t: DivToken, h: Address) => void; onSweep: (t: DivToken, h: Address) => void;
  onDistribute: (t: DivToken) => void; onPayAll: (t: DivToken) => void;
};

function TokenSection({ t, me, connected, busy, tracked, onClaim, onPayOut, onSweep, onDistribute, onPayAll }: SectionProps) {
  const [tab, setTab] = useState<"holders" | "activity">("holders");
  const [showAll, setShowAll] = useState(false);
  const st = t.stats;
  const both = (u: bigint | null | undefined, k: bigint | null | undefined) =>
    // null on an older ("rewards") vault is permanent: it never recorded these totals (lib/server/arcDividends.ts).
    u == null || k == null ? { main: "-", sub: t.kind === "rewards" ? "not recorded by this older vault" : "not read yet" } : { main: usd(valueOf(t, u, k)), sub: `${qAmt(t, u).toFixed(qSym(t) === "USDC" ? 2 : 6)} ${qSym(t)} + ${tokFmt(k)} $${t.symbol}` };
  const cells: { k: string; main: string; sub: string; extra?: string; up?: boolean }[] = st ? [
    { k: "Creator tax collected", ...both(st.taxedUsdc, st.taxedToken) },
    { k: `Paid in · ${t.holdersBps / 100}% of tax`, ...both(st.toHoldersUsdc, st.toHoldersToken) },
    { k: "Claimed", ...both(st.claimedUsdc, st.claimedToken), extra: st.claimers != null ? `${st.claimers} holder${st.claimers === 1 ? "" : "s"} · ${st.payouts} payout${st.payouts === 1 ? "" : "s"}` : undefined },
    { k: "Unclaimed", ...both(st.unclaimedUsdc, st.unclaimedToken), up: true },
    { k: "Waiting to distribute", ...both(st.waitingUsdc, st.waitingToken) },
  ] : [];
  const holders = t.holders ?? [];
  const due = holders.filter((h) => h.claimUsdc > 0n || h.claimToken > 0n);
  const shown = showAll ? holders : holders.slice(0, 5);
  const waiting = st ? st.waitingUsdc > 0n || st.waitingToken > 0n : t.vaultUsdc > 0n;

  return (
    <section id={`div-${t.token.toLowerCase()}`} className="glass scroll-mt-24 space-y-3 p-4">
      <div className="flex flex-wrap items-center gap-2.5">
        <Avatar address={t.token} symbol={t.symbol} size={32} logo={t.logo} />
        <div className="leading-tight">
          <Link href={`/token/${t.token}?chain=arc-mainnet`} className="font-display text-[15px] font-bold text-fg hover:text-acc">${t.symbol}</Link>
          <div className="text-[11px] text-mut">Creator tax {fmtBps(t.creatorBuyBps)} buy · {fmtBps(t.creatorSellBps)} sell · {fmtBps(t.holdersBps)} of it to holders</div>
        </div>
        {(t.claimWindowDays ?? 0) > 0 && <span className="rounded-full border border-white/10 px-2 py-0.5 text-[10px] text-mut" title="Dividends left unclaimed this long after a holder's last claim (or first holding) can be swept to the platform wallet. Any claim restarts it.">Claim within {t.claimWindowDays} days</span>}
        <div className="ml-auto flex flex-wrap gap-1.5">
          {connected && waiting && <button onClick={() => onDistribute(t)} disabled={!!busy} title="Move fees waiting in the vault into holders' claimable balances" className="btn-ghost btn-sm px-3 text-[12px] disabled:opacity-40">{busy === `${t.token}:dist` ? "…" : "Distribute now"}</button>}
          {connected && due.length > 0 && <button onClick={() => onPayAll(t)} disabled={!!busy} title="Send every holder their dividends now (one transaction each; you pay the gas, holders get the money)" className="btn-ghost btn-sm px-3 text-[12px] text-acc disabled:opacity-40">{busy === `${t.token}:all` ? "Paying…" : `Pay out all · ${due.length}`}</button>}
        </div>
      </div>

      {cells.length > 0 && (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
          {cells.map((c) => (
            <div key={c.k} className="rounded-xl border border-white/[0.06] bg-black/20 px-3 py-2">
              <div className="text-[10px] uppercase tracking-wide text-mut">{c.k}</div>
              <div className={`font-mono text-[14px] font-bold ${c.up ? "text-up" : "text-fg"}`}>{c.main}</div>
              <div className="truncate text-[10px] text-mut" title={c.sub}>{c.sub}</div>
              {c.extra && <div className="text-[10px] text-mut">{c.extra}</div>}
            </div>
          ))}
        </div>
      )}

      <div className="flex items-center gap-1 border-b border-white/[0.06] text-[12px]">
        {(["holders", "activity"] as const).map((k) => (
          <button key={k} onClick={() => setTab(k)} className={`-mb-px border-b-2 px-3 py-1.5 capitalize ${tab === k ? "border-acc text-fg" : "border-transparent text-mut hover:text-fg"}`}>
            {k}{k === "holders" && t.holders ? ` · ${holders.length}` : ""}{k === "activity" && t.activity ? ` · ${t.activity.length}` : ""}
          </button>
        ))}
      </div>

      {tab === "holders" ? (
        t.holders == null ? <p className="py-4 text-center text-[12px] text-mut">Holder list not read yet, refreshing.</p>
          : !holders.length ? <p className="py-4 text-center text-[12px] text-mut">No eligible holders yet.</p>
          : (
            <div className="overflow-x-auto rounded-xl border border-white/[0.06]">
              <table className="w-full min-w-[760px] text-[12px]">
                <thead className="bg-black/30 text-[11px] text-mut">
                  <tr>
                    <th className="p-2.5 text-left font-medium">Holder</th><th className="p-2.5 text-right font-medium">Share</th>
                    <th className="p-2.5 text-right font-medium">Claimable</th><th className="p-2.5 text-right font-medium">Claimed so far</th>
                    <th className="p-2.5 text-right font-medium">Last payout</th><th className="p-2.5" />
                  </tr>
                </thead>
                <tbody>
                  {shown.map((h) => <HolderRow key={h.holder} t={t} h={h} me={me} connected={connected} busy={busy} tracked={tracked} onClaim={onClaim} onPayOut={onPayOut} onSweep={onSweep} />)}
                </tbody>
              </table>
              {holders.length > 5 && <button onClick={() => setShowAll((s) => !s)} className="w-full border-t border-white/[0.06] py-2 text-[11px] text-mut hover:text-fg">{showAll ? "Show fewer" : `Show all ${holders.length} holders`}</button>}
            </div>
          )
      ) : (
        !t.activity?.length ? <p className="py-4 text-center text-[12px] text-mut">No payouts yet.</p> : (
          <div className="max-h-[360px] overflow-y-auto rounded-xl border border-white/[0.06]">
            {t.activity.map((a, i) => {
              const self = a.kind === "claimed" && a.by && a.holder && a.by === a.holder.toLowerCase();
              return (
                <div key={a.tx + i} className="flex items-center gap-3 border-b border-white/[0.04] px-3 py-2 text-[12px] last:border-0">
                  <span className={`w-[86px] shrink-0 rounded-md px-1.5 py-0.5 text-center text-[10px] font-semibold ${a.kind === "claimed" ? "bg-up/10 text-up" : "bg-acc/10 text-acc"}`}>{a.kind === "claimed" ? "Paid out" : "Distributed"}</span>
                  <span className="min-w-0 flex-1 truncate font-mono">
                    {a.usdc > 0n && `${qAmt(t, a.usdc).toFixed(qSym(t) !== "USDC" || qAmt(t, a.usdc) < 0.01 ? 6 : 2)} ${qSym(t)}`}{a.usdc > 0n && a.token > 0n && " + "}{a.token > 0n && `${tokFmt(a.token)} $${t.symbol}`}
                    {a.kind === "claimed" && a.holder && <span className="text-mut"> → {short(a.holder)}</span>}
                  </span>
                  <span className="hidden shrink-0 text-[11px] text-mut sm:block">{a.kind === "distributed" ? "to all holders" : self ? "claimed by holder" : a.by ? `sent by ${short(a.by)}` : ""}</span>
                  <span className="w-16 shrink-0 text-right text-[11px] text-mut">{ago(a.at)}</span>
                  <a href={`${EXPLORER}/tx/${a.tx}`} target="_blank" rel="noreferrer" aria-label="View transaction" className="shrink-0 text-mut hover:text-acc"><ExternalLink size={12} /></a>
                </div>
              );
            })}
          </div>
        )
      )}
    </section>
  );
}

function HolderRow({ t, h, me, connected, busy, tracked, onClaim, onPayOut, onSweep }: {
  t: DivToken; h: DivHolder; me?: string; connected: boolean; busy: string; tracked: Set<string>;
  onClaim: (t: DivToken) => void; onPayOut: (t: DivToken, h: Address) => void; onSweep: (t: DivToken, h: Address) => void;
}) {
  const isMe = !!me && h.holder.toLowerCase() === me.toLowerCase();
  const has = h.claimUsdc > 0n || h.claimToken > 0n;
  const expired = h.expiresAt > 0 && h.expiresAt * 1000 < Date.now();
  const k = `${t.token}:${h.holder}`;
  return (
    <tr className={`border-t border-white/[0.05] ${isMe ? "bg-acc/[0.06]" : tracked.has(h.holder.toLowerCase()) ? "bg-white/[0.02]" : ""}`}>
      <td className="p-2.5 font-mono">
        <a href={`${EXPLORER}/address/${h.holder}`} target="_blank" rel="noreferrer" className="text-mut hover:text-acc">{short(h.holder)}</a>
        {isMe && <span className="ml-1.5 rounded bg-acc/15 px-1 text-[10px] font-semibold text-acc">you</span>}
      </td>
      <td className="p-2.5 text-right">
        <div className="ml-auto flex w-24 items-center gap-1.5">
          <div className="h-1 flex-1 overflow-hidden rounded-full bg-white/[0.06]"><div className="h-full bg-acc/70" style={{ width: `${Math.min(100, h.sharePct)}%` }} /></div>
          <span className="w-10 text-right font-mono text-[11px] text-mut">{h.sharePct >= 0.01 ? h.sharePct.toFixed(h.sharePct >= 10 ? 0 : 2) : h.sharePct > 0 ? "<.01" : "0"}%</span>
        </div>
      </td>
      <td className="p-2.5 text-right font-mono">
        <div className={has ? "text-up" : "text-mut"}>{usd(valueOf(t, h.claimUsdc, h.claimToken))}</div>
        {has && <div className="text-[10px] text-mut">{qAmt(t, h.claimUsdc).toFixed(qSym(t) === "USDC" ? 2 : 6)} {qSym(t)} + {tokFmt(h.claimToken)}</div>}
        {has && h.expiresAt > 0 && <div className={`text-[10px] ${expired ? "text-down" : "text-mut"}`}>{expired ? "window passed" : `by ${dateOf(h.expiresAt)}`}</div>}
      </td>
      <td className="p-2.5 text-right font-mono">
        <div className="text-fg">{usd(valueOf(t, h.claimedUsdc, h.claimedToken))}</div>
        <div className="text-[10px] text-mut">{h.claims} payout{h.claims === 1 ? "" : "s"}</div>
      </td>
      <td className="p-2.5 text-right text-[11px] text-mut">{ago(h.lastClaimAt)}</td>
      <td className="p-2.5 text-right">
        <div className="flex justify-end gap-1.5">
          {connected && has && expired && (
            <button onClick={() => onSweep(t, h.holder)} disabled={!!busy} title="Past the claim window: send these unclaimed dividends to the platform wallet"
              className="btn-ghost btn-sm px-2.5 text-[11px] text-down disabled:opacity-40">{busy === k ? "…" : "Sweep to platform"}</button>
          )}
          {isMe ? (
            <button onClick={() => onClaim(t)} disabled={!!busy || !has} className="btn-primary px-3 py-1 text-[11px] disabled:opacity-40">{busy === t.token ? "…" : "Claim"}</button>
          ) : connected && has && (
            <button onClick={() => onPayOut(t, h.holder)} disabled={!!busy} title="Send this holder's dividends to them (you pay the gas)"
              className="btn-ghost btn-sm px-2.5 text-[11px] disabled:opacity-40">{busy === k ? "…" : "Pay out"}</button>
          )}
        </div>
      </td>
    </tr>
  );
}

function Calculator({ tokens }: { tokens: DivToken[] }) {
  const [sel, setSel] = useState(tokens[0].token);
  const [vol, setVol] = useState("10000");
  const [mode, setMode] = useState<"pct" | "tokens">("pct");
  const [hold, setHold] = useState("1");
  const t = tokens.find((x) => x.token === sel) ?? tokens[0];
  const taxBps = (t.creatorBuyBps + t.creatorSellBps) / 2;
  const sharePct = mode === "pct" ? Number(hold) || 0 : ((Number(hold) || 0) / TOTAL_SUPPLY) * 100;
  const day = estimateDailyUsd(Number(vol) || 0, taxBps, t.holdersBps, sharePct);
  const field = "w-full rounded-lg border border-white/10 bg-black/30 px-2.5 py-2 text-[13px] text-fg outline-none focus:border-acc/50";
  return (
    <div className="glass space-y-3 p-4">
      <div className="flex items-center justify-between">
        <span className="font-display text-sm font-bold">Calculator</span>
        <span className="text-[11px] text-mut">Estimate. Real payouts depend on volume and eligible holders.</span>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="text-[11px] text-mut">Token
          <select value={sel} onChange={(e) => setSel(e.target.value as Address)} className={`${field} mt-1`}>
            {tokens.map((x) => <option key={x.token} value={x.token}>${x.symbol} · {x.holdersBps / 100}% to holders</option>)}
          </select>
        </label>
        <label className="text-[11px] text-mut">Daily volume (USD)
          <input value={vol} onChange={(e) => setVol(e.target.value)} inputMode="decimal" className={`${field} mt-1`} />
        </label>
        <label className="text-[11px] text-mut">
          <span className="flex items-center justify-between">Your holding
            <span className="flex gap-1">{(["pct", "tokens"] as const).map((m) => <button key={m} type="button" onClick={() => setMode(m)} className={`rounded px-1.5 text-[10px] [@media(pointer:coarse)]:min-h-9 [@media(pointer:coarse)]:px-2.5 ${mode === m ? "bg-acc/20 text-acc" : "text-mut"}`}>{m === "pct" ? "% supply" : "tokens"}</button>)}</span>
          </span>
          <input value={hold} onChange={(e) => setHold(e.target.value)} inputMode="decimal" className={`${field} mt-1`} />
        </label>
      </div>
      <div className="grid grid-cols-3 gap-2">
        {[["Per day", day], ["Per week", day * 7], ["Per month", day * 30]].map(([k, v]) => (
          <div key={k as string} className="rounded-xl border border-white/[0.06] bg-black/20 px-3 py-2.5 text-center">
            <div className="text-[10px] uppercase tracking-wide text-mut">{k}</div>
            <div className="font-mono text-base font-bold text-up">{usd(v as number)}</div>
          </div>
        ))}
      </div>
      <p className="text-[11px] text-mut">Creator tax {fmtBps(taxBps)} avg · {fmtBps(t.holdersBps)} of it to holders · you hold {sharePct.toFixed(sharePct < 0.1 ? 4 : 2)}% of supply.</p>
    </div>
  );
}
