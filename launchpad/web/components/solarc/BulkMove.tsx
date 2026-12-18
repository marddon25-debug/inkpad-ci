"use client";
// The bulk mover (/tools, steps 3 to 5): USDC from any chain to any chain (Solana, Arc and every Circle EVM chain), up
// to 200 wallets, in four choices, then one receipt and one button:
//   3 scope   within one chain (plain transfers, free) or across chains (Circle, 1%)
//   4 type    1 → many (your connected wallet pays everyone), many → many (#k pays #k), many → 1 (your generated wallets)
//   5 chain   one chain, or From → To
//   6 send    who receives and how much, then the receipt
// Strategies, fees and pairing are planned in lib/bulk/route.ts; every chain call is in lib/client/bulk.ts.
import { useEffect, useMemo, useRef, useState } from "react";
import { isAddress, parseEther, type Address, type Hex } from "viem";
import { privateKeyToAddress } from "viem/accounts";
import { address as solAddress, type Address as SolAddress } from "@solana/kit";
import { ChainPicker, chainIcon } from "./ChainPicker";
import { RemoteImg } from "@/components/TokenAvatar";
import { fromRaw, readToken, toRaw, tokenBalances, type SendToken } from "@/lib/client/tokens";
import { BULK_CHAINS, WITHIN_CHAINS, bulkChain, txLink, type BulkChain } from "@/lib/bulk/chains";
import { legBurn, planRoute, routeProblem, runFee, stageKeyAt, wholeLeg, type RoutePlan, transferCount } from "@/lib/bulk/route";
import { feeBpsFor } from "@/lib/bulk/feeFree";
import { SOLARC_FEE_BPS, SOLARC_MAX_WALLETS, addressOfKey, arcKeyAt, burnFor, drawAmounts, planSolToArc, usdcMicro, usdcText } from "@/lib/solarc/plan";
import {
  FEE_WALLET_EVM, GAS_UNITS, connectEvm, discoverEvmWallets, evmBalances, evmManySenders, evmBurn, evmBurnMany, evmGasPrice, evmSendMany, evmUsdcSend, fundRouting, gasNeed, arcGasKeep, landingFor,
  evmNativeSend, evmTokenSend, isUnconfirmed, solKeyBurn, solKeyTokenSend, solKeyFee, solKeySolSend, solKeyUsdcSend, solWalletBurns, switchEvm, viemChain, type EvmWalletInfo, type Landing,
} from "@/lib/client/bulk";
import { arcBalances, arcGasPrice, arcMultisend, arcSend, circleFees, circleMessage, solBalances, solBurnToArc, solFundMiddles, solManyBalances, solMessageRent, solUsdcAccountRent, type MidWallet } from "@/lib/client/solarc";
import type { useSolanaWallet } from "@/lib/sol/wallet";
import { Field, More, Panel, Problem, Receipt, Rows, Seg, TIERS, short, type Row, type RowState } from "./ui";
import { NextSteps, type Finished } from "./NextSteps";
import { hypeFilled, quoteHype, sendHype } from "@/lib/client/hype";
import { InboxFund } from "./InboxFund";
import { HyperToElysium } from "./HyperToElysium";
import { INBOX_PER_POST, setInboxPoster, walletPoster } from "@/lib/client/inbox";
import { recipientBlockReason, solRecipientBlockReason } from "@/lib/recipientSafety";

type Tier = "low" | "med" | "high";
interface Gen { label: string; address: Address; key: Hex }
const WALLET_CHAIN = "solana:mainnet";
const SCALE = 10n ** 12n;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Solana confirmed it, but the node could not hand the transaction back yet: the transfer landed. */
const landedAnyway = (msg: string) => msg.includes("Confirmed, but the transaction could not be read back");
const errText = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0].slice(0, 300) : String(e));
/** USDC's logo, loaded same-origin through /api/logo (CoinGecko is on its allowlist). */
const USDC_ICON = <RemoteImg src="https://assets.coingecko.com/coins/images/6319/small/usdc.png" alt="" size={18} className="rounded-full" fallback={<span className="grid h-[18px] w-[18px] place-items-center rounded-full bg-[#2775CA] text-[9px] font-bold text-white">$</span>} />;
/** The least a NEW Solana wallet can hold (rent-exempt minimum for a plain account). */
const SOL_RENT_MIN = 890_880n;
/** Gas units budgeted per same-chain transfer (zkSync-stack chains charge far more than an Ethereum-style 21k-70k). */
const txUnits = (c: BulkChain) => (c.key === "zksync" || c.key === "abstract" ? 600_000n : GAS_UNITS.transfer);
/** A coin amount (lamports or wei) as text, up to 6 decimals. */
const coinText = (v: bigint, c: BulkChain) => { const n = Number(v) / (c.family === "sol" ? 1e9 : 1e18); return n.toLocaleString("en-US", { maximumFractionDigits: n < 1 ? 6 : 4 }); };
/** The gas coin typed in whole units (SOL: 9 dp, EVM coins: 18 dp); blank or bad = 0. */
const gasCoin = (v: string, c: BulkChain): bigint => {
  const t = v.trim();
  if (!/^\d*\.?\d*$/.test(t) || !t || t === ".") return 0n;
  if (c.family === "evm") return parseEther(t);
  const [i, f = ""] = t.split(".");
  return BigInt(i || "0") * 1_000_000_000n + BigInt((f + "000000000").slice(0, 9));
};
const gasText = (wei: bigint, c: BulkChain) => `${(Number(wei) / 1e18).toFixed(c.gasInUsdc ? 4 : 6)} ${c.gasSymbol}`;

interface LegQuote { from: string; to: string; landing: Landing; burn: bigint; maxFee: bigint; deliver: bigint; ok: boolean; why?: string }
interface Review {
  from: BulkChain; to: BulkChain; plan: RoutePlan; legs: LegQuote[]; fee: bigint; fastBps: number;
  /** generated senders: the wallet that pays UniPad's fee (the richest one that can). */
  feePayer?: string;
  /** hub (→ Arc, one sender): one burn of `hubBurn` to `hub`, which pays `payouts` on Arc. */
  hub?: { address: Address; key: Hex; burn: bigint; maxFee: bigint; arrive: bigint; fee: bigint; payouts: Array<{ to: Address; amount: bigint }> };
  /** your EVM wallet hands the run to the routing wallet first. */
  routing?: { key: Hex; address: Address; usdc: bigint; gas: bigint; gasPrice: bigint };
  needSol?: bigint; haveSol?: bigint | null; needUsdc: bigint; haveUsdc: bigint | null;
  /** within one chain: plain transfers (no Circle, no UniPad fee), plus `gasEach` of the gas coin to every recipient. */
  local?: { gasEach: bigint; native: boolean; token?: SendToken };
  /** Solana: what is truly spent (fees) vs a deposit that comes back (account rent). */
  costs?: { fees: bigint; deposit: bigint; depositNote: string };
  /** → HyperEVM as native HYPE (Relay, one deposit per leg): the HYPE each ok leg is quoted to deliver (wei, by leg). */
  hype?: { out: bigint[] };
}


type Fund = "sol" | "evm" | "gen";
type ShapeKey = "one-many" | "many-many" | "many-one";
const SHAPES: ReadonlyArray<[ShapeKey, string, string]> = [
  ["one-many", "1 → many", "Your wallet pays up to 200 wallets"],
  ["many-many", "many → many", "Each of your wallets pays its pair"],
  ["many-one", "many → 1", "Gather your wallets into one"],
];

export function BulkMove({ w, seed, evmAll, evmPicked, solPicked, onDone, onWallets, onExport, onBusy }: {
  w: ReturnType<typeof useSolanaWallet>; seed: Hex; evmAll: Gen[]; evmPicked: Gen[]; solPicked: MidWallet[]; onDone: () => void;
  /** True while a review or a run is in progress (the routing wallet's send-back stays locked meanwhile). */
  onBusy?: (busy: boolean) => void;
  /** Re-read just these wallets' balances (a transfer of theirs was sent or landed). */
  onWallets: (addresses: string[]) => void;
  /** Download the generated wallets' keys (the page's export). */
  onExport: (k: "evm" | "solana") => void;
}) {
  // ?chain=<key> (e.g. /tools?tool=multisender&chain=elysium) opens the multisender on that chain, within it
  const linked = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("chain") : null;
  const startChain = linked && WITHIN_CHAINS.some((c) => c.key === linked) ? linked : null;
  const [fromKey, setFromKey] = useState(startChain ?? "solana");
  const [toKey, setToKey] = useState(startChain ?? "arc");
  const [scope, setScope] = useState<"between" | "within">("within");
  const [gasEach, setGasEach] = useState("0");
  const [shape, setShape] = useState<ShapeKey>("one-many");
  const [receiver, setReceiver] = useState<"gen" | "paste" | "mine" | "gen1">("gen");
  /** 1 → many: who pays: your connected wallet ("mine") or one of your generated wallets (its address). */
  const [payer, setPayer] = useState("mine");
  /** many → 1: which generated wallet receives, when "One of my wallets" is picked. */
  const [gatherTo, setGatherTo] = useState("");
  const [paste, setPaste] = useState("");
  const [sizing, setSizing] = useState<"same" | "split" | "range" | "all">("same");
  const [asset, setAsset] = useState<"usdc" | "native" | "token">("usdc");
  /** "Other token": the address typed, and the token read from the chain (for `tokenChain` only). */
  const [tokenAddr, setTokenAddr] = useState("");
  const [token, setToken] = useState<(SendToken & { chain: string }) | null>(null);
  const [tokenBusy, setTokenBusy] = useState(false);
  const [amount, setAmount] = useState("5");
  const [max, setMax] = useState("10");
  const [tier, setTier] = useState<Tier>("low");
  /** Sending to HyperEVM: arrive as its coin, HYPE (Relay), or as USDC (Circle). */
  const [receiveAs, setReceiveAs] = useState<"hype" | "usdc">("hype");
  const [evmWallets, setEvmWallets] = useState<EvmWalletInfo[]>([]);
  const [evm, setEvm] = useState<{ info: EvmWalletInfo; address: Address } | null>(null);
  const [review, setReview] = useState<Review | null>(null);
  const [busy, setBusy] = useState("");
  useEffect(() => { onBusy?.(!!busy); }, [busy]); // eslint-disable-line react-hooks/exhaustive-deps
  const [error, setError] = useState("");
  const [rows, setRows] = useState<Row[]>([]);
  /** The run: when it started and ended (live clock), and what landed (the "what next" screen). */
  const [run, setRun] = useState<{ start: number; end?: number } | null>(null);
  const [finished, setFinished] = useState<Finished | null>(null);
  // balances re-read as transfers land, at most every 4 s, so the wallet list above moves with the run
  const lastRefresh = useRef(0);
  /** Each progress row's sending wallet, so a row's update re-reads both ends. */
  const senderOf = useRef(new Map<string, string>());
  const refreshSoon = () => { if (Date.now() - lastRefresh.current > 4_000) { lastRefresh.current = Date.now(); onDone(); } };
  const from = bulkChain(fromKey), to = bulkChain(toKey);
  // 1 → many: your connected wallet pays (Phantom on Solana, MetaMask & co on EVM); many → …: your generated wallets
  const single = shape === "one-many";
  const sender: "mine" | "gen" = single && payer === "mine" ? "mine" : "gen";
  /** 1 → many paid by a generated wallet: its key signs everything; no wallet prompt, no routing hop. */
  const genPayer = single && payer !== "mine";
  /** HyperEVM → Elysium: HYPE through the Elysium inbox (its own panel). */
  const elysMode = scope === "between" && fromKey === "hyp" && toKey === "elysium";
  /** Elysium, 1 → many, your wallet pays: no wallet can sign there, so your HYPE crosses from HyperEVM into the routing
   *  wallet (only what it lacks), which pays everyone; the same panel as HyperEVM → Elysium. */
  const elysMine = scope === "within" && !!bulkChain(fromKey).inbox && single && payer === "mine";
  /** → HyperEVM, arriving as HYPE: Relay instead of Circle (EVM origins). */
  const hypeMode = scope === "between" && toKey === "hyp" && bulkChain(fromKey).family === "evm" && receiveAs === "hype";
  /** 0 when the connected wallet (Solana or EVM) is the platform owner's: no UniPad fee. */
  const feeBps = feeBpsFor(w.address, evm?.address);
  const fund: Fund = sender === "gen" ? "gen" : from.family === "sol" ? "sol" : "evm";
  // what moves: USDC, or (within one chain) the chain's own coin; a chain with no USDC we vouch for sends its coin only
  const nativeOnly = from.family === "evm" && !from.usdc;
  const isToken = scope === "within" && asset === "token" && !!token && token.chain === from.key;
  const isNative = scope === "within" && !from.gasInUsdc && !isToken && asset !== "token" && (asset === "native" || nativeOnly);
  const unit = isToken ? token!.symbol : isNative ? from.gasSymbol : "USDC";
  const fmt = (v: bigint) => (isToken ? fromRaw(v, token!.decimals) : isNative ? coinText(v, from) : usdcText(v));
  const findToken = async () => {
    setError(""); setToken(null); setTokenBusy(true);
    try { setToken({ ...(await readToken(from, tokenAddr)), chain: from.key }); } catch (e) { setError(errText(e)); } finally { setTokenBusy(false); }
  };
  const parseAmt = (v: string, label: string) => {
    if (isToken) return toRaw(v, token!.decimals, label);
    if (asset === "token") throw new Error("Paste the token's address and press Find first.");
    if (!isNative) return usdcMicro(v, label);
    const x = gasCoin(v, from);
    if (x <= 0n) throw new Error(`${label}: enter an amount of ${from.gasSymbol}.`);
    return x;
  };
  useEffect(() => { if (scope === "between" && bulkChain(fromKey).localOnly) setFromKey("solana"); }, [scope, fromKey]);
  // Elysium is reached from HyperEVM only (its inbox lives there)
  useEffect(() => { if (scope === "between" && toKey === "elysium" && fromKey !== "hyp") setToKey("arc"); }, [scope, fromKey, toKey]);
  useEffect(() => {
    if (scope === "within") { if (toKey !== fromKey) setToKey(fromKey); }
    else if (toKey === fromKey) setToKey(fromKey === "arc" ? "solana" : "arc");
  }, [scope, fromKey, toKey]);
  // within one chain, your generated wallets paying your generated wallets would pay themselves: paste instead
  const selfPay = scope === "within" && shape === "many-many";
  useEffect(() => {
    const want = shape === "many-one" ? (receiver === "gen" ? "mine" : receiver) : selfPay ? "paste" : receiver === "mine" || receiver === "gen1" ? "gen" : receiver;
    if (want !== receiver) setReceiver(want);
  }, [shape, receiver, selfPay]);
  useEffect(() => discoverEvmWallets((x) => setEvmWallets((l) => (l.some((y) => y.id === x.id) ? l : [...l, x]))), []);
  // Elysium & co: the connected EVM wallet posts the signed transfers to the parent chain's inbox
  useEffect(() => { setInboxPoster(evm ? walletPoster(evm.info.provider, evm.address, (c) => switchEvm(evm.info, c), viemChain) : null); return () => setInboxPoster(null); }, [evm]);
  useEffect(() => { if (sender === "mine" && sizing === "all") setSizing("same"); }, [sender, sizing]);
  const pickedKey = `${evmPicked.map((x) => x.address).join()}|${solPicked.map((m) => m.address).join()}`;
  useEffect(() => { if (token && token.chain !== fromKey) setToken(null); }, [fromKey, token]);
  useEffect(() => { setReview(null); }, [fromKey, toKey, fund, scope, gasEach, asset, token, shape, payer, gatherTo, receiver, paste, sizing, amount, max, tier, pickedKey, evm?.address, w.address]);
  const rowOf = (wallet: string, patch: Partial<Row>) => {
    if (patch.state === "landed") refreshSoon();
    if (patch.state === "landed" || patch.state === "sent") { const from = senderOf.current.get(wallet); onWallets(from && from !== wallet ? [wallet, from] : [wallet]); }
    setRows((rs) => rs.map((r) => (r.wallet === wallet ? { ...r, ...patch, links: patch.links ? [...r.links, ...patch.links] : r.links } : r)));
  };

  const senders = useMemo((): string[] => {
    if (sender === "mine") return from.family === "sol" ? (w.address ? [w.address] : []) : evm ? [evm.address] : [];
    const mine = from.family === "sol" ? solPicked.map((m) => m.address) : evmPicked.map((x) => x.address as string);
    if (genPayer) return mine.some((a) => a.toLowerCase() === payer.toLowerCase()) ? [payer] : [];
    return mine;
  }, [sender, from.family, w.address, evm, solPicked, evmPicked, genPayer, payer]);
  const recipients = useMemo((): { list: string[]; bad: string[] } => {
    if (receiver === "gen") return { list: to.family === "sol" ? solPicked.map((m) => m.address) : evmPicked.map((x) => x.address), bad: [] };
    if (receiver === "mine") { const a = to.family === "sol" ? w.address : evm?.address; return { list: a ? [a] : [], bad: [] }; }
    if (receiver === "gen1") return { list: gatherTo ? [gatherTo] : [], bad: [] };
    const lines = paste.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
    // a published-key wallet / burn address counts as a bad destination (lib/recipientSafety.ts)
    const ok = (a: string) => { if (recipientBlockReason(a) || solRecipientBlockReason(a)) return false; if (to.family === "evm") return isAddress(a); try { solAddress(a); return true; } catch { return false; } };
    const good = lines.filter(ok);
    return { list: shape === "many-one" ? good.slice(0, 1) : good, bad: [...lines.filter((a) => !ok(a)), ...(shape === "many-one" ? good.slice(1) : [])] };
  }, [receiver, paste, to.family, solPicked, evmPicked, shape, w.address, evm?.address, gatherTo]);
  const canSwap = scope === "between";
  const swap = () => { if (canSwap) { setFromKey(toKey); setToKey(fromKey); } };

  const preview = async () => {
    setError(""); setReview(null); setBusy("preview");
    try {
      const problem = routeProblem(from, to);
      if (problem) throw new Error(problem);
      if (recipients.bad.length) throw new Error(shape === "many-one" && recipients.list.length ? "Many → 1 sends to one address: paste just one." : `Not a ${to.name} address: ${recipients.bad[0].slice(0, 16)}…`);
      if (shape === "many-many" && recipients.list.length === 1 && senders.length > 1) throw new Error("Only one recipient: pick many → 1 instead.");
      if (sender === "mine" && from.family === "evm" && !evm) throw new Error(`Connect your EVM wallet to send from ${from.name}.`);
      if (isNative && scope !== "within") throw new Error("Coins move within one chain only.");
      // the number of TRANSFERS planRoute makes: one per recipient (1 → many), else one per sender (many → many wraps
      // round the recipients when senders outnumber them). min(senders, recipients) sent 2x the total (audit r6-tools-1).
      const count = BigInt(transferCount(shape, senders.length, recipients.list.length));
      const sz = sizing === "all" ? { kind: "all" as const }
        : sizing === "same" ? { kind: "same" as const, amount: parseAmt(amount, "Amount") }
        : sizing === "split" ? { kind: "same" as const, amount: parseAmt(amount, "Total") / count }
        : { kind: "range" as const, min: parseAmt(amount, "Minimum"), max: parseAmt(max, "Maximum"), seed: `${Date.now()}` };
      if (sz.kind === "same" && sz.amount <= 0n) throw new Error("That total is too small to split across every wallet.");
      const plan = planRoute({ from, to, senders, recipients: recipients.list, sizing: sz, oneSender: single });
      if (plan.strategy === "local") { setReview(await localReview(plan)); return; }
      if (hypeMode) { setReview(await hypeReview(plan)); return; }
      const [fees, landings] = await Promise.all([circleFees(from.domain, to.domain), Promise.all(plan.legs.map((l) => landingFor(to, l.to)))]);
      const setup = landings.some((l) => l.createsAccount) ? await circleFees(from.domain, to.domain, true) : null;
      if (!fees.forward) throw new Error(`Circle is not delivering to ${to.name} right now; try again shortly.`);
      const fastBps = fees.fastBps ?? fees.standardBps;
      const fwd = (l: Landing) => (l.createsAccount && setup?.forward ? setup.forward[tier] : fees.forward![tier]);

      // ── one sender → Arc: one transfer to a hub, paid out on Arc ──
      if (plan.strategy === "hub") {
        const hubKey = arcKeyAt(seed, 0), hubAddress = addressOfKey(hubKey);
        const sp = planSolToArc(plan.legs.map((l) => ({ to: l.to as Address, amount: l.deliver! })), hubAddress);
        const { burn, maxFee } = burnFor(sp.arrive, fastBps, fees.forward[tier]);
        const r: Review = { from, to, plan, legs: [], fee: sp.fee, fastBps, needUsdc: burn, haveUsdc: null,
          hub: { address: hubAddress, key: hubKey, burn, maxFee, arrive: sp.arrive, fee: sp.fee, payouts: sp.payouts } };
        if (genPayer) await genFunds(r, 1); else await mineFunds(r, 1);
        setReview(r); return;
      }
      // ── direct: one forwarded transfer per leg ──
      const balances = sender === "gen" ? await senderBalances(from, senders) : new Map<string, { usdc: bigint; gas: bigint }>();
      const gasPrice = from.family === "evm" ? await evmGasPrice(from) : 0n;
      const arcKeep = from.family === "evm" && from.gasInUsdc ? arcGasKeep(gasPrice) : 0n;
      const legs: LegQuote[] = plan.legs.map((l, i) => {
        const landing = landings[i];
        if (l.deliver !== null) { const q = legBurn(l.deliver, fastBps, fwd(landing)); return { from: l.from, to: l.to, landing, ...q, deliver: l.deliver, ok: true }; }
        const b = balances.get(from.family === "evm" ? l.from.toLowerCase() : l.from);
        // Arc pays gas in the same USDC: keep the approve + burn (+ fee transfer) gas back, or every leg reverts
        const q = b ? wholeLeg(b.usdc - arcKeep > 0n ? b.usdc - arcKeep : 0n, fastBps, fwd(landing)) : null;
        return q ? { from: l.from, to: l.to, landing, ...q, ok: true } : { from: l.from, to: l.to, landing, burn: 0n, maxFee: 0n, deliver: 0n, ok: false, why: b ? "holds less than Circle's fee" : "balance unread" };
      });
      let fee = runFee(legs.filter((l) => l.ok).reduce((s, l) => s + l.deliver, 0n), feeBps);
      let feePayer: string | undefined;
      // generated senders: each must hold its burn (+ gas); the RICHEST able one pays UniPad's whole fee in one
      // transfer (the first one used to, so a run of small wallets skipped every wallet). The owner pays no fee.
      if (sender === "gen" && !genPayer) {
        const bal = (l: LegQuote) => balances.get(from.family === "evm" ? l.from.toLowerCase() : l.from)!;
        const order = legs.filter((l) => l.ok).sort((a, b) => (bal(b).usdc > bal(a).usdc ? 1 : bal(b).usdc < bal(a).usdc ? -1 : 0));
        for (const l of order) {
          const b = bal(l);
          const paysFee = fee > 0n && !feePayer;
          const needUsdc = (l.burn) + (paysFee && sizing !== "all" ? fee : 0n) + (sizing !== "all" ? arcKeep : 0n);
          if (sizing === "all" && paysFee && l.deliver <= fee) { l.ok = false; l.why = `UniPad's fee (${usdcText(fee)} USDC) is more than any one wallet holds`; continue; }
          if (b.usdc < needUsdc) { l.ok = false; l.why = `holds ${usdcText(b.usdc)} USDC, needs ${usdcText(needUsdc)}`; continue; }
          if (from.family === "evm" && !from.gasInUsdc && b.gas < gasNeed(gasPrice, 1, paysFee)) { l.ok = false; l.why = `needs ${gasText(gasNeed(gasPrice, 1, paysFee), from)} for gas`; continue; }
          if (from.family === "sol" && b.gas < 3_700_000n) { l.ok = false; l.why = "needs about 0.0037 SOL for the transfer"; continue; }
          if (paysFee) { if (sizing === "all") { l.burn -= fee; l.deliver -= fee; } feePayer = l.from; }
        }
        fee = feePayer ? runFee(legs.filter((l) => l.ok).reduce((s, l) => s + l.deliver, 0n), feeBps) : 0n;
      }
      const r: Review = { from, to, plan, legs, fee, feePayer, fastBps, needUsdc: legs.filter((l) => l.ok).reduce((s, l) => s + l.burn, 0n) + fee, haveUsdc: null };
      if (sender === "mine") await mineFunds(r, legs.length, gasPrice);
      if (genPayer) await genFunds(r, legs.length, gasPrice);
      setReview(r);
    } catch (e) { setError(errText(e)); } finally { setBusy(""); }
  };
  /** Within one chain: what each leg sends and what the senders need (no Circle, no UniPad fee). */
  /** → HyperEVM as HYPE: each generated sender deposits its USDC into Relay for its recipient (quoted here, re-quoted
   *  at send time). UniPad's fee is paid by the richest sender, as on the Circle route. */
  async function hypeReview(plan: RoutePlan): Promise<Review> {
    if (sender === "mine") throw new Error("HYPE delivery sends from your generated wallets: pick them (or a generated payer) as the sender, or receive USDC instead.");
    // each read names itself when it fails: "HTTP request failed." alone did not say which call (2026-11-03)
    const balances = await senderBalances(from, [...new Set(plan.legs.map((l) => l.from))]).catch((e) => { throw new Error(`${from.name} balances: ${errText(e)}`); });
    const gp = await evmGasPrice(from).catch((e) => { throw new Error(`${from.name} gas price: ${errText(e)}`); });
    const keep = from.gasInUsdc ? arcGasKeep(gp) : 0n, gasLeg = gp * (GAS_UNITS.approve + 260_000n);
    const bal = (a: string) => balances.get(a.toLowerCase());
    const dummy: Landing = { recipient32: "0x", hook: "0x", createsAccount: false };
    const legs: LegQuote[] = plan.legs.map((l) => {
      const b = bal(l.from);
      if (!b) return { from: l.from, to: l.to, landing: dummy, burn: 0n, maxFee: 0n, deliver: 0n, ok: false, why: "balance unread" };
      const amt = l.deliver ?? (b.usdc > keep ? b.usdc - keep : 0n);
      return { from: l.from, to: l.to, landing: dummy, burn: amt, maxFee: 0n, deliver: amt, ok: amt > 0n, why: amt > 0n ? undefined : `holds ${usdcText(b.usdc)} USDC` };
    });
    let fee = runFee(legs.filter((l) => l.ok).reduce((s, l) => s + l.deliver, 0n), feeBps);
    let feePayer: string | undefined;
    const spent = new Map<string, bigint>();
    for (const l of legs) if (l.ok) spent.set(l.from.toLowerCase(), (spent.get(l.from.toLowerCase()) ?? 0n) + l.deliver);
    const order = legs.filter((l) => l.ok).sort((a, b) => ((bal(b.from)!.usdc > bal(a.from)!.usdc) ? 1 : -1));
    for (const l of order) {
      const b = bal(l.from)!, paysFee = fee > 0n && !feePayer;
      if (sizing === "all" && paysFee) { if (l.deliver <= fee) continue; l.deliver -= fee; l.burn -= fee; feePayer = l.from; continue; }
      const need = (spent.get(l.from.toLowerCase()) ?? 0n) + (paysFee ? fee : 0n) + keep;
      if (b.usdc < need) { l.ok = false; l.why = `holds ${usdcText(b.usdc)} USDC, needs ${usdcText(need)}`; continue; }
      if (!from.gasInUsdc && b.gas < gasLeg) { l.ok = false; l.why = `needs ${gasText(gasLeg, from)} for gas`; continue; }
      if (paysFee) feePayer = l.from;
    }
    if (fee > 0n && !feePayer) { fee = 0n; for (const l of legs) if (l.ok) { l.ok = false; l.why = `UniPad's fee (${usdcText(runFee(legs.reduce((s, x) => s + x.deliver, 0n), feeBps))} USDC) is more than any one wallet holds`; } }
    // quote every ok leg (6 at a time): the HYPE it should deliver; a leg Relay refuses is skipped with its reason
    const out: bigint[] = legs.map(() => 0n);
    const ok = legs.map((l, i) => [l, i] as const).filter(([l]) => l.ok);
    for (let i = 0; i < ok.length; i += 12) {
      await Promise.all(ok.slice(i, i + 12).map(async ([l, j]) => {
        try { out[j] = BigInt((await quoteHype(from, l.from as Address, l.to as Address, l.deliver)).out); }
        catch (e) { l.ok = false; l.why = errText(e); }
      }));
    }
    return { from, to, plan, legs, fee, feePayer, fastBps: 0, needUsdc: legs.filter((l) => l.ok).reduce((s, l) => s + l.deliver, 0n) + fee, haveUsdc: null, hype: { out } };
  }
  async function localReview(plan: RoutePlan): Promise<Review> {
    const balances = sender === "gen" && !genPayer ? await senderBalances(from, senders) : new Map<string, { usdc: bigint; gas: bigint }>();
    const gasPrice = from.family === "evm" ? await evmGasPrice(from) : 0n;
    const units = txUnits(from);
    const txGas = units * gasPrice;
    const each = sender === "mine" && !from.gasInUsdc && !isNative ? gasCoin(gasEach, from) : 0n;
    const none: Landing = { recipient32: "0x", hook: "0x", createsAccount: false };
    const k = (a: string) => (from.family === "evm" ? a.toLowerCase() : a);
    const mineAddr = from.family === "sol" ? w.address : evm?.address;
    const tok = isToken ? await tokenBalances(from, token!, sender === "gen" && !genPayer ? senders : genPayer ? [payer] : mineAddr ? [mineAddr] : []) : null;
    const legs: LegQuote[] = plan.legs.map((l) => {
      const b = balances.get(k(l.from));
      const have = b ? (isToken ? tok!.get(k(l.from)) ?? 0n : isNative ? b.gas : b.usdc) : 0n;
      // "Everything" keeps the transfer's own fee back when it is paid from the same balance (native coin; Arc USDC)
      const keep = isNative ? (from.family === "sol" ? 10_000n : txGas * 2n) : from.gasInUsdc ? (txGas + SCALE - 1n) / SCALE : 0n;
      const deliver = l.deliver ?? (have - keep > 0n ? have - keep : 0n);
      const leg: LegQuote = { from: l.from, to: l.to, landing: none, burn: deliver, maxFee: 0n, deliver, ok: true };
      if ((from.family === "evm" ? l.from.toLowerCase() === l.to.toLowerCase() : l.from === l.to)) return { ...leg, ok: false, why: "would pay itself" };
      if (isNative && from.family === "sol" && deliver < SOL_RENT_MIN) return { ...leg, ok: false, why: `under ${fmt(SOL_RENT_MIN)} SOL, the least a new Solana wallet can hold` };
      if (sender === "mine" || genPayer) return leg;
      if (!b) return { ...leg, ok: false, why: "balance unread" };
      if (deliver <= 0n || have < deliver + (isNative ? keep : 0n)) return { ...leg, ok: false, why: `holds ${fmt(have)} ${unit}${l.deliver ? `, needs ${fmt(deliver + (isNative ? keep : 0n))}` : ""}` };
      if (!isNative && from.family === "evm" && !from.gasInUsdc && b.gas < txGas) return { ...leg, ok: false, why: `needs ${gasText(txGas, from)} for gas` };
      if (!isNative && from.family === "sol" && b.gas < 2_100_000n) return { ...leg, ok: false, why: `needs about 0.0021 SOL (fee + the recipient's ${unit} account)` };
      return leg;
    });
    const total = legs.filter((l) => l.ok).reduce((s, l) => s + l.deliver, 0n);
    const r: Review = { from, to, plan, legs, fee: 0n, fastBps: 0, needUsdc: isNative ? 0n : total, haveUsdc: null, local: { gasEach: each, native: isNative, token: isToken ? token! : undefined } };
    if (genPayer) {
      const b = balances.get(from.family === "evm" ? payer.toLowerCase() : payer) ?? (await senderBalances(from, [payer])).get(from.family === "evm" ? payer.toLowerCase() : payer);
      const n = BigInt(legs.length);
      r.haveUsdc = isToken ? tok!.get(k(payer)) ?? 0n : b?.usdc ?? null; r.haveSol = b?.gas ?? null;
      r.needSol = from.family === "sol" ? (isNative ? total : 0n) + 10_000n * n + (isNative ? 0n : (await solUsdcAccountRent()) * n) : from.gasInUsdc ? 0n : units * gasPrice * n + (isNative ? total : 0n);
    }
    if (sender === "mine") {
      const n = BigInt(legs.filter((l) => l.ok).length);
      if (from.family === "sol") {
        // measured 2026-11-01: 9 "create USDC account + send" fit one transaction, 20 SOL sends; ~8,800 lamports a tx
        const tos = legs.filter((l) => l.ok).map((l) => l.to as SolAddress);
        const [b, rb, rent] = await Promise.all([solBalances(w.address as SolAddress), isNative || isToken ? null : solManyBalances(tos), solUsdcAccountRent()]);
        // another token: its accounts are not read here, so the deposit is budgeted for every recipient ("up to")
        const fresh = rb ? BigInt(tos.filter((a) => !rb.get(a)?.hasUsdcAccount).length) : isToken ? n : 0n;
        const fees = ((n + (isNative ? 19n : 8n)) / (isNative ? 20n : 9n)) * 10_000n;
        r.haveUsdc = isToken ? tok!.get(k(w.address ?? "")) ?? 0n : b.usdc; r.haveSol = b.lamports;
        r.costs = { fees, deposit: fresh * rent, depositNote: isToken ? `Up to ${fresh} new ${unit} account${fresh === 1n ? "" : "s"}: the deposit stays in those wallets (none for wallets that already hold ${unit})` : `${fresh} new USDC account${fresh === 1n ? "" : "s"}: the deposit stays in those wallets and Collect brings it back` };
        r.needSol = isNative ? total + fees : each * n + fresh * rent + fees;
      } else {
        const key = stageKeyAt(seed, from.key), address = privateKeyToAddress(key);
        const gasUnits = units * n + (each > 0n ? units * n : 0n);
        const gas = from.gasInUsdc ? 0n : gasUnits * gasPrice + each * n + (isNative ? total : 0n);
        const extra = from.gasInUsdc ? (gasUnits * gasPrice + SCALE - 1n) / SCALE : 0n;
        r.routing = { key, address, usdc: isNative ? 0n : isToken ? total : total + extra, gas: isToken && from.gasInUsdc ? 0n : gas, gasPrice };
        // the routing wallet is derived from your signature: what it still holds from a stopped run is used first
        const [b, held] = await Promise.all([evmBalances(from, [evm!.address]).then((m) => m.get(evm!.address.toLowerCase())), isToken ? null : evmBalances(from, [address]).then((m) => m.get(address.toLowerCase())).catch(() => undefined)]);
        const usdcNeed = isNative ? 0n : isToken ? total : total + extra;
        r.haveUsdc = isToken ? tok!.get(k(evm!.address)) ?? 0n : b?.usdc ?? null; r.haveSol = b?.gas ?? null;
        r.needSol = held && gas > held.gas ? gas - held.gas : held ? 0n : gas; r.needUsdc = held && usdcNeed > held.usdc ? usdcNeed - held.usdc : held ? 0n : usdcNeed;
      }
    }
    return r;
  }
  /** 1 → many from ONE generated wallet: it must hold the whole run (+ UniPad's fee) and the fees for every transfer. */
  async function genFunds(r: Review, transfers: number, gasPrice?: bigint) {
    const b = (await senderBalances(r.from, [payer])).get(r.from.family === "evm" ? payer.toLowerCase() : payer);
    r.needUsdc = r.hub ? r.hub.burn + r.hub.fee : r.needUsdc;
    r.haveUsdc = b?.usdc ?? null; r.haveSol = b?.gas ?? null;
    if (r.from.family === "sol") {
      const msg = await solMessageRent();
      r.costs = { fees: 12_000n * BigInt(transfers) + 10_000n, deposit: msg * BigInt(transfers), depositNote: `${transfers} Circle message account${transfers === 1 ? "" : "s"}: Circle holds the deposit and lets it be reclaimed after about 5 days` };
      r.needSol = r.costs.fees + r.costs.deposit;
    } else r.needSol = r.from.gasInUsdc ? 0n : gasNeed(gasPrice ?? await evmGasPrice(r.from), transfers, r.fee > 0n);
  }
  /** What YOUR wallet needs: USDC (+ SOL on Solana, + the routing wallet's gas on EVM chains). */
  async function mineFunds(r: Review, transfers: number, gasPrice?: bigint) {
    const usdc = r.hub ? r.hub.burn : r.needUsdc;
    if (r.from.family === "sol") {
      const b = await solBalances(w.address as SolAddress);
      const msg = await solMessageRent();
      const fees = 12_000n * BigInt(transfers) + 10_000n;
      r.haveUsdc = b.usdc; r.haveSol = b.lamports; r.needUsdc = usdc;
      r.costs = { fees, deposit: msg * BigInt(transfers), depositNote: `${transfers} Circle message account${transfers === 1 ? "" : "s"}: Circle holds the deposit and lets it be reclaimed after about 5 days` };
      r.needSol = fees + msg * BigInt(transfers) + 2_100_000n; // + the fee wallet's USDC account, if Circle's fee leg needs it
    } else {
      const gp = gasPrice ?? await evmGasPrice(r.from);
      const key = stageKeyAt(seed, r.from.key), address = privateKeyToAddress(key);
      const gas = r.from.gasInUsdc ? 0n : gasNeed(gp, transfers, !r.hub && r.fee > 0n);
      const extra = r.from.gasInUsdc ? (gasNeed(gp, transfers, true) + SCALE - 1n) / SCALE : 0n; // Arc: gas is paid in USDC
      r.routing = { key, address, usdc: usdc + extra, gas, gasPrice: gp };
      const [b, held] = await Promise.all([evmBalances(r.from, [evm!.address]).then((m) => m.get(evm!.address.toLowerCase())), evmBalances(r.from, [address]).then((m) => m.get(address.toLowerCase())).catch(() => undefined)]);
      r.haveUsdc = b?.usdc ?? null; r.haveSol = b?.gas ?? null;
      r.needSol = held && gas > held.gas ? gas - held.gas : held ? 0n : gas; r.needUsdc = held && usdc + extra > held.usdc ? usdc + extra - held.usdc : held ? 0n : usdc + extra;
    }
  }
  async function senderBalances(c: BulkChain, list: string[]) {
    if (c.family === "evm") return evmBalances(c, list as Address[]);
    const b = await solManyBalances(list as SolAddress[]);
    return new Map([...b].map(([k, v]) => [k, { usdc: v.usdc, gas: v.lamports }]));
  }

  // ── run ──
  const follow = async (r: Review, burns: Array<{ row: string; tx: string; to: string }>) => {
    const open = new Map(burns.map((b) => [b.row, b]));
    // Circle's API blocks an IP for 5 minutes above ~35 requests a second: ask about 8 transfers at a time
    const deadline = Date.now() + 20 * 60_000;
    while (open.size && Date.now() < deadline) {
      const batch = [...open].slice(0, 8);
      await Promise.all(batch.map(async ([row, b]) => {
        const msg = await circleMessage(r.from.domain, b.tx).catch(() => null);
        if (msg?.forwardTxHash) { open.delete(row); rowOf(row, { state: "landed", detail: `on ${r.to.name} ✓`, links: [{ label: `${r.to.name} delivery`, href: txLink(r.to, msg.forwardTxHash) }] }); }
        else if (msg?.forwardState === "FAILED") { open.delete(row); rowOf(row, { state: "failed", detail: "Circle could not deliver; the transfer is attested and can be completed from the bridge page" }); }
        else rowOf(row, { detail: msg ? (msg.status === "complete" ? "Circle delivering" : "Circle confirming") : "waiting for Circle" });
      }));
      // rotate, so every open transfer gets asked in turn
      for (const [row, b] of batch) if (open.has(row)) { open.delete(row); open.set(row, b); }
      if (open.size) await sleep(open.size > 8 ? 400 : 1_500);
    }
    if (open.size) throw new Error("Circle has not delivered every transfer after 20 minutes; the transfers are safe and Circle keeps trying.");
  };
  const start = async () => {
    const r = review;
    if (!r) return;
    setBusy("send"); setError(""); setFinished(null); setRun({ start: Date.now() });
    // a recipient paid by several senders (more senders than recipients) gets one row per SENDER
    const repeats = r.plan.shape === "many-many" && new Set(r.legs.map((l) => l.to.toLowerCase())).size < r.legs.length;
    const rowKey = (l: LegQuote) => (r.plan.shape === "many-one" || repeats ? l.from : l.to);
    const legRows = r.hub ? r.plan.legs.map((l) => ({ wallet: l.to, amount: usdcText(l.deliver!), state: "waiting" as RowState, detail: "waiting for the hub", links: [] }))
      : r.legs.map((l) => ({ wallet: rowKey(l), amount: l.ok ? fmt(l.deliver) : "", state: (l.ok ? "waiting" : "failed") as RowState, detail: l.ok ? `→ ${repeats ? `${l.to.slice(0, 6)}…${l.to.slice(-4)} on ` : ""}${r.to.name}` : `skipped: ${l.why}`, links: [] }));
    setRows(legRows);
    senderOf.current = new Map(r.legs.map((l) => [rowKey(l), l.from]));
    try {
      if (r.hype) {
        const keyOf = (a: string) => evmPicked.find((x) => x.address.toLowerCase() === a.toLowerCase())!.key;
        if (r.fee > 0n && r.feePayer) await evmUsdcSend(r.from, keyOf(r.feePayer), FEE_WALLET_EVM, r.fee, await evmGasPrice(r.from));
        const ok = r.legs.filter((l) => l.ok);
        // one sender may pay several recipients: its legs go one after another (nonces), different senders in parallel
        const bySender = new Map<string, LegQuote[]>();
        for (const l of ok) bySender.set(l.from.toLowerCase(), [...(bySender.get(l.from.toLowerCase()) ?? []), l]);
        const lanes = [...bySender.values()];
        // send first, track fills after: waiting for each fill before a wallet's next deposit held every lane ~2 s+
        // per leg (2026-11-03). 24 sending wallets at once; each wallet's own deposits go back to back (nonces).
        const fills: Promise<void>[] = [];
        for (let i = 0; i < lanes.length; i += 24) {
          await Promise.all(lanes.slice(i, i + 24).map(async (lane) => {
            for (const l of lane) {
              const row = rowKey(l);
              try {
                const q = await quoteHype(r.from, l.from as Address, l.to as Address, l.deliver); // fresh: quotes expire
                const h = await sendHype(r.from, keyOf(l.from), q);
                rowOf(row, { state: "sent", detail: `sent · Relay delivering ≈ ${(Number(BigInt(q.out)) / 1e18).toFixed(5)} HYPE`, links: [{ label: `${r.from.name} deposit`, href: txLink(r.from, h) }] });
                fills.push(hypeFilled(q.requestId).then((st) => rowOf(row, st === "success" ? { state: "landed", detail: `on HyperEVM ✓ ≈ ${(Number(BigInt(q.out)) / 1e18).toFixed(5)} HYPE` }
                  : st === "pending" ? { state: "sent", detail: "sent · Relay has not confirmed the fill yet" }
                  : { state: "failed", detail: st === "refund" ? "Relay refunded it to the sending wallet" : "Relay could not fill it" })));
              } catch (e) { rowOf(row, { state: "failed", detail: `not sent (still on the wallet): ${errText(e)}` }); }
            }
          }));
        }
        await Promise.all(fills);
        return;
      }
      // your EVM wallet hands the run to the routing wallet (1 approval, or 2 when gas is not USDC)
      if (r.routing && evm && sender === "mine") {
        setRows((rs) => [{ wallet: r.routing!.address, amount: r.local?.native ? fmt(r.routing!.gas) : usdcText(r.routing!.usdc), state: "waiting", detail: "routing wallet: waiting for your approval", links: [] }, ...rs]);
        // what the routing wallet already holds (a run that stopped after funding it) is used, not charged again
        const held = r.local?.token ? null : (await evmBalances(r.from, [r.routing.address]).catch(() => new Map<string, { usdc: bigint; gas: bigint }>())).get(r.routing.address.toLowerCase());
        const usdcShort = held ? (r.routing.usdc > held.usdc ? r.routing.usdc - held.usdc : 0n) : r.routing.usdc;
        const gasShort = held ? (r.routing.gas > held.gas ? r.routing.gas - held.gas : 0n) : r.routing.gas;
        if (usdcShort > 0n || (!r.from.gasInUsdc && gasShort > 0n)) {
          await fundRouting(evm.info, evm.address, r.from, r.routing.address, usdcShort, gasShort, (h) => rowOf(r.routing!.address, { state: "sent", detail: "funded by your wallet", links: [{ label: `${r.from.name} transfer`, href: txLink(r.from, h) }] }), r.local?.token ? { address: r.local.token.address as Address } : undefined);
          rowOf(r.routing.address, { state: "landed", detail: held && (held.usdc > 0n || held.gas > 0n) ? "routing wallet topped up ✓ (it already held part)" : "routing wallet funded ✓" });
        } else rowOf(r.routing.address, { state: "landed", detail: "routing wallet already holds it ✓ (nothing charged)" });
      }
      if (r.local) {
        const ok = r.legs.filter((l) => l.ok);
        const got = (row: string, err: string | null) => rowOf(row, !err || landedAnyway(err) ? { state: "landed", detail: "received ✓" } : isUnconfirmed(err) ? { state: "sent", detail: "sent · not confirmed to us yet, check the link" } : { state: "failed", detail: err });
        if (sender === "mine" && r.from.family === "sol") {
          await solFundMiddles({ signer: w.capture(), walletChain: WALLET_CHAIN, legs: ok.map((l) => (r.local!.native ? { to: l.to as SolAddress, usdc: 0n, lamports: l.deliver } : { to: l.to as SolAddress, usdc: l.deliver, lamports: r.local!.gasEach })),
            onSent: (list, sig) => { for (const a of list) rowOf(a, { state: "sent", detail: "sent", links: [{ label: "Solana transfer", href: txLink(r.from, sig) }] }); },
            onDone: (list, err) => { for (const a of list) got(a, err); },
            ...(r.local.token ? { token: { mint: r.local.token.address, program: r.local.token.program!, decimals: r.local.token.decimals } } : {}) });
        } else if (sender === "mine" && r.routing) {
          await evmSendMany(r.from, r.routing.key, ok.map((l) => (r.local!.native ? { to: l.to as Address, usdc: 0n, gasWei: l.deliver } : { to: l.to as Address, usdc: l.deliver, gasWei: r.local!.gasEach })), r.routing.gasPrice, {
            sent: (i, h) => rowOf(rowKey(ok[i]), { state: "sent", detail: "sent", links: [{ label: `${r.from.name} transfer`, href: txLink(r.from, h) }] }),
            done: (i, err) => got(rowKey(ok[i]), err),
          }, r.local.token ? { address: r.local.token.address as Address } : undefined);
        } else if (genPayer && r.from.family === "evm") {
          // one generated wallet pays everyone: one key, nonces back to back
          const key = evmPicked.find((x) => x.address.toLowerCase() === payer.toLowerCase())!.key;
          await evmSendMany(r.from, key, ok.map((l) => (r.local!.native ? { to: l.to as Address, usdc: 0n, gasWei: l.deliver } : { to: l.to as Address, usdc: l.deliver, gasWei: 0n })), await evmGasPrice(r.from), {
            sent: (i, h) => rowOf(rowKey(ok[i]), { state: "sent", detail: "sent", links: [{ label: `${r.from.name} transfer`, href: txLink(r.from, h) }] }),
            done: (i, err) => got(rowKey(ok[i]), err),
          }, r.local.token ? { address: r.local.token.address as Address } : undefined);
        } else {
          const gp = r.from.family === "evm" ? await evmGasPrice(r.from) : 0n;
          // EVM (not inbox chains): every generated wallet's one payment pre-signed and broadcast together
          if (r.from.family === "evm" && !r.from.inbox) {
            const tk = r.local!.token;
            await evmManySenders(r.from, ok.map((l) => ({ key: evmPicked.find((x) => x.address.toLowerCase() === l.from.toLowerCase())!.key, to: l.to as Address, amount: l.deliver,
              kind: tk ? "token" as const : r.local!.native ? "native" as const : "usdc" as const, ...(tk ? { token: tk.address as Address } : {}) })), gp, {
              sent: (i, h) => rowOf(rowKey(ok[i]), { state: "sent", detail: "sent", links: [{ label: `${r.from.name} transfer`, href: txLink(r.from, h) }] }),
              done: (i, err) => got(rowKey(ok[i]), err === null ? null : isUnconfirmed(err) || landedAnyway(err) ? err : `not sent (still on the wallet): ${err}`),
            });
            return;
          }
          const at = r.from.inbox ? INBOX_PER_POST : 8; // inbox chains: one wallet approval posts a whole wave
          for (let i = 0; i < ok.length; i += at) {
            await Promise.all(ok.slice(i, i + at).map(async (l) => {
              const row = rowKey(l);
              try {
                const mid = solPicked.find((m) => m.address === l.from)!, gen = evmPicked.find((x) => x.address === l.from)!;
                const onSent = (sig: string) => rowOf(row, { state: "sent", detail: "sent", links: [{ label: "Solana transfer", href: txLink(r.from, sig) }] });
                const tk = r.local!.token;
                const tx = tk
                  ? (r.from.family === "sol" ? await solKeyTokenSend(mid, l.to as SolAddress, { mint: tk.address, program: tk.program!, decimals: tk.decimals }, l.deliver, onSent) : await evmTokenSend(r.from, gen.key, l.to as Address, tk.address as Address, l.deliver, gp))
                  : r.local!.native
                  ? (r.from.family === "sol" ? await solKeySolSend(mid, l.to as SolAddress, l.deliver, onSent) : await evmNativeSend(r.from, gen.key, l.to as Address, l.deliver, gp))
                  : r.from.family === "sol"
                  ? await solKeyUsdcSend(solPicked.find((m) => m.address === l.from)!, l.to as SolAddress, l.deliver, (s) => rowOf(row, { state: "sent", detail: "sent", links: [{ label: "Solana transfer", href: txLink(r.from, s) }] }))
                  : await evmUsdcSend(r.from, evmPicked.find((x) => x.address === l.from)!.key, l.to as Address, l.deliver, gp);
                rowOf(row, { links: r.from.family === "evm" ? [{ label: `${r.from.name} transfer`, href: txLink(r.from, tx) }] : [] }); got(row, null);
              } catch (e) { const m = errText(e); got(row, isUnconfirmed(m) || landedAnyway(m) ? m : `not sent (still on the wallet): ${m}`); }
            }));
          }
        }
        return;
      }
      if (r.hub) {
        const h = r.hub;
        setRows((rs) => [{ wallet: h.address, amount: usdcText(h.arrive), state: "waiting", detail: "hub on Arc: receives once, pays everyone", links: [] }, ...rs]);
        const before = (await arcBalances([h.address])).get(h.address.toLowerCase()) ?? 0n;
        let tx: string;
        const hubSent = (s: string) => rowOf(h.address, { state: "sent", detail: "sent · Circle confirming", links: [{ label: `${r.from.name} transfer`, href: txLink(r.from, s) }] });
        if (genPayer && r.from.family === "sol") tx = await solKeyBurn({ mid: solPicked.find((m) => m.address === payer)!, amount: h.burn, maxFee: h.maxFee, destDomain: 26, landing: await landingFor(r.to, h.address), onSent: hubSent });
        else if (genPayer) tx = await evmBurn(r.from, evmPicked.find((x) => x.address.toLowerCase() === payer.toLowerCase())!.key, { amount: h.burn, maxFee: h.maxFee, destDomain: 26, landing: await landingFor(r.to, h.address), gasPrice: await evmGasPrice(r.from) }, (k, x) => { if (k === "burn") hubSent(x); });
        else if (r.from.family === "sol") tx = await solBurnToArc({ signer: w.capture(), walletChain: WALLET_CHAIN, amount: h.burn, maxFee: h.maxFee, hub: h.address, onSent: (s) => rowOf(h.address, { state: "sent", detail: "sent · Circle confirming", links: [{ label: "Solana transfer", href: txLink(r.from, s) }] }) });
        else tx = await evmBurn(r.from, r.routing!.key, { amount: h.burn, maxFee: h.maxFee, destDomain: 26, landing: await landingFor(r.to, h.address), gasPrice: r.routing!.gasPrice }, (k, x) => k === "burn" && rowOf(h.address, { state: "sent", detail: "sent · Circle confirming", links: [{ label: `${r.from.name} transfer`, href: txLink(r.from, x) }] }));
        for (let i = 0; ; i++) {
          if (i > 900) throw new Error("Circle has not delivered after 20 minutes. The transfer is safe: the USDC arrives on the hub.");
          const now = (await arcBalances([h.address]).catch(() => new Map<string, bigint>())).get(h.address.toLowerCase()) ?? before;
          if (now - before >= h.arrive * SCALE) break;
          await sleep(1_500);
        }
        void tx;
        rowOf(h.address, { detail: "on Arc · paying out" });
        const gp = await arcGasPrice();
        if (h.fee > 0n) await (await arcSend(h.key, FEE_WALLET_EVM, h.fee * SCALE, gp)).done;
        await arcMultisend(h.key, h.payouts, gp, (hash, list) => { for (const a of list) rowOf(a, { state: "sent", links: [{ label: "Arc payout", href: txLink(r.to, hash) }] }); });
        for (const p of h.payouts) rowOf(p.to, { state: "landed", detail: "on Arc ✓" });
        rowOf(h.address, { state: "landed", detail: "hub paid everyone ✓" });
        return;
      }
      const ok = r.legs.filter((l) => l.ok);
      const burns: Array<{ row: string; tx: string; to: string }> = [];
      if (sender === "mine" && r.from.family === "sol") {
        await solWalletBurns({ signer: w.capture(), walletChain: WALLET_CHAIN, destDomain: r.to.domain, fee: r.fee, legs: ok.map((l) => ({ to: l.to, amount: l.burn, maxFee: l.maxFee, landing: l.landing })),
          onSent: (i, s) => rowOf(rowKey(ok[i]), { state: "sent", detail: "sent · Circle confirming", links: [{ label: "Solana transfer", href: txLink(r.from, s) }] }),
          onDone: (i, err, sig) => { if (err && !landedAnyway(err) && !isUnconfirmed(err)) rowOf(rowKey(ok[i]), { state: "failed", detail: err }); else if (sig) burns.push({ row: rowKey(ok[i]), tx: sig, to: ok[i].to }); } });
      } else if (sender === "mine" && r.routing) {
        if (r.fee > 0n) await evmUsdcSend(r.from, r.routing.key, FEE_WALLET_EVM, r.fee, r.routing.gasPrice);
        await evmBurnMany(r.from, r.routing.key, ok.map((l) => ({ amount: l.burn, maxFee: l.maxFee, landing: l.landing })), r.to.domain, r.routing.gasPrice, {
          sent: (i, h) => { burns.push({ row: rowKey(ok[i]), tx: h, to: ok[i].to }); rowOf(rowKey(ok[i]), { state: "sent", detail: "sent · Circle confirming", links: [{ label: `${r.from.name} transfer`, href: txLink(r.from, h) }] }); },
          done: (i, err) => { if (err && !isUnconfirmed(err)) rowOf(rowKey(ok[i]), { state: "failed", detail: err }); }, // unconfirmed burns are followed through Circle
        });
      } else {
        // generated senders: the fee payer pays UniPad's fee, then every wallet sends its own leg (8 at a time)
        const gp = r.from.family === "evm" ? await evmGasPrice(r.from) : 0n;
        if (r.fee > 0n && ok.length) {
          const by = r.feePayer ?? ok[0].from;
          if (r.from.family === "sol") await solKeyFee(solPicked.find((m) => m.address === by)!, r.fee);
          else await evmUsdcSend(r.from, evmPicked.find((x) => x.address === by)!.key, FEE_WALLET_EVM, r.fee, gp);
        }
        if (genPayer && r.from.family === "evm") {
          // one generated wallet pays everyone: one approval, burns back to back
          await evmBurnMany(r.from, evmPicked.find((x) => x.address.toLowerCase() === payer.toLowerCase())!.key, ok.map((l) => ({ amount: l.burn, maxFee: l.maxFee, landing: l.landing })), r.to.domain, gp, {
            sent: (i, h) => { burns.push({ row: rowKey(ok[i]), tx: h, to: ok[i].to }); rowOf(rowKey(ok[i]), { state: "sent", detail: "sent · Circle confirming", links: [{ label: `${r.from.name} transfer`, href: txLink(r.from, h) }] }); },
            done: (i, err) => { if (err && !isUnconfirmed(err)) rowOf(rowKey(ok[i]), { state: "failed", detail: err }); },
          });
        } else for (let i = 0; i < ok.length; i += 8) {
          await Promise.all(ok.slice(i, i + 8).map(async (l) => {
            const row = rowKey(l);
            let burnTx: string | null = null; // set once the burn is on the network: from then on Circle is the judge
            const onBurn = (h: string) => { burnTx = h; rowOf(row, { state: "sent", detail: "sent · Circle confirming", links: [{ label: `${r.from.name} transfer`, href: txLink(r.from, h) }] }); };
            try {
              const tx = r.from.family === "sol"
                ? await solKeyBurn({ mid: solPicked.find((m) => m.address === l.from)!, amount: l.burn, maxFee: l.maxFee, destDomain: r.to.domain, landing: l.landing, onSent: onBurn })
                : await evmBurn(r.from, evmPicked.find((x) => x.address === l.from)!.key, { amount: l.burn, maxFee: l.maxFee, destDomain: r.to.domain, landing: l.landing, gasPrice: gp }, (k, h) => { if (k === "burn") onBurn(h); });
              burns.push({ row, tx, to: l.to });
            } catch (e) {
              // a burn already on the network is followed through Circle even when its receipt read failed
              if (burnTx) burns.push({ row, tx: burnTx, to: l.to });
              else rowOf(row, { state: "failed", detail: `not sent (the USDC is still on the wallet): ${errText(e)}` });
            }
          }));
        }
      }
      await follow(r, burns);
    } catch (e) { setError(errText(e)); } finally { setBusy(""); onDone(); setRun((x) => (x ? { ...x, end: Date.now() } : x)); ended.current = r; }
  };
  // once a run ends, read what landed from the rows (the state the run left) and show what the wallets can do next
  const ended = useRef<Review | null>(null);
  useEffect(() => {
    const r = ended.current;
    if (busy || !r) return;
    ended.current = null;
    const legs = rows.filter((x) => !/routing wallet|^hub /.test(x.detail));
    const landed = legs.filter((x) => x.state === "landed");
    if (!landed.length) return;
    const got = new Set(landed.map((x) => x.wallet.toLowerCase()));
    const evmKeys = r.to.family === "evm" && receiver === "gen" && shape !== "many-one" ? evmPicked.filter((g) => got.has(g.address.toLowerCase())).map((g) => g.key) : [];
    const amount = landed.reduce((s, x) => s + (Number(x.amount.replace(/,/g, "")) || 0), 0);
    setFinished({ chain: r.to.key, chainName: r.to.name, landed: landed.length, failed: legs.filter((x) => x.state === "failed").length, amount: amount.toLocaleString("en-US", { maximumFractionDigits: 6 }), unit, evmKeys, solana: r.to.family === "sol" });
  }, [busy, rows]); // eslint-disable-line react-hooks/exhaustive-deps
  const startOver = () => { setFinished(null); setReview(null); setRows([]); setRun(null); window.scrollTo({ top: 0, behavior: "smooth" }); };
  const gatherBack = () => {
    const at = finished?.chain ?? toKey;
    setScope("within"); setFromKey(at); setToKey(at); setShape("many-one"); setReceiver("mine"); setSizing("all");
    setFinished(null); setReview(null); setRows([]); setRun(null); window.scrollTo({ top: 0, behavior: "smooth" });
  };

  // ── view ──
  const pairs = transferCount(shape, senders.length, recipients.list.length);
  const num = (v: string) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : 0; };
  const nice = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: isNative ? 6 : 2 });
  const summary = !pairs ? "" : sizing === "all" ? `${pairs} wallet${pairs === 1 ? "" : "s"} each send everything they hold${shape === "many-one" ? " to one address" : ""}`
    : sizing === "same" && num(amount) ? `${pairs} × ${nice(num(amount))} ${unit} = ${nice(pairs * num(amount))} ${unit}`
    : sizing === "split" && num(amount) ? `${nice(num(amount))} ${unit} split across ${pairs} wallet${pairs === 1 ? "" : "s"} ≈ ${nice(num(amount) / pairs)} ${unit} each`
    : sizing === "range" && num(amount) && num(max) ? `${pairs} wallets get ${nice(num(amount))} to ${nice(num(max))} ${unit} each, about ${nice(pairs * (num(amount) + num(max)) / 2)} ${unit} in all`
    : "";
  const genCount = (c: BulkChain) => (c.family === "sol" ? solPicked.length : evmPicked.length);
  const evmConnect = () => (evm
    ? <div className="tile flex items-center justify-between gap-2 text-[13px]"><span className="text-mut">{evm.info.name} · <span className="num text-fg">{short(evm.address)}</span></span><button type="button" className="btn-ghost btn-sm" onClick={() => setEvm(null)}>Change</button></div>
    : <div className="flex flex-wrap gap-2">{evmWallets.length ? evmWallets.map((x) => <button key={x.id} type="button" className="btn-ghost btn-sm" onClick={async () => { try { setEvm({ info: x, address: await connectEvm(x) }); } catch (e) { setError(errText(e)); } }}><img src={x.icon} alt="" className="h-4 w-4" />{x.name}</button>) : <p className="text-[13px] text-mut">No EVM wallet found in this browser. Install MetaMask or Rabby to use it here.</p>}</div>);
  const okLegs = review ? (review.hub ? review.plan.legs.length : review.legs.filter((l) => l.ok).length) : 0;
  const delivered = review ? (review.hub ? review.plan.legs.reduce((s, l) => s + l.deliver!, 0n) : review.legs.filter((l) => l.ok).reduce((s, l) => s + l.deliver, 0n)) : 0n;
  const hypeOut = review?.hype ? review.hype.out.reduce((s, x, i) => s + (review.legs[i].ok ? x : 0n), 0n) : 0n;
  const circle = review ? (review.hub ? review.hub.maxFee : review.legs.filter((l) => l.ok).reduce((s, l) => s + l.maxFee, 0n)) : 0n;
  // why wallets can't send, counted, in words a person can act on
  const skips = review ? review.legs.filter((l) => !l.ok) : [];
  const lackToken = skips.filter((l) => /holds .* (USDC|less than Circle)/.test(l.why ?? "") && !/for gas|SOL/.test(l.why ?? "")).length;
  const lackGas = skips.filter((l) => /for gas|SOL/.test(l.why ?? "")).length;
  const unread = skips.filter((l) => /unread/.test(l.why ?? "")).length;
  const blocked = [
    lackToken ? `${lackToken} hold${lackToken === 1 ? "s" : ""} too little ${unit} on ${review?.from.name}` : "",
    lackGas ? `${lackGas} need${lackGas === 1 ? "s" : ""} ${review?.from.gasSymbol} for fees` : "",
    unread ? `${unread} balance${unread === 1 ? "" : "s"} could not be read (try again)` : "",
  ].filter(Boolean).join(", ");
  /** One click to the run that fixes it: your wallet → these generated wallets, on the same chain. */
  const fundFirst = (what: "token" | "gas") => {
    setScope("within"); setShape("one-many"); setPayer("mine"); setToKey(fromKey); setReceiver("gen");
    setAsset(what === "gas" ? "native" : "usdc"); setSizing("same"); setAmount(what === "gas" ? (from.family === "sol" ? "0.005" : "0.0003") : "5");
    window.scrollTo({ top: 0, behavior: "smooth" });
  };
  const payerName = genPayer ? `Wallet ${short(payer)}` : "Your wallet";
  const problems = review ? [
    ...(review.haveUsdc !== null && review.haveUsdc < review.needUsdc ? [`${payerName} holds ${fmt(review.haveUsdc)} ${unit}.`] : []),
    ...(review.needSol !== undefined && review.haveSol != null && review.haveSol < review.needSol ? [review.from.family === "sol" ? `${payerName} needs about ${(Number(review.needSol) / 1e9).toFixed(4)} SOL.` : `${payerName} needs ${gasText(review.needSol, review.from)}${review.local?.native ? " (what you send + gas)" : " for gas"}.`] : []),
    ...(!okLegs ? [blocked ? `None of the ${review.legs.length} wallets can send yet: ${blocked}.` : "Nothing can be sent."] : []),
    ...(review.from.inbox && !evm ? [`Connect your EVM wallet: it posts the transfers to ${review.from.name} through ${bulkChain(review.from.inbox.parent).name} (one approval per ${INBOX_PER_POST} transfers, a little ${bulkChain(review.from.inbox.parent).gasSymbol} for gas).`] : []),
  ] : [];
  return (
    <div className="space-y-4">
      <div role="tablist" aria-label="Multisender type" className="grid grid-cols-2 gap-1 rounded-2xl border border-white/[0.08] bg-white/[0.02] p-1">
        {([["within", "Same chain", "Free"], ["between", "Cross-chain", `By Circle · ${SOLARC_FEE_BPS / 100}% fee`]] as const).map(([k, t, d]) => (
          <button key={k} type="button" role="tab" aria-selected={scope === k} onClick={() => { setScope(k); setReview(null); }}
            className={"rounded-xl px-3 py-2.5 text-center transition " + (scope === k ? "bg-acc/15 ring-1 ring-acc/40" : "hover:bg-white/[0.04]")}>
            <div className={"text-[15px] font-semibold " + (scope === k ? "text-fg" : "text-mut")}>{t}</div>
            <div className="text-[11px] text-mut">{d}</div>
          </button>
        ))}
      </div>

      <Panel step={3} title={scope === "within" ? "Chain and type" : "From, to and type"}>
        {scope === "within"
          ? <ChainPicker label="Chain" value={fromKey} onChange={setFromKey} chains={WITHIN_CHAINS} />
          : <div className="grid grid-cols-[1fr_auto_1fr] items-end gap-2">
              <ChainPicker label="From" value={fromKey} onChange={setFromKey} chains={BULK_CHAINS} />
              <button type="button" className="btn-ghost btn-sm mb-0.5" aria-label="Swap chains" disabled={!canSwap} onClick={swap}>⇄</button>
              <ChainPicker label="To" value={toKey} onChange={setToKey} chains={[...BULK_CHAINS.filter((c) => c.key !== fromKey), ...(fromKey === "hyp" ? [bulkChain("elysium")] : [])]} />
            </div>}
        <Field label="Type">
          <Seg value={shape} onChange={setShape} options={SHAPES.map(([k, t]) => [k, t] as const)} />
        </Field>
      </Panel>

      {elysMode || elysMine ? <HyperToElysium shape={elysMine ? "one-many" : shape} evm={evm} evmConnect={evmConnect} picked={evmPicked} all={evmAll} onDone={onDone}
        {...(elysMine ? { title: `Your wallet pays on ${from.name}`, routing: { label: "routing", address: privateKeyToAddress(stageKeyAt(seed, fromKey)), key: stageKeyAt(seed, fromKey) } } : {})} /> : <Panel step={4} title="Send">
        <div className="space-y-1.5">
          <span className="text-[12px] font-medium text-mut">What to send</span>
          {scope === "between"
            ? <div className="space-y-2">
                <div className="tile flex items-center gap-2 text-[13px]">{USDC_ICON}<span className="text-fg">USDC</span><span className="text-mut">{hypeMode ? "swapped to HYPE on the way by Relay" : "native, moved by Circle (other tokens move within one chain)"}</span></div>
                {to.key === "hyp" && from.family === "evm" && <Field label="Arrives on HyperEVM as"><Seg value={receiveAs} onChange={(v) => { setReceiveAs(v); setReview(null); }} options={[["hype", "HYPE (gas coin)"], ["usdc", "USDC"]]} /></Field>}
              </div>
            : (
              <div className="grid grid-cols-3 gap-1.5">
                {([
                  ...(nativeOnly ? [] : [["usdc", "USDC", USDC_ICON] as const]),
                  ...(from.gasInUsdc ? [] : [["native", from.gasSymbol, chainIcon(from, 18)] as const]),
                  ["token", isToken ? token!.symbol : "Other token", <span key="t" className="grid h-[18px] w-[18px] place-items-center rounded-full bg-white/10 text-[11px] font-bold text-fg">{isToken ? token!.symbol.slice(0, 1) : "+"}</span>] as const,
                ] as const).map(([k, t, icon]) => (
                  <button key={k} type="button" aria-pressed={k === "native" ? isNative : asset === k} onClick={() => setAsset(k)}
                    className={"flex items-center justify-center gap-2 rounded-xl border px-2 py-2.5 text-[13px] font-semibold transition " + ((k === "native" ? isNative : asset === k) ? "border-acc/50 bg-acc/10 text-fg" : "border-white/[0.08] text-mut hover:border-white/20 hover:text-fg")}>
                    {icon}<span className="truncate">{t}</span>
                  </button>
                ))}
              </div>
            )}
          {scope === "within" && asset === "token" && (
            <div className="space-y-1.5">
              <div className="flex gap-2">
                <input className="input flex-1 font-mono text-[12px]" value={tokenAddr} onChange={(e) => { setTokenAddr(e.target.value.trim()); setToken(null); }} placeholder={from.family === "sol" ? "Token mint address on Solana" : `Token contract on ${from.name} (0x…)`} />
                <button type="button" className="btn-ghost btn-sm" disabled={!tokenAddr || tokenBusy} onClick={() => void findToken()}>{tokenBusy ? "Finding…" : "Find"}</button>
              </div>
              {isToken && <p className="text-[12px] text-up">{token!.symbol} · {token!.decimals} decimals{token!.program === "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb" ? " · Token-2022" : ""}. Read from {from.name}.</p>}
            </div>
          )}
        </div>
        {single && (
          <Field label="Who pays">
            <select className="input" value={payer} onChange={(e) => setPayer(e.target.value)}>
              {<option value="mine">{from.family === "sol" ? (w.wallet?.name ? `My ${w.wallet.name}` : "My Solana wallet") : evm ? `My ${evm.info.name}` : "My EVM wallet (MetaMask, Rabby…)"}</option>}
              {(from.family === "sol" ? solPicked.map((m) => ({ a: m.address as string, l: `#${m.index + 1}` })) : evmPicked.map((x) => ({ a: x.address as string, l: x.label }))).map((x) => (
                <option key={x.a} value={x.a}>Generated wallet {x.l} · {short(x.a)}</option>
              ))}
            </select>
            {!genCount(from) && <span className="mt-1 block text-[12px] text-mut">Select {from.family === "sol" ? "Solana" : "EVM"} wallets in step 2 to pay from one of them instead.</span>}
          </Field>
        )}
        {from.inbox && scope === "within" && <InboxFund chain={from} evm={evm} evmConnect={evmConnect} wallets={evmPicked.length ? evmPicked : evmAll} target={genPayer ? payer : ""} onDone={onDone} />}
        {!genPayer && <Field label="From">
          {sender === "mine"
            ? (from.family === "sol"
              ? <div className="tile flex items-center justify-between gap-2 text-[13px]"><span className="text-mut">{w.wallet?.name ?? "Your Solana wallet"}</span><span className="num text-fg">{w.address ? short(w.address) : "-"}</span></div>
              : evmConnect())
            : <div className="tile flex items-center justify-between gap-2 text-[13px]"><span className="text-mut">Your {from.family === "sol" ? "Solana" : "EVM"} wallets from step 2</span><span className="num text-fg">{genCount(from)} selected</span></div>}
        </Field>}
        {sender === "gen" && !genPayer && !genCount(from) && <p className="text-[13px] text-warn">Select {from.family === "sol" ? "Solana" : "EVM"} wallets in step 2 first.</p>}
        <Field label="To">
          <Seg value={receiver} onChange={setReceiver} options={shape === "many-one"
            ? [["mine", `My ${to.family === "sol" ? "Solana" : "EVM"} wallet`], ["gen1", "One of my wallets"], ["paste", "Paste an address"]]
            : selfPay ? [["paste", "Paste addresses"]] : [["gen", `My wallets on ${to.name} (${genCount(to)})`], ["paste", "Paste addresses"]]} />
        </Field>
        {receiver === "gen1" && (
          <select className="input" value={gatherTo} onChange={(e) => setGatherTo(e.target.value)}>
            <option value="">Pick one of your {to.family === "sol" ? "Solana" : "EVM"} wallets…</option>
            {(to.family === "sol" ? solPicked.map((m) => ({ a: m.address as string, l: `#${m.index + 1}` })) : evmAll.map((x) => ({ a: x.address as string, l: x.label })))
              .filter((x) => !(scope === "within" && senders.some((s2) => s2.toLowerCase() === x.a.toLowerCase())))
              .map((x) => <option key={x.a} value={x.a}>{x.l} · {short(x.a)}</option>)}
          </select>
        )}
        {receiver === "paste" && (shape === "many-one"
          ? <input className="input font-mono text-[12px]" value={paste} onChange={(e) => setPaste(e.target.value)} placeholder={to.family === "sol" ? "Solana address" : "0x… address"} />
          : <textarea className="input h-24 font-mono text-[12px]" value={paste} onChange={(e) => setPaste(e.target.value)} placeholder={to.family === "sol" ? "Solana addresses, one per line" : "0x… addresses, one per line"} />)}
        {receiver === "mine" && to.family === "evm" && !(sender === "mine" && from.family === "evm") && evmConnect()}
        {receiver === "mine" && !recipients.list.length && to.family === "sol" && <p className="text-[13px] text-warn">Connect your Solana wallet in step 1.</p>}
        {receiver === "gen" && !genCount(to) && <p className="text-[13px] text-warn">Select {to.family === "sol" ? "Solana" : "EVM"} wallets in step 2 to receive.</p>}
        {shape === "many-many" && <p className="text-[12px] text-mut">Wallet #1 pays recipient #1, #2 pays #2, and so on.</p>}
        <Field label="Amount">
          <Seg value={sizing} onChange={setSizing} options={[...(sender === "gen" ? [["all", "Everything"] as const] : []), ["same", "Same each"], ["split", "Split a total"], ["range", "Random range"]]} />
        </Field>
        {sizing !== "all" && <div className="grid grid-cols-2 gap-3">
          <Field label={sizing === "same" ? `Each receives (${unit})` : sizing === "split" ? `Total to split (${unit})` : `Minimum (${unit})`}><input className="input" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
          {sizing === "range" && <Field label={`Maximum (${unit})`}><input className="input" inputMode="decimal" value={max} onChange={(e) => setMax(e.target.value)} /></Field>}
        </div>}
        {summary && <div className="rounded-xl border border-acc/25 bg-acc/[0.06] px-3 py-2.5 text-[13px] text-fg"><span className="num">{summary}</span></div>}
        {scope === "within" && sender === "mine" && !from.gasInUsdc && !isNative && (
          <Field label={`Also send ${from.gasSymbol} to each (optional)`}>
            <input className="input" inputMode="decimal" value={gasEach} onChange={(e) => setGasEach(e.target.value)} placeholder={from.family === "sol" ? "e.g. 0.005" : "e.g. 0.0002"} />
            <p className="mt-1 text-[12px] text-mut">So each wallet can pay its own fees later.</p>
          </Field>
        )}
        {scope === "between" && <More label="Delivery speed"><Seg value={tier} onChange={setTier} options={TIERS} /></More>}
        <button type="button" className="btn-ghost w-full" disabled={!!busy || !senders.length || !recipients.list.length} onClick={() => void preview()}>
          {busy === "preview" ? "Pricing…" : !senders.length ? "Choose who sends" : !recipients.list.length ? "Choose who receives" : scope === "within" ? `Review transfers on ${from.name}` : `Review ${from.name} → ${to.name}`}
        </button>
        {review && (
          <Receipt
            lines={[
              ["Route", review.hype ? `${okLegs} Relay deposit${okLegs === 1 ? "" : "s"}, paid out as HYPE on HyperEVM in seconds` : review.local ? `${okLegs} transfer${okLegs === 1 ? "" : "s"} on ${review.from.name}, no bridge` : review.hub ? `1 Circle transfer to a hub on Arc, then paid out` : `${okLegs} Circle transfer${okLegs === 1 ? "" : "s"}, delivered by Circle`],
              ["Wallets", `${okLegs}${review.legs.filter((l) => !l.ok).length ? ` (${review.legs.filter((l) => !l.ok).length} skipped)` : ""}`],
              ...(review.local ? [["UniPad fee", "none within one chain"] as [string, string]]
                : [(review.hype ? ["USDC swapped", `${usdcText(delivered)} USDC (Relay's fee included in the HYPE)`] : ["Circle fees", `${usdcText(circle)} USDC`]) as [string, string], [feeBps ? `UniPad fee (${feeBps / 100}%)` : "UniPad fee", feeBps ? `${usdcText(review.hub ? review.hub.fee : review.fee)} USDC` : "none: owner wallet"] as [string, string]]),
              ...(review.local && review.local.gasEach > 0n ? [["Also to each", review.from.family === "sol" ? `${(Number(review.local.gasEach) / 1e9).toFixed(4)} SOL` : gasText(review.local.gasEach, review.from)] as [string, string]] : []),
              ...(review.routing ? [["Your approvals", review.from.gasInUsdc ? "1" : "2 (USDC, then gas)"] as [string, string]] : []),
              ...(review.from.family === "sol" && sender === "mine" && review.costs ? [
                ["Network fees (spent)", `≈ ${(Number(review.costs.fees) / 1e9).toFixed(5)} SOL`] as [string, string],
                ...(review.costs.deposit > 0n ? [["Deposits (come back)", `${(Number(review.costs.deposit) / 1e9).toFixed(4)} SOL`] as [string, string]] : []),
              ] : []),
              ...(review.routing && review.routing.gas ? [[review.local?.native ? "Total from your wallet" : "Gas", `≈ ${gasText(review.routing.gas, review.from)}`] as [string, string]] : []),
            ]}
            total={review.hype ? ["Recipients receive about", `${(Number(hypeOut) / 1e18).toLocaleString("en-US", { maximumFractionDigits: 6 })} HYPE`] : [sizing === "all" ? "Recipients receive about" : "Recipients receive", `${fmt(delivered)} ${unit}`]}
            notes={[...(review.costs && review.costs.deposit > 0n ? [review.costs.depositNote + "."] : []), ...(sender === "mine" ? [review.local?.native ? `You send ${fmt(delivered)} ${unit} on ${review.from.name}, plus gas.` : `You send ${fmt(review.needUsdc)} ${unit} from ${review.from.name}.`] : []), ...review.legs.filter((l) => !l.ok).slice(0, 4).map((l) => `${short(l.from)}: ${l.why}`)]}
            problems={problems}
            notes2={sender === "gen" && !genPayer && (lackToken || lackGas) ? (
              <div className="flex flex-wrap gap-2">
                {lackToken > 0 && <button type="button" className="btn-ghost btn-sm" onClick={() => fundFirst("token")}>Fund them with {unit} first</button>}
                {lackGas > 0 && !from.gasInUsdc && <button type="button" className="btn-ghost btn-sm" onClick={() => fundFirst("gas")}>Send them {from.gasSymbol} for fees first</button>}
              </div>
            ) : undefined}
            action={<button type="button" className="btn-primary btn-lg w-full" disabled={!!busy || problems.length > 0} onClick={() => void start()}>{busy === "send" ? "Sending…" : shape === "many-one" ? `Send from ${okLegs} wallet${okLegs === 1 ? "" : "s"} to 1 on ${review.to.name}` : `Send to ${okLegs} wallet${okLegs === 1 ? "" : "s"} on ${review.to.name}`}</button>} />
        )}
        <Problem text={error} />
      </Panel>}
      {finished && <NextSteps done={finished} onAgain={startOver} onGather={gatherBack} onExport={() => onExport(finished.solana ? "solana" : "evm")} />}
      {rows.length > 0 && <Rows rows={rows} title="Progress" unit={unit} since={run?.start} until={run?.end} live={busy === "send"} />}
    </div>
  );
}
void drawAmounts; void SOLARC_MAX_WALLETS;
