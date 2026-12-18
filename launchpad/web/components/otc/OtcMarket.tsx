"use client";
// The desk's market (and "My deals"): open listings on every desk chain as a table on desktop and
// cards on phones, with type / network filters, search and sort. A row opens the fill sheet.
import { useCallback, useEffect, useMemo, useState } from "react";
import { visiblePoll } from "@/lib/client/visibleInterval";
import clsx from "clsx";
import type { Hex } from "viem";
import { OTC_FEE_BPS, OTC_TRADE_CHAINS, otcChain, explorerAddr, type OtcChain } from "@/lib/otc/config";
import { fromRaw, plainShort, short, toRaw, untilText, duration } from "@/lib/otc/format";
import { fillCost } from "@/lib/otc/risk";
import { merkleProof, type Family } from "@/lib/otc/merkle";
import type { OtcListingView } from "@/lib/server/otc/chain";
import { evmCancel, evmFill } from "@/lib/client/otc/evm";
import { solCancel, solFill } from "@/lib/client/otc/sol";
import { otcReferrer } from "@/lib/client/otc/ref";
import { ChainLogo } from "@/components/ChainLogo";
import { ExternalLink, Search } from "@/components/icons";
import { RiskBadge, RiskLoading, RiskPanel, type RiskReportView } from "./RiskPanel";
import { LastTx, getJson, useAct, useBalances, useOtcWallet } from "./shared";
import { Amount, AmountPicker, Coin, Seg, Sheet, SumRow, pctOf } from "./ui";
import { fmtAmount, fmtPct, fmtWei, unitsToInput } from "@/lib/format";
import { fetchReferrerOf } from "@/lib/client/referral";

type Filter = "all" | "token" | "nft" | "lp" | "vest";
type Sort = "new" | "unit" | "ending" | "safe";
type RiskMap = Record<string, RiskReportView | "loading" | "error">;
const ORDER = ["A", "B", "C", "D", "F"];
const LOGO_KEY: Record<string, string> = { "arc-testnet": "arc-testnet", "base-sepolia": "base-sepolia", "solana-devnet": "solana" };

function isLp(l: OtcListingView): boolean {
  const s = `${l.assetMeta?.symbol ?? ""} ${l.assetMeta?.name ?? ""}`;
  return /\bLP\b|UNI-V2|Cake-LP|-LP|Positions? NFT|V3 Positions|V4 Positions/i.test(s);
}

export function kindLabel(l: OtcListingView): string {
  if (l.kind === "VEST" || l.kind === "SPL-VEST") return "Vesting";
  if (isLp(l)) return l.kind === "ERC20" ? "LP token" : "LP position";
  if (l.kind === "ERC721" || l.kind === "ERC1155") return "NFT";
  if (l.kind === "SPL" && l.total === "1" && (l.assetMeta?.decimals ?? 0) === 0) return "NFT";
  return "Token";
}

function matches(l: OtcListingView, f: Filter): boolean {
  const k = kindLabel(l);
  if (f === "all") return true;
  if (f === "vest") return k === "Vesting" || !!l.vest;
  if (f === "lp") return k.startsWith("LP");
  if (f === "nft") return k === "NFT";
  return k === "Token";
}

const sym = (l: OtcListingView) => {
  const s = l.kind.includes("VEST") ? l.position?.meta?.symbol : l.assetMeta?.symbol;
  return s && s !== "?" ? s : l.kind === "ERC1155" || l.kind === "ERC721" ? "NFT" : short(l.asset);
};

function amountText(l: OtcListingView): string {
  if (l.kind === "VEST" || l.kind === "SPL-VEST") {
    const p = l.position;
    return p ? `${fromRaw(p.remainingTokens, p.meta?.decimals ?? 0)} ${p.meta?.symbol ?? ""}` : "1 position";
  }
  if (l.kind === "ERC721") return `#${short(l.assetId, 6)}`;
  if (l.kind === "ERC1155") return `${l.remaining} × #${short(l.assetId, 6)}`;
  return `${fromRaw(l.remainingTokens || l.remaining, l.assetMeta?.decimals ?? 0)} ${l.assetMeta?.symbol ?? ""}`;
}

/** Price of what is still on sale (a partly filled listing costs less than its original price). */
function leftPrice(l: OtcListingView): bigint {
  const rem = BigInt(l.remaining);
  return rem > 0n ? fillCost(BigInt(l.total), BigInt(l.price), rem, rem).pay : BigInt(l.price);
}
const money = (raw: bigint, l: OtcListingView) => `${fromRaw(raw, l.payMeta.decimals ?? 18, 6)} ${l.payMeta.symbol}`;
/** The listed asset's picture: an NFT's own image, a vest's token logo, else the token logo. */
const assetLogo = (l: OtcListingView) => l.image || (l.kind.includes("VEST") ? l.position?.meta?.logo : l.assetMeta?.logo) || "";
const assetAddr = (l: OtcListingView) => (l.kind.includes("VEST") ? l.position?.token ?? l.asset : l.asset);
function Pay({ raw, l, className, size = 14 }: { raw: bigint; l: OtcListingView; className?: string; size?: number }) {
  return <Amount text={fromRaw(raw, l.payMeta.decimals ?? 18, 6)} logo={l.payMeta.logo} symbol={l.payMeta.symbol} address={l.payMeta.address} className={className} size={size} />;
}

/** Pay-token units per whole asset unit (for sorting and the "per unit" column). */
function unitPrice(l: OtcListingView): number | null {
  const tok = l.kind === "ERC20" || l.kind === "SPL";
  const units = tok ? Number(l.totalTokens || l.total) / 10 ** (l.assetMeta?.decimals ?? 0) : Number(l.total);
  return units > 0 ? Number(l.price) / 10 ** (l.payMeta.decimals ?? 18) / units : null;
}
function unitText(l: OtcListingView): string {
  const u = unitPrice(l);
  if (u == null || !(l.kind === "ERC20" || l.kind === "SPL") || kindLabel(l) === "NFT") return "-";
  // the shared formatter: rounded down, no trailing zeros, subscript zeros below 1e-4 ("0.0₅5")
  return `${fmtAmount(u)} ${l.payMeta.symbol}`;
}

export function OtcMarket({ mode = "market", focus, refreshKey = 0 }: { mode?: "market" | "mine"; focus?: { chain: string; id: string } | null; refreshKey?: number }) {
  const w = useOtcWallet();
  const [rows, setRows] = useState<OtcListingView[] | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [filter, setFilter] = useState<Filter>("all");
  const [chain, setChain] = useState("all");
  const [sort, setSort] = useState<Sort>("new");
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<string | null>(focus ? `${focus.chain}:${focus.id}` : null);
  const [risks, setRisks] = useState<RiskMap>({});

  const load = useCallback(async () => {
    try {
      const j = await getJson<{ listings: OtcListingView[]; errors: Record<string, string> }>("/api/otc/listings");
      setRows(j.listings);
      setErrors(j.errors);
    } catch (e) {
      setErrors({ all: (e as Error).message });
      setRows((r) => r ?? []);
    }
  }, []);
  useEffect(() => {
    load();
    return visiblePoll(load, 30_000);
  }, [load, refreshKey]);

  const mine = useCallback((l: OtcListingView) => {
    const me = w.addressOn(otcChain(l.chain));
    return !!me && me.toLowerCase() === l.seller.toLowerCase();
  }, [w.evm, w.sol]); // eslint-disable-line react-hooks/exhaustive-deps

  const base = useMemo(() => (rows ?? []).filter((l) => (mode === "mine" ? mine(l) : l.active)), [rows, mode, mine]);
  const visible = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const out = base.filter((l) => (chain === "all" || l.chain === chain) && matches(l, filter) &&
      (!needle || sym(l).toLowerCase().includes(needle) || l.asset.toLowerCase().includes(needle) || (l.assetMeta?.name ?? "").toLowerCase().includes(needle)));
    const grade = (l: OtcListingView) => { const r = risks[`${l.chain}:${l.id}`]; return r && typeof r === "object" && r.summary.grade ? ORDER.indexOf(r.summary.grade) : 9; };
    if (sort === "unit") out.sort((a, b) => (unitPrice(a) ?? 1e99) - (unitPrice(b) ?? 1e99));
    else if (sort === "ending") out.sort((a, b) => a.expiry - b.expiry);
    else if (sort === "safe") out.sort((a, b) => grade(a) - grade(b));
    return out;
  }, [base, chain, filter, q, sort, risks]);

  // grade what is on screen (cached server-side for a minute)
  useEffect(() => {
    for (const l of visible.slice(0, 40)) {
      const k = `${l.chain}:${l.id}`;
      if (risks[k]) continue;
      setRisks((r) => ({ ...r, [k]: "loading" }));
      getJson<{ report: RiskReportView }>(`/api/otc/risk?chain=${l.chain}&listing=${encodeURIComponent(l.id)}`)
        .then((j) => setRisks((r) => ({ ...r, [k]: j.report })))
        .catch(() => setRisks((r) => ({ ...r, [k]: "error" })));
    }
  }, [visible, risks]);

  const counts = useMemo(() => {
    const c: Record<Filter, number> = { all: 0, token: 0, nft: 0, lp: 0, vest: 0 };
    for (const l of base) for (const f of Object.keys(c) as Filter[]) if (matches(l, f)) c[f]++;
    return c;
  }, [base]);

  const current = (rows ?? []).find((l) => `${l.chain}:${l.id}` === open) ?? null;
  const held = useHoldings(mode === "mine" ? base : [], w.addressOn);

  return (
    <section>
      <div className="mb-3 flex flex-col gap-2 lg:flex-row lg:items-center">
        <Seg label="Asset type" value={filter} onChange={setFilter} options={[
          { v: "all", label: "All", count: counts.all }, { v: "token", label: "Tokens", count: counts.token }, { v: "nft", label: "NFTs", count: counts.nft },
          { v: "lp", label: "LP", count: counts.lp }, { v: "vest", label: "Vesting", count: counts.vest },
        ]} />
        <div className="flex min-w-0 flex-1 flex-wrap gap-2 sm:flex-nowrap lg:justify-end">
          <div className="flex min-w-0 basis-full items-center gap-2 rounded-xl border border-white/[0.08] bg-black/25 px-3 focus-within:border-acc/50 sm:flex-1 sm:basis-auto lg:max-w-[240px]">
            <Search size={13} className="shrink-0 text-mut" />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search" aria-label="Search symbol or address" className="h-9 w-full min-w-0 bg-transparent text-[13px] text-white outline-none placeholder:text-mut/70" />
          </div>
          <select className="input !h-9 min-w-0 flex-1 !py-0 text-[12px] sm:!w-auto sm:flex-none" value={chain} onChange={(e) => setChain(e.target.value)} aria-label="Network">
            <option value="all">All networks</option>
            {OTC_TRADE_CHAINS.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
          </select>
          <select className="input !h-9 min-w-0 flex-1 !py-0 text-[12px] sm:!w-auto sm:flex-none" value={sort} onChange={(e) => setSort(e.target.value as Sort)} aria-label="Sort">
            <option value="new">Newest</option>
            <option value="unit">Lowest unit price</option>
            <option value="ending">Ending soon</option>
            <option value="safe">Lowest risk</option>
          </select>
        </div>
      </div>

      {Object.entries(errors).map(([k, m]) => (
        <p key={k} role="alert" className="mb-2 text-[12px] text-warn">{otcChain(k)?.label ?? "Listings"} unavailable: {m}</p>
      ))}

      {rows === null ? (
        <div className="glass overflow-hidden">{[0, 1, 2, 3].map((i) => <div key={i} className="h-[60px] animate-pulse border-b border-white/[0.04] bg-white/[0.015]" />)}</div>
      ) : visible.length === 0 ? (
        <div className="glass grid place-items-center gap-1 p-10 text-center">
          <p className="font-semibold text-white">{mode === "mine" ? (w.evm || w.sol ? "No deals yet" : "Connect a wallet to see your deals") : "No open deals"}</p>
          {mode === "mine" && !(w.evm || w.sol) && <button type="button" className="btn btn-primary btn-sm mt-2" onClick={() => w.connect(undefined)}>Connect wallet</button>}
        </div>
      ) : (
        <div className="glass overflow-hidden">
          <div className="hidden grid-cols-[minmax(0,2fr)_minmax(0,1.1fr)_minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,0.9fr)_72px] gap-3 border-b border-white/[0.06] px-4 py-2 text-[10px] uppercase tracking-wider text-mut md:grid">
            <span>Asset</span><span>Network</span><span className="text-right">Price</span><span className="text-right">Per unit</span><span className="text-right">Ends</span><span className="text-right">Risk</span>
          </div>
          <ul>
            {visible.map((l) => {
              const k = `${l.chain}:${l.id}`;
              const c = otcChain(l.chain)!;
              const r = risks[k];
              const badge = r && r !== "loading" && r !== "error" ? <RiskBadge s={r.summary} /> : r === "error" ? <span className="font-mono text-[11px] text-mut">?</span> : <RiskLoading />;
              return (
                <li key={k} className="border-b border-white/[0.04] last:border-0">
                  <button type="button" onClick={() => setOpen(k)} className="grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-3 px-4 py-3 text-left transition hover:bg-white/[0.03] md:grid-cols-[minmax(0,2fr)_minmax(0,1.1fr)_minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,0.9fr)_72px]">
                    <span className="flex min-w-0 items-center gap-3">
                      <Coin logo={assetLogo(l)} symbol={sym(l)} address={assetAddr(l)} size={34} square={kindLabel(l) === "NFT"} />
                      <span className="min-w-0">
                        <span className="block truncate text-[14px] font-semibold text-white">{amountText(l)}</span>
                        <span className="flex flex-wrap items-center gap-1 pt-0.5">
                          <span className="chip chip-mut !py-0 !text-[10px]">{kindLabel(l)}</span>
                          {l.vest && <span className="chip chip-new !py-0 !text-[10px]">vests {duration(l.vest.duration)}</span>}
                          {l.private && <span className="chip chip-warn !py-0 !text-[10px]">private</span>}
                          {l.partialOk && <span className="chip chip-mut !py-0 !text-[10px]">partial</span>}
                          {!l.active && <span className="chip chip-bad !py-0 !text-[10px]">{l.remaining === "0" ? "closed" : "expired"}</span>}
                          <span className="text-[11px] text-mut md:hidden">{c.label}</span>
                        </span>
                        <SizeLine l={l} mine={mode === "mine"} held={held[`${l.chain}:${assetAddr(l)}`]} />
                      </span>
                    </span>
                    <span className="hidden items-center gap-1.5 text-[12px] text-fg md:flex"><ChainLogo bare chainKey={LOGO_KEY[c.key] ?? c.key} size={18} />{c.label}</span>
                    <span className="text-right">
                      <span className="flex justify-end text-[13px] text-white"><Pay raw={leftPrice(l)} l={l} /></span>
                      <span className="flex items-center justify-end gap-2 pt-0.5 md:hidden">{badge}<span className="text-[11px] text-mut">{untilText(l.expiry)}</span></span>
                    </span>
                    <span className="hidden justify-end text-[12px] text-mut md:flex">{unitText(l) === "-" ? "-" : <Amount text={unitText(l).split(" ")[0]} logo={l.payMeta.logo} symbol={l.payMeta.symbol} address={l.payMeta.address} size={12} />}</span>
                    <span className="hidden text-right text-[12px] text-mut md:block">{untilText(l.expiry).replace(" left", "")}</span>
                    <span className="hidden justify-end md:flex">{badge}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <Sheet open={!!current} onClose={() => setOpen(null)} title={current ? `${kindLabel(current)} · ${sym(current)}` : ""}>
        {current && <FillSheet l={current} c={otcChain(current.chain)!} risk={risks[`${current.chain}:${current.id}`]} onDone={() => { load(); }} />}
      </Sheet>
    </section>
  );
}

function FillSheet({ l, c, risk, onDone }: { l: OtcListingView; c: OtcChain; risk: RiskReportView | "loading" | "error" | undefined; onDone: () => void }) {
  const w = useOtcWallet();
  const { busy, stage, run, last } = useAct();
  const me = w.addressOn(c);
  const mine = !!me && me.toLowerCase() === l.seller.toLowerCase();
  const tokenLike = l.kind === "ERC20" || l.kind === "SPL";
  const dec = l.assetMeta?.decimals ?? 0;
  const [amt, setAmt] = useState("");
  const [proof, setProof] = useState<Hex[] | null | "loading">(l.private ? "loading" : []);
  const [done, setDone] = useState(false);

  useEffect(() => {
    if (!l.private || !me) return;
    let live = true;
    setProof("loading");
    getJson<{ family: Family; members: string[] }>(`/api/otc/allowlist?root=${l.buyerRoot}`)
      .then((j) => live && setProof(merkleProof(j.family, j.members, me)))
      .catch(() => live && setProof(null));
    return () => { live = false; };
  }, [l.private, l.buyerRoot, me]);

  const rem = BigInt(l.remaining);
  const remTok = BigInt(l.remainingTokens || l.remaining || "0");
  // listing units -> asset units (ERC-20 shares -> tokens at the current pool ratio)
  const toTok = useCallback((u: bigint) => (tokenLike && rem > 0n ? (u * remTok) / rem : u), [tokenLike, rem, remTok]);
  const k = l.conditions ?? null;
  const [cap, setCap] = useState<{ maxNow: string | null; windowEndsAt: number; startsAt: number; bought: string } | null | "loading">(null);
  useEffect(() => {
    if (!k || !me || mine) { setCap(null); return; }
    let live = true;
    setCap("loading");
    getJson<{ maxNow: string | null; windowEndsAt: number; startsAt: number; bought: string }>(`/api/otc/buyable?chain=${c.key}&listing=${l.id}&buyer=${me}`)
      .then((j) => live && setCap(j)).catch(() => live && setCap(null));
    return () => { live = false; };
  }, [k, me, mine, c.key, l.id, last]);
  const capUnits = cap && cap !== "loading" && cap.maxNow != null ? (BigInt(cap.maxNow) < rem ? BigInt(cap.maxNow) : rem) : null;
  const units = useMemo((): bigint | null => {
    if (!l.partialOk) return rem;
    // empty = as much as this wallet may buy now (everything left when uncapped)
    if (!amt.trim()) return capUnits != null && capUnits < rem ? (capUnits > 0n ? capUnits : null) : rem;
    if (tokenLike) {
      // "Max" (rounded down for display): everything, including share-rounding dust
      if (capUnits == null && (amt.trim() === plainShort(remTok, dec) || amt.trim() === unitsToInput(remTok, dec))) return rem;
      if (capUnits != null && capUnits > 0n && (amt.trim() === plainShort(toTok(capUnits), dec) || amt.trim() === unitsToInput(toTok(capUnits), dec))) return capUnits;
      const t = toRaw(amt, dec);
      if (!t || remTok === 0n) return null;
      const u = t >= remTok ? rem : (t * rem) / remTok;
      return u > 0n ? u : null;
    }
    const n = /^\d+$/.test(amt.trim()) ? BigInt(amt.trim()) : null;
    return n && n > 0n && n <= rem ? n : null;
  }, [amt, l.partialOk, rem, remTok, tokenLike, dec, capUnits, toTok]);

  const cost = units ? fillCost(BigInt(l.total), BigInt(l.price), rem, units, BigInt(OTC_FEE_BPS)) : null;
  const pay = cost ? cost.pay : null;
  const fee = cost ? cost.fee : null;
  const tooSmall = units != null && units !== rem && units < BigInt(l.minFill);
  const payDec = l.payMeta.decimals ?? 18;
  const outTokens = units && tokenLike && rem > 0n ? (units * remTok) / rem : null;
  const notAllowed = l.private && !!me && proof === null;
  const isVestSale = l.kind.includes("VEST");
  const now = Math.floor(Date.now() / 1000);
  // the buyer's balance of the pay token
  const bals = useBalances(c.key, me && !mine ? me : null, [l.payToken], [], last ? 1 : 0);
  const payBal = bals?.tokens[l.payToken] != null ? BigInt(bals.tokens[l.payToken]!) : null;
  const short_ = pay != null && payBal != null && pay > payBal;
  const ofListing = units != null ? pctOf(units, rem) : null;
  const overCap = capUnits != null && units != null && units > capUnits;
  const nowS = Math.floor(Date.now() / 1000);
  const notOpen = !!k && k.startTime > nowS;
  const capText = (v: string) => (tokenLike ? `${fmtWei(toTok(BigInt(v)), dec)} ${l.assetMeta?.symbol ?? ""}` : v);
  const winName = k?.window === 3600 ? "hour" : k?.window === 86400 ? "day" : k?.window === 604800 ? "week" : k?.window ? duration(k.window) : "";
  const limitLines = k ? [
    k.startTime > nowS ? `Opens ${new Date(k.startTime * 1000).toLocaleString()}` : null,
    k.maxPerBuyer !== "0" ? `Max ${capText(k.maxPerBuyer)} per wallet` : null,
    k.maxPerBuyerWindow !== "0" ? `${capText(k.maxPerBuyerWindow)} per wallet per ${winName}` : null,
    k.maxPerWindow !== "0" ? `${capText(k.maxPerWindow)} per ${winName}, all buyers` : null,
  ].filter(Boolean) as string[] : [];
  const capLine = (() => {
    if (!cap || cap === "loading" || capUnits == null) return null;
    const left = cap.windowEndsAt > nowS ? duration(cap.windowEndsAt - nowS) : null;
    if (notOpen) return `Opens in ${duration(k!.startTime - nowS)}.`;
    if (capUnits === 0n) return left ? `Limit reached. Resets in ${left}.` : "You've reached this listing's limit.";
    const when = !k?.window ? "" : winName === "day" ? " today" : ` this ${winName}`;
    return `You can buy up to ${capText(capUnits.toString())}${when}${left && k?.window ? `, resets in ${left}` : ""}.`;
  })();
  // vesting the buyer gets: a fresh schedule from the fill (listing vest) or what is left of a position
  const sched = (() => {
    if (l.vest) {
      const start = l.vest.start || nowS;
      const total = outTokens ?? remTok;
      return { start, cliff: l.vest.cliff, duration: l.vest.duration, total, fresh: !l.vest.start };
    }
    if (isVestSale && l.position) return { start: l.position.start, cliff: l.position.cliff, duration: l.position.duration, total: BigInt(l.position.remainingTokens), fresh: false };
    return null;
  })();
  const sDec = isVestSale ? l.position?.meta?.decimals ?? 0 : dec;
  const sSym = isVestSale ? l.position?.meta?.symbol ?? "" : l.assetMeta?.symbol ?? "";
  const minText = tokenLike ? `${fmtWei(rem > 0n ? (BigInt(l.minFill) * remTok) / rem : 0n, dec)} ${l.assetMeta?.symbol ?? ""}` : l.minFill;

  // the referrer is never the seller either (the escrows ignore both)
  // No ?ref in this browser: the referrer the server bound this buyer to (first touch, any page) still
  // gets its 20% on chain. EVM only - the binding is keyed by EVM address.
  const [bound, setBound] = useState<string | null>(null);
  useEffect(() => {
    if (c.family !== "evm" || !me || otcReferrer("evm", me)) { setBound(null); return; }
    let on = true;
    void fetchReferrerOf(me).then((r) => { if (on) setBound(r); }).catch(() => {});
    return () => { on = false; };
  }, [c.family, me]);
  const referrer = (() => { const r = otcReferrer(c.family, me) ?? (bound && me && bound.toLowerCase() !== me.toLowerCase() ? bound : undefined); return r && r.toLowerCase() !== l.seller.toLowerCase() ? r : undefined; })();
  const buy = async () => {
    if (!me) return w.connect(c);
    if (!units || !pay || tooSmall || short_ || overCap || notOpen || !Array.isArray(proof)) return;
    const minOut = outTokens != null ? (outTokens * 97n) / 100n : 0n;
    const ok = await run("buy", c, (s) =>
      c.family === "evm"
        ? evmFill(w.connector, c, me, BigInt(l.id), units, l.payToken, proof, l.vest ? 0n : minOut, s, referrer)
        : solFill(c, me, l.id, units, { price: l.price, expiry: l.expiry, vestDuration: l.vest?.duration ?? 0, terms: l.sol?.terms }, proof,
            l.kind === "SPL-VEST" ? BigInt(l.position?.remainingTokens ?? "0") : l.vest ? 0n : minOut, pay, s, referrer),
      l.vest || isVestSale ? "Bought. See Vesting." : "Bought.",
    );
    if (ok) { setDone(true); onDone(); }
  };
  const cancel = async () => {
    if (!me) return;
    const ok = await run("cancel", c, (s) => (c.family === "evm" ? evmCancel(w.connector, c, me, BigInt(l.id), s) : solCancel(c, me, l.id, s)), "Listing cancelled.");
    if (ok) { setDone(true); onDone(); }
  };

  const assetLink = explorerAddr(c, isVestSale ? l.position?.token ?? l.asset : l.asset);
  return (
    <div className="space-y-4">
      <div className="flex items-center gap-3">
        <Coin logo={assetLogo(l)} symbol={sym(l)} address={assetAddr(l)} size={44} square={kindLabel(l) === "NFT"} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[17px] font-semibold text-white">{amountText(l)}</div>
          <div className="flex flex-wrap items-center gap-x-2 text-[12px] text-mut">
            <span className="inline-flex items-center gap-1"><ChainLogo bare chainKey={LOGO_KEY[c.key] ?? c.key} size={15} />{c.label}</span>
            <a href={assetLink} target="_blank" rel="noreferrer" className="tap inline-flex items-center gap-0.5 font-mono hover:text-white">{short(isVestSale ? l.position?.token ?? l.asset : l.asset)}<ExternalLink size={10} /></a>
            <span>seller {short(l.seller)}</span>
          </div>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-2 text-[12px]">
        <Tile k="Price" v={<Pay raw={leftPrice(l)} l={l} size={12} />} />
        <Tile k="Ends" v={l.active ? untilText(l.expiry) : l.remaining === "0" ? "Closed" : "Expired"} />
        {tokenLike && <Tile k="Per unit" v={unitText(l)} />}
        {tokenLike && l.assetMeta?.supply && <Tile k="Of supply" v={fmtPct(pctOf(remTok, l.assetMeta.supply))} />}
        {BigInt(l.total) > 1n && <Tile k="Left" v={fmtPct(pctOf(rem, l.total))} />}
        {l.partialOk && <Tile k="Min fill" v={l.minFill === "1" ? "Any" : tokenLike ? `${fromRaw(rem > 0n ? (BigInt(l.minFill) * remTok) / rem : 0n, dec)} ${l.assetMeta?.symbol ?? ""}` : l.minFill} />}
      </div>

      {sched && <VestPreview s={sched} dec={sDec} sym={sSym} now={now} claimable={l.position ? BigInt(l.position.claimableTokens) : null} />}

      {limitLines.length > 0 && (
        <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-2 text-[12px]">
          <div className="mb-1 text-[11px] text-mut">Buying limits</div>
          <ul className="space-y-0.5 text-fg">{limitLines.map((x) => <li key={x}>{x}</li>)}</ul>
          {me && !mine && <p className={clsx("mt-1.5", capUnits === 0n || notOpen ? "text-warn" : "text-acc")}>{cap === "loading" ? "Checking your limit…" : capLine ?? ""}</p>}
        </div>
      )}

      {risk === "loading" || risk === undefined ? <div className="h-[58px] animate-pulse rounded-xl bg-white/[0.03]" /> : risk === "error" ? <p className="rounded-xl border border-white/[0.08] px-3 py-2.5 text-[12px] text-warn">Risk check unavailable. Treat as unverified.</p> : <RiskPanel r={risk} />}

      {l.active && !mine && !done && (
        <div className="space-y-3">
          {l.partialOk && (
            <AmountPicker
              value={amt} onChange={setAmt} max={capUnits != null ? toTok(capUnits) : tokenLike ? remTok : rem} decimals={tokenLike ? dec : 0} whole={!tokenLike}
              symbol={tokenLike ? l.assetMeta?.symbol ?? "" : "units"} logo={tokenLike ? l.assetMeta?.logo : undefined} address={l.asset}
              maxLabel={capUnits != null ? "Your limit" : "Available"} inputLabel="Amount to buy"
              error={tooSmall ? `Below the minimum fill of ${minText}.` : overCap ? `Over your limit of ${capText(capUnits!.toString())}.` : null}
              extra={!amt.trim() ? (capUnits != null && capUnits < rem ? "Empty buys your full limit." : "Empty buys everything left.") : undefined}
            />
          )}
          <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-1.5">
            <SumRow k={<>You receive{BigInt(l.total) > 1n && ofListing != null ? <span className="ml-1 text-[11px]">({fmtPct(ofListing)} of listing)</span> : null}</>} v={outTokens != null ? `${fmtWei(outTokens, dec)} ${l.assetMeta?.symbol ?? ""}${l.vest ? " (vesting)" : ""}` : l.kind === "ERC1155" && units ? `${units} × #${short(l.assetId, 6)}` : amountText(l)} />
            <SumRow k={<>UniPad fee {OTC_FEE_BPS / 100}%{referrer ? <span className="ml-1 text-[11px]">(20% to your referrer {short(referrer)})</span> : null}</>} v={fee != null ? <Pay raw={fee} l={l} size={12} /> : "-"} />
            <SumRow k="You pay" v={pay != null ? <Pay raw={pay} l={l} size={14} /> : "-"} strong />
            {me && <SumRow k="Your balance" v={payBal == null ? "-" : <span className={short_ ? "text-danger" : undefined}><Pay raw={payBal} l={l} size={12} /></span>} />}
          </div>
          {short_ && <p role="alert" className="text-[12px] text-danger">Not enough {l.payMeta.symbol} for this buy.</p>}
          {notAllowed && <p className="text-[12px] text-warn">Private deal: your wallet is not on the buyer list.</p>}
          {c.testnet && <p className="text-[11px] text-mut">Testnet: no real value.</p>}
          <button type="button" className="btn btn-primary btn-lg w-full" disabled={!!busy || (!!me && (!units || tooSmall || short_ || overCap || notOpen || !Array.isArray(proof)))} onClick={buy}>
            {busy === "buy" ? stage || "Working…" : !me ? (c.family === "evm" ? "Connect wallet" : "Connect Solana wallet") : proof === "loading" ? "Checking buyer list…" : short_ ? `Insufficient ${l.payMeta.symbol}` : tooSmall ? "Below minimum fill" : notOpen ? "Not open yet" : overCap ? (capUnits === 0n ? "Limit reached" : "Over your limit") : "Buy"}
          </button>
        </div>
      )}
      {mine && (l.remaining !== "0" || l.kind === "SPL") && !done && (
        <button type="button" className={l.remaining === "0" ? "btn btn-ghost w-full" : "btn btn-danger w-full"} disabled={!!busy} onClick={cancel}>
          {busy === "cancel" ? stage || "Working…" : l.remaining === "0" ? "Sold out: close and reclaim rent" : "Cancel listing"}
        </button>
      )}
      <LastTx last={last} />
    </div>
  );
}

/** What the buyer's vesting looks like: cliff, linear length, unlock per day / week, the first unlock,
 *  what is claimable now and when everything is free. All from the on-chain schedule. */
function VestPreview({ s, dec, sym, now, claimable }: { s: { start: number; cliff: number; duration: number; total: bigint; fresh: boolean }; dec: number; sym: string; now: number; claimable: bigint | null }) {
  const end = s.start + s.duration;
  const firstUnlock = s.start + s.cliff;
  const perDay = s.duration > 0 ? (s.total * 86_400n) / BigInt(s.duration) : 0n;
  // a resold position unlocks at the schedule's own rate (total / duration): before the cliff nothing
  // has vested, so what is left IS the total; after it, the unvested part over the time left
  const preCliff = now < firstUnlock;
  const perDayLeft = !s.fresh && claimable != null
    ? now >= end ? 0n : preCliff ? (s.total * 86_400n) / BigInt(Math.max(1, s.duration)) : ((s.total - claimable) * 86_400n) / BigInt(end - now)
    : perDay;
  const rate = s.fresh ? perDay : perDayLeft;
  const pct = s.duration > 0 ? Math.min(100, Math.max(0, ((now - s.start) / s.duration) * 100)) : 100;
  const date = (t: number) => new Date(t * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  const amt = (v: bigint) => `${fmtWei(v, dec)} ${sym}`;
  return (
    <div className="rounded-xl border border-acc/20 bg-acc/[0.04] px-3 py-2.5 text-[12px]">
      <div className="mb-2 flex items-center justify-between">
        <span className="text-[11px] text-mut">Your vesting</span>
        <span className="font-mono text-[11px] text-fg">{s.cliff ? `${duration(s.cliff)} cliff + ` : ""}{duration(s.duration)} linear</span>
      </div>
      {!s.fresh && (
        <div className="mb-2 h-1.5 overflow-hidden rounded-full bg-white/[0.07]" aria-label={`${pct.toFixed(0)}% of the schedule elapsed`}>
          <div className="h-full bg-acc/70" style={{ width: `${Math.max(1, pct)}%` }} />
        </div>
      )}
      <div className="grid gap-y-0.5">
        {s.duration >= 86_400 ? <SumRow k="Unlocks per day" v={amt(rate)} /> : <SumRow k="Unlocks per hour" v={amt(rate / 24n)} />}
        {s.duration >= 7 * 86_400 && <SumRow k="Per week" v={amt(rate * 7n)} />}
        <SumRow k="First unlock" v={s.fresh ? (s.cliff ? `${duration(s.cliff)} after buying` : "On purchase") : firstUnlock > now ? date(firstUnlock) : "Started"} />
        <SumRow k="Fully unlocked" v={s.fresh ? `${duration(s.duration)} after buying` : end > now ? date(end) : "Now"} />
        {claimable != null && <SumRow k="Claimable at buy" v={amt(claimable)} />}
        {s.cliff > 0 && (s.fresh || preCliff) && <SumRow k="At the cliff" v={amt((s.total * BigInt(s.cliff)) / BigInt(s.duration))} />}
      </div>
    </div>
  );
}

function Tile({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <div className={clsx("rounded-lg border border-white/[0.06] bg-white/[0.02] px-2.5 py-2")}>
      <div className="text-[11px] text-mut">{k}</div>
      <div className="truncate font-mono text-[12px] text-white">{v}</div>
    </div>
  );
}

/** Under a listing's amount: its size as % of the token's supply, what is left of it (or, on My
 *  deals, how much has sold) and the seller's current holding. "-" never appears here: a part
 *  that is unknown is left out. */
function SizeLine({ l, mine, held }: { l: OtcListingView; mine: boolean; held?: string | null }) {
  const tokenLike = l.kind === "ERC20" || l.kind === "SPL";
  const total = BigInt(l.total || "0");
  const rem = BigInt(l.remaining || "0");
  const supply = tokenLike ? l.assetMeta?.supply : l.kind.includes("VEST") ? null : null;
  const ofSupply = tokenLike && supply ? pctOf(BigInt(l.totalTokens || l.total), supply) : null;
  const left = total > 1n ? pctOf(rem, total) : null;
  const sold = left == null ? null : 100 - left;
  const heldPct = held != null && supply ? pctOf(BigInt(held), supply) : null;
  const parts: React.ReactNode[] = [];
  if (ofSupply != null) parts.push(<span key="s">{fmtPct(ofSupply)} of supply</span>);
  if (mine && sold != null) parts.push(<span key="d" className={sold > 0 ? "text-up" : undefined}>{fmtPct(sold)} sold</span>);
  else if (left != null && left < 100) parts.push(<span key="l">{fmtPct(left)} left</span>);
  if (mine && held != null && tokenLike) parts.push(<span key="h">you hold {fmtWei(BigInt(held), l.assetMeta?.decimals ?? 0)}{heldPct != null ? ` (${fmtPct(heldPct)})` : ""}</span>);
  if (!parts.length) return null;
  return (
    <span className="mt-1 flex flex-col gap-0.5">
      {left != null && left < 100 && (
        <span className="block h-1 w-28 overflow-hidden rounded-full bg-white/[0.07]" aria-hidden>
          <span className="block h-full bg-acc/70" style={{ width: `${Math.max(2, 100 - left)}%` }} />
        </span>
      )}
      <span className="flex flex-wrap gap-x-2 text-[11px] text-mut">{parts}</span>
    </span>
  );
}

/** My deals: the seller's current wallet balance of each listed token (one call per chain). */
function useHoldings(rows: OtcListingView[], addressOn: (c: ReturnType<typeof otcChain>) => string | null): Record<string, string | null> {
  const [out, setOut] = useState<Record<string, string | null>>({});
  const key = rows.map((l) => `${l.chain}:${l.asset}:${l.kind}`).sort().join("|");
  useEffect(() => {
    let live = true;
    const byChain = new Map<string, Set<string>>();
    for (const l of rows) {
      if (!(l.kind === "ERC20" || l.kind === "SPL")) continue;
      if (!byChain.has(l.chain)) byChain.set(l.chain, new Set());
      byChain.get(l.chain)!.add(l.asset);
    }
    Promise.all([...byChain].map(async ([chain, set]) => {
      const me = addressOn(otcChain(chain));
      if (!me) return [] as [string, string | null][];
      const j = await getJson<{ tokens: Record<string, string | null> }>(`/api/otc/balances?chain=${chain}&owner=${me}&tokens=${[...set].slice(0, 20).join(",")}`).catch(() => ({ tokens: {} as Record<string, string | null> }));
      return [...set].map((t) => [`${chain}:${t}`, j.tokens[t] ?? null] as [string, string | null]);
    })).then((res) => live && setOut(Object.fromEntries(res.flat())));
    return () => { live = false; };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return out;
}
