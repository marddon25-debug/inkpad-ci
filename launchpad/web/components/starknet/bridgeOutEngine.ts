"use client";
// The bridge-out engine: state, live quotes, the signed send and its tracking, no screen attached.
// STARKPad's widget (BridgeOut.tsx) draws it.
import { walletError } from "@/lib/client/walletError";
import { useEffect, useMemo, useRef, useState } from "react";
import { useAccount } from "wagmi";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { useToast } from "@/components/Toast";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { executeStarknet } from "@/lib/client/communityWallets";
import { expectVerifiedLayerswap, outDestinationProblem } from "@/lib/client/bridgeOutCheck";
import { postJson, waitStarknetTx } from "@/lib/client/starknetTx";
import type { PickTok } from "./TokenPicker";
import type { OutSecond } from "./BridgeSecondLeg";
import { withoutRoute } from "@/lib/starknet/bridgeRank";
import { statusDelay } from "@/lib/starknet/bridgeErrors";
import { cleanAlts, type BridgeAlt } from "@/lib/starknet/bridgeAlts";
import { useBrand } from "./brand";
import type { FeeLine } from "./FeeBreakdown";
import { afterTx, snHolding, snKey, useStarknetBalances } from "@/lib/client/liveBalance";
import { clampOvershoot, gasShort, maxSpend, starknetGasNeed, starknetReserve, STRK_FEE_PLAIN, STRK_FEE_SWAP } from "@/lib/client/gasReserve";

export interface OutTok { symbol: string; decimals: number; contract: string | null; logo: string; priceUsd: number; chained?: boolean }
/** `more`: coins beyond the default list (search reaches them); `searchable`: any coin the chain's swap routers know, chained. */
export interface OutNet { name: string; display: string; type: string; chainId: string | null; logo: string; tokens: OutTok[]; native?: string; refuel?: boolean; more?: number; searchable?: boolean }
export interface OutRoute { breakdown?: FeeLine[]; id: string; viaKey?: string; tags?: string[]; provider?: string; via: string; swap: { sellSymbol: string; buySymbol: string; out: string } | null; bridgeToken: string; bridgeAmount: number; receive: number; receiveSymbol: string; seconds: number; inputUsd: number; outputUsd: number; feeUsd: number; platformFee: string | null; minReceive?: number; signatures?: 1 | 2; note?: string; second?: OutSecond }

export const POPULAR = ["BASE_MAINNET", "ARBITRUM_MAINNET", "ZKSYNCERA_MAINNET", "ETHEREUM_MAINNET", "BSC_MAINNET", "SOLANA_MAINNET", "POLYGON_MAINNET", "OPTIMISM_MAINNET", "AVAX_MAINNET", "TRON_MAINNET", "BITCOIN_MAINNET"];
export const FAILED = new Set(["failed", "expired", "refunded", "cancelled"]);
export const QUICK = ["STRK", "ETH", "USDC", "USDT", "WBTC"];
export const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
/** STRK pays Starknet's gas: Max keeps this much back so the transaction itself can run. */
export const GAS_RESERVE_STRK = 0.5;
/** ".5" -> "0.5", "10." -> "10": what people type, in the form the server reads. */
export const normAmount = (v: string) => v.replace(/^\./, "0.").replace(/\.$/, "");
export const lc = (a: string) => "0x" + BigInt(a).toString(16).padStart(64, "0");
export const fmt = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: n < 1 ? 6 : n < 1000 ? 4 : 2 });
export const fmtT = (s: number) => (s < 90 ? `~${Math.max(5, Math.round(s))} s` : `~${Math.round(s / 60)} min`);
export const ADDRESS_HINT: Record<string, string> = { evm: "0x…", solana: "Solana address", tron: "T…", bitcoin: "bc1… / 1… / 3…", ton: "TON address" };

/**
 * Out of Starknet: ANY Starknet token to ~60 chains in ONE signature. A token the bridge
 * doesn't move is swapped on AVNU in the same transaction (with a minimum the chain enforces).
 */
/** The bridge-out engine (state, quotes, the signed send and its tracking), used by STARKPad's widget. */
/** `initialToken` / `initialAmount` / `initialDest`: a prefilled send (the unfinished-buy "Send it back": the coin, how
 *  much, and the wallet it came from). The user still sees the quote and signs it. */
export function useBridgeOut({ onDone, initialNet, initialToken, initialAmount, initialDest }: { onDone?: () => void; initialNet?: string; initialToken?: string; initialAmount?: string; initialDest?: string } = {}) {
  const brand = useBrand();
  const toast = useToast();
  const evm = useAccount();
  const { address: snAddr, conn } = useStarknetWallet();
  const netsQ = usePoll<{ networks: OutNet[] }>(withBase("/api/starknet/bridge?out=1"), { every: 600_000, persist: true });
  const snToks = usePoll<{ tokens: PickTok[] }>(withBase("/api/starknet/route?starknet=1"), { every: 1_800_000, persist: true });
  const nets = useMemo(() => [...(netsQ.data?.networks ?? [])].sort((a, b) => rank(a.name) - rank(b.name) || a.display.localeCompare(b.display)), [netsQ.data]);
  const [netName, setNetName] = useState(initialNet ?? "BASE_MAINNET");
  // Networks that bridge INTO Starknet: offered on the "From" side (picking one flips direction).
  const inQ = usePoll<{ chains: { key: string; name: string; logo: string; kind: string; chainId?: number }[] }>(withBase("/api/starknet/route?chains=1"), { every: 1_800_000, persist: true });
  const net = nets.find((n) => n.name === netName) ?? nets[0];
  const [tok, setTok] = useState<PickTok | null>(null);
  const [destSym, setDestSym] = useState("");
  /** A coin found by search (not in the default list): kept while its network is picked. */
  const [destExtra, setDestExtra] = useState<{ net: string; tok: PickTok } | null>(null);
  const [amount, setAmount] = useState(initialAmount ?? "");
  const [dest, setDest] = useState(initialDest ?? "");
  // A prefilled way back belongs to the network it names. When that network is not one to send to (a "lifi:43114"
  // source, a paused network) the form shows the first network instead: the prefilled address is dropped with it.
  useEffect(() => {
    if (initialDest && initialNet && nets.length && !nets.some((n) => n.name === initialNet)) setDest((d) => (d === initialDest ? "" : d));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nets]);
  const [routes, setRoutes] = useState<OutRoute[] | null>(null);
  /** A stable that arrives on this network in one signature when the coin picked can't (BNB on BSC): the server's
   *  `suggest`, offered as "Receive USDT instead". */
  const [suggest, setSuggest] = useState("");
  /** When no route quoted: the nearby options that DID quote just now (the server's `alternatives`), one line each. */
  const [alts, setAlts] = useState<BridgeAlt[]>([]);
  const [pick, setPick] = useState(0);
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(false);
  const [job, setJob] = useState<{ id: string; hash: string; tx: "pending" | "succeeded" | "reverted" | "timeout"; reason?: string; status: string; receive: number; symbol: string; network: string; txs: { type: string; url: string }[]; fail?: string; provider?: string; mint?: { chainId: number; chain: string; message: string; attestation: string }; second?: OutSecond; destAddress?: string } | null>(null);
  const [sending, setSending] = useState(false);
  const seq = useRef(0);
  const [bump, setBump] = useState(0);

  useEffect(() => {
    if (!tok && snToks.data?.tokens.length) {
      const want = initialToken ? snToks.data.tokens.find((t) => { try { return BigInt(t.address) === BigInt(initialToken); } catch { return false; } }) : undefined;
      setTok(want ?? snToks.data.tokens.find((t) => t.symbol === "USDC") ?? snToks.data.tokens[0]);
    }
  }, [snToks.data, tok]);
  // Keep the receive token on one that arrives on this network (same symbol when it can).
  useEffect(() => {
    if (!net?.tokens.length) return;
    if (destExtra && destExtra.net === net.name && destExtra.tok.address === destSym) return;
    if (!net.tokens.some((t) => t.symbol === destSym)) setDestSym((net.tokens.find((t) => t.symbol === tok?.symbol) ?? net.tokens.find((t) => t.symbol === "USDC") ?? net.tokens[0]).symbol);
  }, [net, destSym, tok?.symbol, destExtra]);
  // Receive address: the connected wallet of that kind by default.
  useEffect(() => {
    // (a prefilled destination, the wallet the coin came from, is kept)
    if (!initialDest && net?.type === "evm" && evm.address && (!dest || /^0x[0-9a-fA-F]{40}$/.test(dest))) setDest(evm.address);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [net?.type, evm.address]);

  // Live and shared (one read per refresh for every Starknet panel on the page): wallet/account
  // switch, token change, focus, visibility, every 10 s while visible, after the send and on
  // delivery (lib/client/liveBalance.ts).
  const balQ = useStarknetBalances(snAddr || null, [tok?.address]);
  const balances = useMemo(() => Object.fromEntries((balQ.value?.holdings ?? []).map((h) => [lc(h.address).toLowerCase(), h.amount])), [balQ.value]);
  const bal = tok ? balances[lc(tok.address).toLowerCase()] : undefined;
  const balRaw = tok ? snHolding(balQ.value, tok.address)?.raw : undefined;
  const strkRaw = snHolding(balQ.value, STRK)?.raw;
  useEffect(() => { if (bump) afterTx(snKey(snAddr)); }, [bump, snAddr]);

  // Quotes before a wallet is connected use a stand-in sender (nothing is built for it).
  const QUOTE_SENDER = "0x0213c67ed78bc280887234fe5ed5e77272465317978ae86c25a71531d9332a2d";
  const req = () => ({ token: tok?.address, amount: normAmount(amount), network: net?.name, destToken: destSym, destAddress: dest, starknetAddress: snAddr || QUOTE_SENDER });
  useEffect(() => {
    setRoutes(null);
    setErr("");
    setSuggest("");
    setAlts([]);
    setPick(0);
    if (!net || !tok || !destSym || !(Number(normAmount(amount)) > 0)) return;
    const my = ++seq.current;
    const t = setTimeout(async () => {
      setLoading(true);
      try {
        const r = await planPost<{ routes: OutRoute[]; suggest?: string }>({ outPlan: req() });
        if (my === seq.current) { setRoutes(r.routes); setSuggest(r.suggest && r.suggest !== destSym ? r.suggest : ""); }
      } catch (e) {
        if (my === seq.current) {
          setErr((e as Error).message.replace(/^bridge: /, ""));
          const s = (e as { suggest?: string }).suggest;
          setSuggest(s && s !== destSym ? s : "");
          setAlts(cleanAlts((e as { alternatives?: unknown }).alternatives));
        }
      } finally {
        if (my === seq.current) setLoading(false);
      }
    }, 650);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [net?.name, tok?.address, destSym, amount, snAddr]);

  // Track the bridge to the end: every 4 s for the first minute, then slower (at most every 30 s; lib/starknet/
  // bridgeErrors.ts statusDelay), never while the tab is hidden: Layerswap's budget is shared by every user.
  // (the count lives per transfer, not per render: every status answer re-runs this effect)
  const polls = useRef({ id: "", k: 0 });
  useEffect(() => {
    if (!job || job.status === "completed" || FAILED.has(job.status)) return;
    if (polls.current.id !== job.id) polls.current = { id: job.id, k: 0 };
    let t: ReturnType<typeof setTimeout>;
    let live = true;
    const next = () => { if (live) t = setTimeout(tick, statusDelay(polls.current.k++)); };
    const tick = async () => {
      if (document.hidden) return next(); // a hidden tab doesn't poll the transfer's status
      const s = await fetch(withBase(`/api/starknet/bridge?status=${encodeURIComponent(job.id)}`), { cache: "no-store" }).then((r) => r.json()).catch(() => null);
      if (!live) return;
      if (!s?.status) return next();
      setJob((j) => (j && j.id === job.id ? { ...j, status: s.status, txs: s.txs ?? [], fail: s.fail, mint: s.mint } : j));
      if (s.status === "completed" || FAILED.has(s.status)) afterTx([snKey(snAddr), dest.toLowerCase()].filter(Boolean)); // both sides: delivered or refunded
      if (s.status === "completed") {
        // A chained route isn't done here: the USDC has landed and the swap on that chain is next (OutJobView).
        toast(job.second ? { kind: "info", text: `${job.second.fromSymbol} landed on ${job.network} - sign the swap to ${job.second.toSymbol}` } : { kind: "ok", text: `Delivered on ${job.network}`, coin: { chain: job.network } });
        setBump((b) => b + 1);
        if (!job.second) onDone?.();
      }
      next();
    };
    next();
    return () => { live = false; clearTimeout(t); };
  }, [job, toast, onDone]); // eslint-disable-line react-hooks/exhaustive-deps

  const route = routes?.[pick] ?? null;
  const isStrk = !!tok && lc(tok.address) === lc(STRK);
  // STRK pays this multicall's gas: the estimate for this route (a swap in it costs more), and
  // Max keeps max(0.5 STRK, 2x that) back when STRK itself is sent (lib/client/gasReserve.ts).
  const feeFri = route?.swap ? STRK_FEE_SWAP : STRK_FEE_PLAIN;
  const strkReserveRaw = starknetReserve(feeFri);
  const spendRaw = balRaw === undefined || !tok ? undefined : maxSpend({ balance: BigInt(balRaw), gasCoin: isStrk, reserve: strkReserveRaw });
  const spendable = spendRaw === undefined || !tok ? undefined : Number(spendRaw) / 10 ** tok.decimals;
  /** Max, exactly (raw units, truncated): never through a JS number. */
  const maxAmount = spendRaw === undefined || !tok ? "" : maxOf(spendRaw.toString(), tok.decimals);
  const wantRaw = (() => {
    const v = normAmount(amount);
    if (!tok || !/^\d+(\.\d+)?$/.test(v)) return null;
    const [w, f = ""] = v.split(".");
    const raw = BigInt(w) * 10n ** BigInt(tok.decimals) + BigInt((f + "0".repeat(tok.decimals)).slice(0, tok.decimals) || "0");
    return balRaw === undefined ? raw : clampOvershoot(raw, BigInt(balRaw), isStrk);
  })();
  // More than held = blocked. STRK past Max (less than the reserve left for gas) = a warning
  // only: the wallet's paymaster may pay the gas.
  const tooMuch = balRaw !== undefined && wantRaw !== null && wantRaw > BigInt(balRaw);
  const strkLow = isStrk && !tooMuch && spendRaw !== undefined && wantRaw !== null && wantRaw > spendRaw;
  /** Sending another token: STRK pays this multicall's gas. A warning only - the wallet's
   *  paymaster may pay it - never a disabled button. */
  const gasShortNow = !!conn && !isStrk && !!balQ.value && gasShort({ gasBalance: strkRaw === undefined ? null : BigInt(strkRaw), reserve: starknetGasNeed(feeFri) });
  const gasNeedRaw = isStrk ? strkReserveRaw : starknetGasNeed(feeFri);

  async function send() {
    if (!route || !conn || sending) return;
    setSending(true);
    setErr("");
    let made: { id: string; calls: { contract_address: string; entry_point: string; calldata: string[] }[]; receive: number; second?: OutSecond };
    try {
      made = await postJson<typeof made>("/api/starknet/bridge", { out: { ...req(), via: route.viaKey ?? route.bridgeToken } });
    } catch (e) {
      // The chosen route failed to build (its quote expired, the provider refused): nothing was signed. Re-quote,
      // drop that route and show the next best, so the user sees the new numbers before signing anything.
      const why = walletError(e).replace(/^bridge: /, "");
      const fresh = await planPost<{ routes: OutRoute[] }>({ outPlan: req() }).catch(() => null);
      const next = withoutRoute(fresh?.routes ?? routes ?? [], route.id);
      setRoutes(next.length ? next : null);
      setPick(0);
      setErr(next.length ? `${route.via} didn't go through (${why}). Switched to the next best route - check the amount and send again.` : why);
      setSending(false);
      return;
    }
    // The browser's own check: the transaction pays the address entered here (best effort; quiet when unreadable).
    const stop = await outDestinationProblem(made, { dest, type: net?.type ?? "" });
    if (stop) {
      setErr(stop);
      setSending(false);
      return;
    }
    // stocks audit round 2 M-10: a Layerswap deposit whose record this browser just read and matched is registered
    // with the signing policy (exact token, amount, wallet and sequence), so it doesn't depend on the per-swap cap
    if (snAddr && tok) expectVerifiedLayerswap(snAddr, made, { token: tok.address, maxRaw: wantRaw });
    try {
      const hash = await executeStarknet(conn, made.calls);
      const landed = waitStarknetTx(hash, 300_000);
      afterTx(snKey(snAddr), landed);
      setJob({ id: made.id === "cctp" ? `cctp:${hash}` : made.id, hash, tx: "pending", status: "user_transfer_pending", receive: made.receive, symbol: route.receiveSymbol, network: net!.display, txs: [], provider: route.provider, second: made.second, destAddress: dest });
      toast({ kind: "info", text: "Sent - bridging now" });
      // The Starknet transaction itself: if it reverts (the price moved past the minimum), say
      // so at once - nothing left the wallet but gas - instead of waiting on the bridge.
      void landed.then((r) => setJob((j) => (j && j.hash === hash ? { ...j, tx: r.state, reason: r.reason } : j)));
    } catch (e) {
      const m = walletError(e);
      if (/reject|denied|cancel|abort/i.test(m)) toast({ kind: "err", text: "Cancelled - nothing was sent." });
      else setErr(m.replace(/^bridge: /, ""));
    } finally {
      setSending(false);
    }
  }

  return { alts, suggest, brand, toast, evm, snAddr, conn, netsQ, snToks, nets, netName, setNetName, inQ, net, tok, setTok, destSym, setDestSym, amount, setAmount, dest, setDest, routes, setRoutes, pick, setPick, err, setErr, loading, setLoading, job, setJob, sending, setSending, seq, destExtra, setDestExtra, bump, setBump, balQ, balances, bal, balRaw, strkRaw, QUOTE_SENDER, req, route, isStrk, spendable, spendRaw, maxAmount, wantRaw, strkReserveRaw, gasNeedRaw, gasShortNow, strkLow, tooMuch, send };
}


/** POST to the bridge API keeping what an error carries besides its sentence (`code`, `suggest`). */
async function planPost<T>(body: unknown): Promise<T> {
  const r = await fetch(withBase("/api/starknet/bridge"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j?.error || `request failed (${r.status})`), { code: typeof j?.code === "string" ? j.code : undefined, suggest: typeof j?.suggest === "string" ? j.suggest : undefined, alternatives: j?.alternatives });
  return j as T;
}

export const rank = (n: string) => (POPULAR.indexOf(n) === -1 ? 99 : POPULAR.indexOf(n));
/** The whole balance as a decimal string (exact, from raw units). */
export function maxOf(raw: string, decimals: number): string {
  const s = BigInt(raw).toString().padStart(decimals + 1, "0");
  const w = s.slice(0, s.length - decimals);
  const f = s.slice(s.length - decimals).replace(/0+$/, "").slice(0, 18);
  return f ? `${w}.${f}` : w;
}
