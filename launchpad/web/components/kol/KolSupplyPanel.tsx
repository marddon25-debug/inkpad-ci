"use client";
// KOL supply deals on a token's page (rules: lib/kolSupply.ts, server: lib/server/kolSupply.ts).
// Everyone sees the budget, every deal and the escrow ledger once a budget exists; the deployer,
// an approved KOL and the platform operator each get their own controls. Every surface carries
// the paid-promotion line and the custody note in full.
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useAccount } from "wagmi";
import { signMessage } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { shortAddr } from "@/lib/format";
import { useWallets } from "@/lib/client/wallets/useWallets";
import { loadKolMine } from "@/lib/client/kol";
import { useToast } from "../Toast";
import { ExternalLink, Info } from "../icons";
import {
  CUSTODY_NOTE, KOL_SUPPLY_ON, MAX_CAP_BPS, MAX_CLIFF_DAYS, MAX_DEAL_BPS, MAX_TRANCHE_DAYS, RULES, SUPPLY_PROMO, approveMessage, dealActionMessage, fmtRaw, normHandleSupply, normReason,
  normTerms, normVesting, offerMessage, pct, refundRequestMessage, refundRecordMessage, budgetMessage, toRaw, familyOfChain, isAddrFor, sameAddr, txKey,
  type DealAction, type DealView, type Vesting,
} from "@/lib/kolSupply";
import { DurationSelect } from "@/components/DurationSelect";
import { CLIFF_PRESETS, TRANCHE_PRESETS, daysText, valueFromDays, type DurationValue } from "@/lib/duration";
import { actOnDeal, askRefund, loadSupply, recordDeposit, recordRefund, saveBudget, sendOffer, sendToken, signDeployer, txUrl, type Sig, type SupplyView } from "@/lib/client/kolSupply";

const TONE: Record<string, string> = {
  offered: "chip-mut", approved: "chip-warn", posted: "chip-warn", verified: "chip-ok", paid: "chip-ok",
  declined: "chip-bad", withdrawn: "chip-mut", rejected: "chip-bad", cancelled: "chip-bad",
};
const DONE: Record<DealAction, string> = {
  approve: "Deal approved", decline: "Deal declined", withdraw: "Offer withdrawn", post: "Post submitted", cancel: "Deal cancelled",
  verify: "Post verified", reject: "Post rejected", release: "Tranche released",
};
const utc = (s: number | null | undefined) => (s ? new Date(s * 1000).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "-");
const toBps = (v: string) => Math.round(Number(v) * 100);
const nowSec = () => Math.floor(Date.now() / 1000);
const errText = (e: unknown) => (e as { shortMessage?: string; message?: string })?.shortMessage ?? (e as Error)?.message ?? "Failed";

/** `connected`: the page's own wallet on the token's chain, when it has one (the Solana market keeps
 *  its own Wallet Standard connection; the site wallet hub is the fallback). */
export function KolSupplyPanel(props: { chain: string; token: string; creator: string; connected?: string }) {
  return KOL_SUPPLY_ON ? <Panel {...props} /> : null;
}

function Panel({ chain, token, creator, connected }: { chain: string; token: string; creator: string; connected?: string }) {
  const { address } = useAccount();
  const wallets = useWallets();
  const toast = useToast();
  const family = familyOfChain(chain);
  const evm = family === "evm";
  const famName = family === "solana" ? "Solana" : "Starknet";
  const [v, setV] = useState<SupplyView | null>(null);
  const [busy, setBusy] = useState("");
  const [field, setField] = useState<Record<string, string>>({});
  const set = (k: string) => (e: { target: { value: string } }) => setField((f) => ({ ...f, [k]: e.target.value }));
  // The two vesting times are dropdowns; picks held here so a half-typed custom count is never
  // snapped back to a preset. Until touched they show the saved budget (or the 7-day default).
  const [pick, setPick] = useState<{ cliff?: DurationValue; every?: DurationValue }>({});
  const pickOf = (k: "cliff" | "every", saved: number, r: { minDays: number; maxDays: number; allowNone?: boolean }) => pick[k] ?? valueFromDays(saved, { ...r, presets: k === "cliff" ? CLIFF_PRESETS : TRANCHE_PRESETS });
  const setPickOf = (k: "cliff" | "every") => (v: DurationValue) => { setPick((p) => ({ ...p, [k]: v })); setField((f) => ({ ...f, [k]: daysText(v) })); };

  const refresh = useCallback(() => loadSupply(chain, token).then(setV).catch(() => setV(null)), [chain, token]);
  useEffect(() => { refresh(); }, [refresh]);
  // An EVM offer is paid to the KOL's payout on file at the desk, and that address is in the
  // signed offer: read it once the wallet is known.
  useEffect(() => {
    if (!evm || !address) return;
    loadKolMine(address).then((m) => setField((f) => ({ ...f, deskPayout: m.application?.status === "approved" ? m.application.payout : "" }))).catch(() => {});
  }, [evm, address]);

  const me = address?.toLowerCase() ?? "";
  const b = v?.budget ?? null;
  // The deployer signs with the token's own chain wallet; KOLs and the operator with EVM wallets.
  const deployerAddr = evm ? address ?? "" : (connected || wallets[family] || "");
  const isDeployer = !!deployerAddr && isAddrFor(family, deployerAddr) && sameAddr(family, deployerAddr, b?.creator ?? creator);
  const isOwner = !!me && !!v?.owner && me === v.owner.toLowerCase();
  // Sending straight from the escrow wallet in this browser: EVM only (elsewhere, paste the tx).
  const isEscrow = evm && !!me && !!b && me === b.escrow.toLowerCase();
  const amt = (raw: string) => (b ? `${fmtRaw(raw, b.decimals)} ${b.symbol}` : raw);
  const txLink = (h: string, label = "tx") => {
    const u = txUrl(chain, h);
    return u ? <a href={u} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-acc hover:underline">{label} <ExternalLink size={10} /></a> : <span className="num">{h.slice(0, 10)}…</span>;
  };
  const signAsDeployer = (text: string): Promise<Sig> =>
    evm ? signMessage(wagmiConfig, { message: text }) : signDeployer(family, b?.creator ?? creator, text);

  const run = async (key: string, f: () => Promise<unknown>, ok: string) => {
    setBusy(key);
    try {
      const r = await f();
      if (r && typeof r === "object" && "deals" in (r as object)) setV((cur) => ({ ...(r as SupplyView), owner: cur?.owner ?? "" }));
      else await refresh();
      toast({ kind: "ok", text: ok });
    } catch (e) {
      toast({ kind: "err", text: errText(e) });
    } finally {
      setBusy("");
    }
  };

  // --- deployer ---
  const vesting: Vesting = normVesting({ cliffDays: Number(field.cliff ?? b?.vesting.cliffDays ?? 7), tranches: Number(field.tranches ?? b?.vesting.tranches ?? 1), trancheDays: Number(field.every ?? b?.vesting.trancheDays ?? 7) });
  const saveBudgetNow = (open: boolean) => run("budget", async () => {
    const perDealBps = toBps(field.perDeal ?? (b ? String(b.perDealBps / 100) : "0.5"));
    const capBps = toBps(field.cap ?? (b ? String(b.capBps / 100) : "2"));
    const issuedAt = nowSec();
    const signature = await signAsDeployer(budgetMessage({ chain, token, perDealBps, capBps, vesting, open, issuedAt }));
    return saveBudget({ chain, token, perDealBps, capBps, vesting, open, issuedAt, signature });
  }, "Budget saved");

  const deposit = () => run("deposit", async () => {
    if (!b) throw new Error("Set a budget first.");
    let hash = (field.depositTx ?? "").trim();
    if (!hash && !evm) throw new Error(`Send the ${b.symbol} from your ${famName} wallet to the escrow address, then paste the transaction.`);
    if (!hash) {
      const raw = toRaw(field.deposit ?? "", b.decimals);
      if (!raw || raw <= 0n) throw new Error("Enter an amount to deposit.");
      hash = await sendToken(chain, b.token, b.creator, b.escrow, raw);
      setField((f) => ({ ...f, depositTx: hash })); // the tokens moved: keep the hash so recording can be retried
    }
    const r = await recordDeposit(chain, b.token, hash);
    setField((f) => ({ ...f, depositTx: "", deposit: "" }));
    return r;
  }, "Deposit recorded");

  const refundAsk = () => run("refund", async () => {
    if (!b) throw new Error("no budget");
    const raw = toRaw(field.refund ?? "", b.decimals);
    if (!raw || raw <= 0n) throw new Error("Enter an amount.");
    const issuedAt = nowSec();
    const signature = await signAsDeployer(refundRequestMessage(b.id, raw.toString(), issuedAt));
    return askRefund({ budgetId: b.id, amount: raw.toString(), issuedAt, signature });
  }, "Refund requested");

  // --- KOL ---
  const offerNow = () => run("offer", async () => {
    if (!b || !address) throw new Error("Connect your KOL wallet.");
    const handle = normHandleSupply(field.handle);
    const terms = normTerms(field.terms);
    const bps = toBps(field.share ?? "");
    const issuedAt = nowSec();
    // EVM: paid to the payout on file at the desk (the server fills it in and signs it the same way).
    const payout = evm ? (field.deskPayout ?? "") : (field.payout ?? "").trim();
    if (!evm && !isAddrFor(family, payout)) throw new Error(`Give the ${famName} address to be paid at.`);
    if (evm && !payout) throw new Error("Your desk payout address could not be read. Reload and try again.");
    const signature = await signMessage(wagmiConfig, { message: offerMessage({ budgetId: b.id, kol: address, payout, handle, bps, terms, issuedAt }) });
    return sendOffer({ budgetId: b.id, kol: address, payout: evm ? undefined : payout, handle, bps, terms, issuedAt, signature });
  }, "Offer sent to the deployer");

  // --- any party: one signed deal action ---
  const act = (d: DealView, action: DealAction, detail = "") => run(`${d.id}:${action}`, async () => {
    if (!b) throw new Error("no budget");
    if (!address && !(isDeployer && (action === "approve" || action === "decline" || action === "cancel"))) throw new Error("Connect your EVM wallet.");
    let det = detail;
    if (action === "release" && !det && isEscrow) {
      // The operator is connected AS the escrow wallet: send the tranche, then record it.
      const next = d.tranches[d.releases.length];
      det = await sendToken(chain, b.token, b.escrow, d.payout, BigInt(next.amount));
      setField((f) => ({ ...f, [`rel:${d.id}`]: det }));
    }
    if (action === "verify") det = d.post?.url ?? "";
    if (action === "reject" || action === "cancel" || action === "decline") det = normReason(det);
    if (action === "release") det = txKey(family, det.trim());
    const message = action === "approve" ? approveMessage(d, b.symbol) : dealActionMessage(action, d.id, det);
    // Approve / decline / a deployer's cancel come from the deployer's own chain wallet.
    const asDeployer = action === "approve" || action === "decline" || (action === "cancel" && isDeployer && !isOwner);
    const signature = asDeployer ? await signAsDeployer(message) : await signMessage(wagmiConfig, { message });
    return actOnDeal({ id: d.id, act: action, signer: asDeployer ? deployerAddr : address ?? "", signature, detail: det });
  }, DONE[action]);

  const refundPay = (rid: string, amount: string) => run(`refund:${rid}`, async () => {
    if (!address || !b) throw new Error("Connect the owner wallet.");
    let tx = (field[`rf:${rid}`] ?? "").trim();
    if (!tx && isEscrow) tx = await sendToken(chain, b.token, b.escrow, b.creator, BigInt(amount));
    tx = txKey(family, tx);
    const signature = await signMessage(wagmiConfig, { message: refundRecordMessage(b.id, rid, tx) });
    return recordRefund({ budgetId: b.id, refundId: rid, txHash: tx, owner: address, signature });
  }, "Refund recorded");

  const myDeal = useMemo(() => (me ? v?.deals.find((d) => d.kol.toLowerCase() === me && ["offered", "approved", "posted", "verified"].includes(d.status)) : undefined), [v, me]);

  if (!v) return null;
  if (!b && !isDeployer) return null; // nothing to show until the deployer sets a budget

  // Normal viewers (not the deployer, the owner, an approved KOL or a party to a deal) get the
  // DISCLOSURE only: who is paid, how much, and their posts. Controls and the ledger are for the
  // parties. The disclosure itself is never hidden: buyers are who it is for.
  const isParty = isDeployer || isOwner || !!field.deskPayout || (!!me && v.deals.some((d) => d.kol.toLowerCase() === me));
  if (!isParty && b) {
    const paid = v.deals.filter((d) => ["approved", "posted", "verified", "paid"].includes(d.status));
    if (!paid.length) return null;
    return (
      <div className="glass p-4" id="kol-supply">
        <div className="flex items-start gap-2 rounded-xl border border-warn/40 bg-warn/10 px-3 py-2 text-warn">
          <Info size={13} className="mt-0.5 shrink-0" />
          <p className="text-xs font-semibold leading-snug">{SUPPLY_PROMO}</p>
        </div>
        <ul className="mt-2 space-y-1 text-[12px]">
          {paid.map((d) => (
            <li key={d.id} className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-fg">{d.handle} <span className="font-normal text-mut">{pct(d.bps)} of supply{d.vesting.cliffDays ? `, ${d.vesting.cliffDays}d cliff` : ""}</span></span>
              {d.post && <a href={d.post.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-acc hover:underline">post <ExternalLink size={10} /></a>}
            </li>
          ))}
        </ul>
      </div>
    );
  }

  const l = v.ledger;
  return (
    <div className="glass p-4" id="kol-supply">
      <div className="flex items-center justify-between gap-3">
        <span className="label">KOL deals (paid in supply)</span>
        <span className="flex items-center gap-2">
          {b && <span className={b.open ? "chip-ok" : "chip-mut"}>{b.open ? "taking offers" : "closed"}</span>}
          <Link href="/kol" className="text-[12px] text-acc hover:underline">KOL desk</Link>
        </span>
      </div>

      <div className="mt-3 flex items-start gap-2 rounded-xl border border-warn/40 bg-warn/10 px-3 py-2 text-warn">
        <Info size={13} className="mt-0.5 shrink-0" />
        <p className="text-xs font-semibold leading-snug">{SUPPLY_PROMO}</p>
      </div>
      <p className="mt-2 text-[11px] leading-snug text-mut">{CUSTODY_NOTE}</p>

      {b && l && (
        <div className="mt-3 grid grid-cols-2 gap-x-3 gap-y-1 text-[12px]">
          <span className="text-mut">Per deal</span><span className="num text-right">up to {pct(b.perDealBps)}</span>
          <span className="text-mut">Total cap</span><span className="num text-right">{pct(b.capBps)} ({amt(l.capRaw)})</span>
          <span className="text-mut">Vesting</span><span className="num text-right">{b.vesting.cliffDays}d cliff, {b.vesting.tranches}× every {b.vesting.trancheDays}d</span>
          <span className="text-mut">Committed</span><span className="num text-right">{amt(l.committed)}</span>
          <span className="text-mut">In escrow</span><span className="num text-right">{amt(l.balance)}</span>
          <span className="text-mut">Released to KOLs</span><span className="num text-right">{amt(l.released)}</span>
          <span className="text-mut">Returned to creator</span><span className="num text-right">{amt(l.refunded)}</span>
          {BigInt(l.shortfall) > 0n && (<><span className="text-warn">Deposit needed</span><span className="num text-right text-warn">{amt(l.shortfall)}</span></>)}
          <span className="text-mut">Escrow wallet</span><span className="num text-right">{evm ? shortAddr(b.escrow) : `${b.escrow.slice(0, 6)}…${b.escrow.slice(-4)}`}</span>
        </div>
      )}

      {/* deals */}
      {v.deals.map((d) => (
        <div key={d.id} className="mt-3 rounded-xl border border-white/10 bg-black/20 p-3 text-[12px]">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold text-fg">{d.handle} <span className="text-mut">{pct(d.bps)} = {amt(d.amount)}</span></span>
            <span className={TONE[d.status] ?? "chip-mut"}>{d.status}</span>
          </div>
          <p className="mt-1 whitespace-pre-wrap text-mut">{d.terms}</p>
          <p className="mt-1 text-mut">Paid to {shortAddr(d.payout)}{d.status === "approved" && (d.secured ? " · escrow covers it" : " · waiting for the deposit")}</p>
          {d.post && <p className="mt-1"><a href={d.post.url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-acc hover:underline">the post <ExternalLink size={10} /></a></p>}
          {d.reason && <p className="mt-1 text-warn">{d.reason}</p>}
          {d.verifiedAt && (
            <ul className="mt-1 space-y-0.5">
              {d.tranches.map((t, i) => (
                <li key={i} className="flex justify-between gap-2"><span className="text-mut">Tranche {i + 1}: {amt(t.amount)}</span><span>{t.released ? txLink(t.released.txHash, "released") : `unlocks ${utc(t.unlockAt)}`}</span></li>
              ))}
            </ul>
          )}

          <div className="mt-2 flex flex-wrap gap-2">
            {isDeployer && d.status === "offered" && (<>
              <button type="button" disabled={!!busy} className="btn-primary btn-sm" onClick={() => act(d, "approve")}>Approve deal (sign)</button>
              <button type="button" disabled={!!busy} className="btn-ghost btn-sm" onClick={() => act(d, "decline")}>Decline</button>
            </>)}
            {isDeployer && d.status === "approved" && <button type="button" disabled={!!busy} className="btn-ghost btn-sm" onClick={() => act(d, "cancel")}>Cancel deal</button>}
            {me === d.kol.toLowerCase() && d.status === "offered" && <button type="button" disabled={!!busy} className="btn-ghost btn-sm" onClick={() => act(d, "withdraw")}>Withdraw offer</button>}
            {me === d.kol.toLowerCase() && d.status === "approved" && d.secured && (<>
              <input className="input flex-1" placeholder="https://x.com/you/status/… (must say paid promotion)" value={field[`post:${d.id}`] ?? ""} onChange={set(`post:${d.id}`)} />
              <button type="button" disabled={!!busy} className="btn-primary btn-sm" onClick={() => act(d, "post", (field[`post:${d.id}`] ?? "").trim())}>Submit post</button>
            </>)}
            {isOwner && d.status === "posted" && (<>
              <button type="button" disabled={!!busy} className="btn-primary btn-sm" onClick={() => act(d, "verify")}>Verify (post is live + disclosed)</button>
              <input className="input flex-1" placeholder="reason for rejecting" value={field[`rj:${d.id}`] ?? ""} onChange={set(`rj:${d.id}`)} />
              <button type="button" disabled={!!busy} className="btn-ghost btn-sm" onClick={() => act(d, "reject", field[`rj:${d.id}`] ?? "")}>Reject</button>
            </>)}
            {isOwner && d.status === "verified" && (<>
              <input className="input flex-1" placeholder={isEscrow ? "leave empty to send from this wallet" : "release tx hash (sent from escrow)"} value={field[`rel:${d.id}`] ?? ""} onChange={set(`rel:${d.id}`)} />
              <button type="button" disabled={!!busy} className="btn-primary btn-sm" onClick={() => act(d, "release", (field[`rel:${d.id}`] ?? "").trim())}>Release tranche {d.releases.length + 1}</button>
            </>)}
            {isOwner && ["posted", "verified"].includes(d.status) && <button type="button" disabled={!!busy} className="btn-ghost btn-sm" onClick={() => act(d, "cancel", "cancelled by the platform")}>Cancel (dispute)</button>}
          </div>
        </div>
      ))}

      {/* refunds */}
      {b && b.refunds.length > 0 && (
        <div className="mt-3 text-[12px]">
          <span className="label">Refunds to the creator</span>
          {b.refunds.map((r) => (
            <div key={r.id} className="mt-1 flex flex-wrap items-center justify-between gap-2">
              <span>{amt(r.amount)} · {r.paidAt ? txLink(r.txHash!, "paid") : "requested"}</span>
              {isOwner && !r.paidAt && (<span className="flex gap-2">
                <input className="input" placeholder={isEscrow ? "empty = send now" : "refund tx hash"} value={field[`rf:${r.id}`] ?? ""} onChange={set(`rf:${r.id}`)} />
                <button type="button" disabled={!!busy} className="btn-primary btn-sm" onClick={() => refundPay(r.id, r.amount)}>Record refund</button>
              </span>)}
            </div>
          ))}
        </div>
      )}

      {/* deployer controls */}
      {isDeployer && (
        <div className="mt-4 space-y-2 border-t border-white/10 pt-3 text-[12px]">
          <span className="label">{b ? "Your KOL budget" : "Set a KOL budget"}</span>
          <div className="grid grid-cols-2 gap-2">
            <label>Per deal, % of supply (max {MAX_DEAL_BPS / 100})<input className="input mt-1" inputMode="decimal" value={field.perDeal ?? (b ? String(b.perDealBps / 100) : "0.5")} onChange={set("perDeal")} /></label>
            <label>Total cap, % (max {MAX_CAP_BPS / 100})<input className="input mt-1" inputMode="decimal" value={field.cap ?? (b ? String(b.capBps / 100) : "2")} onChange={set("cap")} /></label>
            <div><span>Cliff</span><DurationSelect className="mt-1" compact label="KOL vesting cliff" allowNone presets={CLIFF_PRESETS} maxDays={MAX_CLIFF_DAYS} custom="days" summary="length"
              value={pickOf("cliff", b?.vesting.cliffDays ?? 7, { minDays: 0, maxDays: MAX_CLIFF_DAYS, allowNone: true })} onChange={setPickOf("cliff")} /></div>
            <label>Tranches<input className="input mt-1" inputMode="numeric" value={field.tranches ?? String(b?.vesting.tranches ?? 1)} onChange={set("tranches")} /></label>
            {vesting.tranches > 1 && <div><span>Time between tranches</span><DurationSelect className="mt-1" compact label="Time between KOL tranches" presets={TRANCHE_PRESETS} minDays={1} maxDays={MAX_TRANCHE_DAYS} custom="days" summary="length"
              value={pickOf("every", b?.vesting.trancheDays || 7, { minDays: 1, maxDays: MAX_TRANCHE_DAYS })} onChange={setPickOf("every")} /></div>}
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" disabled={!!busy} className="btn-primary btn-sm" onClick={() => saveBudgetNow(true)}>{b ? "Update budget (sign)" : "Open budget (sign)"}</button>
            {b?.open && <button type="button" disabled={!!busy} className="btn-ghost btn-sm" onClick={() => saveBudgetNow(false)}>Stop taking offers</button>}
          </div>
          {b && l && (<>
            <span className="label">Deposit supply into escrow</span>
            {evm ? (<>
              <div className="flex gap-2">
                <input className="input flex-1" inputMode="decimal" placeholder={BigInt(l.shortfall) > 0n ? `${fmtRaw(l.shortfall, b.decimals, b.decimals)} needed` : `amount of ${b.symbol}`} value={field.deposit ?? ""} onChange={set("deposit")} />
                <button type="button" disabled={!!busy} className="btn-primary btn-sm" onClick={deposit}>{field.depositTx ? "Retry recording" : "Deposit"}</button>
              </div>
              <p className="text-mut">Sends {b.symbol} from this wallet to the platform escrow wallet {shortAddr(b.escrow)}.</p>
            </>) : (<>
              <p className="text-mut">
                From the deployer wallet, send {BigInt(l.shortfall) > 0n ? `${amt(l.shortfall)} (what approved deals still need)` : b.symbol} to the platform escrow wallet:
              </p>
              <p className="num break-all rounded-lg bg-black/30 px-2 py-1 text-fg">{b.escrow}</p>
              <div className="flex gap-2">
                <input className="input flex-1" placeholder={`${famName} transaction ${family === "solana" ? "signature" : "hash"}`} value={field.depositTx ?? ""} onChange={set("depositTx")} spellCheck={false} />
                <button type="button" disabled={!!busy} className="btn-primary btn-sm" onClick={deposit}>Record deposit</button>
              </div>
              <p className="text-mut">Only a transfer from the deployer wallet to this address counts, and only what arrived.</p>
            </>)}
            {BigInt(l.refundable) > 0n && (<>
              <span className="label">Take back unspent supply ({amt(l.refundable)} available)</span>
              <div className="flex gap-2">
                <input className="input flex-1" inputMode="decimal" value={field.refund ?? ""} onChange={set("refund")} placeholder={fmtRaw(l.refundable, b.decimals, b.decimals)} />
                <button type="button" disabled={!!busy} className="btn-ghost btn-sm" onClick={refundAsk}>Request refund</button>
              </div>
            </>)}
          </>)}
        </div>
      )}

      {/* KOL offer */}
      {b?.open && !!me && !isDeployer && !myDeal && (
        <div className="mt-4 space-y-2 border-t border-white/10 pt-3 text-[12px]">
          <span className="label">Offer a call or support (approved KOLs)</span>
          <div className="grid grid-cols-2 gap-2">
            <label>Your handle<input className="input mt-1" placeholder="@you" value={field.handle ?? ""} onChange={set("handle")} /></label>
            <label>% of supply (max {pct(b.perDealBps)})<input className="input mt-1" inputMode="decimal" value={field.share ?? ""} onChange={set("share")} /></label>
          </div>
          {evm ? (
            <p className="text-mut">{field.deskPayout ? `Paid to your desk payout ${shortAddr(field.deskPayout)}.` : "Only KOLs approved on the desk can offer."}</p>
          ) : (
            <label className="block">Your {famName} address to be paid at<input className="input mt-1" spellCheck={false} value={field.payout ?? ""} onChange={set("payout")} /></label>
          )}
          <p className="text-mut">You sign the offer with your desk (EVM) wallet.</p>
          <textarea className="input min-h-[64px] py-2" maxLength={400} placeholder="What you will post, where and when. It will say paid promotion." value={field.terms ?? ""} onChange={set("terms")} />
          <button type="button" disabled={!!busy} className="btn-primary btn-sm w-full" onClick={offerNow}>Send offer (sign)</button>
          <p className="text-mut">Not approved yet? <Link href="/kol/apply" className="text-acc hover:underline">Apply on the KOL desk</Link>.</p>
        </div>
      )}

      <ul className="mt-3 list-disc space-y-0.5 pl-4 text-[11px] text-mut">
        {RULES.map((r) => <li key={r}>{r}</li>)}
      </ul>
    </div>
  );
}
