"use client";
// ONE global bridge. The user picks From (any chain + token) and To (any chain + token), an
// amount, and it works - no tabs, no engine choice. This shell owns the From/To selection, the
// ⇅, the user's live balances ("pick from what you hold"), the per-chain token search (broad
// coverage: every curated token PLUS the chain's full LI.FI token universe), and pasting a token
// by address; lib/bridge/route.ts decides which engine carries it, and the chosen engine (CCTP /
// Relay / LI.FI) renders its own amount, recipient, live quote and action below, unchanged, so
// every money-safety guarantee (re-quote before signing, min-out, non-custodial, recipient
// checks, the attestation relayer, the Solana deposit check) is exactly the engines' own.
import { useCallback, useMemo, useRef, useState, useEffect, type ComponentType } from "react";
import clsx from "clsx";
import { ChainLogo } from "@/components/ChainLogo";
import { TokenAvatar } from "@/components/TokenAvatar";
import { ArrowUpDown, Check, Info } from "@/components/icons";
import { ArcBridge } from "@/components/ArcBridge";
import { RelayBridge } from "@/components/RelayBridge";
import { AssetBridge } from "@/components/AssetBridge";
import { INKPAD_SITE } from "@/lib/inkpad/site";
import { ElysiumBridge } from "@/components/bridge/ElysiumBridge";
import { ElysiumUsdcOnward } from "@/components/bridge/ElysiumUsdcOnward";
import { elysiumOnwardOn, onwardEligible } from "@/lib/bridge/elysiumOnward";
import { useFastExitStatus } from "@/lib/client/useFastExit";
import { elysiumPlan, exitDelayText, ELYSIUM_ID, HYPEREVM_ID } from "@/lib/bridge/elysium";
import { useElysiumExitDelay } from "@/lib/client/elysiumExitDelay";
import { instantNote, waitSaves, NATIVE_EXIT_COST } from "@/lib/bridge/elysiumExit";
import { useElysiumInstantCost } from "@/lib/client/elysiumExitCost";
import { isElyspadHost } from "@/lib/site";
import {
  BRIDGE_TOKENS, BRIDGE_CHAINS, PICKER_CHAINS, findBridgeToken, lifiSide, bridgeTokenLogo, pickRoute, toRouteSide, ARC_ID, RELAY_SOLANA,
  type BridgeToken, type BridgeChain, isCctpLane,
} from "@/lib/bridge/route";
import { findOrigin, RELAY_ORIGINS } from "@/lib/relayBuy";
import { type AssetToken } from "@/lib/assets";
import { useHub } from "@/lib/client/wallets/useWallets";
import { solanaAddress } from "@/lib/client/relay";
import { fetchBridgeBalances, resolveBridgeToken, assetTokens, type BridgeBalance } from "@/lib/client/assetBridge";
import { classifyTokenAddress, CATALOG_SOLANA_ID, LIFI_SOLANA_ID } from "@/lib/bridge/token";
import { balanceKey, fmtBalance, hasBalance } from "@/lib/bridge/balances";
import { useLiveTick } from "@/lib/client/useLiveTick";

/** Full held-coins re-read period while the tab is visible (the selected token's own line is 2.5 s). */
const BAL_EVERY_MS = INKPAD_SITE ? 30_000 : 10_000; // (INK: 16 chains in one call to its host, which counts them)

const key = (t: BridgeToken) => `${t.chainId}:${t.symbol.toUpperCase()}:${t.currency.toLowerCase()}`;
/** The engines consume an explicit token as a LI.FI-shaped AssetToken; build one from a catalog token. */
const asAssetToken = (bt: BridgeToken): AssetToken => {
  const t = lifiSide(bt); // Arc USDC in LI.FI's own 6-dp terms
  return { symbol: t.symbol, name: t.name ?? t.symbol, address: t.currency, decimals: t.decimals, logoURI: bridgeTokenLogo(bt) };
};


// (INK Launcher's own build leaves Elysium out: its panel runs on another product's reserve.)
const PICK_CHAINS: BridgeChain[] = INKPAD_SITE ? PICKER_CHAINS.filter((c) => c.chainId !== ELYSIUM_ID) : PICKER_CHAINS;
const chainById = (id: number): BridgeChain => PICK_CHAINS.find((c) => c.chainId === id) ?? PICK_CHAINS[0];
const tokMatches = (symbol: string, name: string | undefined, currency: string, q: string) =>
  !q || `${symbol} ${name ?? ""} ${currency}`.toLowerCase().includes(q.toLowerCase());

/** A LI.FI (dynamic) token, mapped to a catalog entry when one exists at that address (so it
 *  routes via Relay/CCTP), else a custom token that routes via LI.FI with an explicit override. */
function dynToBridge(chain: BridgeChain, t: AssetToken): BridgeToken {
  const curated = chain.tokens.find((c) => c.currency.toLowerCase() === t.address.toLowerCase());
  if (curated) return curated;
  return {
    chainId: chain.chainId, chainName: chain.name, vm: "evm", symbol: t.symbol, currency: t.address,
    decimals: t.decimals, isArc: chain.chainId === ARC_ID, name: t.name, logoURI: t.logoURI, custom: true,
  };
}

/** The TOKEN's own logo (not the chain's): its logoURI, a curated-major fallback (by symbol), else
 *  a lettered disc. USDC always shows the USDC logo, including on Arc where it is also the gas coin. */
function TokLogo({ t, size = 18 }: { t: BridgeToken; size?: number }) {
  const src = bridgeTokenLogo(t);
  return <TokenAvatar src={src} symbol={t.symbol} address={t.currency} size={size} />;
}

/** The CHAIN's logo: its real logoURI (LI.FI), with our hand-drawn mark as the fallback. */
function ChainGlyph({ c, size = 16 }: { c: BridgeChain; size?: number }) {
  if (c.isArc) return <ChainLogo chainKey="arc-mainnet" color="#9f8cff" size={size} bare />;
  if (c.chainId === RELAY_SOLANA) return <ChainLogo bare chainKey="solana-mainnet" label="Solana" size={size} src={c.logoURI} />;
  if (c.chainId === ELYSIUM_ID) return <ChainLogo bare chainKey="elysium-mainnet" color="#a78bfa" label="Elysium" size={size} />;
  return <ChainLogo bare provider chainKey={`relay:${c.chainId}`} chainId={c.chainId} label={c.name} size={size} src={c.logoURI} />;
}

const Caret = () => (
  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" className="shrink-0 text-mut"><path d="M6 9l6 6 6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" /></svg>
);

/** One side of the bridge: the NETWORK first (primary, wide), then the TOKEN on it. Two taps,
 *  two steps - pick the chain, then the token. */
function SideRow({ label, t, chainOpen, tokenOpen, onChain, onToken }: {
  label: string; t: BridgeToken; chainOpen: boolean; tokenOpen: boolean; onChain: () => void; onToken: () => void;
}) {
  const cm = chainById(t.chainId);
  const btn = "flex min-h-[52px] items-center gap-2 rounded-xl border bg-white/[0.03] px-3 text-left text-sm font-semibold transition";
  return (
    <div>
      <div className="label mb-1">{label}</div>
      <div className="flex gap-2">
        <button type="button" onClick={onChain} aria-haspopup="listbox" aria-expanded={chainOpen}
          className={clsx(btn, "min-w-0 flex-1", chainOpen ? "border-acc/50" : "border-white/[0.08] hover:border-white/20")}>
          <ChainGlyph c={cm} size={20} />
          <span className="min-w-0 flex-1 truncate">{cm.name}</span>
          <Caret />
        </button>
        <button type="button" onClick={onToken} aria-haspopup="listbox" aria-expanded={tokenOpen}
          className={clsx(btn, "w-[42%] shrink-0", tokenOpen ? "border-acc/50" : "border-white/[0.08] hover:border-white/20")}>
          {t.currency ? <TokLogo t={t} size={18} /> : <span className="grid h-[18px] w-[18px] shrink-0 place-items-center rounded-full border border-dashed border-white/25 text-[10px] text-mut">?</span>}
          <span className="min-w-0 flex-1 truncate">{t.symbol || <span className="text-mut">Token</span>}</span>
          <Caret />
        </button>
      </div>
    </div>
  );
}

export function UnifiedBridge() {
  const hub = useHub();
  void hub; // re-render on wallet connect/disconnect
  // Arc is preselected on the TO side (this is the Arc launchpad; most users bridge INTO Arc).
  const [from, setFrom] = useState<BridgeToken>(() => findBridgeToken(8453, "USDC") ?? BRIDGE_TOKENS[0]);
  const [to, setTo] = useState<BridgeToken>(() => findBridgeToken(ARC_ID, "USDC") ?? BRIDGE_TOKENS[0]);
  // The opening pair. A link's ?from= / ?to= (`<chainId>:<symbol or token address>`, e.g. ?from=99901:HYPE&to=999:HYPE)
  // always wins; else Elysium's site opens on Elysium HYPE -> HyperEVM HYPE, Instant via Relay (owner 2026-11-09: "make
  // it open on elysium to hyperevm by default"); unipad.club keeps Base USDC -> Arc USDC.
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const byParam = (v: string | null): BridgeToken | undefined => {
      const m = v?.trim().match(/^(\d+):(.+)$/);
      if (!m) return undefined;
      const chainId = Number(m[1]), k = m[2].toLowerCase();
      return BRIDGE_TOKENS.find((t) => t.chainId === chainId && (t.currency.toLowerCase() === k || t.symbol.toLowerCase() === k)) ?? findBridgeToken(chainId, m[2].toUpperCase());
    };
    const pf = byParam(q.get("from")), pt = byParam(q.get("to"));
    const ely = isElyspadHost(window.location.hostname);
    const f = pf ?? (ely ? findBridgeToken(ELYSIUM_ID, "HYPE") : undefined);
    const t = pt ?? (ely ? findBridgeToken(HYPEREVM_ID, "HYPE") : undefined);
    if (f && t && f !== t) { setFrom(f); setTo(t); }
    else if (f && !t) setFrom(f);
    else if (t && !f) setTo(t);
  }, []);
  // Which selector is open: a side ("from"/"to") and whether it's choosing the CHAIN or the TOKEN.
  // Chains first, then tokens on that chain - picking a chain advances to the token step.
  const [pick, setPick] = useState<{ side: "from" | "to"; kind: "chain" | "token" } | null>(null);
  // The chain whose tokens the open picker is showing (one picker = one chain at a time).
  const [pickChain, setPickChain] = useState<number>(8453);
  const [query, setQuery] = useState("");
  const [showBulk, setShowBulk] = useState(false);
  // Tokens the user added by pasting an address (session only), merged into the selectable list.
  const [custom, setCustom] = useState<BridgeToken[]>([]);
  // The chain's live LI.FI token universe (fetched per open chain + search, debounced).
  const [dynTokens, setDynTokens] = useState<AssetToken[]>([]);
  const [dynLoading, setDynLoading] = useState(false);
  // The user's balances per chain: raw string by `${chainId}:SYMBOL`, or null for a chain that
  // couldn't be read. undefined = not yet fetched / loading.
  const [balances, setBalances] = useState<Record<number, BridgeBalance[] | null>>({});
  const [balLoading, setBalLoading] = useState(false);
  // HYPE or USDC out of Elysium: Relay's solvers (seconds; Relay's own fee, quoted live in the picker, no UniPad fee) by default; Elysium's own
  // withdrawal (its challenge period + a claim, network gas only) one tap away (owner 2026-11-09: "sends hype directly and instantly from elysium to hyperevm
  // and other chains"). Both costs stand side by side before signing (owner 2026-11-11: "must be the cheapest way to bridge").
  const [elyFast, setElyFast] = useState(true);
  const pickRef = useRef<HTMLDivElement>(null);
  const balForRef = useRef<string>("");

  const evmOwner = hub.conns.evm?.address ?? null;
  const solOwner = solanaAddress();

  const allTokens = useMemo(() => {
    const seen = new Set(BRIDGE_TOKENS.map(key));
    return [...BRIDGE_TOKENS, ...custom.filter((t) => !seen.has(key(t)))];
  }, [custom]);

  const route = useMemo(() => pickRoute(toRouteSide(from), toRouteSide(to)), [from, to]);

  useEffect(() => {
    if (!pick) return;
    const off = (e: MouseEvent) => { if (!pickRef.current?.contains(e.target as Node)) { setPick(null); setQuery(""); } };
    const esc = (e: KeyboardEvent) => { if (e.key === "Escape") { setPick(null); setQuery(""); } };
    document.addEventListener("mousedown", off);
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("mousedown", off); document.removeEventListener("keydown", esc); };
  }, [pick]);

  // Every held coin, on every bridge chain, as soon as a wallet is connected - shown at once from
  // this tab's last read (sessionStorage), then kept current: a full re-read every BAL_EVERY_MS while
  // the tab is visible, at once when the picker opens, the tab returns or a transfer is sent
  // (bumpLiveTick). The server bounds the per-request fan-out; a chain whose read failed keeps its
  // last good balances instead of blanking.
  const balTick = useLiveTick();
  const balInFlight = useRef(false);
  const balAt = useRef(0);
  const loadBalances = useCallback(async (force = false) => {
    if (!evmOwner && !solOwner) return;
    const sig = `${evmOwner ?? ""}|${solOwner ?? ""}`;
    if (balInFlight.current) return;
    if (!force && balForRef.current === sig && Date.now() - balAt.current < BAL_EVERY_MS) return;
    balForRef.current = sig;
    balInFlight.current = true;
    setBalLoading(true);
    const prioritized = [from.chainId, to.chainId, ...BRIDGE_CHAINS.map((c) => c.chainId)];
    const chains = [...new Set(prioritized)];
    try {
      const b = await fetchBridgeBalances({ owner: evmOwner ?? undefined, solOwner: solOwner ?? undefined, chains, extra: custom });
      if (balForRef.current !== sig) return; // the wallet changed mid-read
      balAt.current = Date.now();
      setBalances((prev) => {
        const next = { ...prev };
        for (const [k, v] of Object.entries(b)) if (v !== null || next[Number(k)] === undefined) next[Number(k)] = v;
        try { sessionStorage.setItem(`unipad.bridgeBal.${sig}`, JSON.stringify(next)); } catch { /* quota */ }
        return next;
      });
    } finally {
      balInFlight.current = false;
      setBalLoading(false);
    }
  }, [evmOwner, solOwner, from.chainId, to.chainId, custom]);
  // A new owner (connect / switch): show its last-known balances instantly, then read fresh.
  useEffect(() => {
    balForRef.current = ""; balAt.current = 0;
    let seeded: Record<number, BridgeBalance[] | null> = {};
    try { const c = sessionStorage.getItem(`unipad.bridgeBal.${evmOwner ?? ""}|${solOwner ?? ""}`); if (c) seeded = JSON.parse(c); } catch { /* blocked */ }
    setBalances(seeded);
  }, [evmOwner, solOwner]);
  useEffect(() => { void loadBalances(); }, [loadBalances, balTick]);
  useEffect(() => { if (pick) void loadBalances(true); }, [pick, loadBalances]);

  // The selected chain's live LI.FI token list (EVM only; Solana's full list isn't wired here, so
  // it keeps its curated SOL/USDC + the by-address paste path). Debounced so typing doesn't fire a
  // round trip per keystroke; an empty query returns the chain's majors-first default (up to 80).
  useEffect(() => {
    // Arc bridges in/out as USDC only (CCTP/Relay are USDC on the Arc side; nothing routes a
    // non-USDC token into or out of Arc). So show just Arc's curated USDC, never LI.FI's token
    // universe for Arc - which would list tokens (WETH, …) that then resolve to "no route".
    if (!pick || pick.kind !== "token" || pickChain === CATALOG_SOLANA_ID || pickChain === ARC_ID) { setDynTokens([]); return; }
    let dead = false; setDynLoading(true);
    const q = query.trim();
    const t = setTimeout(() => {
      assetTokens(pickChain, q.length >= 2 ? q : "")
        .then((r) => { if (!dead) setDynTokens(r); })
        .catch(() => { if (!dead) setDynTokens([]); })
        .finally(() => { if (!dead) setDynLoading(false); });
    }, q ? 250 : 0);
    return () => { dead = true; clearTimeout(t); };
  }, [pick, pickChain, query]);

  const balOf = useCallback((t: BridgeToken): { raw?: string; unknown: boolean } => {
    const chain = balances[t.chainId];
    if (chain === undefined || chain === null) return { unknown: true };
    const hit = chain.find((x) => x.key === balanceKey(t));
    if (!hit) return { unknown: true }; // (a token whose balance did not read is left out of the answer: not a 0)
    return { raw: hit.raw, unknown: false };
  }, [balances]);

  const openChain = (side: "from" | "to") => { setPick(pick?.side === side && pick.kind === "chain" ? null : { side, kind: "chain" }); setQuery(""); };
  const openToken = (side: "from" | "to") => {
    setPick(pick?.side === side && pick.kind === "token" ? null : { side, kind: "token" });
    setQuery(""); setPickChain((side === "from" ? from : to).chainId);
  };

  const swap = () => { setFrom(to); setTo(from); setPick(null); setQuery(""); };

  // A sensible default token when a chain is chosen: its USDC, else its first curated token, else a
  // blank placeholder that makes the token step mandatory (LI.FI-only chains carry no curated list).
  const defaultTokenFor = (chainId: number): BridgeToken => {
    const cm = chainById(chainId);
    return findBridgeToken(chainId, "USDC") ?? cm.tokens[0] ?? { chainId, chainName: cm.name, vm: cm.vm, symbol: "", currency: "", decimals: 18, isArc: chainId === ARC_ID };
  };
  // Step 1: pick the network. It seeds a default token and advances straight to the token step.
  const chooseChain = (side: "from" | "to", chainId: number) => {
    const def = defaultTokenFor(chainId);
    if (side === "from") { if (key(def) === key(to)) setTo(from); setFrom(def); }
    else { if (key(def) === key(from)) setFrom(to); setTo(def); }
    setPick({ side, kind: "token" }); setPickChain(chainId); setQuery("");
  };
  // Step 2: pick the token on the chosen chain.
  const choose = (t: BridgeToken) => {
    if (pick?.side === "from") { if (key(t) === key(to)) setTo(from); setFrom(t); }
    else { if (key(t) === key(from)) setFrom(to); setTo(t); }
    setPick(null); setQuery("");
  };

  // Whether some engine carries a chain on `side` against the OTHER side's current token: any of its
  // curated tokens, or (a LI.FI-only chain) any token from its LI.FI list. A chain no engine reaches
  // is labelled in the network grid instead of being picked into a dead end.
  const reachable = (side: "from" | "to", c: BridgeChain): boolean => {
    const otherT = side === "from" ? to : from;
    if (c.chainId === otherT.chainId) return true; // picking it swaps the sides
    const cands = c.tokens.length ? c.tokens : [{ chainId: c.chainId, chainName: c.name, vm: c.vm, symbol: "?", currency: "", decimals: 18, isArc: c.isArc }];
    return cands.some((t) => !!(side === "from" ? pickRoute(toRouteSide(t), toRouteSide(otherT)) : pickRoute(toRouteSide(otherT), toRouteSide(t))).engine);
  };

  const selected = pick?.side === "from" ? from : to;
  const other = pick?.side === "from" ? to : from;
  const chainMeta = chainById(pickChain);

  // The rows for the selected chain: curated tokens + the user's by-address adds + the chain's
  // live LI.FI universe (deduped by address), all filtered by the search query.
  const rows = useMemo(() => {
    const q = query.trim();
    const curated = chainMeta.tokens.filter((t) => tokMatches(t.symbol, t.name, t.currency, q));
    const customs = custom.filter((t) => t.chainId === pickChain && tokMatches(t.symbol, t.name, t.currency, q) && !curated.some((c) => c.currency.toLowerCase() === t.currency.toLowerCase()));
    const base = [...curated, ...customs];
    const seen = new Set(base.map((t) => t.currency.toLowerCase()));
    const dyn = dynTokens.filter((t) => !seen.has(t.address.toLowerCase())).map((t) => dynToBridge(chainMeta, t));
    return [...base, ...dyn];
  }, [chainMeta, query, dynTokens, custom, pickChain]);

  // Non-zero holdings across the catalog, surfaced at the top of the picker as "Your funds".
  const funds = useMemo(() => allTokens.filter((t) => hasBalance(balOf(t).raw)), [allTokens, balOf]);

  // ── paste a token by address ───────────────────────────────────────────────────────────────
  const pasteVm = classifyTokenAddress(query);
  const [adding, setAdding] = useState(false);
  const [addErr, setAddErr] = useState("");
  useEffect(() => { setAddErr(""); }, [query]);

  async function addPasted() {
    if (!pasteVm) return;
    // EVM addresses resolve on the chain currently selected in the picker; a Solana mint resolves
    // on Solana regardless (it is the only SVM chain).
    const resolveChain = pasteVm === "svm" ? CATALOG_SOLANA_ID : pickChain;
    setAdding(true); setAddErr("");
    try {
      const meta = await resolveBridgeToken(resolveChain, query.trim());
      if (!meta) { setAddErr("No token found at that address on this chain."); return; }
      const cm = chainById(resolveChain);
      const candidate: BridgeToken = {
        chainId: resolveChain, chainName: cm.name, vm: pasteVm,
        symbol: meta.symbol, currency: meta.address, decimals: meta.decimals, isArc: resolveChain === ARC_ID,
        name: meta.name, logoURI: meta.logoURI, custom: true,
      };
      // Pre-check a route exists against the OTHER side (the engine's own live quote is the final
      // proof; this just refuses a pair no engine can carry, plainly).
      const r = pick?.side === "from" ? pickRoute(toRouteSide(candidate), toRouteSide(other)) : pickRoute(toRouteSide(other), toRouteSide(candidate));
      if (!r.engine) { setAddErr(r.reason === "same" ? "That's the same token as the other side." : "No bridge route for this token yet."); return; }
      setCustom((prev) => (prev.some((t) => key(t) === key(candidate)) ? prev : [...prev, candidate]));
      balAt.current = 0; // re-read balances to include it
      choose(candidate);
    } catch {
      setAddErr("Couldn't read that token right now - try again.");
    } finally {
      setAdding(false);
    }
  }

  // Map the selection to the chosen engine's controlled props. The engine key remounts only when
  // the engine itself changes (CCTP ⇄ Relay ⇄ LI.FI); within one engine the props update in place
  // so an in-progress transfer is never torn down by a chain switch.
  // Elysium (lib/bridge/elysium.ts): its canonical bridge carries HyperEVM <-> Elysium; for any other
  // chain an ordinary engine carries the X <-> HyperEVM LEG first (in) or after (out).
  const ely = useMemo(() => (route.engine === "elysium" ? elysiumPlan(from, to) : null), [route.engine, from, to]);
  // Relay's live cost to leave Elysium (one reference quote a minute; lib/bridge/elysiumExit.ts), shown before signing.
  const elyOutPct = useElysiumInstantCost(ely?.leg.symbol ?? null, evmOwner, ely?.leg.dir === "out");
  // UniPad's own zero-fee exit (lib/bridge/fastExit.ts): live once its contracts are on chain. While its reserve has
  // room it is the default way out (owner 2026-11-12: "build me the bridge from elysium to other chains for zero
  // fees"), until the user picks a mode themselves.
  const fastFx = useFastExitStatus(ely?.leg.dir === "out");
  const elyFree = ely?.leg.dir === "out" ? fastFx[ely.leg.symbol] : null;
  // offered only while a reserve is running for the asset: without one there is nobody to pay the order
  const elyFreeOn = !!elyFree?.live && !!elyFree.reserve;
  const elyFreeRoom = elyFreeOn && BigInt(elyFree!.reserve!.room) > 0n;
  // the native exit's wait, read from the rollup at runtime ("-" while unread)
  const elyWait = exitDelayText(useElysiumExitDelay(ely?.leg.dir === "out"));
  const elyPicked = useRef(false);
  useEffect(() => { if (elyFreeRoom && !elyPicked.current) setElyFast(false); }, [elyFreeRoom]);
  const hopTok = useMemo(() => (ely?.twoStep ? findBridgeToken(HYPEREVM_ID, ely.hop.symbol) ?? null : null), [ely]);
  // The pair the ordinary engines below carry: the whole selection, or the Elysium two-step's outer leg.
  const legFrom: BridgeToken | null = ely ? (ely.twoStep ? (ely.leg.dir === "in" ? from : hopTok) : null) : from;
  const legTo: BridgeToken | null = ely ? (ely.twoStep ? (ely.leg.dir === "in" ? hopTok : to) : null) : to;
  const legRoute = useMemo(() => (ely ? (legFrom && legTo ? pickRoute(toRouteSide(legFrom), toRouteSide(legTo)) : null) : route), [ely, legFrom, legTo, route]);
  const engine = legRoute?.engine ?? null;
  const arcOther = legFrom && legTo ? (legFrom.isArc ? legTo : legTo.isArc ? legFrom : null) : null;
  // A Relay origin for a selected token: match by address, else by (chain, symbol). Used for BOTH
  // sides now, so Relay carries any pair it serves (Solana -> Base and the rest), not only Arc.
  const relayOriginOf = (t: BridgeToken) => findOrigin(t.chainId, t.currency) ?? RELAY_ORIGINS.find((o) => o.chainId === t.chainId && o.symbol.toUpperCase() === t.symbol.toUpperCase());
  const relayFrom = engine === "relay" && legFrom ? relayOriginOf(legFrom) : undefined;
  const relayTo = engine === "relay" && legTo ? relayOriginOf(legTo) : undefined;

  // Stable per selection: a fresh object every render (this card re-renders on every 2.5 s balance
  // tick) restarted AssetBridge's quote effect before LI.FI's 4-8 s answer arrived, so the quote
  // spun forever ("Finding the best route…" + "Enter an amount" with an amount filled in).
  const fromAsset = useMemo(() => (legFrom ? asAssetToken(legFrom) : null), [legFrom]);
  const toAsset = useMemo(() => (legTo ? asAssetToken(legTo) : null), [legTo]);

  const legEl = (() => {
    if (!legFrom || !legTo) return null;
    if (engine === "cctp" && arcOther) {
      return <ArcBridge key="cctp" embedded otherId={arcOther.chainId} dir={legTo.isArc ? "toArc" : "fromArc"} />;
    }
    if (engine === "relay" && relayFrom && relayTo) {
      return <RelayBridge key="relay" embedded fromOrigin={relayFrom} toOrigin={relayTo} />;
    }
    if (engine === "lifi" && fromAsset && toAsset) {
      // Both sides' exact token are known, so we always hand LI.FI explicit overrides - the broad
      // token universe never relies on a symbol lookup that could match the wrong token.
      // Solana is keyed under Relay's id in the catalog and LI.FI's own id in LI.FI.
      const toSol = legTo.chainId === RELAY_SOLANA;
      return <AssetBridge key="lifi" embedded fromId={legFrom.chainId} toId={toSol ? LIFI_SOLANA_ID : legTo.chainId} symbol={legFrom.symbol} destSymbol={legTo.symbol}
        fromTokenOverride={fromAsset} toTokenOverride={toAsset} defaultRecipient={toSol ? solOwner ?? undefined : undefined} />;
    }
    return null;
  })();

  const engineEl = (() => {
    if (!ely) return legEl;
    // Relay serves Elysium HYPE and USDC (live quotes 2026-11-11, all four ways), straight to HyperEVM or further.
    const elyOrigin = RELAY_ORIGINS.find((o) => o.chainId === ELYSIUM_ID && o.symbol === ely.leg.symbol);
    const hopOrigin = RELAY_ORIGINS.find((o) => o.chainId === HYPEREVM_ID && o.symbol === ely.leg.symbol);
    const fastOut = ely.leg.dir === "out" && !!elyOrigin && !!hopOrigin;
    const saves = fastOut && elyWait !== "-" ? waitSaves(elyOutPct, ely.leg.symbol, elyWait) : null;
    const modes = fastOut ? (
      <div className="space-y-1.5">
      <div className="grid grid-cols-2 gap-1.5 text-[11px]" role="radiogroup" aria-label="How to leave Elysium">
        {([[true, "Instant", instantNote(elyOutPct)], [false, elyFreeOn ? "Free" : "Elysium bridge", elyFreeOn ? (elyFreeRoom ? `Zero fee · paid in seconds by UniPad's reserve, or ~${elyWait} + claim` : `Zero fee · ~${elyWait} + claim (UniPad's reserve is not paying right now)`) : `~${elyWait} + claim · ${NATIVE_EXIT_COST}`]] as const).map(([v, t, d]) => (
          <button key={t} type="button" role="radio" aria-checked={elyFast === v} onClick={() => { elyPicked.current = true; setElyFast(v); }}
            className={clsx("rounded-lg border px-2.5 py-1.5 text-left", elyFast === v ? "border-acc/50 bg-acc/[0.08] text-fg" : "border-white/10 text-mut hover:text-fg")}>
            <span className="block font-semibold">{t}</span><span className="block text-[10px] text-mut">{d}</span>
          </button>
        ))}
      </div>
      {saves && <p className="px-0.5 text-[10px] leading-snug text-mut">{saves}</p>}
      </div>
    ) : null;
    if (fastOut && elyFast) {
      // Relay delivers straight into the chosen token when it serves it (HyperEVM HYPE, Base ETH, Arbitrum USDC...);
      // otherwise to HyperEVM HYPE first (seconds), then the ordinary engine carries it on
      const direct = relayOriginOf(to);
      if (direct) return <div className="space-y-2.5">{modes}<RelayBridge key="ely-relay" embedded fromOrigin={elyOrigin!} toOrigin={direct} /></div>;
      if (!legEl) return modes;
      const Step1 = ({ n, text }: { n: number; text: string }) => (
        <div className="flex items-center gap-2 text-[11px] font-semibold text-mut"><span className="grid h-5 w-5 place-items-center rounded-full border border-acc/40 text-acc">{n}</span>{text}</div>
      );
      return (
        <div className="space-y-3">
          {modes}
          <Step1 n={1} text={`${ely.leg.symbol} from Elysium to HyperEVM, instantly (Relay)`} />
          <RelayBridge key="ely-relay-hop" embedded fromOrigin={elyOrigin!} toOrigin={hopOrigin!} />
          <div className="border-t border-white/[0.06]" />
          <Step1 n={2} text="Then move it from HyperEVM" />
          <div className="space-y-2.5">{legEl}</div>
        </div>
      );
    }
    const native = <ElysiumBridge key={`ely-${ely.leg.dir}-${ely.leg.symbol}`} dir={ely.leg.dir} symbol={ely.leg.symbol} />;
    const card = modes ? <div className="space-y-2.5">{modes}{native}</div> : native;
    if (!ely.twoStep) return card;
    // USDC on to another chain in one flow at no UniPad fee: the zero-fee exit to HyperEVM, then Circle's CCTP delivered
    // by Circle (lib/bridge/elysiumOnward.ts). Dark until NEXT_PUBLIC_ELYSIUM_USDC_ONWARD=1; otherwise the two steps below.
    if (ely.leg.dir === "out" && onwardEligible({ on: elysiumOnwardOn(), dir: ely.leg.dir, fromSymbol: ely.leg.symbol, toSymbol: to.symbol, toChainId: to.chainId, toVm: to.vm, toIsCctpLane: to.isArc || isCctpLane(to.chainId), reserveOn: elyFreeOn })) {
      return <div className="space-y-2.5">{modes}<ElysiumUsdcOnward key={`ely-onward-${to.chainId}`} toChainId={to.chainId} toName={to.chainName} /></div>;
    }
    if (!legEl) return null;
    const Step = ({ n, text }: { n: number; text: string }) => (
      <div className="flex items-center gap-2 text-[11px] font-semibold text-mut"><span className="grid h-5 w-5 place-items-center rounded-full border border-acc/40 text-acc">{n}</span>{text}</div>
    );
    const leg = <div className="space-y-2.5">{legEl}</div>;
    return ely.leg.dir === "in" ? (
      <div className="space-y-3">
        <Step n={1} text={`Move ${ely.hop.symbol} to HyperEVM`} />{leg}
        <div className="border-t border-white/[0.06]" />
        <Step n={2} text={`Deposit it into Elysium`} />{card}
      </div>
    ) : (
      <div className="space-y-3">
        <Step n={1} text={`Withdraw ${ely.hop.symbol} from Elysium to HyperEVM`} />{card}
        <div className="border-t border-white/[0.06]" />
        <Step n={2} text={`Then move it from HyperEVM`} />{leg}
      </div>
    );
  })();

  const BalTag = ({ t }: { t: BridgeToken }) => {
    const b = balOf(t);
    // Only surface a balance the user actually holds - keeps the long dynamic lists clean.
    if (!b.unknown && hasBalance(b.raw)) return <span className="font-mono text-[11px] text-mut">{fmtBalance(b.raw ?? "0", t.decimals)}</span>;
    return null;
  };

  const Row = ({ t }: { t: BridgeToken }) => (
    <button key={key(t)} type="button" role="option" aria-selected={key(t) === key(selected)}
      onClick={() => choose(t)}
      className={clsx("flex min-h-[44px] w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition hover:bg-white/[0.05]", key(t) === key(selected) && "bg-acc/[0.08]")}>
      <TokLogo t={t} size={16} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-semibold text-white">{t.symbol}{t.custom && <span className="ml-1 rounded bg-white/[0.08] px-1 text-[9px] font-normal text-mut">token</span>}</span>
        <span className="block truncate text-[11px] text-mut">{t.name && t.name !== t.symbol ? t.name : `on ${t.chainName}`}</span>
      </span>
      <BalTag t={t} />
      {key(t) === key(selected) && <Check size={13} className="shrink-0 text-acc" />}
    </button>
  );

  const chainFunds = funds.filter((t) => t.chainId === pickChain);

  return (
    <div className="space-y-3">
      {/* SELECTOR CARD: From · ⇅ · To + the route it resolved to. `relative z-20` lifts this
          card (and its dropdowns) above the engine card that follows it in the DOM. */}
      <div className="glass relative z-20 space-y-3 p-4">
        <div className="relative" ref={pickRef}>
          <SideRow label="From" t={from}
            chainOpen={pick?.side === "from" && pick.kind === "chain"} tokenOpen={pick?.side === "from" && pick.kind === "token"}
            onChain={() => openChain("from")} onToken={() => openToken("from")} />
          <div className="my-1.5 flex justify-center">
            <button type="button" aria-label="Swap From and To" title="Swap" onClick={swap}
              className="grid h-9 w-9 shrink-0 place-items-center rounded-full border border-white/10 bg-white/[0.04] text-mut transition hover:border-acc/40 hover:text-acc">
              <ArrowUpDown size={15} />
            </button>
          </div>
          <SideRow label="To" t={to}
            chainOpen={pick?.side === "to" && pick.kind === "chain"} tokenOpen={pick?.side === "to" && pick.kind === "token"}
            onChain={() => openChain("to")} onToken={() => openToken("to")} />

          {/* STEP 1 — the network: every chain, searchable, in a grid. Picking one advances to tokens. */}
          {pick?.kind === "chain" && (
            <div role="listbox" aria-label="Network" className="popover-panel absolute inset-x-0 top-full z-30 mt-1 max-h-[24rem] overflow-y-auto p-2">
              <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search a network…"
                className="input mb-2 h-10 text-[16px]" aria-label="Search network" />
              <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
                {PICK_CHAINS.filter((c) => !query || c.name.toLowerCase().includes(query.trim().toLowerCase())).map((c) => {
                  const ok = reachable(pick.side, c);
                  const otherName = chainById((pick.side === "from" ? to : from).chainId).name;
                  return (
                    <button key={c.chainId} type="button" onClick={() => chooseChain(pick.side, c.chainId)}
                      title={ok ? undefined : `No bridge route ${pick.side === "from" ? "to" : "from"} ${otherName}`}
                      className={clsx("flex min-h-[46px] items-center gap-2 rounded-xl border px-2.5 text-left transition",
                        c.chainId === (pick.side === "from" ? from : to).chainId ? "border-acc/50 bg-acc/[0.1]" : "border-white/[0.07] bg-white/[0.02] hover:border-white/25",
                        !ok && "opacity-50")}>
                      <ChainGlyph c={c} size={20} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-semibold">{c.name}</span>
                        {!ok && <span className="block truncate text-[10px] text-mut">no route</span>}
                      </span>
                    </button>
                  );
                })}
                {PICK_CHAINS.filter((c) => !query || c.name.toLowerCase().includes(query.trim().toLowerCase())).length === 0 && (
                  <p className="col-span-full px-2 py-2 text-[12px] text-mut">No network matches.</p>
                )}
              </div>
            </div>
          )}

          {/* STEP 2 — tokens on the chosen chain: curated + the chain's full LI.FI universe + paste. */}
          {pick?.kind === "token" && (
            <div role="listbox" aria-label={`Tokens on ${chainMeta.name}`} className="popover-panel absolute inset-x-0 top-full z-30 mt-1 max-h-[26rem] overflow-y-auto p-1.5">
              <button type="button" onClick={() => openChain(pick.side)}
                className="mb-1.5 flex items-center gap-1.5 rounded-lg border border-white/[0.08] bg-white/[0.02] px-2 py-1.5 text-[11px] text-mut transition hover:text-fg">
                <ChainGlyph c={chainMeta} size={14} /> <span className="text-fg">{chainMeta.name}</span> <span className="text-acc">· change network</span>
              </button>
              {/* 16px search input: at <16px iOS zooms the page on focus. */}
              <input autoFocus value={query} onChange={(e) => setQuery(e.target.value)} placeholder={`Search ${chainMeta.name} tokens, or paste an address…`}
                className="input mb-1.5 h-10 text-[16px]" aria-label="Search token, or paste a token address" />

              {/* Paste a token by address: resolve it on this chain, route-check, then add. */}
              {pasteVm && (
                <div className="mb-1.5 space-y-1.5 rounded-lg border border-acc/20 bg-acc/[0.04] p-2">
                  <div className="flex items-center gap-1.5 text-[11px] text-mut">
                    <Info size={12} className="shrink-0" />
                    <span>Add this {pasteVm === "svm" ? "Solana" : "EVM"} token on <span className="text-fg">{pasteVm === "svm" ? "Solana" : chainMeta.name}</span></span>
                  </div>
                  <button type="button" onClick={() => void addPasted()} disabled={adding}
                    className="btn-primary h-9 w-full text-[12px]">{adding ? "Resolving…" : "Add & select token"}</button>
                  {addErr && <p className="text-[11px] text-warn/90">{addErr}</p>}
                </div>
              )}

              {/* Your funds on this chain first. */}
              {!query && !pasteVm && chainFunds.length > 0 && (
                <>
                  <div className="px-2 pb-0.5 pt-1 text-[10px] font-semibold uppercase tracking-wide text-mut">Your funds</div>
                  {chainFunds.map((t) => <Row key={`f-${key(t)}`} t={t} />)}
                  <div className="my-1 border-t border-white/[0.06]" />
                </>
              )}

              <div className="px-2 pb-0.5 pt-0.5 text-[10px] font-semibold uppercase tracking-wide text-mut">Tokens on {chainMeta.name}</div>
              {rows.map((t) => <Row key={key(t)} t={t} />)}
              {rows.length === 0 && (
                <p className="px-2 py-2 text-[12px] text-mut">{dynLoading ? "Searching…" : pasteVm ? "Paste looks like an address, add it above." : "No token matches on this chain."}</p>
              )}
              {dynLoading && rows.length > 0 && <p className="px-2 py-1.5 text-[11px] text-mut">Searching more…</p>}
            </div>
          )}
        </div>

        {/* The route it resolved to - stated subtly, never a choice. No fee label: "You receive"
            on each engine is already net of everything. */}
        {engineEl ? (
          <>
            <div className="border-t border-white/[0.06]" />
            {engineEl}
          </>
        ) : (
          <p className="flex items-start gap-1.5 text-[11px] text-warn/90" role="alert">
            <Info size={13} className="mt-0.5 shrink-0" />
            <span>{!from.currency || !to.currency ? "Pick a token on each side." : route.reason === "same" ? "Pick two different sides to bridge between." : "No route for this pair yet. Try a major token like USDC on each side."}</span>
          </p>
        )}
      </div>

      {/* BULK: the up-to-100-wallets power feature, kept but out of the main flow. */}
      <div className="text-center">
        <button type="button" onClick={() => setShowBulk((v) => !v)} className="tap text-[11px] text-mut hover:text-fg">
          {showBulk ? "Hide bulk send" : "Bulk send to many wallets →"}
        </button>
      </div>
      {showBulk && <BulkSection />}
    </div>
  );
}

// Lazily mounted so the heavy bulk UI only loads when asked for.
function BulkSection() {
  const [Comp, setComp] = useState<ComponentType | null>(null);
  useEffect(() => { let on = true; import("@/components/BulkBridge").then((m) => { if (on) setComp(() => m.BulkBridge); }); return () => { on = false; }; }, []);
  if (!Comp) return <div className="glass p-4 text-center text-[12px] text-mut">Loading bulk send…</div>;
  return <Comp />;
}
