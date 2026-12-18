"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { visiblePoll } from "@/lib/client/visibleInterval";
import { useAccount, useChainId, useChains, useSwitchChain } from "wagmi";
import type { Address, Hex } from "viem";
import { assetChainById, type AssetChain } from "@/lib/assets";
import { ChainTrigger, Picker, chainTile } from "@/components/PickerKit";
import { ChainLogo } from "@/components/ChainLogo";
import { TokenAvatar } from "@/components/TokenAvatar";
import { AmountField, Presets, ReceiveBox, DetailRow, ErrorLine } from "@/components/bridge/BridgeCompact";
import { ConnectWallet } from "@/components/ConnectWallet";
import { useToast } from "@/components/Toast";
import { shortAddr, timeAgo } from "@/lib/format";
import { bridgeErrorText, mintFailureState } from "@/lib/cctpRecovery";
import { reportBridgeBurn } from "@/lib/client/referral";
import { BRIDGE_FEE_WAIVED_LABEL } from "@/lib/bridge/fee";
import {
  ARC_CHAIN_ID, ARC_DOMAIN, ARC_LANE, CCTP_V2, bpsPercent, fmtDuration, fmtRange, formatNative, formatUsdc, forwardBudget, forwardFallbackOpen, forwardPhase, isAddress, isForwardHook,
  isSafeRecipient, isTerminal, isTxHash, maxFeeFor, parseUsdc, pollDelayMs, secondsUntilBlock, transferId, typicalSeconds,
  type CctpLane, type CctpTransfer, type FeeSchedule, type TransferMode,
} from "@/lib/cctp";
import { CCTP_SOURCE_CHAINS } from "@/lib/generated/cctpChains";
import { BRIDGE_FLOW_GAS, gasReserveUsdc } from "@/lib/cctp";
import { afterTx, refreshBalances } from "@/lib/client/liveBalance";
import { useCctpBalance } from "@/lib/client/liveCctpBalance";
import { cctpTxs, evmReserve, feeWarning, fmtReserve, gasEmpty, gasShort } from "@/lib/client/gasReserve";
import { LiveMark } from "@/components/LiveMark";
import {
  BurnCancelledError, MintedElsewhereError, addArcToWallet, addressUrl, burnUsdc, cctpChainById, checkBurnReceipt, fetchFees, fetchRelayer, fetchStatus,
  finalizeGasEstimate, finalizeWithWallet, forgetLane, isContractAccount, laneByDomain, laneById, loadTransfers, nativeBalance, newTransfer,
  attestedDirect, bridgeFee, ensureChain, feeIntentKey, forgetFeePaid, prefetchLanes, quoteFee, recallFeePaid, registerBurn, relayFinalize,
  rememberFeePaid, requestReattest, saveTransfers, txUrl, verifyLane,
  type ApprovalMode, type BurnStep, type LaneCheck, type RelayerInfo, type StatusResult,
} from "@/lib/client/cctpBridge";
import { recipientBlockReason } from "@/lib/recipientSafety";
import { RecipientCheck } from "@/components/RecipientCheck";

/** USDC ⇄ Arc over Circle's CCTP V2, in both directions.
 *
 *  Three steps, two of them the user's own transactions:
 *    1. BURN on the source chain (`depositForBurn`, after an approval),
 *    2. Circle ATTESTS the burn (seconds for "fast", the source chain's finality for "standard"),
 *    3. MINT on the destination (`receiveMessage`) - for transfers INTO Arc by the server relayer
 *       the moment the attestation lands (if the operator configured one), otherwise from the
 *       user's wallet. On Arc the gas coin is USDC, so a brand-new recipient has nothing to pay
 *       the mint with; the relayer exists for exactly that first arrival. Transfers OUT of Arc
 *       are minted from the user's wallet on the destination, where they already hold gas.
 *     Either direction can instead ask Circle's Forwarding Service to submit the mint itself
 *     ("Delivery: Circle mints it"): the burn carries Circle's hook, the quote carries Circle's
 *     delivery price, and nothing has to be signed or paid for on the destination at all.
 *  The burn hash is persisted the instant the wallet returns it and registered with the server
 *  queue, so a refresh, a closed tab or a slow block never loses the only key to the money. */

type Dir = "toArc" | "fromArc";
/** Who submits the mint: Circle's Forwarding Service, or this app (our relayer into Arc, else
 *  the user's own wallet on the destination). */
type Delivery = "circle" | "self";
/** Circle delivery is the default wherever it costs at most this (0.25 USDC). Every lane measured
 *  2026-09-27 is under it except Linea (~0.44) and Ethereum (~6), where minting yourself is the
 *  cheaper default; the option is still one tap away and priced. */
const AUTO_DELIVERY_MAX = 250_000n;
// Chains people actually bridge with, first; the rest alphabetical.
const POPULAR = [8453, 1, 42161, 10, 137, 43114, 130, 59144, 480, 146, 999, 1329, 57073, 143, 98866];
const rank = (id: number) => { const i = POPULAR.indexOf(id); return i === -1 ? 999 : i; };
const toAsset = (c: CctpLane): AssetChain => ({
  ...(assetChainById(c.id) ?? { id: c.id, key: c.key, name: c.name, decimals: 18, rpc: c.rpc, explorer: c.explorer, logoURI: c.logoURI, type: "EVM" as const }),
  // Not the chain's gas coin: this bridge moves USDC and nothing else, and "Base · ETH"
  // opposite "Arc · native USDC" reads like two different assets.
  coin: "USDC",
});
const STEP_LABEL: Record<BurnStep, string> = {
  switch: "Switching network…", approve: "Approve in your wallet…", approving: "Approving…",
  check: "Checking the burn…",
  fee: "Confirm the fee…", feeing: "Fee confirming…",
  burn: "Confirm the burn…", burning: "Burning…",
};
/** "Step 2 of 3 · " for the prompts the user was told to expect, and nothing for the steps that
 *  are not prompts (switching network, waiting for a receipt). A counter that includes invisible
 *  work counts past what the person was promised, which is worse than no counter. */
const STEP_OF: Partial<Record<BurnStep, string>> = { approve: "approve USDC", fee: "pay the fee", burn: "send" };
function stepOrdinal(step: BurnStep, steps: string[]): string {
  const name = STEP_OF[step];
  const i = name ? steps.indexOf(name) : -1;
  return i < 0 || steps.length < 2 ? "" : `Step ${i + 1} of ${steps.length} · `;
}

const RELAYER_REFRESH_MS = 30_000;
const errText = bridgeErrorText;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type AcctKind = "checking" | "eoa" | "contract" | "error";

/** Marks the "your quote moved" errors so the pre-burn guard can re-throw exactly those. */
const staleQuote = (msg: string) => Object.assign(new Error(msg), { staleQuote: true });

/** Embedded (default off): the unified bridge owns the From/To chain+direction selection, so
 *  this hides its own direction toggle + chain picker and takes them from props. Only USDC moves
 *  here, so there is no token to control. Stand-alone behaviour (no props) is unchanged. */
export function ArcBridge({ embedded = false, otherId: otherIdProp, dir: dirProp, view = "form" }: { embedded?: boolean; otherId?: number; dir?: Dir; view?: "form" | "history" | "resume" } = {}) {
  const { address, isConnected } = useAccount();
  const walletChainId = useChainId();
  const chains = useChains();
  const { switchChain } = useSwitchChain();
  const toast = useToast();
  const feeCfg = bridgeFee();
  const gasSymbol = useCallback((chainId: number) => (chainId === ARC_CHAIN_ID ? "USDC" : chains.find((c) => c.id === chainId)?.nativeCurrency.symbol ?? "gas"), [chains]);

  // ── form ──
  const [dir, setDir] = useState<Dir>(dirProp ?? "toArc");
  const [otherId, setOtherId] = useState(otherIdProp ?? 8453);
  const [openPick, setOpenPick] = useState(false);
  const [query, setQuery] = useState("");
  const [amount, setAmount] = useState("");
  const [amountNote, setAmountNote] = useState("");
  const [recipient, setRecipient] = useState("");
  const [mode, setMode] = useState<TransferMode>("fast");
  const [modeTouched, setModeTouched] = useState(false);
  const [approval, setApproval] = useState<ApprovalMode>("exact");
  const [delivery, setDelivery] = useState<Delivery>("circle");
  const [deliveryTouched, setDeliveryTouched] = useState(false);
  /** Why "max" came out lower than the balance (Arc keeps a gas reserve back). */
  const [maxNote, setMaxNote] = useState("");
  const [fees, setFees] = useState<FeeSchedule | null>(null);
  const [feesErr, setFeesErr] = useState("");
  const [feesTick, setFeesTick] = useState(0);
  const [lane, setLane] = useState<LaneCheck | null>(null);
  const [laneErr, setLaneErr] = useState("");
  const [laneRetrying, setLaneRetrying] = useState(false);
  const [laneTick, setLaneTick] = useState(0);
  // What Circle's messenger may already spend. Read for the UI only - `burnUsdc` re-reads it
  // from the chain before signing - so the form can say up front how many wallet confirmations
  // this transfer needs instead of surprising people with a third prompt.
  const [dstBal, setDstBal] = useState<bigint | null>(null);
  const [dstGas, setDstGas] = useState<bigint | null>(null);
  const [dstReadErr, setDstReadErr] = useState(false);
  const [acctKind, setAcctKind] = useState<AcctKind>("checking");
  const [acctTick, setAcctTick] = useState(0);
  const [relayer, setRelayer] = useState<RelayerInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [step, setStep] = useState<BurnStep | null>(null);
  // A fee paid for an attempt whose burn the user then rejected lives in localStorage, not in a
  // ref: the fee is irreversible and a ref does not survive the refresh people reach for after a
  // failed attempt. See the unspent-fee record in lib/client/cctpBridge.ts.
  // ── transfers (state is the source of truth; storage is the copy that survives a refresh) ──
  const [transfers, setTransfersState] = useState<CctpTransfer[]>([]);
  const transfersRef = useRef<CctpTransfer[]>([]);
  const setTransfers = useCallback((update: (prev: CctpTransfer[]) => CctpTransfer[]) => {
    setTransfersState((prev) => { const next = update(prev); transfersRef.current = next; saveTransfers(next); return next; });
  }, []);
  const patch = useCallback((id: string, p: Partial<CctpTransfer> | ((t: CctpTransfer) => Partial<CctpTransfer>)) =>
    setTransfers((prev) => prev.map((t) => (t.id === id ? { ...t, ...(typeof p === "function" ? p(t) : p) } : t))), [setTransfers]);
  const [statuses, setStatuses] = useState<Record<string, StatusResult>>({});
  const [rowBusy, setRowBusyState] = useState<Record<string, string>>({});
  const rowBusyRef = useRef<Record<string, string>>({});
  const setRowBusy = useCallback((id: string, label: string | null) => {
    const next = { ...rowBusyRef.current }; if (label) next[id] = label; else delete next[id];
    rowBusyRef.current = next; setRowBusyState(next);
  }, []);
  const inFlight = useRef(new Set<string>());
  const [now, setNow] = useState(() => Date.now());
  const [resumeOpen, setResumeOpen] = useState(false);
  const [resumeTx, setResumeTx] = useState("");
  const [resumeChainId, setResumeChainId] = useState(8453);

  // Controlled by the unified card. A direction change mirrors swapDirection's resets, and a
  // chain change mirrors the in-picker setOtherId; both leave the money logic below untouched.
  useEffect(() => {
    if (!embedded || !dirProp || dirProp === dir) return;
    setDir(dirProp); setAmount(""); setAmountNote(""); setMaxNote(""); setDeliveryTouched(false);
  }, [embedded, dirProp]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!embedded || otherIdProp == null || otherIdProp === otherId) return;
    setOtherId(otherIdProp); setQuery("");
  }, [embedded, otherIdProp]); // eslint-disable-line react-hooks/exhaustive-deps

  const other: CctpLane = cctpChainById(otherId) ?? CCTP_SOURCE_CHAINS[0];
  const src: CctpLane = dir === "toArc" ? other : ARC_LANE;
  const dst: CctpLane = dir === "toArc" ? ARC_LANE : other;
  const otherAsset = useMemo(() => toAsset(other), [other]);
  const wrongChain = isConnected && walletChainId !== src.id;
  const toArc = dst.id === ARC_CHAIN_ID;
  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    return CCTP_SOURCE_CHAINS.map(toAsset)
      .filter((c) => !q || c.name.toLowerCase().includes(q) || c.key.toLowerCase().includes(q))
      .sort((a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name));
  }, [query]);

  // ── bootstrap ──
  useEffect(() => {
    // ?ref= capture and the referral panel itself now live in components/BridgeReferral.tsx,
    // mounted by the page so they exist on every tab rather than only this one.
    const list = loadTransfers(); transfersRef.current = list; setTransfersState(list);
    prefetchLanes([[8453, ARC_CHAIN_ID], [1, ARC_CHAIN_ID], [ARC_CHAIN_ID, 8453], [42161, ARC_CHAIN_ID]]);
  }, []);
  // The relayer's readiness is LIVE, not a mount-time snapshot: the summary and the auto-mint
  // decision both read the latest answer.
  useEffect(() => {
    let dead = false;
    const load = () => fetchRelayer().then((r) => { if (!dead) setRelayer(r); });
    load(); const stop = visiblePoll(load, RELAYER_REFRESH_MS);
    return () => { dead = true; stop(); };
  }, []);
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), 1_000); return () => clearInterval(id); }, []);

  // ── live fees for this lane; fast is the default wherever Circle offers it ──
  useEffect(() => {
    let dead = false; setFees(null); setFeesErr("");
    fetchFees(src.domain, dst.domain).then((f) => {
      if (dead) return;
      setFees(f);
      if (!modeTouched) setMode(f.fastBps != null ? "fast" : "standard");
      else if (f.fastBps == null) setMode("standard");
    }).catch((e: any) => { if (!dead) setFeesErr(errText(e)); });
    return () => { dead = true; };
  }, [src.domain, dst.domain, feesTick]); // eslint-disable-line react-hooks/exhaustive-deps

  // Fees move with gas: refreshed quietly every minute (the quote on screen is never left an hour
  // old), keeping the figures already shown until the new ones arrive.
  useEffect(() => {
    let dead = false;
    const stop = visiblePoll(() => { fetchFees(src.domain, dst.domain).then((f) => { if (!dead) { setFees(f); setFeesErr(""); } }).catch(() => {}); }, 60_000);
    return () => { dead = true; stop(); };
  }, [src.domain, dst.domain]);
  // A delivery choice belongs to the lane it was made on: a tap on a cheap lane must not carry a
  // paid delivery over to a dear one (Ethereum's is ~30x Base's).
  useEffect(() => { setDeliveryTouched(false); }, [src.domain, dst.domain]);

  // ── on-chain lane verification, both ends - retried on its own before asking the user ──
  // A throttled public RPC ("HTTP request failed.", 429) is a transient, not a verdict about
  // the lane; three attempts with growing pauses, then a retry button.
  useEffect(() => {
    let dead = false; setLane(null); setLaneErr(""); setLaneRetrying(false);
    (async () => {
      for (let attempt = 0; attempt < 3 && !dead; attempt++) {
        try { const l = await verifyLane(src, dst); if (!dead) { setLane(l); setLaneRetrying(false); } return; }
        catch (e: any) {
          if (dead) return;
          forgetLane(src.id, dst.id);
          if (attempt < 2) { setLaneRetrying(true); setLaneErr(errText(e)); await sleep(1_500 * (attempt + 1)); }
          else { setLaneRetrying(false); setLaneErr(errText(e)); }
        }
      }
    })();
    return () => { dead = true; };
  }, [src, dst, laneTick]);

  // ── balances / account shape ──
  // Live (lib/client/liveBalance.ts): re-read on account/chain switch, lane change, focus,
  // visibility, every 10 s while visible, after each of our transactions and when a transfer
  // lands. A failed read keeps the last good balance, marked as not updated, and retries.
  const live = useCctpBalance(src, address);
  const bal = live.value?.balance ?? null;
  const allowance = live.value?.allowance ?? null;
  const balErr = !!live.error && live.value === null;
  const loadBal = live.refresh;
  const ownerTag = (address ?? "").toLowerCase();
  // Tri-state and FAIL CLOSED: the connected address is only used as the recipient once the
  // source chain has confirmed it is a plain account. A Safe on Base does not exist on Arc,
  // and a mint to it is unrecoverable - an unrun check must never read as "fine".
  useEffect(() => {
    let dead = false; setAcctKind("checking");
    if (!address) return;
    (async () => {
      for (let attempt = 0; attempt < 3 && !dead; attempt++) {
        try { const v = await isContractAccount(src.id, address); if (!dead) setAcctKind(v ? "contract" : "eoa"); return; }
        catch { await sleep(1_000 * (attempt + 1)); }
      }
      if (!dead) setAcctKind("error");
    })();
    return () => { dead = true; };
  }, [src.id, address, acctTick]);

  /** Route diagnostics are hidden until asked for; see the lane-check block. */
  const [laneDetail, setLaneDetail] = useState(false);
  /** The address box is collapsed while the answer is simply "my wallet" (see the block below). */
  const [recipientOpen, setRecipientOpen] = useState(false);
  const recipientTyped = recipient.trim();
  // a published-key wallet, burn address or sweeper is refused like an invalid one (lib/recipientSafety.ts)
  const recipientBlocked = recipientTyped !== "" ? recipientBlockReason(recipientTyped) : null;
  const recipientBad = recipientTyped !== "" && (!isSafeRecipient(recipientTyped) || !!recipientBlocked);
  const recipientChecksumBad = recipientTyped !== "" && isAddress(recipientTyped) && !isSafeRecipient(recipientTyped);
  const usingConnected = recipientTyped === "" && !!address;
  const effRecipient = (recipientBad ? "" : recipientTyped) || (acctKind === "eoa" ? address || "" : "");
  // Open the box whenever there is something to say or do: a typed address, a request to send
  // elsewhere, an account we could not confirm is a plain wallet, or no wallet at all. It stays
  // shut only in the one case where it would add nothing.
  const showRecipientInput = recipientOpen || recipientTyped !== "" || !address || acctKind !== "eoa";
  const dstTick = Math.floor(now / 30_000);
  // A transfer landing re-reads both ends (the destination read below, and this wallet's balance).
  const mintedN = transfers.filter((t) => t.phase === "minted").length;
  useEffect(() => { if (mintedN && ownerTag) afterTx(ownerTag); }, [mintedN, ownerTag]);
  useEffect(() => {
    let dead = false;
    if (!isAddress(effRecipient)) { setDstBal(null); return; }
    Promise.all([nativeBalance(dst.id, effRecipient), finalizeGasEstimate(dst.id)])
      .then(([b, g]) => { if (!dead) { setDstBal(b); setDstGas(g); setDstReadErr(false); } })
      .catch(() => { if (!dead) { setDstBal(null); setDstGas(null); setDstReadErr(true); } });
    return () => { dead = true; };
  }, [effRecipient, dst.id, transfers.length, dstTick, mintedN]);

  // ── derived quote ──
  const amountRaw = parseUsdc(amount) ?? 0n;
  const amountBad = amount.trim() !== "" && parseUsdc(amount) === null;
  const fastAvailable = fees?.fastBps != null;
  const bps = fees ? (mode === "fast" ? fees.fastBps ?? 0 : fees.standardBps) : 0;
  // What the user parts with = platform fee + what is burned. Circle's own fee then comes out
  // of the burned amount at mint. Every one of those three numbers is on the quote.
  const { fee: platformFee, burn: burnAmount, waived: feeWaived } = quoteFee(amountRaw, address);
  // Circle's delivery, when chosen and offered on this lane in this mode. Its budget is part of
  // maxFee, and Circle keeps ALL of it (measured; see lib/cctp.ts), so with delivery on, the
  // amount received is exact rather than a floor.
  const fwdFee = fees ? fees.forward[mode] : null;
  const forwardAvailable = !!fwdFee;
  const deliveryBudget = fwdFee ? forwardBudget(fwdFee) : 0n;
  const forwardOn = delivery === "circle" && forwardAvailable;
  const protocolMaxFee = fees && burnAmount > 0n ? maxFeeFor(burnAmount, bps) : 0n;
  const maxFee = protocolMaxFee + (forwardOn && burnAmount > 0n ? deliveryBudget : 0n);
  const receiveMin = burnAmount > maxFee ? burnAmount - maxFee : 0n;
  const overBal = bal !== null && amountRaw > 0n && amountRaw > bal;
  const overLimit = !!lane?.ok && burnAmount > lane.burnLimit; // the limit applies to what is BURNED, not to what is typed
  const tooSmall = amountRaw > 0n && maxFee >= burnAmount;
  const eta = fmtRange(typicalSeconds(src.domain, mode));
  // How many times the wallet will ask, and for what. An approval is only needed when Circle's
  // messenger cannot already move this much, and the fee is only its own transaction when there
  // IS a fee. Saying this before someone starts is the difference between a flow that feels
  // broken at prompt two and one that feels finished at prompt three.
  // Unknown counts as NEEDED. Under-promising the number of prompts is the precise failure this
  // is here to prevent, so before a wallet is connected the count assumes an approval and drops
  // to two once the chain says one is not required.
  const needsApproval = burnAmount > 0n && (allowance === null || allowance < burnAmount);
  const steps = useMemo(() => {
    const list: string[] = [];
    if (needsApproval) list.push("approve USDC");
    if (platformFee > 0n && feeCfg.recipient) list.push("pay the fee");
    list.push("send");
    return list;
  }, [needsApproval, platformFee, feeCfg.recipient]);
  // The prompts announced when the transfer started stay the ones counted while it runs (a live
  // allowance re-read after the approval must not renumber "Step 2 of 3").
  const stepsAtStart = useRef(steps);
  if (!busy) stepsAtStart.current = steps;
  // ── network fees: what max keeps back, and whether this wallet can pay the transfer's gas ──
  // Every transaction it sends ([approve], [fee], burn) at the live price x 1.3, with a floor
  // (lib/client/gasReserve.ts). On Arc USDC IS the gas coin: max keeps that back, never less
  // than the burn's own refusal line (sourceGasReserve) + 25%.
  const onArc = src.id === ARC_CHAIN_ID;
  const livePrice = live.value?.gasPrice ?? 0n;
  const flowWei = evmReserve({ txs: cctpTxs({ approve: needsApproval, fee: platformFee > 0n && !!feeCfg.recipient }), gasPriceWei: livePrice, chainId: src.id });
  const arcBase = onArc ? gasReserveUsdc(livePrice * BRIDGE_FLOW_GAS) : 0n;
  const arcHold = onArc ? (() => { const a = arcBase + arcBase / 4n; const b = gasReserveUsdc(flowWei); return a > b ? a : b; })() : 0n;
  const maxRaw = bal === null ? null : bal > arcHold ? bal - arcHold : 0n;
  const gasLow = isConnected && !onArc && !!live.value && gasShort({ gasBalance: live.value.gas, reserve: flowWei });
  const arcGasLow = onArc && bal !== null && amountRaw > 0n && amountRaw <= bal && bal - amountRaw < arcHold;
  // Below the estimate = a warning only (the burn path itself refuses just an empty gas balance,
  // and on Arc an amount that leaves too little: an estimate must not block a transfer). Only a
  // gas balance of exactly 0 disables the button.
  const gasNone = gasLow && gasEmpty(live.value!.gas);
  const feeLine = gasLow ? feeWarning(fmtReserve(flowWei, 18), gasSymbol(src.id)) : arcGasLow ? feeWarning(formatUsdc(arcHold), "USDC") : "";
  const relayerReady = toArc && relayer?.enabled === true && relayer.funded === true;
  const relayerUnknown = toArc && (relayer === null || (relayer.enabled && relayer.funded === null));
  const needsGas = !forwardOn && !relayerReady && !relayerUnknown && dstBal !== null && dstGas !== null && dstBal < dstGas;
  const dstUnverified = !forwardOn && !relayerReady && !relayerUnknown && dstReadErr;
  // Delivery is "Circle mints it" by default (the user's choice: no gas on the destination,
  // nothing to sign) wherever Circle offers it and it is cheap enough; only when Circle can't
  // deliver this lane does it fall back to our relayer / the user's own mint, so the bridge
  // still works. There is no picker - this is the one default.
  useEffect(() => {
    if (deliveryTouched || !fees) return;
    const f = fees.forward[mode];
    setDelivery(f && forwardBudget(f) <= AUTO_DELIVERY_MAX ? "circle" : "self");
  }, [fees, mode, toArc, relayerReady, deliveryTouched]);
  const serverQueue = !!relayer?.queue;
  const canBridge = isConnected && !wrongChain && !!lane?.ok && !!fees && amountRaw > 0n && !overBal && !overLimit && !tooSmall && !gasNone
    && !recipientBad && isAddress(effRecipient) && (!usingConnected || acctKind === "eoa") && (mode === "standard" || fastAvailable) && !busy;

  // ── polling: a 1 s tick, each row on its own adaptive schedule ──
  const relayerReadyRef = useRef(relayerReady); relayerReadyRef.current = toArc ? relayerReady : (relayer?.enabled === true && relayer.funded === true);
  const pollOne = useCallback(async (t0: CctpTransfer) => {
    const id = t0.id;
    if (inFlight.current.has(id)) return;
    inFlight.current.add(id);
    const current = () => transfersRef.current.find((x) => x.id === id);
    const bump = (p: Partial<CctpTransfer>) => patch(id, (t) => ({ ...p, lastPolledAt: Date.now(), nextPollAt: Date.now() + pollDelayMs({ ...t, ...p }, Date.now()) }));
    try {
      let t = current() ?? t0;
      const srcLane = laneById(t.sourceChainId);
      // 1. A hash the wallet returned (or a tracked hash) whose receipt we have not verified:
      //    read it ourselves and classify it by Circle's log, not by the hash alone.
      if (t.phase === "submitted" && srcLane) {
        const r = await checkBurnReceipt(srcLane.id, t.burnTx);
        if (r) {
          if (r.reverted) { patch(id, { phase: "failed", reason: "Burn reverted - nothing was burned." }); return; }
          const dstLane = r.burn ? laneByDomain(r.burn.destinationDomain) : undefined;
          if (r.burn && dstLane && (r.burn.destinationDomain === ARC_DOMAIN || srcLane.id === ARC_CHAIN_ID)) {
            const fwd = isForwardHook(r.burn.hookData) ? { forwarded: true } : {};
            patch(id, { phase: "burned", amount: r.burn.amount.toString(), recipient: r.burn.mintRecipient, destinationDomain: r.burn.destinationDomain, destinationChainId: dstLane.id, statusError: undefined, ...fwd });
            // Carry the amount and recipient forward too, not just the routing: the rest of this
            // pass decides what it still needs to ask for, and a record that looks like it has
            // no amount asks for one it already has.
            // `statusError` is cleared by the patch above, so clear it here too: a local copy
            // that still carries it makes the rest of this pass decide on a state the store no
            // longer holds, which is the exact divergence the note above warns about.
            t = { ...t, phase: "burned", amount: r.burn.amount.toString(), recipient: r.burn.mintRecipient, destinationDomain: r.burn.destinationDomain, destinationChainId: dstLane.id, statusError: undefined, ...fwd };
          } else if (r.burn) { patch(id, { phase: "not_arc", reason: `This is a CCTP burn to domain ${r.burn.destinationDomain}, which this bridge does not serve.` }); return; }
          else { patch(id, { phase: "cancelled", reason: "Not a CCTP burn - an approval, or a replaced transaction." }); return; }
        }
      }
      // 1b. While a burn is only waiting to be attested, that yes/no is the ONLY thing that can
      //     change - so ask Circle directly instead of through our server. One hop instead of
      //     two, and the server's cache stops adding its own age to the wait. Only for a row
      //     that already has its details, which it has from its own receipt.
      //
      //     Deliberately NOT gated on `statusError`: this call does not touch our server, so a
      //     server that is rate-limiting or down is a reason to lean on Circle MORE, not less.
      //     Gating it the other way meant the first 429 switched the fast path off on every
      //     waiting row at once, which sent them all back to the server that was already over
      //     its limit.
      //
      //     A "yes", a 404 or any doubt falls through to the full poll below; only a definite
      //     "not yet" short-circuits. It clears exactly what it has just disproved - we now know
      //     Circle HAS this burn and is working on it, so neither "unavailable" nor "unknown to
      //     Circle" is true any more - and writes nothing else.
      if (t.phase === "burned" && t.amount !== "0" && t.destinationDomain != null) {
        const attested = await attestedDirect(t.sourceDomain, t.burnTx);
        if (attested === false) {
          const still = current();
          if (!still || still.phase !== "burned") return;
          bump({ statusError: undefined, notFoundSince: undefined }); return;
        }
      }
      // 2. Circle's view, plus the destination chain's.
      let s: StatusResult;
      try { s = await fetchStatus(t.sourceDomain, t.burnTx, t.phase === "minting" ? t.arcTx : undefined); }
      catch (e: any) {
        // A minted row settling its label just asks again shortly; it has nothing else to show.
        if (t.phase === "minted") { patch(id, { nextPollAt: Date.now() + 5_000 }); return; }
        bump({ statusError: e?.status === 429 ? "server busy, retrying" : `status unavailable (${errText(e).slice(0, 60)}), retrying` }); return;
      }
      // The row may have moved on while Circle answered (a wallet mint started, a removal):
      // decide on what is true NOW, not on the snapshot from before the await.
      const fresh = current();
      // A minted, forwarded row whose delivery Circle has not reported yet: only its label moves.
      if (fresh?.phase === "minted" && (fresh.labelUntil ?? 0) > Date.now()) {
        setStatuses((prev) => ({ ...prev, [id]: s }));
        const hash = s.forwardTxHash ?? fresh.forwardTx;
        const delivered = forwardPhase(s.forwardState) === "delivered" || !!s.forwardTxHash;
        patch(id, {
          ...(s.forwardState ? { forwardState: s.forwardState } : {}), ...(hash ? { forwardTx: hash } : {}),
          ...(delivered ? { finalizedBy: "circle", labelUntil: undefined, nextPollAt: undefined } : { nextPollAt: Date.now() + 5_000 }),
        });
        return;
      }
      if (!fresh || isTerminal(fresh.phase)) return;
      if (fresh.phase === "minting" && t.phase !== "minting") { setStatuses((prev) => ({ ...prev, [id]: s })); bump({}); return; }
      t = fresh;
      setStatuses((prev) => ({ ...prev, [id]: s }));
      const p: Partial<CctpTransfer> = { statusError: undefined };
      if (s.notFound) {
        p.notFoundSince = t.notFoundSince ?? Date.now();
        if (Date.now() - p.notFoundSince > (t.phase === "submitted" ? 60 : 24 * 60) * 60_000) { patch(id, { phase: "unknown", reason: "Circle has no record of this hash. Check the chain and hash." }); return; }
        bump(p); return;
      }
      p.notFoundSince = undefined;
      if (s.decoded) {
        if (s.decoded.amount && t.amount === "0") p.amount = s.decoded.amount;
        if (s.decoded.mintRecipient && s.decoded.mintRecipient !== t.recipient) p.recipient = s.decoded.mintRecipient;
        if (s.decoded.amount && s.decoded.feeExecuted != null) p.mintedAmount = (BigInt(s.decoded.amount) - BigInt(s.decoded.feeExecuted)).toString();
        // Label by the finality Circle actually EXECUTED: a fast request with too little maxFee
        // is attested as standard, and a tracked hash has no requested mode at all.
        if (s.decoded.finalityThresholdExecuted) { const m: TransferMode = s.decoded.finalityThresholdExecuted <= 1000 ? "fast" : "standard"; if (m !== t.mode) p.mode = m; }
      }
      if (s.expirationBlock) p.expirationBlock = s.expirationBlock;
      if (s.eventNonce) p.nonce = s.eventNonce;
      // Circle's delivery: the signed message decides whether it was asked for (a tracked hash
      // learns it here); its state and mint hash are Circle's word, kept for the row.
      const forwarded = t.forwarded || s.forwarded === true;
      if (forwarded && !t.forwarded) p.forwarded = true;
      if (forwarded && s.forwardState && s.forwardState !== t.forwardState) p.forwardState = s.forwardState;
      if (forwarded && s.forwardTxHash && s.forwardTxHash !== t.forwardTx) p.forwardTx = s.forwardTxHash;
      // Circle's grace period runs from the first moment this browser saw the attestation.
      if (s.status === "complete" && !t.attestedAt) p.attestedAt = Date.now();
      if (s.destinationDomain != null) {
        const dstLane = laneByDomain(s.destinationDomain);
        if (!dstLane || (s.destinationDomain !== ARC_DOMAIN && t.sourceDomain !== ARC_DOMAIN)) { patch(id, { ...p, phase: "not_arc", reason: `This burn is a CCTP transfer to domain ${s.destinationDomain}, which this bridge does not serve.` }); return; }
        if (dstLane.id !== t.destinationChainId) { p.destinationChainId = dstLane.id; p.destinationDomain = dstLane.domain; t = { ...t, destinationChainId: dstLane.id, destinationDomain: dstLane.domain }; }
      }
      if (s.status !== "complete") { bump({ ...p, phase: t.phase === "submitted" ? "burned" : t.phase }); return; }
      if (s.minted) {
        const circleHash = forwarded ? s.forwardTxHash ?? t.forwardTx : undefined;
        const byCircle = forwarded && (forwardPhase(s.forwardState) === "delivered" || !!circleHash);
        // Circle's report lags the chain: the mint is often on-chain while Circle still says PENDING
        // or SENT, with no hash yet (66 of 68 live deliveries). The row shows the money arrived now,
        // and keeps asking Circle for two minutes before its label and link are final.
        const settle = forwarded && !byCircle && !t.finalizedBy;
        patch(id, { ...p, phase: "minted", mintedAt: t.mintedAt ?? Date.now(), finalizedBy: t.finalizedBy ?? (byCircle ? "circle" : "other"),
          nextPollAt: settle ? Date.now() + 5_000 : undefined, labelUntil: settle ? Date.now() + 2 * 60_000 : undefined });
        return;
      }
      // Attested. A submitted mint is provisional until the destination confirms the nonce.
      if (t.phase === "minting" && t.arcTx) {
        const stale = Date.now() - (t.arcTxAt ?? 0) > 3 * 60_000;
        if (s.arcTxStatus === "reverted") { bump({ ...p, phase: "attested", arcTx: undefined, arcTxAt: undefined, finalizedBy: undefined, reason: "Mint reverted - check it before retrying." }); return; }
        // DROPPED: ten minutes on, the destination node has never seen the hash - not mined, not
        // in its mempool. Waiting on it cannot end, so hand the mint button back. A retry cannot
        // mint twice: the message's nonce is consumed by the first receiveMessage that lands, and
        // any later one reverts.
        if (s.arcTxStatus === "unknown" && Date.now() - (t.arcTxAt ?? 0) > 10 * 60_000) {
          bump({ ...p, phase: "attested", arcTx: undefined, arcTxAt: undefined, finalizedBy: undefined, reason: `The mint ${t.arcTx.slice(0, 10)}… never reached the network. Mint again; the money can only be minted once.` });
          return;
        }
        // A slow or unavailable RPC does not prove a submitted transaction failed.
        bump({ ...p, phase: "minting", ...(stale ? { reason: "Mint submitted, not yet confirmed. Keep the hash; don\u2019t send another." } : {}) }); return;
      }
      if (s.expired) {
        if (!t.reattestedAt || Date.now() - t.reattestedAt > 10 * 60_000) {
          setRowBusy(id, "Re-attesting with Circle…");
          try { await requestReattest(t.sourceDomain, t.burnTx); patch(id, { reattestedAt: Date.now(), reason: undefined }); }
          catch (e: any) { patch(id, { reattestedAt: Date.now(), reason: `Re-attestation failed: ${errText(e)}` }); }
          finally { setRowBusy(id, null); }
        }
        bump({ ...p, phase: "attested" }); return;
      }
      // Ready to mint INTO Arc: let the relayer do it when it is live - once per minute per
      // transfer, and never while a wallet mint is in flight on this row.
      const rowFree = !rowBusyRef.current[id];
      // A transfer Circle was asked to deliver is left to Circle until it says it will not, or
      // until its grace period is up: racing Circle's own mint only spends the relayer's gas.
      const circleTurn = forwarded && !forwardFallbackOpen(s.forwardState, t.attestedAt ?? p.attestedAt, Date.now());
      if (s.minted === false && !circleTurn && t.destinationDomain === ARC_DOMAIN && relayerReadyRef.current && rowFree && (!t.relayAttemptAt || Date.now() - t.relayAttemptAt > 60_000)) {
        patch(id, { ...p, phase: "attested", relayAttemptAt: Date.now() });
        setRowBusy(id, "Relayer minting on Arc…");
        try {
          const r = await relayFinalize(t.sourceDomain, t.burnTx);
          const again = current();
          if (again?.phase === "minting" || again?.phase === "minted") return; // the wallet path won the race
          if (r.alreadyMinted) patch(id, { phase: "minted", mintedAt: Date.now(), finalizedBy: "other" });
          else if (r.arcTx) patch(id, { phase: "minting", arcTx: r.arcTx, arcTxAt: Date.now(), finalizedBy: "relayer", reason: undefined, nextPollAt: Date.now() + 2_000 });
          else bump({ phase: "attested" });
        } catch (e: any) {
          // The server holds the relayer back while it is still Circle's turn (its own clock); that is waiting, not a failure.
          if (e?.data?.circleTurn) bump({ phase: "attested", reason: undefined });
          else { patch(id, { reason: `Auto-mint failed: ${errText(e)}` }); bump({ phase: "attested" }); }
        } finally { setRowBusy(id, null); }
        return;
      }
      bump({ ...p, phase: "attested" });
    } finally { inFlight.current.delete(id); }
  }, [patch, setRowBusy]);
  useEffect(() => {
    const tick = () => {
      const t = Date.now();
      for (const x of transfersRef.current) {
        const settling = x.phase === "minted" && (x.labelUntil ?? 0) > t;
        if ((!isTerminal(x.phase) || settling) && (x.nextPollAt ?? 0) <= t) void pollOne(x);
      }
    };
    tick(); const id = setInterval(tick, 1_000);
    return () => clearInterval(id);
  }, [pollOne]);

  // ── actions ──
  const register = useCallback((t: CctpTransfer) => {
    registerBurn(t.sourceDomain, t.destinationDomain, t.burnTx)
      .then((r) => patch(t.id, { serverQueued: r.queued }))
      .catch(() => patch(t.id, { serverQueued: false }));
  }, [patch]);

  async function bridge() {
    if (!canBridge) return;
    setBusy(true); setStep(null);
    const to = effRecipient as Address;
    const owner = address ?? "";
    let recorded: Hex | null = null;
    try {
      // Circle's fee can move while the page sits open; a fast burn quoted at the old fee would
      // be attested at STANDARD finality. Re-read it now and stop if the summary was stale.
      //
      // The re-read and the wallet's chain switch are independent round trips, so they run
      // together: the prompt opens after the slower of the two rather than after their sum.
      // Nothing is signed either way, and a wallet left on the source chain is where the user
      // wants it anyway if the quote turns out to be stale.
      let liveMaxFee = maxFee;
      let signedDelivery = deliveryBudget;
      const feeProbe = fetchFees(src.domain, dst.domain, true);
      const switched = walletChainId === src.id ? null : (setStep("switch"), ensureChain(src.id).catch(() => {}));
      try {
        const [f] = await Promise.all([feeProbe, switched]);
        const liveBps = mode === "fast" ? f.fastBps ?? null : f.standardBps;
        if (liveBps === null) { setFees(f); setMode("standard"); throw staleQuote("Fast is no longer offered here. Review and resubmit."); }
        if (liveBps !== bps) { setFees(f); throw staleQuote(`Circle's ${mode} fee changed to ${liveBps} bps - review the updated quote and submit again.`); }
        // Delivery is charged in full, so it is held to the price shown: the budget on screen is
        // what goes into the burn, and a live HIGH estimate above it stops the burn instead of
        // quietly charging more (or under-funding a delivery Circle would then refuse).
        if (forwardOn) {
          const lf = f.forward[mode];
          if (!lf) { setFees(f); throw staleQuote(`Circle stopped offering delivery to ${dst.name}. Review and submit again.`); }
          if (lf.high > deliveryBudget) { setFees(f); throw staleQuote(`Circle's delivery price rose to ${formatUsdc(forwardBudget(lf))} USDC - review the updated quote and submit again.`); }
          // Circle keeps the WHOLE budget, so a price that fell since the quote is signed at the
          // live figure (and the quote on screen follows), never at the stale higher one.
          const liveBudget = forwardBudget(lf);
          if (liveBudget < deliveryBudget) { signedDelivery = liveBudget; setFees(f); }
        }
        // On the BURNED amount, not the amount typed - that is what depositForBurn carries and
        // what the quote showed a cap for. Using the pre-fee amount authorised Circle a slightly
        // higher cap than the user was told.
        liveMaxFee = maxFeeFor(burnAmount, liveBps) + (forwardOn ? signedDelivery : 0n);
      } catch (e: any) {
        // A stale quote must stop the burn; anything else here is the fee service having a bad
        // moment, which is not a reason to block a transfer - keep the quote already shown.
        // Flagged on the error object, NOT matched on its text: the wording drifts, and a guard
        // that silently stops matching fails OPEN, burning at a finality Circle no longer offers.
        if (e?.staleQuote) throw e;
      }
      const feeKey = feeIntentKey(src, dst, amountRaw, to);
      let feeHash = recallFeePaid(feeKey)?.hash;
      const out = await burnUsdc({
        src, dst, amount: amountRaw, recipient: to, mode, maxFee: liveMaxFee, approval, forward: forwardOn,
        // Each transaction re-reads the balance when it is sent and once it confirmed (the step after it).
        onStep: (st) => { setStep(st); if (st === "approving" || st === "check" || st === "feeing" || st === "burn" || st === "burning") void refreshBalances(owner.toLowerCase()); },
        feeAlreadyPaid: feeHash,
        onFeePaid: (h, amt) => { feeHash = h; rememberFeePaid(feeKey, h, amt); afterTx(owner.toLowerCase()); },
        onFeeFailed: () => { feeHash = undefined; forgetFeePaid(feeKey); },
        onHash: (h) => {
          recorded = h;
          const t: CctpTransfer = { ...newTransfer(src, dst, h, burnAmount, to, mode, "submitted", forwardOn), platformFee: platformFee.toString(), platformFeeBps: feeWaived ? 0 : feeCfg.bps, platformFeeTx: feeHash };
          setTransfers((prev) => [t, ...prev.filter((x) => x.id !== t.id)]);
          register(t);
        },
      });
      // The fee belonged to THIS transfer and this transfer now exists on chain, so the record
      // has done its job. Only this key is dropped - an unspent fee for some other amount is
      // still owed to the user and must survive.
      if (out.status === "pending") { forgetFeePaid(feeKey);
        if (recorded) reportBridgeBurn({ trader: owner, src: src.domain, txHash: recorded });
        toast({ kind: "info", text: out.note ? `${out.note} The burn is saved below and will be picked up as soon as it lands.` : "Slow to mine. Saved below and picked up when it lands." });
      } else {
        const id = transferId(src.domain, out.submittedHash);
        // a speed-up mines under a different hash: re-key the record to the hash Circle indexes
        setTransfers((prev) => prev.map((x) => (x.id === id ? { ...x, id: transferId(src.domain, out.hash), burnTx: out.hash.toLowerCase() as Hex, submittedTx: out.hash !== out.submittedHash ? out.submittedHash : undefined, phase: "burned", recipient: out.burn.mintRecipient, amount: out.burn.amount.toString(), nextPollAt: Date.now() + 1_000 } : x)));
        if (out.hash !== out.submittedHash) { const re = transfersRef.current.find((x) => x.burnTx === out.hash.toLowerCase()); if (re) register(re); }
        reportBridgeBurn({ trader: owner, src: src.domain, txHash: out.hash });
        forgetFeePaid(feeKey);
        toast({ kind: "ok", text: forwardOn ? `Burned ${formatUsdc(burnAmount)} USDC on ${src.name}. Circle mints it on ${dst.name} - nothing else to sign.` : `Burned ${formatUsdc(burnAmount)} USDC on ${src.name}. Minting on ${dst.name} next.` });
      }
      setAmount(""); setAmountNote(""); setMaxNote("");
      afterTx(owner.toLowerCase());
    } catch (e: any) {
      afterTx(owner.toLowerCase()); // an approval or fee may have gone through before the stop
      if (e instanceof BurnCancelledError && recorded) {
        const id = transferId(src.domain, recorded);
        setTransfers((prev) => prev.map((x) => (x.id === id ? { ...x, phase: e.kind === "reverted" ? "failed" : "cancelled", reason: e.message } : x)));
      }
      toast({ kind: "err", text: errText(e) });
    } finally { setBusy(false); setStep(null); }
  }

  async function finalize(t: CctpTransfer, how: "wallet" | "relayer") {
    const s = statuses[t.id];
    if (!s?.message || !s.attestation || !s.eventNonce) return;
    const dstLane = laneById(t.destinationChainId) ?? ARC_LANE;
    setRowBusy(t.id, how === "wallet" ? `Minting from your wallet on ${dstLane.name}…` : "Relayer minting on Arc…");
    let submittedHash = t.arcTx;
    try {
      if (how === "relayer") {
        const r = await relayFinalize(t.sourceDomain, t.burnTx);
        if (r.alreadyMinted) patch(t.id, { phase: "minted", mintedAt: Date.now(), finalizedBy: "other" });
        else if (r.arcTx) patch(t.id, { phase: "minting", arcTx: r.arcTx, arcTxAt: Date.now(), finalizedBy: "relayer", reason: undefined, nextPollAt: Date.now() + 2_000 });
        else toast({ kind: "info", text: "Relayer is already on it." });
      } else {
        const h = await finalizeWithWallet(s.message, s.attestation, s.eventNonce, (hash) => { submittedHash = hash; patch(t.id, { phase: "minting", arcTx: hash, arcTxAt: Date.now(), finalizedBy: "wallet", reason: undefined }); }, dstLane);
        patch(t.id, { phase: "minted", arcTx: h, finalizedBy: "wallet", mintedAt: Date.now(), reason: undefined });
        toast({ kind: "ok", text: `Minted on ${dstLane.name}.` });
      }
    } catch (e: any) {
      if (e instanceof MintedElsewhereError) { patch(t.id, { phase: "minted", arcTx: undefined, finalizedBy: "other", mintedAt: Date.now(), reason: undefined }); toast({ kind: "info", text: e.message }); }
      else { patch(t.id, { ...mintFailureState(submittedHash, errText(e)), nextPollAt: Date.now() + 1_000 }); toast({ kind: "err", text: errText(e) }); }
    } finally { setRowBusy(t.id, null); }
  }

  async function reattestRow(t: CctpTransfer) {
    setRowBusy(t.id, "Re-attesting with Circle…");
    try { await requestReattest(t.sourceDomain, t.burnTx); patch(t.id, { reattestedAt: Date.now(), reason: undefined, nextPollAt: Date.now() + 3_000 }); toast({ kind: "ok", text: "Refresh requested." }); }
    catch (e: any) { toast({ kind: "err", text: errText(e) }); }
    finally { setRowBusy(t.id, null); }
  }

  function resume() {
    const tx = resumeTx.trim().toLowerCase();
    const c = laneById(resumeChainId);
    if (!isTxHash(tx) || !c) { toast({ kind: "err", text: "Paste a burn hash (0x + 64 hex)." }); return; }
    // "submitted": the receipt is read first, so an approval hash or a cancelled transaction is
    // classified instead of being shown as a burn on the word of a pasted string.
    const t: CctpTransfer = { v: 2, id: transferId(c.domain, tx), sourceChainId: c.id, sourceDomain: c.domain, destinationChainId: c.id === ARC_CHAIN_ID ? 0 : ARC_CHAIN_ID, destinationDomain: c.id === ARC_CHAIN_ID ? 0 : ARC_DOMAIN, burnTx: tx as Hex, amount: "0", recipient: "0x", mode: "standard", createdAt: Date.now(), phase: "submitted", nextPollAt: Date.now() };
    setTransfers((prev) => [t, ...prev.filter((x) => x.id !== t.id)]);
    if (t.destinationDomain) register(t);
    setResumeTx(""); setResumeOpen(false);
  }
  const onAmountChange = (raw: string) => {
    // Never REWRITE what was typed into a different number: "12,5" pasted must not become 125.
    if (/,/.test(raw)) { setAmount(raw.replace(/[^0-9.,]/g, "")); setAmountNote("Use a dot: 12.5"); return; }
    setAmountNote(""); setMaxNote(""); // typed over: the reserve note no longer describes this number
    setAmount(raw.replace(/[^0-9.]/g, "").replace(/^0+(?=\d)/, "").replace(/(\..*)\./g, "$1"));
  };
  // The delivery default differs by direction (our relayer only mints INTO Arc), so a direction
  // change hands the choice back to the default.
  const swapDirection = () => { setDir((d) => (d === "toArc" ? "fromArc" : "toArc")); setAmount(""); setAmountNote(""); setMaxNote(""); setDeliveryTouched(false); };

  const addArc = async () => {
    try { await addArcToWallet(); toast({ kind: "ok", text: "Arc added. USDC is the gas coin there, so it shows as your balance, not as a token." }); }
    catch (e: any) { toast({ kind: e?.message === "Cancelled." ? "info" : "err", text: errText(e) }); }
  };
  const arcTile = (
    <div className="flex items-center gap-2.5 rounded-xl border border-acc/25 bg-acc/[0.05] px-3 py-2.5">
      <ChainLogo chainKey="arc-mainnet" color="#9f8cff" size={20} />
      <span className="flex-1 truncate font-semibold text-fg">Arc <span className="font-normal text-mut">· Circle · chain 5042</span></span>
      {isConnected
        ? <button onClick={addArc} title="Adds Arc with the correct details: USDC as the native gas coin, 18 decimals" className="shrink-0 text-[10px] text-acc hover:underline">add to wallet</button>
        : <span className="text-[10px] text-mut">native USDC</span>}
    </div>
  );
  const chainPicker = (label: "From" | "To") => (
    <div className="relative">
      <ChainTrigger chain={otherAsset} open={openPick} label={label} onClick={() => setOpenPick(!openPick)} />
      <Picker open={openPick} onClose={() => setOpenPick(false)} items={items} onPick={(c) => { setOtherId(c.id); setQuery(""); }} onSearch={setQuery}
        placeholder={`Search ${CCTP_SOURCE_CHAINS.length} chains with native USDC…`} render={chainTile} variant="grid" selected={(c) => c.id === otherId} />
    </div>
  );

  // One tracked CCTP transfer (burn -> attestation -> mint), with its links and actions. Rendered in
  // the History view's list, and inline under the compact form for the transfer just sent.
  const renderTransfer = (t: (typeof transfers)[number]) => {
            const s = statuses[t.id];
            const srcLane = laneById(t.sourceChainId);
            const dstLane = laneById(t.destinationChainId);
            const busyLabel = rowBusy[t.id];
            const amt = t.amount !== "0" ? formatUsdc(BigInt(t.amount)) : "…";
            const got = t.mintedAmount ? formatUsdc(BigInt(t.mintedAmount)) : null;
            const minted = t.phase === "minted";
            const burned = minted || (t.phase !== "submitted" && !isTerminal(t.phase));
            const attested = ["attested", "minting", "minted"].includes(t.phase);
            const expired = s?.expired === true && !minted;
            // A transfer Circle was asked to deliver offers no mint button while it is still
            // Circle's turn (see forwardFallbackOpen) - a second mint would only race it.
            const fwdState = s?.forwardState ?? t.forwardState;
            const circleTurn = !!t.forwarded && !forwardFallbackOpen(fwdState, t.attestedAt, now);
            const circleFailed = !!t.forwarded && forwardPhase(fwdState) === "failed";
            // A fast message's expiry could not be read: a mint now could revert, so none is offered yet.
            const expiryUnread = !!s && s.minted === false && s.expired == null && !!t.expirationBlock && t.expirationBlock !== "0";
            const canFinalize = t.phase === "attested" && !expired && !expiryUnread && !busyLabel && !!s?.message && !!s?.attestation && s.minted === false && !!dstLane && !circleTurn;
            const mintTx = t.arcTx ?? t.forwardTx;
            const dstCheckPending = t.phase === "attested" && s?.status === "complete" && (s.minted === null || expiryUnread);
            const head = s?.dstHead ? BigInt(s.dstHead) : null;
            const exp = t.expirationBlock && t.expirationBlock !== "0" && head ? secondsUntilBlock(BigInt(t.expirationBlock), head, t.destinationChainId) : null;
            const terminalBad = ["cancelled", "failed", "not_arc", "unknown"].includes(t.phase);
            const rowToArc = t.destinationChainId === ARC_CHAIN_ID;
            const dstName = dstLane?.name ?? (t.destinationDomain ? `domain ${t.destinationDomain}` : "…");
            return (
              <div key={t.id} className={`rounded-xl border p-3 text-[11px] ${terminalBad ? "border-danger/20 bg-danger/[0.03]" : minted ? "border-up/20 bg-up/[0.03]" : "border-white/[0.08] bg-white/[0.02]"}`}>
                <div className="flex items-center justify-between gap-2">
                  <div className="truncate">
                    <b className="text-fg">{amt} USDC</b> <span className="text-mut">· {srcLane && <ChainLogo bare provider chainKey={srcLane.key} chainId={srcLane.id} label={srcLane.name} src={srcLane.logoURI} size={12} />} {srcLane?.name ?? `domain ${t.sourceDomain}`} → {dstLane && <ChainLogo bare provider chainKey={dstLane.key} chainId={dstLane.id} label={dstLane.name} src={dstLane.logoURI} size={12} />} {dstName} · {t.mode}{t.forwarded ? " · Circle delivery" : ""} · {t.createdAt ? timeAgo(Math.floor(t.createdAt / 1000)) : ""}{t.recipient !== "0x" && <> · to {shortAddr(t.recipient)}</>}</span>
                  </div>
                  <button onClick={() => setTransfers((prev) => prev.filter((x) => x.id !== t.id))} title={isTerminal(t.phase) ? "Remove from this list" : t.serverQueued ? "Hide (the server keeps it)" : "Hide (track it again by hash)"}
                    className="shrink-0 text-mut hover:text-fg">×</button>
                </div>
                {terminalBad ? (
                  <div className="mt-2 text-[11px] text-danger">{t.phase === "cancelled" ? "Cancelled" : t.phase === "failed" ? "Failed" : t.phase === "not_arc" ? "Not served here" : "Unknown to Circle"} - {t.reason}
                    {t.phase === "unknown" || t.phase === "cancelled" ? <span className="text-mut"> If you replaced it, track the new hash below.</span> : null}</div>
                ) : (
                  <ol className={"mt-2 grid grid-cols-1 gap-1.5 sm:grid-cols-3" /* one column on a phone: 3 columns clipped the step names to "Attested …" / "Minted o…" */}>
                    <Step ok={burned} active={!burned} label="Burned"
                      sub={<a href={txUrl(srcLane, t.burnTx)} target="_blank" rel="noopener noreferrer" className="text-acc hover:underline">{shortAddr(t.burnTx)} ↗</a>}
                      note={t.phase === "submitted" ? (now - t.createdAt > 20 * 60_000 ? "not mined - if you replaced it, track the new hash" : "waiting for the block…") : undefined} />
                    <Step ok={attested} active={burned && !attested} label="Attested by Circle"
                      sub={attested ? "signed" : t.statusError ? <span className="text-warn">{t.statusError}</span> : s?.notFound ? "waiting for Circle" : s?.delayReason ? `delayed: ${s.delayReason}` : `pending · ${fmtRange(typicalSeconds(t.sourceDomain, t.mode))}`} />
                    <Step ok={minted} active={attested && !minted} label={`Minted on ${dstName}`}
                      sub={minted ? <a href={mintTx ? txUrl(dstLane, mintTx) : addressUrl(dstLane, t.recipient)} target="_blank" rel="noopener noreferrer" className="text-acc hover:underline">{got ? `${got} USDC` : "done"}{t.finalizedBy === "circle" ? " · by Circle" : ""} ↗</a>
                        : t.phase === "minting" && t.arcTx ? <a href={txUrl(dstLane, t.arcTx)} target="_blank" rel="noopener noreferrer" className="text-acc hover:underline">{t.finalizedBy === "relayer" ? "relayer tx" : "your tx"} confirming ↗</a>
                        : busyLabel ? busyLabel
                        : expired ? <span className="text-warn">expired - refreshing</span>
                        : dstCheckPending ? <span className="text-warn">checking {dstName}…</span>
                        : attested && circleTurn ? (t.forwardTx ? <a href={txUrl(dstLane, t.forwardTx)} target="_blank" rel="noopener noreferrer" className="text-acc hover:underline">Circle minting ↗</a> : "Circle delivering…")
                        : attested ? (rowToArc && relayerReady ? "relayer picking it up…" : "ready to mint")
                        : t.forwarded ? "Circle delivers it" : "-"} />
                  </ol>
                )}
                {t.platformFee && t.platformFee !== "0" && (
                  <div className="mt-1.5 text-[10px] text-mut">Bridge fee {formatUsdc(BigInt(t.platformFee))} USDC{t.platformFeeBps ? ` (${bpsPercent(t.platformFeeBps)})` : ""}{t.platformFeeTx && srcLane ? <> · <a href={txUrl(srcLane, t.platformFeeTx)} target="_blank" rel="noopener noreferrer" className="hover:text-fg">receipt ↗</a></> : null}</div>
                )}
                {!terminalBad && !minted && t.reason && <div className="mt-1.5 text-[10px] text-warn">{errText({ message: t.reason })}</div>}
                {!terminalBad && !minted && canFinalize && t.forwarded && (
                  <div className="mt-1.5 text-[10px] text-warn">{circleFailed ? `Circle did not deliver this transfer. Mint it below - the money stays claimable until someone does.` : `Circle has not delivered yet. You can mint it below instead; only one mint can ever land.`}</div>
                )}
                {!terminalBad && t.phase === "minting" && t.forwarded && (
                  <div className="mt-1.5 text-[10px] text-mut">{circleFailed ? "Circle did not deliver this transfer, so it is being minted instead." : "Circle had not delivered this in time, so it is being minted instead."} Only one mint can ever land.</div>
                )}
                {!terminalBad && !minted && t.serverQueued === false && (
                  <div className="mt-1.5 text-[10px] text-warn">Not queued server-side - keep this page open.</div>
                )}
                {!terminalBad && !minted && exp !== null && (
                  <div className="mt-1.5 text-[10px] text-mut">{exp > 0 ? <>Attestation valid <b className="text-fg">{fmtDuration(exp)}</b> longer · refreshes automatically</> : <>Expired · refreshing</>}</div>
                )}
                {(canFinalize || expired) && (
                  <div className="mt-2 flex flex-wrap gap-2">
                    {canFinalize && <button onClick={() => finalize(t, "wallet")} disabled={!isConnected} title={isConnected ? `Switches to ${dstName} and mints (needs ${gasSymbol(t.destinationChainId)} for gas)` : "Connect a wallet first"} className="btn-primary !px-3 !py-1.5 !text-[11px]">{isConnected ? "Mint from my wallet" : "Connect to mint"}</button>}
                    {canFinalize && rowToArc && relayer?.enabled && <button onClick={() => finalize(t, "relayer")} disabled={relayer.funded === false} className="btn-ghost !px-3 !py-1.5 !text-[11px]"
                      title={relayer.funded === false ? "Relayer is out of Arc gas" : "Relayer mints and pays the gas"}>{relayer.funded === false ? "Relayer out of gas" : "Mint via relayer"}</button>}
                    {expired && !busyLabel && <button onClick={() => reattestRow(t)} className="btn-ghost !px-3 !py-1.5 !text-[11px]">Refresh now</button>}
                  </div>
                )}
              </div>
            );
  };

  // ── COMPACT (embedded in the unified card): amount, receive, fee+time on one line, the route's
  //    detail behind a toggle, one button, and the transfer just sent tracked inline. Every value,
  //    check and action is the same one the full layout below uses.
  const mountedAt = useRef(Date.now());
  const justSent = transfers.find((t) => (t.createdAt ?? 0) >= mountedAt.current);
  const compactForm = (() => {
    const recipientNote = recipientChecksumBad ? "Checksum fails - re-copy the address."
      : recipientBlocked ? recipientBlocked
      : recipientBad ? "Not a valid address."
      : usingConnected && acctKind === "contract" ? `Smart-contract wallet - it may not exist on ${dst.name}. Paste an address you control.`
      : usingConnected && acctKind === "error" ? "Couldn't check your account - paste an address or retry." : "";
    const totalFee = platformFee + protocolMaxFee + (forwardOn ? deliveryBudget : 0n);
    const laneProblem = lane && !lane.ok ? lane.reason : laneErr ? "Route unverified." : "";
    return (
      <div className="space-y-2.5">
        <AmountField value={amount} onChange={onAmountChange} bad={amountBad || !!amountNote || overBal} label="Amount of USDC"
          token={<><TokenAvatar src="https://assets.coingecko.com/coins/images/6319/small/usdc.png" symbol="USDC" size={18} />USDC</>}
          foot={<>
            {isConnected ? (bal === null ? (balErr ? <span className="text-warn">Balance unavailable <button onClick={loadBal} className="tap underline">retry</button></span> : <span>Reading balance…</span>)
              : <span>Balance <b className="text-fg" data-testid="arc-bridge-balance">{formatUsdc(bal)}</b><LiveMark refreshing={live.refreshing} stale={live.stale} error={live.error} /></span>) : <span>Connect to see your balance</span>}
            {amountNote ? <span className="text-warn">{amountNote}</span> : amountBad ? <span className="text-warn">up to 6 decimals</span> : null}
            {overBal && <span className="text-warn">more than you hold</span>}
            {overLimit && lane && <span className="text-warn">above the {formatUsdc(lane.burnLimit, 0)} USDC limit</span>}
            {feeLine && <span className="text-warn" role="status">{feeLine}</span>}
            {isConnected && bal !== null && maxRaw !== null && maxRaw > 0n && (
              <Presets onPct={(p) => {
                setAmount(formatUsdc(p >= 100 ? maxRaw : (maxRaw * BigInt(p)) / 100n).replace(/,/g, ""));
                setAmountNote("");
                setMaxNote(p >= 100 && arcHold > 0n ? `Kept ${formatUsdc(arcHold)} USDC back - on ${src.name} USDC pays the gas too.` : "");
              }} />
            )}
          </>} />
        {maxNote && <p className="-mt-1 text-[11px] text-mut">{maxNote}</p>}

        {(isConnected ? showRecipientInput : recipientOpen || recipientTyped !== "") && (
          <div>
            <input value={recipient} onChange={(e) => setRecipient(e.target.value.trim())} spellCheck={false} autoFocus={recipientOpen && !recipientTyped}
              placeholder={address ? `${address} (your wallet)` : `0x… address on ${dst.name}`} aria-label={`Recipient on ${dst.name}`}
              className={`input font-mono text-xs ${recipientBad ? "border-danger/60" : ""}`} />
            {recipientNote && <p className={`mt-1 text-[11px] ${recipientChecksumBad || recipientBad ? "text-danger" : "text-warn"}`}>{recipientNote}</p>}
            {!recipientBad && recipientTyped ? <RecipientCheck addresses={[recipientTyped]} chainId={dst.id} /> : null}
          </div>
        )}

        <ReceiveBox amount={amountRaw > 0n && fees ? `${maxFee > 0n && !forwardOn ? "≥ " : ""}${formatUsdc(receiveMin)}` : null} symbol="USDC"
          state={feesErr ? { kind: "error", text: "Fees unavailable" } : amountRaw > 0n && !fees ? { kind: "loading", text: "Loading fees…" } : { kind: "idle", text: "Enter an amount" }}
          fee={amountRaw > 0n && fees ? `${forwardOn ? "" : "≤ "}${formatUsdc(totalFee)} USDC` : null} time={amountRaw > 0n && fees ? eta : null}
          via={amountRaw > 0n && fees ? "Circle" : null}
          details={amountRaw > 0n && fees && <>
            {platformFee > 0n && feeCfg.recipient && <DetailRow k={`Platform fee (${bpsPercent(feeCfg.bps)})`} v={`${formatUsdc(platformFee)} USDC`} />}
            {feeWaived && <DetailRow k="Platform fee" v={BRIDGE_FEE_WAIVED_LABEL} />}
            <DetailRow k="Circle network fee" v={protocolMaxFee === 0n ? "free" : `${forwardOn ? "" : "≤ "}${formatUsdc(protocolMaxFee)} USDC`} />
            {forwardOn && <DetailRow k="Delivery by Circle" v={`${formatUsdc(deliveryBudget)} USDC`} />}
            {amountRaw > 0n && fees && <DetailRow k="Wallet asks" v={`${steps.length === 1 ? "once" : `${steps.length}×`} · ${steps.join(", ")}`} />}
            <DetailRow k="Last step" v={forwardOn ? "automatic - Circle mints it" : !toArc ? `you confirm on ${dst.name}` : relayerReady ? "automatic" : relayerUnknown ? "checking…" : `you confirm on ${dst.name}`} />
            <DetailRow k="Arrives at" v={isAddress(effRecipient) ? <span className="font-mono">{shortAddr(effRecipient)}{dstBal !== null ? ` · ${formatNative(dstBal)} ${gasSymbol(dst.id)} there` : ""}</span> : "-"} />
            <DetailRow k="Route" v={lane?.ok ? <>Circle CCTP V2 · up to {formatUsdc(lane.burnLimit, 0)} USDC · <a href={addressUrl(src, src.usdc)} target="_blank" rel="noopener noreferrer" className="hover:text-acc">USDC {shortAddr(src.usdc)}</a></> : laneRetrying ? "RPC busy - retrying…" : "verifying…"} />
            {needsApproval && (
              <label className="flex cursor-pointer items-center gap-2 text-mut">
                <input type="checkbox" checked={approval === "unlimited"} onChange={(e) => setApproval(e.target.checked ? "unlimited" : "exact")} className="h-3.5 w-3.5 accent-[rgb(var(--acc-rgb))]" />
                <span>Approve once (skip this step next time)</span>
              </label>
            )}
            {!showRecipientInput && <button type="button" onClick={() => setRecipientOpen(true)} className="tap text-acc hover:underline">Send to another address</button>}
            {recipientTyped && <button type="button" onClick={() => { setRecipient(""); setRecipientOpen(false); }} className="tap text-acc hover:underline">Send to my wallet</button>}
          </>} />

        {laneProblem && <ErrorLine text={laneProblem} onDismiss={laneErr ? () => { forgetLane(src.id, dst.id); setLaneTick((n) => n + 1); } : undefined} />}
        {(needsGas || dstUnverified) && amountRaw > 0n && (
          <p className="text-[11px] text-warn">{needsGas ? `No ${gasSymbol(dst.id)} on ${dst.name} for the mint (~${formatNative(dstGas!)}). You can send now, but need gas there to finish.` : `Couldn't read your ${dst.name} balance; ~${dstGas ? formatNative(dstGas) : "0.005"} ${gasSymbol(dst.id)} is needed to mint.`}</p>
        )}

        {!isConnected ? (
          <ConnectWallet fullWidth />
        ) : wrongChain ? (
          <button onClick={() => switchChain({ chainId: src.id }, { onError: (e: any) => toast({ kind: "err", text: errText(e) }) })}
            className="btn-primary w-full">Switch wallet to {src.name}</button>
        ) : (
          <button onClick={bridge} disabled={!canBridge} className="btn-primary w-full">
            {busy ? (step ? `${stepOrdinal(step, stepsAtStart.current)}${STEP_LABEL[step]}` : "Working…")
              : !lane ? (laneErr ? "Route unverified" : "Verifying route…")
              : !lane.ok ? "Route unavailable"
              : !fees ? (feesErr ? "Fees unavailable" : "Loading fees…")
              : mode === "fast" && !fastAvailable ? "Choose Standard"
              : overBal ? "Not enough USDC" : overLimit ? "Above per-transfer limit" : tooSmall ? "Amount too small for the fee"
              : gasNone ? `No ${gasSymbol(src.id)} on ${src.name} for network fees`
              : recipientBad ? `Invalid ${dst.name} address`
              : usingConnected && acctKind === "checking" ? "Checking your account type…"
              : usingConnected && acctKind !== "eoa" ? `Paste an address on ${dst.name}`
              : !isAddress(effRecipient) ? `Paste an address on ${dst.name}`
              : amountRaw > 0n ? `Bridge to ${dst.name}` : "Enter an amount"}
          </button>
        )}

        {/* The transfer just sent, tracked right here (burn -> Circle -> mint), with its links and actions. */}
        {justSent && renderTransfer(justSent)}
      </div>
    );
  })();

  return (
    <div className="space-y-3">
      {view === "form" && embedded && compactForm}
      {view === "form" && !embedded && (
      <div className={embedded ? "space-y-3" : "glass space-y-3 p-4"}>
        {/* DIRECTION + FROM/TO - hidden when the unified card drives the selection. */}
        {!embedded && (<>
        <div className="grid grid-cols-2 gap-1.5 rounded-xl border border-white/[0.08] bg-white/[0.02] p-1">
          {(["toArc", "fromArc"] as const).map((d) => (
            <button key={d} onClick={() => { if (dir !== d) swapDirection(); }} aria-pressed={dir === d}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition ${dir === d ? "bg-acc/15 text-acc" : "text-mut hover:text-fg"}`}>
              {d === "toArc" ? "→ To Arc" : "← From Arc"}
            </button>
          ))}
        </div>

        {/* FROM */}
        <div>
          <div className="label mb-1">From</div>
          {dir === "toArc" ? chainPicker("From") : arcTile}
        </div>
        {/* TO */}
        <div>
          <div className="label mb-1">To</div>
          {dir === "toArc" ? arcTile : chainPicker("To")}
        </div>
        </>)}

        {/* AMOUNT */}
        <div>
          <div className="mb-1 flex items-center justify-between">
            <span className="label">Send</span>
            {/* "max" cannot mean the whole balance on Arc: USDC is the gas coin there, so an
                amount that empties the wallet leaves nothing to sign the approval with, and the
                wallet reports that as "insufficient funds" at the confirmation screen with
                nothing pointing back at the amount. Off Arc the reserve is 0 and max is max. */}
            {/* 20% · 50% · max, all off the SPENDABLE balance (maxRaw keeps Arc's gas reserve back). */}
            {isConnected && bal !== null && maxRaw !== null && (
              <div className="flex items-center gap-2 text-[11px]">
                {[20, 50].map((p) => (
                  <button key={p} onClick={() => { setAmount(formatUsdc((maxRaw * BigInt(p)) / 100n).replace(/,/g, "")); setAmountNote(""); setMaxNote(""); }}
                    className="text-acc hover:underline">{p}%</button>
                ))}
                <button
                  onClick={() => {
                    // From the LIVE balance and gas price. A quarter more than the burn actually
                    // refuses below (arcHold): the burn re-reads the price seconds later, and
                    // without the headroom a small rise in between made Bridge reject the exact
                    // amount max had just produced, while telling the user to press max.
                    setAmount(formatUsdc(maxRaw).replace(/,/g, ""));
                    setAmountNote("");
                    setMaxNote(arcHold > 0n ? `Kept ${formatUsdc(arcHold)} USDC back - on ${src.name} USDC pays the gas too.` : "");
                  }}
                  className="font-semibold text-acc hover:underline">Max</button>
              </div>
            )}
          </div>
          <div className="flex gap-2">
            <input inputMode="decimal" placeholder="0.00" value={amount} onChange={(e) => onAmountChange(e.target.value)}
              className={`input flex-1 font-mono text-base ${amountBad || amountNote ? "border-danger/60" : ""}`} />
            <div className="flex shrink-0 items-center gap-2 rounded-xl border border-white/[0.08] bg-white/[0.03] px-3 text-sm font-semibold">USDC</div>
          </div>
          <div className="mt-1 text-[11px] text-mut">
            {isConnected ? (bal === null ? (balErr ? <span className="text-warn">Balance unavailable. <button onClick={loadBal} className="underline">retry</button></span> : <>Reading balance…</>) : <><b className="text-fg" data-testid="arc-bridge-balance">{formatUsdc(bal)} USDC</b><LiveMark refreshing={live.refreshing} stale={live.stale} error={live.error} /> on {src.name}</>) : <>Connect to see your balance.</>}
            {amountNote ? <span className="ml-1 text-warn">· {amountNote}</span> : amountBad ? <span className="ml-1 text-warn">· up to 6 decimals</span> : maxNote ? <span className="ml-1">· {maxNote}</span> : null}
            {overBal && <span className="ml-1 text-warn">· more than you hold</span>}
            {onArc && bal !== null && arcHold > 0n && !maxNote && !feeLine && <span className="ml-1">· max leaves ~{formatUsdc(arcHold)} USDC for fees</span>}
            {feeLine && <span className="ml-1 text-warn" role="status">· {feeLine}{gasLow && <> · bridge some {gasSymbol(src.id)} to {src.name} first</>}</span>}
            {overLimit && lane && <span className="ml-1 text-warn">· above the {formatUsdc(lane.burnLimit, 0)} USDC per-transfer limit</span>}
          </div>
          {/* Only when an approval is actually coming. Offering a one-time technical choice on
              every visit, including the visits where it changes nothing, is a decision asked of
              someone who has no way to know it does not apply to them. */}
          {needsApproval && (
            <label className="mt-1.5 flex cursor-pointer items-center gap-2 text-[11px] text-mut">
              <input type="checkbox" checked={approval === "unlimited"} onChange={(e) => setApproval(e.target.checked ? "unlimited" : "exact")} className="h-3.5 w-3.5 accent-[rgb(var(--acc-rgb))]" />
              <span>Approve once <span className="opacity-70">· skip this step on future transfers</span></span>
            </label>
          )}
        </div>

        {/* RECIPIENT
            The common case is "my own wallet", and for that case an empty address box is a
            field to read, understand and decide not to fill in. It collapses to one line that
            states where the money lands, and opens the moment there is anything to say - a
            typed address, a smart-contract wallet, a failed check - or when asked. */}
        <div>
          <div className="mb-1 flex items-center justify-between">
            <span className="label">Recipient on {dst.name}</span>
            {recipientTyped
              ? <button onClick={() => { setRecipient(""); setRecipientOpen(false); }} className="text-[11px] text-acc hover:underline">use my wallet</button>
              : recipientOpen ? null
              : <button onClick={() => setRecipientOpen(true)} className="tap text-[11px] text-acc hover:underline">send elsewhere</button>}
          </div>
          {showRecipientInput ? (
            <input value={recipient} onChange={(e) => setRecipient(e.target.value.trim())} spellCheck={false} autoFocus={recipientOpen && !recipientTyped}
              placeholder={address ? `${address} (your wallet)` : `0x… address on ${dst.name}`} className={`input font-mono text-xs ${recipientBad ? "border-danger/60" : ""}`} />
          ) : (
            <div className="rounded-xl border border-white/[0.08] bg-white/[0.02] px-3 py-2.5 text-xs">
              <span className="text-mut">Your wallet · </span><span className="font-mono text-fg">{shortAddr(effRecipient as `0x${string}`)}</span>
            </div>
          )}
          <div className="mt-1 text-[11px] text-mut">
            {recipientChecksumBad ? <span className="text-danger">Checksum fails - re-copy the address.</span>
              : recipientBlocked ? <span className="text-danger">{recipientBlocked}</span>
              : recipientBad ? <span className="text-danger">Not a valid address.</span>
              : usingConnected && acctKind === "checking" ? <>Checking your account…</>
              : usingConnected && acctKind === "error" ? <span className="text-warn">Couldn&apos;t check your account. <button onClick={() => setAcctTick((n) => n + 1)} className="underline">retry</button> or paste an address.</span>
              : usingConnected && acctKind === "contract" ? <span className="text-warn">Smart-contract wallet - it may not exist on {dst.name}. Paste an address you control.</span>
              : isAddress(effRecipient) ? <><b className="text-fg">{shortAddr(effRecipient)}</b>{dstBal !== null ? <> · {formatNative(dstBal)} {gasSymbol(dst.id)} there</> : dstReadErr ? <> · <span className="text-warn">balance unreadable</span></> : null}</>
              : <>Connect a wallet or paste an address.</>}
          </div>
        </div>

        {/* SUMMARY */}
        <div className="rounded-lg border border-white/[0.06] bg-white/[0.02] p-3 text-[11px]">
          {amountRaw > 0n && fees ? (
            <div className="space-y-1">
              <div className="flex items-center justify-between"><span className="text-mut">You receive on {dst.name}</span>
                <span className="font-mono font-bold text-fg">{maxFee > 0n && !forwardOn ? "≥ " : ""}{formatUsdc(receiveMin)} USDC</span></div>
              {feeWaived && <div className="flex items-center justify-between text-mut"><span>Platform fee</span><span className="text-fg">{BRIDGE_FEE_WAIVED_LABEL}</span></div>}
              {platformFee > 0n && feeCfg.recipient && (
                <div className="flex items-center justify-between text-mut"><span>Platform fee ({bpsPercent(feeCfg.bps)}) → platform</span>
                  <span className="text-fg">{formatUsdc(platformFee)} USDC</span></div>
              )}
              <div className="flex items-center justify-between text-mut"><span>Circle network fee</span>
                <span className="text-fg">{protocolMaxFee === 0n ? "free" : `${forwardOn ? "" : "≤ "}${formatUsdc(protocolMaxFee)} USDC`}</span></div>
              {/* Charged in full: Circle spends the whole delivery budget on the destination gas and
                  refunds none of it, so this is a price, not a cap. */}
              {forwardOn && (
                <div className="flex items-center justify-between text-mut"><span>Delivery by Circle</span>
                  <span className="text-fg">{formatUsdc(deliveryBudget)} USDC</span></div>
              )}
              <div className="flex items-center justify-between text-mut"><span>Arrives in</span><span className="text-fg">{eta}</span></div>
              {/* The count and the names, before anyone starts. Three wallet prompts arriving
                  unannounced reads as something going wrong; the same three, listed in advance,
                  read as a flow with an end. "Route: Circle CCTP V2" moved to the footer line,
                  where it was already written, to make room for this. */}
              <div className="flex items-center justify-between gap-3 text-mut">
                <span>Wallet asks</span>
                <span className="truncate text-right text-fg">{steps.length === 1 ? "once" : `${steps.length}×`} · {steps.join(", ")}</span>
              </div>
              <div className="flex items-center justify-between text-mut"><span>Last step</span>
                <span className="text-fg">{forwardOn ? "automatic - Circle mints it" : !toArc ? `you confirm on ${dst.name}` : relayerReady ? "automatic - nothing to do" : relayerUnknown ? "checking…" : `you confirm on ${dst.name}`}</span></div>
            </div>
          ) : <span className="text-mut">{feesErr ? <span className="text-warn/90">Fees unavailable.</span> : "Enter an amount."}</span>}
        </div>

        {(needsGas || dstUnverified) && amountRaw > 0n && (
          <div className="rounded-lg border border-warn/25 bg-warn/[0.06] p-2.5 text-[11px] leading-relaxed text-warn">
            {needsGas
              ? <>No {gasSymbol(dst.id)} on {dst.name} to pay for the mint (~{formatNative(dstGas!)}). You can burn now, but need gas there to finish.</>
              : <>Couldn&apos;t read the {dst.name} balance. ~{dstGas ? formatNative(dstGas) : "0.005"} {gasSymbol(dst.id)} is needed to mint.</>}
          </div>
        )}

        {/* LANE CHECK
            A passing check is reassurance, not information: the contract address, the verification
            timestamp and the per-transfer ceiling matter to someone auditing the route and to
            nobody who is trying to move 50 USDC. So the good case is four words with the detail
            one click away; every FAILING case stays fully spelled out, because that is the case
            where the reader has to do something. */}
        <div className="text-[10px] leading-relaxed text-mut">
          {lane?.ok ? (
            <>
              <span className="text-up">✓</span> Route verified{" "}
              <button onClick={() => setLaneDetail((v) => !v)} className="tap underline decoration-dotted underline-offset-2 hover:text-fg">{laneDetail ? "hide" : "details"}</button>
              {laneDetail && (
                <span> · checked {new Date(lane.verifiedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })} on-chain · up to {formatUsdc(lane.burnLimit, 0)} USDC per transfer · <a href={addressUrl(src, src.usdc)} target="_blank" rel="noopener noreferrer" className="hover:text-fg">USDC {shortAddr(src.usdc)}</a></span>
              )}
            </>
          )
            : lane ? <span className="text-danger">✗ {lane.reason}</span>
            : laneRetrying ? <span className="text-warn">{src.name} RPC busy - retrying…</span>
            : laneErr ? <span className="text-warn">Lane unverified. <button onClick={() => { forgetLane(src.id, dst.id); setLaneTick((n) => n + 1); }} className="underline">retry</button></span>
            : <>Verifying lane…</>}
        </div>

        {!isConnected ? (
          <ConnectWallet />
        ) : wrongChain ? (
          <button onClick={() => switchChain({ chainId: src.id }, { onError: (e: any) => toast({ kind: "err", text: errText(e) }) })}
            className="btn-primary w-full">Switch wallet to {src.name}</button>
        ) : (
          <button onClick={bridge} disabled={!canBridge} className="btn-primary w-full">
            {busy ? (step ? `${stepOrdinal(step, stepsAtStart.current)}${STEP_LABEL[step]}` : "Working…")
              : !lane ? (laneErr ? "Lane unverified" : "Verifying lane…")
              : !lane.ok ? "Lane unavailable"
              : !fees ? (feesErr ? "Fees unavailable" : "Loading fees…")
              : mode === "fast" && !fastAvailable ? "Choose Standard"
              : overBal ? "Not enough USDC" : overLimit ? "Above per-transfer limit" : tooSmall ? "Amount too small for the fee"
              : gasNone ? `No ${gasSymbol(src.id)} on ${src.name} for network fees`
              : recipientBad ? `Invalid ${dst.name} address`
              : usingConnected && acctKind === "checking" ? "Checking your account type…"
              : usingConnected && acctKind !== "eoa" ? `Paste an address on ${dst.name}`
              : !isAddress(effRecipient) ? `Paste an address on ${dst.name}`
              : amountRaw > 0n ? `Bridge ${formatUsdc(amountRaw)} USDC to ${dst.name}` : "Enter an amount"}
          </button>
        )}

        <p className="text-center text-[10px] leading-relaxed text-mut">
          Circle CCTP V2{forwardOn ? " + Forwarding" : ""} · no custody, nothing wrapped · network + routing included
        </p>
      </div>
      )}

      {/* TRACKED TRANSFERS - only in the History view (kept out of the main bridge flow). */}
      {view === "history" && transfers.length > 0 && (
        <div className="glass space-y-2 p-4">
          <div className="flex items-center justify-between">
            <span className="label">Your transfers</span>
            <span className="text-[10px] text-mut">{serverQueue && relayerReady ? "auto-minted, tab open or not" : serverQueue ? "tracked server-side" : "saved in this browser"}</span>
          </div>
          {transfers.map((t) => renderTransfer(t))}
        </div>
      )}

      {/* RESUME - track a burn by hash, in the History views only. */}
      {(view === "history" || view === "resume") && (
      <div className="text-center">
        {!resumeOpen ? (
          <button onClick={() => setResumeOpen(true)} className="text-[11px] text-mut hover:text-fg">Track a burn by its hash</button>
        ) : (
          <div className="glass space-y-2 p-3 text-left">
            <div className="label">Track a burn</div>
            <select value={resumeChainId} onChange={(e) => setResumeChainId(Number(e.target.value))} className="input text-xs">
              <option value={ARC_CHAIN_ID}>Arc (a burn leaving Arc)</option>
              {[...CCTP_SOURCE_CHAINS].sort((a, b) => rank(a.id) - rank(b.id) || a.name.localeCompare(b.name)).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </select>
            <input value={resumeTx} onChange={(e) => setResumeTx(e.target.value.trim())} placeholder="0x… burn transaction hash on the source chain" spellCheck={false} className="input font-mono text-xs" />
            <div className="flex gap-2">
              <button onClick={resume} className="btn-primary !px-3 !py-1.5 !text-[11px]">Track</button>
              <button onClick={() => setResumeOpen(false)} className="btn-ghost !px-3 !py-1.5 !text-[11px]">Cancel</button>
            </div>
            <p className="text-[10px] text-mut">Any CCTP burn to or from Arc. The mint always goes to the recipient sealed in the burn.</p>
          </div>
        )}
      </div>
      )}
    </div>
  );
}

function Step({ ok, active, label, sub, note }: { ok?: boolean; active?: boolean; label: string; sub: React.ReactNode; note?: string }) {
  return (
    <li className={`rounded-lg border p-2 ${ok ? "border-up/30 bg-up/[0.06]" : active ? "border-acc/30 bg-acc/[0.05]" : "border-white/[0.06] bg-white/[0.02]"}`}>
      <div className={`truncate text-[10px] font-semibold ${ok ? "text-up" : active ? "text-acc" : "text-mut"}`}>{ok ? "✓ " : active ? "◌ " : "○ "}{label}</div>
      <div className="mt-0.5 truncate text-[10px] text-mut">{sub}</div>
      {note && <div className="mt-0.5 text-[10px] text-warn">{note}</div>}
    </li>
  );
}
