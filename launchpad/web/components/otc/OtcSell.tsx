"use client";
// Create a listing (rendered inside a Sheet): network, type, asset, amount, price, expiry; partial
// fills, a private buyer list and a vesting schedule sit behind "More options". The asset's risk
// grade loads as soon as the address is valid.
import { useEffect, useMemo, useState } from "react";
import { isAddress, type Hex } from "viem";
import { OTC_FEE_BPS, OTC_TRADE_CHAINS, otcChain, type OtcChain } from "@/lib/otc/config";
import { toRaw, fromRaw } from "@/lib/otc/format";
import { ZERO_ROOT, merkleRoot } from "@/lib/otc/merkle";
import { isSolAddress } from "@/lib/otc/b58";
import { SOL_PAY } from "@/lib/otc/solLayout";
import { withBase } from "@/lib/basePath";
import { evmList, evmSharesFor } from "@/lib/client/otc/evm";
import { solList } from "@/lib/client/otc/sol";
import { InfoTip } from "@/components/ui";
import { CaretDown } from "@/components/icons";
import { RiskPanel, type RiskReportView } from "./RiskPanel";
import { LastTx, getJson, useAct, useBalances, useOtcWallet } from "./shared";
import { Amount, AmountPicker, Coin, Field, Seg, SumRow, Toggle, pctOf } from "./ui";
import { fmtAmount, fmtPct, fmtWei } from "@/lib/format";
import { pairLogo } from "@/lib/pairLogos";
import { DurationSelect } from "@/components/DurationSelect";
import { CLIFF_PRESETS, daysText, type DurationValue } from "@/lib/duration";

type Kind = "token" | "erc721" | "erc1155" | "vest";
const DAY = 86_400;
const NATIVE = "0x0000000000000000000000000000000000000000";
const WINDOWS = [{ v: "3600", label: "Hour" }, { v: "86400", label: "Day" }, { v: "604800", label: "Week" }] as const;
const EXPIRY = [{ v: "0.0417", label: "1h" }, { v: "1", label: "1d" }, { v: "7", label: "7d" }, { v: "30", label: "30d" }, { v: "90", label: "90d" }] as const;

export interface SellPreset { chain: string; kind: "vest"; vestId: string; label: string }

export function OtcSell({ preset, onListed }: { preset?: SellPreset | null; onListed?: () => void }) {
  const w = useOtcWallet();
  const { busy, stage, run, last } = useAct();
  const [chainKey, setChainKey] = useState(preset?.chain ?? OTC_TRADE_CHAINS[0]?.key ?? "");
  const c = otcChain(chainKey) as OtcChain | undefined;
  const evm = c?.family === "evm";
  const [kind, setKind] = useState<Kind>(preset?.kind ?? "token");
  const [asset, setAsset] = useState("");
  const [tokenId, setTokenId] = useState(preset?.vestId ?? "");
  const [amount, setAmount] = useState("");
  // pay with: "native", a verified stable's address, or "other" (any token pasted by address)
  const [payPick, setPayPick] = useState("native");
  const [payOther, setPayOther] = useState("");
  const [otherMeta, setOtherMeta] = useState<{ symbol: string; decimals: number | null; name: string; logo: string } | null>(null);
  const [price, setPrice] = useState("");
  const [days, setDays] = useState("7");
  const [more, setMore] = useState(false);
  const [partial, setPartial] = useState(true); // most OTC sellers want to sell in pieces
  const [minFill, setMinFill] = useState("");
  const [privateList, setPrivateList] = useState("");
  const [vesting, setVesting] = useState(false);
  const [cliffPick, setCliffPick] = useState<DurationValue>({ kind: "preset", days: 0 });
  const [vdurPick, setVdurPick] = useState<DurationValue>({ kind: "preset", days: 90 });
  const cliff = daysText(cliffPick), vdur = daysText(vdurPick);
  // buying conditions (enforced on chain): opening time, per-wallet caps, release cap per window
  const [limits, setLimits] = useState(false);
  const [opensAt, setOpensAt] = useState("");
  const [capWallet, setCapWallet] = useState("");
  const [win, setWin] = useState("86400");
  const [capWalletWin, setCapWalletWin] = useState("");
  const [capWin, setCapWin] = useState("");
  const [meta, setMeta] = useState<{ symbol: string; decimals: number | null; name: string; logo?: string; supply?: string | null } | null>(null);
  const [risk, setRisk] = useState<RiskReportView | "loading" | null>(null);
  const [err, setErr] = useState("");

  useEffect(() => {
    if (preset) { setChainKey(preset.chain); setKind("vest"); setTokenId(preset.vestId); }
  }, [preset]);

  const a = asset.trim();
  const validAsset = !!c && (evm ? isAddress(a) : isSolAddress(a));
  useEffect(() => {
    setMeta(null);
    setRisk(null);
    if (!validAsset || kind === "vest") return;
    let live = true;
    getJson<{ meta: { symbol: string; decimals: number | null; name: string; logo?: string; supply?: string | null } }>(`/api/otc/token?chain=${chainKey}&address=${a}`).then((j) => live && setMeta(j.meta)).catch(() => {});
    setRisk("loading");
    const qs = new URLSearchParams({ chain: chainKey, address: a, ...(kind === "erc721" || kind === "erc1155" ? { kind: "nft" } : {}) });
    getJson<{ report: RiskReportView }>(`/api/otc/risk?${qs}`).then((j) => live && setRisk(j.report)).catch(() => live && setRisk(null));
    return () => { live = false; };
  }, [a, chainKey, validAsset, kind]);

  const po = payOther.trim();
  const validOther = !!c && (evm ? isAddress(po) : isSolAddress(po));
  useEffect(() => {
    setOtherMeta(null);
    if (payPick !== "other" || !validOther) return;
    let live = true;
    getJson<{ meta: { symbol: string; decimals: number | null; name: string; logo: string } }>(`/api/otc/token?chain=${chainKey}&address=${po}`).then((j) => live && setOtherMeta(j.meta)).catch(() => {});
    return () => { live = false; };
  }, [payPick, po, validOther, chainKey]);

  const nativeMeta = c ? (c.family === "evm" ? { address: NATIVE, symbol: c.native.symbol, decimals: c.native.decimals } : { address: SOL_PAY, symbol: "SOL", decimals: 9 }) : null;
  // Arc: the native coin IS USDC (0x3600 is its ERC-20 face), so it is not offered twice.
  const stables = (c?.stables ?? []).filter((x) => !(c?.family === "evm" && c.native.symbol === x.symbol));
  const payMeta = (() => {
    if (!c || !nativeMeta) return null;
    if (payPick === "native") return nativeMeta;
    if (payPick === "other") return validOther && otherMeta?.decimals != null ? { address: po, symbol: otherMeta.symbol, decimals: otherMeta.decimals } : null;
    const st = stables.find((x) => x.address === payPick);
    return st ? { address: st.address, symbol: st.symbol, decimals: st.decimals } : nativeMeta;
  })();
  const chip = (sym: string, address: string) => <span className="inline-flex items-center gap-1"><Coin logo={pairLogo(sym)} symbol={sym} address={address} size={14} />{sym}</span>;
  const payChoices = [
    { v: "native", label: nativeMeta ? chip(nativeMeta.symbol, nativeMeta.address) : "" },
    ...stables.map((x) => ({ v: x.address, label: chip(x.symbol, x.address) })),
    { v: "other", label: otherMeta && payPick === "other" ? <span className="inline-flex items-center gap-1"><Coin logo={otherMeta.logo} symbol={otherMeta.symbol} address={po} size={14} />{otherMeta.symbol}</span> : "Other" },
  ];

  const kinds: { v: Kind; label: string }[] = evm
    ? [{ v: "token", label: "Token / LP" }, { v: "erc721", label: "NFT" }, { v: "erc1155", label: "1155" }, { v: "vest", label: "Vesting" }]
    : [{ v: "token", label: "Token / NFT / LP" }, { v: "vest", label: "Vesting" }];

  const priceRaw = payMeta ? toRaw(price, payMeta.decimals) : null;
  // verified marks only for the native coin and configured stables (by address); a pasted token wears its own logo
  const payLogo = payPick === "other" ? otherMeta?.logo ?? "" : payMeta ? pairLogo(payMeta.symbol) : "";
  const fee = priceRaw ? (priceRaw * BigInt(OTC_FEE_BPS)) / 10_000n : null;
  const me = c ? w.addressOn(c) : null;

  // the seller's balance of what is being listed (token units, ERC-1155 units, or 1/0 for an ERC-721)
  const nftKey = evm && (kind === "erc721" || kind === "erc1155") && validAsset && /^\d+$/.test(tokenId.trim()) ? `${a}:${tokenId.trim()}` : "";
  const bals = useBalances(chainKey, me, kind === "token" && validAsset ? [a] : [], nftKey ? [nftKey] : [], last ? 1 : 0);
  const balRaw = (() => {
    const v = kind === "token" ? bals?.tokens[a] : nftKey ? bals?.nfts[nftKey] : undefined;
    return v == null ? null : BigInt(v);
  })();
  const dec = kind === "token" ? meta?.decimals ?? null : 0;
  const amountRaw = kind === "token" && dec != null ? toRaw(amount, dec) : kind === "erc1155" && /^\d+$/.test(amount.trim()) ? BigInt(amount.trim()) : null;
  const overBalance = amountRaw != null && balRaw != null && amountRaw > balRaw;
  const amountError = overBalance ? `Not enough ${meta?.symbol ?? "units"}: you hold ${kind === "erc1155" ? balRaw!.toString() : fmtWei(balRaw!, dec ?? 0)}.` : null;
  const ownsNft = kind === "erc721" && nftKey ? (balRaw == null ? null : balRaw > 0n) : null;
  // per-token price, for a quick sanity check against the market
  const unitPrice = (() => {
    if (!priceRaw || !payMeta || dec == null) return null;
    const amtTok = toRaw(amount, dec);
    if (!amtTok) return null;
    const u = (Number(priceRaw) / 10 ** payMeta.decimals) / (Number(amtTok) / 10 ** dec);
    return Number.isFinite(u) && u > 0 ? fmtAmount(u) : null;
  })();

  const canPartial = kind === "token" || kind === "erc1155";
  // what a buyer unlocks per day of a vesting listing, for the seller's own sanity check
  const perDay = (() => {
    const d = Number(vdur);
    if (!vesting || !(d > 0) || dec == null || !amountRaw) return null;
    return fmtAmount(Number(amountRaw) / 10 ** dec / d);
  })();

  const submit = async () => {
    setErr("");
    if (!c) return;
    if (!payMeta) return setErr(payPick === "other" ? "Paste the token you want to be paid in." : "Pick how you want to be paid.");
    if (!me) return w.connect(c);
    if (!priceRaw) return setErr(`Enter a price in ${payMeta.symbol}.`);
    if (payMeta.address.toLowerCase() === a.toLowerCase()) return setErr("Pick a different token to be paid in.");
    const d = Number(days);
    if (!(d > 0 && d <= 365)) return setErr("Expiry: up to 365 days.");
    const expiry = Math.floor(Date.now() / 1000) + Math.round(d * DAY);
    const vd = vesting ? Math.round(Number(vdur) * DAY) : 0;
    const vc = vesting ? Math.round(Number(cliff) * DAY) : 0;
    if (vesting && (!(vd > 0) || vc < 0 || vc > vd)) return setErr("Vesting: length > 0 and cliff ≤ length.");
    let root: Hex = ZERO_ROOT;
    const members = privateList.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
    if (members.length) {
      const bad = members.find((m) => (evm ? !isAddress(m) : !isSolAddress(m)));
      if (bad) return setErr(`${bad.slice(0, 18)}… is not a valid address.`);
      root = merkleRoot(evm ? "evm" : "solana", members);
      const r = await fetch(withBase("/api/otc/allowlist"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ family: evm ? "evm" : "solana", members }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok || String(j.root).toLowerCase() !== root.toLowerCase()) return setErr(j.error || "Could not save the buyer list. Nothing was listed.");
    }
    if (kind === "vest") {
      if (!tokenId.trim()) return setErr("Pick a vesting position from the Vesting tab.");
    } else if (!validAsset) return setErr("Paste a valid address.");
    let amt = 1n;
    if (kind === "token" || kind === "erc1155") {
      if (dec == null) return setErr("Could not read the token. Check the address and network.");
      if (!amountRaw) return setErr("Enter the amount to sell.");
      if (overBalance) return setErr(amountError ?? "Not enough balance.");
      amt = amountRaw;
    }
    if ((kind === "erc721" || kind === "erc1155") && !/^\d+$/.test(tokenId.trim())) return setErr("Enter the token id.");
    let minRaw = 0n;
    if (partial && minFill.trim()) {
      const m = kind === "erc1155" ? (/^\d+$/.test(minFill.trim()) ? BigInt(minFill.trim()) : null) : toRaw(minFill, dec ?? 0);
      if (!m) return setErr("Minimum fill must be a positive amount.");
      minRaw = m;
    }
    let conditions: { startTime: number; window: number; maxPerBuyer: bigint; maxPerBuyerWindow: bigint; maxPerWindow: bigint } | undefined;
    if (limits && canPartial) {
      const cap = (v: string, what: string): bigint | null | false => {
        if (!v.trim()) return null;
        const r = kind === "erc1155" ? (/^\d+$/.test(v.trim()) ? BigInt(v.trim()) : null) : toRaw(v, dec ?? 0);
        if (!r) { setErr(`${what} must be a positive amount.`); return false; }
        if (r > amt) { setErr(`${what} is more than the listing.`); return false; }
        return r;
      };
      const mw = cap(capWallet, "Max per wallet"); if (mw === false) return;
      const mww = cap(capWalletWin, "Max per wallet per window"); if (mww === false) return;
      const mwin = cap(capWin, "Max sold per window"); if (mwin === false) return;
      let start = 0;
      if (opensAt) {
        start = Math.floor(new Date(opensAt).getTime() / 1000);
        if (!(start > 0)) return setErr("Pick when the sale opens.");
        if (start >= expiry) return setErr("The sale must open before it expires.");
      }
      if (mw && mww && mww > mw) return setErr("Per-window cap can't be above the per-wallet cap.");
      const window = mww || mwin ? Number(win) : 0;
      if (start || window || mw) conditions = { startTime: start, window, maxPerBuyer: mw ?? 0n, maxPerBuyerWindow: mww ?? 0n, maxPerWindow: mwin ?? 0n };
    }
    const tx = await run("list", c, async (s) => {
      if (c.family === "evm") {
        if (kind === "token" && minRaw > 0n) minRaw = await evmSharesFor(w.connector, c, a, minRaw);
        return evmList(w.connector, c, me, {
          kind: kind === "token" ? "ERC20" : kind === "erc721" ? "ERC721" : kind === "erc1155" ? "ERC1155" : "VEST",
          asset: kind === "vest" ? c.otc!.address : a, assetId: kind === "token" ? 0n : BigInt(tokenId.trim() || "0"),
          amount: amt, payToken: payMeta.address, price: priceRaw, minFill: minRaw, partialOk: partial, expiry,
          buyerRoot: root, vestStart: 0, vestCliff: vc, vestDuration: vd, conditions,
        }, s);
      }
      return solList(c, me, {
        kind: kind === "vest" ? 1 : 0, amount: kind === "vest" ? 0n : amt, mint: a, vest: kind === "vest" ? tokenId.trim() : undefined,
        payMint: payMeta.address, price: priceRaw, minFill: minRaw, partialOk: partial, expiry, buyerRoot: root, vestStart: 0, vestCliff: vc, vestDuration: vd,
        ...(conditions ?? {}),
      }, s);
    }, "Listed.");
    if (tx) onListed?.();
  };

  if (!OTC_TRADE_CHAINS.length) return <p className="text-[13px] text-mut">Not deployed on any network yet.</p>;

  return (
    <div className="space-y-3.5">
      <div className="grid gap-2 sm:grid-cols-2">
        <Field label="Network">
          <select className="input w-full" value={chainKey} onChange={(e) => { setChainKey(e.target.value); setKind("token"); setPayPick("native"); setPayOther(""); setAsset(""); }}>
            {OTC_TRADE_CHAINS.map((x) => <option key={x.key} value={x.key}>{x.label}</option>)}
          </select>
        </Field>
        <Field label="Expires in">
          <Seg<string> label="Expiry" size="sm" value={days} onChange={setDays} options={EXPIRY.map((e) => ({ v: e.v, label: e.label }))} />
        </Field>
      </div>

      <Field label="Selling">
        <Seg label="Asset type" value={kind} onChange={setKind} options={kinds} />
      </Field>

      {kind === "vest" ? (
        <Field label="Vesting position" hint={preset?.label}>
          <input className="input w-full font-mono" value={tokenId} onChange={(e) => setTokenId(e.target.value)} placeholder={evm ? "Vest id" : "Vest account"} />
        </Field>
      ) : (
        <>
          <Field label={kind === "token" ? (evm ? "Token or LP address" : "Mint address") : "Collection address"} hint={meta ? <span className="inline-flex items-center gap-1"><Coin logo={meta.logo} symbol={meta.symbol} address={a} size={14} />{meta.symbol}{meta.name && meta.name !== meta.symbol ? ` · ${meta.name}` : ""}</span> : undefined}>
            <input className="input w-full font-mono" value={asset} onChange={(e) => setAsset(e.target.value)} placeholder={evm ? "0x…" : "Mint"} spellCheck={false} />
          </Field>
          {(kind === "erc721" || kind === "erc1155") && (
            <Field label="Token id" hint={ownsNft === true ? <span className="text-up">In your wallet</span> : ownsNft === false ? <span className="text-warn">Not in your wallet</span> : undefined}>
              <input className="input w-full font-mono" inputMode="numeric" value={tokenId} onChange={(e) => setTokenId(e.target.value)} />
            </Field>
          )}
          {(kind === "token" || kind === "erc1155") && (
            <AmountPicker
              value={amount} onChange={setAmount} max={me ? balRaw : null} decimals={dec ?? 0} whole={kind === "erc1155"}
              symbol={kind === "erc1155" ? "units" : meta?.symbol ?? ""} logo={kind === "token" ? meta?.logo : undefined} address={a}
              maxLabel={me ? "Balance" : "Connect to see balance"} error={amountError}
              extra={kind === "token" && meta?.supply ? [
                amountRaw ? `Listing ${fmtPct(pctOf(amountRaw, meta.supply))} of supply` : null,
                balRaw != null ? `you hold ${fmtPct(pctOf(balRaw, meta.supply))}` : null,
              ].filter(Boolean).join(" · ") || undefined : undefined}
            />
          )}
        </>
      )}

      <Field label={kind === "token" ? "Price for the whole amount" : "Price"} hint={kind === "token" && unitPrice != null && payMeta ? `${unitPrice} ${payMeta.symbol} per ${meta?.symbol ?? "token"}` : undefined}>
        <div className="flex items-center gap-2 rounded-[10px] border border-white/[0.09] bg-black/30 pl-3 pr-1 focus-within:border-acc/50">
          <input className="h-10 w-full min-w-0 bg-transparent font-mono text-[14px] text-white outline-none" inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} placeholder="0.0" />
          <span className="shrink-0 pr-2 text-[12px] text-mut">{payMeta?.symbol ?? ""}</span>
        </div>
      </Field>
      <Field label="Paid in">
        <Seg<string> label="Paid in" size="sm" value={payPick} onChange={setPayPick} options={payChoices} />
        {payPick === "other" && (
          <div className="mt-2 flex items-center gap-2 rounded-[10px] border border-white/[0.09] bg-black/30 px-3 focus-within:border-acc/50">
            {otherMeta && <Coin logo={otherMeta.logo} symbol={otherMeta.symbol} address={po} size={18} />}
            <input className="h-10 w-full min-w-0 bg-transparent font-mono text-[13px] text-white outline-none placeholder:text-mut/60" value={payOther} onChange={(e) => setPayOther(e.target.value)} placeholder={evm ? "Token address (0x…)" : "Token mint"} spellCheck={false} aria-label="Pay token address" />
            {otherMeta && <span className="shrink-0 text-[12px] text-fg">{otherMeta.symbol}</span>}
          </div>
        )}
      </Field>

      <div className="rounded-xl border border-white/[0.06]">
        <button type="button" onClick={() => setMore(!more)} aria-expanded={more} className="flex w-full items-center justify-between px-3 py-2.5 text-[13px] text-fg">
          <span>More options{(partial || vesting || privateList.trim() || limits) && <span className="ml-2 text-[11px] text-acc">{[partial && "partial", vesting && "vesting", limits && canPartial && "limits", privateList.trim() && "private"].filter(Boolean).join(" · ")}</span>}</span>
          <CaretDown size={14} className={more ? "rotate-180 text-mut transition" : "text-mut transition"} />
        </button>
        {more && (
          <div className="space-y-2 border-t border-white/[0.06] px-3 py-2.5">
            {canPartial && <Toggle checked={partial} onChange={setPartial} label="Partial fills" />}
            {canPartial && partial && (
              <Field label="Minimum fill (optional)"><input className="input w-full font-mono" inputMode="decimal" value={minFill} onChange={(e) => setMinFill(e.target.value)} /></Field>
            )}
            {kind === "token" && <Toggle checked={vesting} onChange={setVesting} label={<span className="inline-flex items-center gap-1.5">Buyer vests <InfoTip text="Each purchase unlocks after the cliff, then linearly. Tokens stay in escrow until released to the buyer." /></span>} />}
            {kind === "token" && vesting && (
              <div className="grid grid-cols-2 gap-2">
                <Field label="Cliff"><DurationSelect label="Vesting cliff" value={cliffPick} onChange={setCliffPick} allowNone presets={CLIFF_PRESETS} custom="days" summary="length" /></Field>
                <Field label="Length"><DurationSelect label="Vesting length" value={vdurPick} onChange={setVdurPick} custom="days" summary="length" /></Field>
                {perDay && <p className="col-span-2 text-[11px] text-mut">Buyers unlock {perDay} {meta?.symbol ?? ""} per day of the whole amount{Number(cliff) > 0 ? `, starting after the ${cliff}-day cliff` : ""}.</p>}
              </div>
            )}
            {canPartial && <Toggle checked={limits} onChange={setLimits} label={<span className="inline-flex items-center gap-1.5">Buying limits <InfoTip text="Enforced by the contract: when the sale opens, how much one wallet can buy, and how much can sell per hour, day or week." /></span>} />}
            {canPartial && limits && (
              <div className="space-y-2">
                <div className="grid gap-2 sm:grid-cols-2">
                  <Field label="Opens at (optional)"><input type="datetime-local" className="input w-full" value={opensAt} onChange={(e) => setOpensAt(e.target.value)} /></Field>
                  <Field label="Max per wallet"><input className="input w-full font-mono" inputMode="decimal" value={capWallet} onChange={(e) => setCapWallet(e.target.value)} placeholder="No limit" /></Field>
                </div>
                <Field label="Window"><Seg<string> label="Limit window" size="sm" value={win} onChange={setWin} options={WINDOWS.map((x) => ({ v: x.v, label: x.label }))} /></Field>
                <div className="grid gap-2 sm:grid-cols-2">
                  <Field label="Per wallet per window"><input className="input w-full font-mono" inputMode="decimal" value={capWalletWin} onChange={(e) => setCapWalletWin(e.target.value)} placeholder="No limit" /></Field>
                  <Field label="All buyers per window"><input className="input w-full font-mono" inputMode="decimal" value={capWin} onChange={(e) => setCapWin(e.target.value)} placeholder="No limit" /></Field>
                </div>
              </div>
            )}
            <Field label="Private buyers (optional)" hint="one address per line">
              <textarea className="input min-h-[60px] w-full font-mono text-[12px]" value={privateList} onChange={(e) => setPrivateList(e.target.value)} spellCheck={false} />
            </Field>
          </div>
        )}
      </div>

      {risk === "loading" ? <div className="h-[58px] animate-pulse rounded-xl bg-white/[0.03]" /> : risk ? <RiskPanel r={risk} /> : null}

      <div className="rounded-xl border border-white/[0.06] bg-white/[0.02] px-3 py-1.5">
        <SumRow k="Buyer pays" v={priceRaw && payMeta ? <Amount text={fromRaw(priceRaw, payMeta.decimals, 6)} logo={payLogo} symbol={payMeta.symbol} address={payMeta.address} /> : "-"} />
        <SumRow k={<span className="inline-flex items-center gap-1">UniPad fee {OTC_FEE_BPS / 100}% <InfoTip text="Taken from the buyer's payment at fill. Listing and cancelling are free." /></span>} v={fee != null && payMeta ? <Amount text={fromRaw(fee, payMeta.decimals, 6)} logo={payLogo} symbol={payMeta.symbol} address={payMeta.address} /> : "-"} />
        <SumRow k="You get" v={priceRaw && fee != null && payMeta ? <Amount text={fromRaw(priceRaw - fee, payMeta.decimals, 6)} logo={payLogo} symbol={payMeta.symbol} address={payMeta.address} /> : "-"} strong />
      </div>
      {err && <p role="alert" className="text-[12px] text-danger">{err}</p>}
      <button type="button" className="btn btn-primary btn-lg w-full" disabled={!!busy || overBalance || ownsNft === false} onClick={submit}>{busy ? stage || "Working…" : !me ? "Connect wallet" : overBalance ? "Insufficient balance" : ownsNft === false ? "Not in your wallet" : "List for sale"}</button>
      <p className="text-center text-[11px] text-mut">Held in escrow with no admin key until sold or cancelled.{c?.testnet ? " Testnet." : ""}</p>
      <LastTx last={last} />
    </div>
  );
}
