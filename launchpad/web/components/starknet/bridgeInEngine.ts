"use client";
// The bridge-in engine: state, live quotes, balances and the signing run, with no screen attached.
// STARKPad's widget (BridgeAny.tsx) draws it.
import { walletError } from "@/lib/client/walletError";
import { useEffect, useRef, useState } from "react";
import { knownForSource } from "@/lib/client/knownAccounts";
import { useHubSolana } from "@/lib/client/hubSolana";
import { clearArrival, endArrivalRun, recordArrival } from "@/lib/client/arrivals";
import { useAccount } from "wagmi";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { statusDelay } from "@/lib/starknet/bridgeErrors";
import { useToast } from "@/components/Toast";
import { starknetWalletReturning, useStarknetWallet, VIRTUAL_WALLET_ID } from "@/lib/client/starknetWallet";
import { AUTO_PRICE_MOVED, autoAccountKind, requoteAcceptable } from "@/lib/starknet/autoAccount";
import { isVirtualHost } from "@/lib/starknet/virtualHost";
import { executeStarknet, solanaSendTx } from "@/lib/client/communityWallets";
import { noteVirtualArrival } from "@/lib/client/virtualArrivals";
import { postJson, waitStarknetTx } from "@/lib/client/starknetTx";
import { rememberStarknetToken } from "@/lib/client/starknetHeld";
import { allowance, approveData, ensureChain, preflight, receivedIn, tokenBalance, waitReceipt, withGasRoom } from "@/lib/client/evmSend";
import { snAddress } from "@/lib/starknet/encode";
import { arrivedAmount } from "@/lib/starknet/arrival";
import { ARRIVAL_SLIPPAGE_BPS, arrivalGasOk, arrivalPlan, arrivalPriceCheck, gasFirst, selectPayRoutes, wantsGasTopUp } from "@/lib/starknet/payCross";
import { reserveSplit, reserveTopUp } from "@/lib/starknet/payWith";
import { afterTx, snKey, useSourceBalance, useStarknetBalances } from "@/lib/client/liveBalance";
import { clampOvershoot, defaultSourceTxs, evmReserve, gasEmpty, gasShort, isNativeEvm, maxSpend, SOL_RESERVE_LAMPORTS, sourceTxs } from "@/lib/client/gasReserve";
import type { FeeLine } from "./FeeBreakdown";
import { rebrand, useBrand } from "./brand";

export interface Chain { key: string; name: string; logo: string; kind: "evm" | "solana" | "deposit"; chainId?: number; lsNetwork?: string; lifi: boolean; native: string; rpc: string[]; explorerTx: string }
export interface Tok { address: string; symbol: string; name: string; decimals: number; logo: string; priceUsd: number; bridgeable?: boolean }
export type Leg =
  | { kind: "fee"; chainId: number; token: string; symbol: string; to: string; amount: string; decimals: number; bps?: number }
  | { kind: "snfee"; token: string; symbol: string; to: string; bps: number; amount: string }
  | { kind: "src"; provider: Provider; fromChainId: number; toChainId: number; fromToken: string; toToken: string; fromSymbol: string; toSymbol: string; fromAmount: string; toAmount: string; toAmountMin: string; toDecimals: number; tool: string; seconds: number }
  | { kind: "layerswap"; network: string; sourceToken: string; destinationToken: string; amount: number; receive: number; seconds: number; refuel?: { amount: number; symbol: string } }
  | { kind: "avnu"; sell: string; buy: string; sellSymbol: string; buySymbol: string; amount: string; out: string }
  | { kind: "cctp"; chainId: number; domain: number; usdc: string; amount: string; maxFee: string; mode: "fast" | "standard"; seconds: number }
  | { kind: "cctpMint"; domain: number; relayer: boolean; seconds: number };
export interface Route { breakdown?: FeeLine[]; id: string; legs: Leg[]; receive: string; receiveDecimals: number; receiveSymbol: string; inputUsd: number; outputUsd: number; feeUsd: number; seconds: number; signatures: number; tags: string[]; starknetSigner?: boolean; quotedFor?: string }
type Provider = "relay" | "lifi" | "jup" | "kyber";
/** Receiver used only to price routes before an address is known; never sent to (go() refuses a
 *  route not quoted for the real address). */
export const QUOTE_ONLY_TO = "0x" + "0".repeat(60) + "dead";
const STRK_TOKEN = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
/** Shown instead of starting a route whose Starknet step the account could not pay for. */
export const NO_ARRIVAL_GAS = "Your Starknet account has no STRK for the network fee of the last step, and this route doesn't bring any. Nothing was sent. Add about 2 STRK to the account, or try again in a moment for a route with gas included.";
export const PROVIDER: Record<Provider, string> = { relay: "Relay", lifi: "LI.FI", jup: "Jupiter", kyber: "KyberSwap" };
type EvmLegTx = { provider?: Provider; kind: "evm"; approval: { token: string; spender: string; amount: string } | null; txs: { to: string; data: string; value: string }[]; track: string; toAmount: string; toAmountMin: string; toDecimals: number; crossChain: boolean };
type SolLegTx = { provider?: Provider; kind: "solana"; tx: string; toAmount: string; toAmountMin: string; toDecimals: number; crossChain: boolean };
type StepState = "next" | "now" | "done" | "fail";
/** `priceMoved`: the arrival swap's fresh minimum is under what the route planned (audit M2): the run waits for the
 *  user's "swap now / keep" (chooseMoved). `kept`: they kept the arrived token; nothing was swapped. */
export interface Run { route: Route; steps: { label: string; state: StepState; note?: string }[]; deposit?: { to: string; amount: number; symbol: string; network: string } ; done?: boolean; error?: string; priceMoved?: { sellSymbol: string; buySymbol: string; planned: string; minimum: string; decimals: number; movedPct: number }; kept?: string }

export const HUB_CHAIN: Record<string, { chainId: number; name: string; native: string; rpc: string[]; explorerTx: string }> = {
  ARBITRUM_MAINNET: { chainId: 42161, name: "Arbitrum", native: "ETH", rpc: ["https://arb1.arbitrum.io/rpc"], explorerTx: "https://arbiscan.io/tx/{0}" },
  BASE_MAINNET: { chainId: 8453, name: "Base", native: "ETH", rpc: ["https://mainnet.base.org"], explorerTx: "https://basescan.org/tx/{0}" },
};
/** ".5" -> "0.5", "10." -> "10". */
export const normAmount = (v: string) => v.replace(/^\./, "0.").replace(/\.$/, "");
/** Raw units -> decimal string, TRUNCATED (never rounds up past what the wallet holds). */
export const rawToDec = (raw: bigint, decimals: number) => {
  const s = raw.toString().padStart(decimals + 1, "0");
  const w = s.slice(0, s.length - decimals) || "0";
  const f = decimals ? s.slice(s.length - decimals).replace(/0+$/, "") : "";
  return f ? `${w}.${f}` : w;
};
// CCTP transfers burned but not yet minted: kept so they can ALWAYS be finished later.
interface PendingCctp { domain: number; tx: string; starknet: string; at: number }
export const PENDING_KEY = "starkpad:cctp:pending:v1";
export const readPending = (): PendingCctp[] => { try { return JSON.parse(localStorage.getItem(PENDING_KEY) ?? "[]"); } catch { return []; } };
export const writePending = (l: PendingCctp[]) => { try { localStorage.setItem(PENDING_KEY, JSON.stringify(l.slice(-20))); } catch { /* private mode */ } };
export const addPending = (x: PendingCctp) => writePending([...readPending().filter((y) => y.tx !== x.tx), x]);
export const dropPending = (tx: string) => writePending(readPending().filter((y) => y.tx !== tx));
export const DFB_TOPIC = "0x0c8c1cbdc5190613ebd485511d4e2812cfa45eecb79d845893331fedad5130a5";
export const fmtN = (n: number) => n.toLocaleString("en-US", { maximumFractionDigits: n < 1 ? 6 : n < 1000 ? 4 : 2 });
export const fmtT = (s: number) => (s < 90 ? `~${Math.max(5, Math.round(s))} s` : `~${Math.round(s / 60)} min`);
export const legLabel = (l: Leg, chains: Chain[]) =>
  l.kind === "fee" ? `Platform fee${l.bps ? ` · ${l.bps / 100}%` : ""} ${l.symbol}` : l.kind === "snfee" ? `Platform fee · ${l.bps / 100}% ${l.symbol}` : l.kind === "src" ? (l.fromChainId === l.toChainId ? `Swap ${l.fromSymbol} to ${l.toSymbol}` : `Move to ${chains.find((c) => c.chainId === l.toChainId)?.name ?? "the hub"} as ${l.toSymbol}`) : l.kind === "layerswap" ? `Send ${l.sourceToken} to Starknet` : l.kind === "cctp" ? `Send USDC to Starknet (Circle${l.mode === "fast" ? ", fast" : ""})` : l.kind === "cctpMint" ? (l.relayer ? "Your USDC is minted on Starknet" : "Claim your USDC on Starknet") : `Swap to ${l.buySymbol} on Starknet`;

export /** What a wallet prompt says, in one voice. */
const CONFIRM = "Confirm in your wallet";

/**
 * Bridge ANY token from ~80 chains into ANY Starknet token, on the route that lands the most.
 * Each leg is signed in the user's own wallet: a swap on the source chain when needed (Relay,
 * KyberSwap, Jupiter or LI.FI, whichever lands more),
 * the bridge (Layerswap, ~15 s), a swap on Starknet when needed (AVNU).
 */
/** The bridge-in engine (state, quotes, balances, the signing run), used by STARKPad's widget. */
/** `lockTo`: the Starknet token to receive is fixed (a token page's "Pay from another chain"): the
 *  route always ends in it, through an arrival swap on Starknet when the bridge lands another token. */
export function useBridgeIn({ onDone, initialChain, lockTo, initialTokenSymbol, initialToken, strkReserve: reserveOpt }: { onDone?: () => void; initialChain?: string; lockTo?: Tok; initialTokenSymbol?: string; initialToken?: Tok; strkReserve?: bigint } = {}) {
  const brand = useBrand();
  const toast = useToast();
  const evm = useAccount();
  const { address: snAddr, conn } = useStarknetWallet();
  const chainsQ = usePoll<{ chains: Chain[] }>(withBase("/api/starknet/route?chains=1"), { every: 1_800_000, persist: true });
  const chains = chainsQ.data?.chains ?? [];
  const [fromKey, setFromKey] = useState(initialChain ?? "BSC_MAINNET");
  const chain = chains.find((c) => c.key === fromKey) ?? chains[0];
  // Pay from where the user's EVM wallet already is (Ethereum, Base, Arbitrum...): once, only while the default is
  // still untouched, so a chain the user picked is never overridden.
  const autoChain = useRef(!!initialChain);
  useEffect(() => {
    if (autoChain.current || !evm.chainId || !chains.length) return;
    autoChain.current = true;
    const mine = chains.find((c) => c.kind === "evm" && c.chainId === evm.chainId);
    if (mine) setFromKey((k) => (k === "BSC_MAINNET" ? mine.key : k));
  }, [evm.chainId, chains]);
  const [fromTok, setFromTok] = useState<Tok | null>(null);
  const [toTok, setToTok] = useState<Tok | null>(lockTo ?? null);
  const [amount, setAmount] = useState("");
  const [refuel, setRefuel] = useState(true);
  const refuelTouched = useRef(false);
  const [pasted, setPasted] = useState("");
  const [routes, setRoutes] = useState<Route[] | null>(null);
  const [pick, setPick] = useState(0);
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(false);
  const [run, setRun] = useState<Run | null>(null);
  const seq = useRef(0);
  // The pending "Price moved" answer (swap now = true, keep = false); null while not asked.
  const movedAnswer = useRef<((swap: boolean) => void) | null>(null);
  const chooseMoved = (swap: boolean) => { const f = movedAnswer.current; movedAnswer.current = null; f?.(swap); };
  // The connected Starknet wallet always wins: a pasted address is only for receiving without one.
  const starknetTo = snAddr || snAddress(pasted);
  // Prices show before any address is given: quoted for a stand-in receiver, then quoted again
  // for the real one. A route is only ever sent for the address it was quoted for.
  useEffect(() => {
    if (snAddr) setPasted("");
  }, [snAddr]);
  const abort = useRef(false);
  // The receiving wallet's Starknet balances, live and shared with every other panel (the
  // portfolio, the swap): read again when anything lands there.
  const snLive = useStarknetBalances(starknetTo || null);
  const snTag = starknetTo ? snKey(starknetTo) : "";
  // The gas top-up costs ~$0.50 of the amount: on for a wallet holding under 5 STRK (a new account has none, and its
  // Starknet step - the arrival swap, STARKPad's fee, a mint - is paid in STRK), off once it holds more. It follows the
  // live balance until the user sets it; nothing else may switch it off for a wallet without STRK (2026-12-08: the
  // token page did, and a first buy from Solana stopped at its Starknet step with nothing to pay the fee).
  const strkHeld = ((): bigint | null => {
    if (!snLive.value) return null;
    const h = snLive.value.holdings.find((x) => snKey(x.address) === snKey(STRK_TOKEN));
    try { return h ? BigInt(h.raw) : 0n; } catch { return null; }
  })();
  const strkRef = useRef<bigint | null>(null);
  strkRef.current = starknetTo ? strkHeld : null;
  useEffect(() => {
    if (!starknetTo || refuelTouched.current || strkHeld === null) return;
    setRefuel(wantsGasTopUp(strkHeld));
  }, [starknetTo, strkHeld]);
  // Circle transfers burned earlier but not minted yet (closed tab, wallet hiccup): finish them.
  const [pending, setPending] = useState<PendingCctp[]>([]);
  const [finishing, setFinishing] = useState("");
  useEffect(() => {
    const load = () => setPending(readPending().filter((x) => !starknetTo || snAddress(x.starknet) === snAddress(starknetTo)));
    load();
    const t = setInterval(load, 5000);
    return () => clearInterval(t);
  }, [starknetTo]);
  async function finish(x: PendingCctp) {
    setFinishing(x.tx);
    try {
      const st = await fetch(withBase(`/api/starknet/route?cctpStatus=${x.tx}&domain=${x.domain}&starknet=${x.starknet}`)).then((r) => r.json());
      if (st?.status === "minted") { dropPending(x.tx); toast({ kind: "ok", text: "Already in your Starknet wallet" }); return; }
      if (st?.status !== "ready") { toast({ kind: "info", text: "Circle is still confirming this transfer - try again in a few minutes" }); return; }
      if (!conn) { toast({ kind: "err", text: "Connect the Starknet wallet that receives it, then press Finish" }); return; }
      const h = await executeStarknet(conn, st.calls);
      const wp = waitStarknetTx(h);
      afterTx(snKey(x.starknet), wp);
      const w = await wp;
      if (w.state === "succeeded") { dropPending(x.tx); toast({ kind: "ok", text: "USDC minted in your Starknet wallet", coin: { address: "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb", symbol: "USDC", chain: "STARKNET" } }); onDone?.(); }
      else toast({ kind: "err", text: "The claim didn't go through - try again" });
    } catch (e) {
      toast({ kind: "err", text: walletError(e) });
    } finally {
      setFinishing("");
      setPending(readPending());
    }
  }
  // Solana source: the shared store's Solana connection (lib/client/hubSolana.ts): no private copy, so one disconnect
  // anywhere drops it here too.
  const { sol, solWallets, connectSol: connectSolana } = useHubSolana();
  // No Starknet wallet at all: Buy opens the payer's STARKPad account itself (lib/starknet/autoAccount.ts, owner
  // 2026-12-09). Read after mount (host + remembered wallet live in the browser); null keeps today's behaviour.
  const [hostOk, setHostOk] = useState(false);
  const [remembered, setRemembered] = useState(true);
  useEffect(() => { setHostOk(isVirtualHost(window.location.host)); setRemembered(starknetWalletReturning()); }, [conn]);
  // (a pasted receiving address is not the payer's account and nothing here can sign for it: the automatic account
  //  steps aside, so a route that ends with a Starknet step asks for a Starknet wallet, as it always did)
  const auto = snAddress(pasted) ? null : autoAccountKind({ hasStarknetWallet: !!conn || remembered, hostAllowed: hostOk, chainKind: chain?.kind, evmAddress: evm.address, solanaAddress: sol?.address });
  // A plain connect: Buy opens the STARKPad account with its own one signature (lib/client/virtualStarknet.ts).
  const connectSol = connectSolana;
  const [opening, setOpening] = useState(false);
  // Prices show before any address is given: quoted for a stand-in receiver, then quoted again for the real one. A
  // returning wallet's account address is on record (lib/client/knownAccounts.ts): quote for it right away, so the
  // Buy sends the moment the account opens, with no second quote. A route is only ever sent for the address it was
  // quoted for (go(): route.quotedFor === starknetTo), so a wrong record only costs that second quote.
  const [knownTo, setKnownTo] = useState<string | null>(null);
  useEffect(() => { setKnownTo(auto ? knownForSource(auto, auto === "evm" ? evm.address : sol?.address) : null); }, [auto, evm.address, sol?.address]);
  const quoteTo = starknetTo || knownTo || QUOTE_ONLY_TO;
  /** The quote the user pressed Buy on, kept while the account opens and the route is quoted again for it. */
  const pendingAuto = useRef<{ receive: string; id: string; at: number } | null>(null);

  // Defaults: the chain's first bridgeable token in; USDC (or STRK) out.
  const srcToks = usePoll<{ tokens: Tok[] }>(chain ? withBase(`/api/starknet/route?tokens=${chain.key}`) : null, { every: 1_800_000, persist: true });
  const snToks = usePoll<{ tokens: Tok[] }>(withBase("/api/starknet/route?starknet=1"), { every: 1_800_000, persist: true });
  useEffect(() => {
    const list = srcToks.data?.tokens;
    // (a token page's "Pay with" pick: the list's entry for it, else the pick itself - native SOL, DAI, Base USDT are
    // routable but not in every chain's list)
    const sameTok = (a: string, b?: string) => !!b && a.toLowerCase() === b.toLowerCase();
    const pinned = initialToken && chain?.key === initialChain ? list?.find((t) => sameTok(t.address, initialToken.address)) ?? initialToken : undefined;
    if (pinned && (!fromTok || (!sameTok(fromTok.address, pinned.address) && !list?.some((t) => sameTok(t.address, fromTok.address))))) { setFromTok(pinned); return; }
    if (list?.length && (!fromTok || (!list.some((t) => t.address === fromTok.address) && !sameTok(fromTok.address, initialToken?.address)))) setFromTok((initialTokenSymbol ? list.find((t) => t.symbol === initialTokenSymbol) : undefined) ?? list.find((t) => t.symbol === "USDT") ?? list.find((t) => /^USD/.test(t.symbol)) ?? list[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [srcToks.data, chain?.key]);
  useEffect(() => {
    if (lockTo) {
      // Upgrade to the logo'd entry once the list arrives; never to another token.
      const hit = snToks.data?.tokens.find((t) => snAddress(t.address) === snAddress(lockTo.address));
      if (!toTok || snAddress(toTok.address) !== snAddress(lockTo.address) || (hit && toTok !== hit && !toTok.logo)) setToTok(hit ?? lockTo);
      return;
    }
    if (!toTok && snToks.data?.tokens.length) setToTok(snToks.data.tokens.find((t) => t.symbol === "USDC") ?? snToks.data.tokens[0]);
  }, [snToks.data, toTok, lockTo]);

  useEffect(() => {
    setRoutes(null);
    setErr("");
    setPick(0);
    const my = ++seq.current; // any reply still in flight is now stale
    if (!chain || !fromTok || !toTok || !(Number(normAmount(amount)) > 0)) return;
    const t = setTimeout(async () => {
      setLoading(true);
      try {
        const r = await postJson<{ routes: Route[]; platformFeeBps?: number }>("/api/starknet/route", { plan: { from: chain.key, token: chain.kind === "deposit" ? fromTok.symbol : fromTok.address, amount: normAmount(amount), to: toTok.address, starknetAddress: quoteTo, evmAddress: evm.address, solanaAddress: sol?.address, refuel } });
        if (my === seq.current) {
          // Without a Starknet wallet (e.g. MetaMask only), routes that need a Starknet signature
          // can't finish: offer the ones that can first.
          // ...but only when it lands close to the best (within 2%): never steer anyone into a
          // worse price just to skip a Starknet wallet.
          // Compare what each route is WORTH on arrival (incl. the STRK gas top-up it pays out).
          // A route charging STARKPad's fee twice (a fee leg AND an arrival swap) is dropped
          // (lib/starknet/payCross.ts).
          const list = selectPayRoutes(r.routes, { hasStarknetSigner: !!conn || !!auto, feeBps: r.platformFeeBps });
          // A receiving wallet without STRK can only finish a route that brings its gas: those first (an account
          // about to be opened automatically is treated as holding none).
          const ordered = conn && starknetTo ? gasFirst(list, strkRef.current) : auto ? gasFirst(list, 0n) : list;
          setRoutes(ordered.map((x) => ({ ...x, quotedFor: quoteTo === QUOTE_ONLY_TO ? "" : quoteTo })));
        }
      } catch (e) {
        // (a Buy waiting on this quote is dropped with it: a later quote must not send by itself)
        if (my === seq.current) { pendingAuto.current = null; setErr((e as Error).message); }
      } finally {
        if (my === seq.current) setLoading(false);
      }
    }, 700);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chain, fromTok, toTok, amount, quoteTo, evm.address, sol?.address, refuel, !!auto]);

  const route = routes?.[pick] ?? null;
  const needsSn = !!route?.legs.some((l) => l.kind === "avnu" || l.kind === "snfee" || (l.kind === "cctpMint" && !l.relayer)) && !conn && !auto;
  const noSignerRoute = !conn && !auto && !!routes?.length && routes.every((r) => r.starknetSigner);
  const needsEvm = chain?.kind === "evm" && !evm.address;
  const needsSol = chain?.kind === "solana" && !sol;
  // What the sender actually holds of the source token (and, native coin, the gas to keep).
  const owner = chain?.kind === "evm" ? evm.address : chain?.kind === "solana" ? sol?.address : undefined;
  // Live: re-read on wallet/account/chain/token change, focus, visibility, every 10 s while
  // visible, and after each transaction below (lib/client/liveBalance.ts).
  const balQ = useSourceBalance(chain, fromTok?.address, owner);
  const bal = balQ.value;
  const balRaw = bal ? bal.raw : null;
  // The gas coin itself is being sent: Max keeps back the gas of every transaction this route
  // sends on the source chain (approvals, swap, deposit, the fee transfer), at the live price.
  const gasCoin = chain?.kind === "solana" ? fromTok?.address === "11111111111111111111111111111111" : isNativeEvm(fromTok?.address);
  const gasTxs = chain?.kind === "evm" && fromTok ? (route ? sourceTxs(route.legs, { chainId: chain.chainId, token: fromTok.address }) : defaultSourceTxs(gasCoin)) : [];
  const gasReserveRaw = !bal || !chain ? 0n : chain.kind === "solana" ? (bal.gasReserveRaw > SOL_RESERVE_LAMPORTS ? bal.gasReserveRaw : SOL_RESERVE_LAMPORTS) : evmReserve({ txs: gasTxs, gasPriceWei: bal.gasPriceRaw, chainId: chain.chainId });
  const reserveRaw = gasCoin ? gasReserveRaw : 0n;
  const spendRaw = balRaw === null ? null : maxSpend({ balance: balRaw, gasCoin, reserve: gasReserveRaw });
  const wantRaw = (() => {
    const v = normAmount(amount);
    if (!fromTok || !/^\d+(\.\d+)?$/.test(v)) return null;
    const [w, f = ""] = v.split(".");
    const raw = BigInt(w) * 10n ** BigInt(fromTok.decimals) + BigInt((f + "0".repeat(fromTok.decimals)).slice(0, fromTok.decimals) || "0");
    return balRaw === null ? raw : clampOvershoot(raw, balRaw, gasCoin);
  })();
  // An amount a hair above the balance (float noise) is "all of it": the field says so exactly.
  useEffect(() => {
    if (!fromTok || balRaw === null || wantRaw === null || gasCoin) return;
    const v = normAmount(amount);
    if (wantRaw === balRaw && /^\d+(\.\d+)?$/.test(v) && v !== rawToDec(balRaw, fromTok.decimals)) {
      const [w, f = ""] = v.split(".");
      const typed = BigInt(w) * 10n ** BigInt(fromTok.decimals) + BigInt((f + "0".repeat(fromTok.decimals)).slice(0, fromTok.decimals) || "0");
      if (typed > balRaw) setAmount(rawToDec(balRaw, fromTok.decimals));
    }
  }, [wantRaw, balRaw, gasCoin, fromTok, amount]);
  // Past Max with the gas coin: a warning while some of it is left for gas; blocked only when
  // more than is held, or ALL of it (nothing left to sign with).
  const overSpend = spendRaw !== null && wantRaw !== null && wantRaw > spendRaw;
  const shortForGas = overSpend && gasCoin && balRaw !== null && wantRaw !== null && wantRaw < balRaw;
  const short = overSpend && !shortForGas;
  const allGas = short && gasCoin && wantRaw !== null && wantRaw === balRaw;
  // Another token: the gas coin pays this route's transactions. Below the estimate = a warning;
  // only an empty gas balance (nothing can be signed) disables the button.
  const gasShortNow = !gasCoin && !!bal && chain?.kind !== "deposit" && gasShort({ gasBalance: bal.gasRaw, reserve: gasReserveRaw });
  const gasEmptyNow = gasShortNow && gasEmpty(bal!.gasRaw);
  const gasSymbol = chain?.kind === "solana" ? "SOL" : chain?.native ?? "gas";
  const gasDecimals = bal?.gasDecimals ?? (chain?.kind === "solana" ? 9 : 18);

  const step = (i: number, state: StepState, note?: string) => setRun((r) => (r ? { ...r, steps: r.steps.map((s, k) => (k === i ? { ...s, state, note: note ?? s.note } : s)) } : r));

  // Another amount, coin or chain: a Buy waiting on the account's re-quote is dropped.
  useEffect(() => { pendingAuto.current = null; }, [amount, fromKey, fromTok, toTok, refuel]);
  /** Buy with no Starknet wallet: open the payer's STARKPad account (its one fixed sign-in message, signed once), which
   *  becomes the page's Starknet wallet; the route is quoted again for it and sent by the effect below. */
  async function openAndBuy() {
    if (!route || !auto || opening) return;
    setErr("");
    setOpening(true);
    pendingAuto.current = { receive: route.receive, id: route.id, at: Date.now() };
    try {
      const v = await import("@/lib/client/virtualStarknet");
      const signer = auto === "solana" && sol?.wallet.standard && sol.account ? v.solanaStandardSigner(sol.wallet.standard as never, sol.account) : undefined;
      if (auto === "solana" && !signer) throw new Error("Reconnect your Solana wallet, then press Buy again.");
      await v.unlockVirtualStarknet(auto, { signer });
    } catch (e) {
      pendingAuto.current = null;
      setErr(walletError(e));
    } finally {
      setOpening(false);
    }
  }
  // The account is open and the route was quoted again for it: send it if it still gives 99% of what was shown.
  useEffect(() => {
    const p = pendingAuto.current;
    if (!p || !conn || !starknetTo || loading || !route || route.quotedFor !== starknetTo) return;
    pendingAuto.current = null;
    // Only the route the user pressed Buy on (a new quote lists the best first again), and only while that press is
    // fresh (2 minutes): anything else stops and asks.
    const fresh = Date.now() - p.at < 120_000;
    if (fresh && route.id !== p.id) { const i = routes?.findIndex((r) => r.id === p.id) ?? -1; if (i >= 0) { pendingAuto.current = p; setPick(i); return; } }
    if (!fresh || route.id !== p.id) { setErr(AUTO_PRICE_MOVED); return; }
    if (!requoteAcceptable(p.receive, route.receive)) { setErr(AUTO_PRICE_MOVED); return; }
    void go();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conn, starknetTo, loading, route]);

  async function go() {
    if (!route || !chain || !starknetTo || route.quotedFor !== starknetTo) return;
    // A route with a step the receiving account signs on Starknet never starts without that signer (nothing was sent).
    if (!conn && route.legs.some((l) => l.kind === "avnu" || l.kind === "snfee" || (l.kind === "cctpMint" && !l.relayer))) { setErr("This route ends with a step signed on Starknet: connect a Starknet wallet first. Nothing was sent."); return; }
    // Delivering to a linked account (lib/client/linkedStarknet.ts): first prove, once and for free, that the EVM wallet
    // can sign for it, so funds never land where they can't be moved. No-op for every other wallet.
    if (conn?.wallet.id.startsWith("linked:evm:")) {
      try { await (await import("@/lib/client/linkedStarknet")).ensureLinkedProven(); }
      catch (e) { setErr(String((e as Error)?.message ?? e)); return; }
    }
    // The first deposit into a STARKPad account no open has reproduced yet: one confirming signature first, so funds
    // never land at an address the wallet can't open again (no-op once confirmed, and for every other wallet).
    if (conn?.wallet.id === VIRTUAL_WALLET_ID) {
      try { await (await import("@/lib/client/virtualStarknet")).ensureVirtualConfirmed(); }
      catch (e) { setErr(walletError(e)); return; }
    }
    // The receiving wallet's balance of a Starknet token (null = couldn't read it).
    const snBal = async (token: string): Promise<bigint | null> => {
      const bal = await fetch(withBase(`/api/starknet/balances?owner=${starknetTo}&extra=${token}`)).then((r) => r.json()).catch(() => null);
      const h = (bal?.holdings ?? []).find((x: { address: string }) => snAddress(x.address) === snAddress(token));
      return h ? BigInt(h.raw) : null;
    };
    // An account that signs in this tab pays Starknet's fee from its own STRK. A route that ends with a Starknet step
    // starts only when that step can be paid: from the STRK it holds now, or from the gas the bridge brings with it.
    // Checked BEFORE anything is sent, on a fresh read (the token page once sent the deposit first; 2026-12-08).
    if (conn?.wallet.local && route.starknetSigner && !arrivalGasOk(route, 0n)) {
      let strk: bigint | null = null;
      for (let k = 0; k < 3 && strk === null; k++) strk = await snBal(STRK_TOKEN);
      if (strk === null) { setErr("Couldn't read your Starknet balance - nothing was sent. Try again."); return; }
      if (!arrivalGasOk(route, strk)) { setErr(NO_ARRIVAL_GAS); return; }
    }
    abort.current = false;
    // Every transaction below re-reads the balances it touches: at once, on its receipt, and
    // twice more as nodes catch up (lib/client/liveBalance.ts afterTx).
    const srcTag = owner ? (/^0x/.test(owner) ? owner.toLowerCase() : owner) : "";
    const snTo = snKey(starknetTo);
    const wr = (p: Parameters<typeof waitReceipt>[0], h: string) => { const w = waitReceipt(p, h); afterTx(srcTag, w); return w; };
    const live = () => {
      if (abort.current) throw new Error("__left");
    };
    setRun({ route, steps: route.legs.map((l) => ({ label: rebrand(legLabel(l, chains), brand), state: "next" })) });
    let carry: { raw: bigint; decimals: number; max?: bigint; hubToken?: string } | null = null; // what the last leg delivered
    let cctp: { domain: number; tx: string } | null = null;
    // STARKPad's fee on Starknet is 1% of what THIS bridge delivers: what the wallet held before.
    const snFeeLeg = route.legs.find((l) => l.kind === "snfee");
    const before = snFeeLeg ? await snBal(snFeeLeg.token) : null;
    // Each Starknet arrival swap sells only what THIS bridge delivers: the wallet's balance of the
    // token before anything is sent. Unreadable = stop now (nothing has been sent yet).
    const arrivalBase = new Map<string, bigint>();
    for (const l of route.legs) {
      if (l.kind !== "avnu" || arrivalBase.has(snAddress(l.sell))) continue;
      let b: bigint | null = null;
      for (let k = 0; k < 3 && b === null; k++) b = await snBal(l.sell);
      if (b === null) { toast({ kind: "err", text: "Couldn't read your Starknet balance - nothing was sent. Try again." }); setRun(null); return; }
      arrivalBase.set(snAddress(l.sell), b);
    }
    // A record of each arrival swap still to run (lib/client/arrivals.ts, public facts only): if the run stops before it
    // lands (no fee, a closed tab, a declined price), the token page and the bridge page offer to finish it.
    for (const l of route.legs) {
      if (l.kind !== "avnu") continue;
      const sd = snToks.data?.tokens.find((t) => snAddress(t.address) === snAddress(l.sell))?.decimals ?? (/^USD/i.test(l.sellSymbol) ? 6 : 18);
      recordArrival({ starknet: starknetTo, sell: l.sell, sellSymbol: l.sellSymbol, sellDecimals: sd, buy: l.buy, buySymbol: l.buySymbol, raw: /^\d+$/.test(String(l.amount)) ? String(l.amount) : "0", base: String(arrivalBase.get(snAddress(l.sell)) ?? 0n), sourceChain: chain.key, sourceKind: chain.kind, sourceAddress: owner ?? "", at: Date.now() });
    }
    // STARKPad's source-chain fee is paid as soon as the deposit has confirmed on the source chain,
    // not after the (minutes long) wait for it to land: closing the tab mid-wait no longer skips it.
    // Nothing is charged if anything up to the deposit fails.
    const feePaid = new Set<number>();
    const payFee = async (i: number) => {
      const l = route.legs[i];
      if (!l || l.kind !== "fee" || feePaid.has(i)) return;
      feePaid.add(i);
      step(i, "now");
      {
          const p = await ensureChain(evm.connector as never, { chainId: chain.chainId!, name: chain.name, native: chain.native, rpcUrls: chain.rpc, explorerTx: chain.explorerTx });
          step(i, "now", CONFIRM);
          const native = /^0x0{40}$/i.test(l.token) || /^0xe{40}$/i.test(l.token);
          const tx = native
            ? { from: evm.address, to: l.to, value: "0x" + BigInt(l.amount).toString(16) }
            : { from: evm.address, to: l.token, value: "0x0", data: "0xa9059cbb" + l.to.slice(2).toLowerCase().padStart(64, "0") + BigInt(l.amount).toString(16).padStart(64, "0") };
          await preflight(p, tx as { from: string; to: string; data?: string; value?: string }, "The fee transfer");
          await wr(p, String(await p.request({ method: "eth_sendTransaction", params: [await withGasRoom(p, tx as { from: string; to: string; data?: string; value?: string })] })));
          step(i, "done");
      }
    };
    const feeAfter = (i: number) => route.legs.findIndex((x, k) => k > i && x.kind === "fee");
    try {
      for (let i = 0; i < route.legs.length; i++) {
        const l = route.legs[i];
        live();
        if (l.kind === "fee") {
          if (!feePaid.has(i)) await payFee(i);
          continue;
        }
        step(i, "now");
        if (l.kind === "snfee") {
          // 1% of what actually arrived (never more than planned): the balance now minus the
          // balance before, without the STRK gas top-up. The balance can lag delivery.
          let have = await snBal(l.token);
          for (let k = 0; k < 20 && before !== null && have !== null && have <= before; k++) {
            live();
            await new Promise((res) => setTimeout(res, 3000));
            have = await snBal(l.token);
          }
          const ls = route.legs.find((x) => x.kind === "layerswap");
          const topup = ls?.kind === "layerswap" && ls.refuel && ls.refuel.symbol === l.symbol && l.symbol === "STRK" ? BigInt(Math.round(ls.refuel.amount * 1e6)) * 10n ** 12n : 0n;
          const arrived = have === null ? 0n : before === null ? have : have > before + topup ? have - before - topup : 0n;
          const cut = arrived * BigInt(l.bps) / 10_000n < BigInt(l.amount) ? (arrived * BigInt(l.bps)) / 10_000n : BigInt(l.amount);
          if (cut > 0n) {
            step(i, "now", "Confirm in your Starknet wallet");
            // the STARKPad account's guard checks this fee against what arrived (at most 2%): no confirm sheet
            noteVirtualArrival(l.token, arrived);
            const fh = await executeStarknet(conn!, [{ contract_address: snAddress(l.token), entry_point: "transfer", calldata: ["0x" + BigInt(l.to).toString(16), "0x" + (cut & ((1n << 128n) - 1n)).toString(16), "0x" + (cut >> 128n).toString(16)] }]);
            afterTx(snTo, waitStarknetTx(fh, 120_000));
          }
          step(i, "done");
          continue;
        }
        if (l.kind === "src") {
          let provider: Provider = l.provider; // the router that actually built it (it can fall back)
          const until = async (id: string) => {
            // A source leg's progress (Relay request, LI.FI hop, Solana signature) until it lands.
            for (let k = 0; k < 450; k++) {
              live();
              const st = await fetch(withBase(`/api/starknet/route?srcStatus=${id}&provider=${provider}&from=${l.fromChainId}&to=${l.toChainId}`)).then((r) => r.json()).catch(() => null);
              if (st?.status === "DONE") return st.received ? BigInt(st.received) : null;
              if (st?.status === "FAILED") throw new Error(l.fromChainId === l.toChainId ? "the swap failed - your tokens stay in your wallet" : "the hop failed - it is refunded to your wallet");
              await new Promise((res) => setTimeout(res, 3000));
            }
            throw new Error("the swap is still confirming - check your wallet's activity, it will arrive");
          };
          if (chain.kind === "solana") {
            const leg = await postJson<SolLegTx>("/api/starknet/route", { src: { ...l, solanaAddress: sol!.address } });
            provider = leg.provider ?? provider;
            step(i, "now", "Confirm in your Solana wallet");
            const sig = await solanaSendTx(sol!, leg.tx);
            afterTx(srcTag);
            step(i, "now", "Confirming…");
            await until(sig);
            carry = { raw: BigInt(leg.toAmountMin), decimals: leg.toDecimals, max: BigInt(leg.toAmount) };
            step(i, "done");
            continue;
          }
          let leg = await postJson<EvmLegTx>("/api/starknet/route", { src: { ...l, evmAddress: evm.address } });
          provider = leg.provider ?? provider;
          const p = await ensureChain(evm.connector as never, { chainId: chain.chainId!, name: chain.name, native: chain.native, rpcUrls: chain.rpc, explorerTx: chain.explorerTx });
          const cur = leg.approval ? await allowance(p, leg.approval.token, evm.address!, leg.approval.spender) : 0n;
          if (leg.approval && cur < BigInt(leg.approval.amount)) {
            // USDT-style tokens refuse to change a non-zero allowance: reset it to 0 first.
            if (cur > 0n) {
              step(i, "now", "Reset the old approval in your wallet");
              await wr(p, String(await p.request({ method: "eth_sendTransaction", params: [{ from: evm.address, to: leg.approval.token, data: approveData(leg.approval.spender, 0n), value: "0x0" }] })));
            }
            step(i, "now", "Approve in your wallet");
            const ah = String(await p.request({ method: "eth_sendTransaction", params: [{ from: evm.address, to: leg.approval.token, data: approveData(leg.approval.spender, BigInt(leg.approval.amount)), value: "0x0" }] }));
            await wr(p, ah);
          }
          if (leg.crossChain && provider === "lifi") {
            // LI.FI hops bring no gas: the deposit on the hub needs a little of its ETH.
            const hub = Object.values(HUB_CHAIN).find((h) => h.chainId === l.toChainId);
            const wei = hub ? await fetch(hub.rpc[0], { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [evm.address, "latest"] }) }).then((r) => r.json()).then((j) => BigInt(j.result ?? "0x0")).catch(() => null) : null;
            if (hub && wei !== null && wei < 30_000_000_000_000n) throw new Error(`This route lands on ${hub.name} and you'll need a little ETH there (about $0.10) for the last step. Add some ETH on ${hub.name}, then bridge again - nothing was sent.`);
          }
          let first = "";
          let rc: { logs: { address: string; topics: string[]; data: string }[] } = { logs: [] };
          // Prices move between the quote and the click: if the swap's dry run fails, take ONE
          // fresh quote (same amount, same approval) before giving up.
          if (leg.txs.length === 1) {
            step(i, "now", "Checking the price…");
            const t0 = leg.txs[0];
            const pass = (x: EvmLegTx) => preflight(p, { from: evm.address!, to: x.txs[0].to, data: x.txs[0].data, value: x.txs[0].value }, "swap").then(() => true, () => false);
            let ok = await pass(leg);
            if (!ok) {
              // 1) the same router, fresh quote; 2) the other routers. The approval only covers the
              //    router it was given to, so a different spender is approved first.
              const tried: string[] = [];
              for (const attempt of ["fresh", "other"] as const) {
                if (attempt === "other") tried.push(provider);
                step(i, "now", attempt === "fresh" ? "Price moved, getting a fresh quote…" : "Trying another route…");
                const next = await postJson<EvmLegTx>("/api/starknet/route", { src: { ...l, provider: attempt === "fresh" ? provider : l.provider, avoid: tried, evmAddress: evm.address } }).catch(() => null);
                if (!next || !next.txs.length) continue;
                if (next.approval && next.approval.spender.toLowerCase() !== leg.approval?.spender.toLowerCase()) {
                  const al = await allowance(p, next.approval.token, evm.address!, next.approval.spender);
                  if (al < BigInt(next.approval.amount)) {
                    const send = async (amt: bigint) => wr(p, String(await p.request({ method: "eth_sendTransaction", params: [await withGasRoom(p, { from: evm.address!, to: next.approval!.token, data: approveData(next.approval!.spender, amt), value: "0x0" })] })));
                    if (al > 0n) await send(0n); // USDT-style tokens: reset first
                    step(i, "now", "Approve in your wallet");
                    await send(BigInt(next.approval.amount));
                  }
                }
                leg = next;
                provider = next.provider ?? provider;
                if ((ok = await pass(leg))) break;
              }
            }
          }
          for (const tx of leg.txs) {
            step(i, "now", "Checking the price…");
            await preflight(p, { from: evm.address!, to: tx.to, data: tx.data, value: tx.value }, `The ${PROVIDER[provider]} swap`);
            step(i, "now", CONFIRM);
            const h = String(await p.request({ method: "eth_sendTransaction", params: [await withGasRoom(p, { from: evm.address!, to: tx.to, data: tx.data, value: tx.value })] }));
            first = first || h;
            step(i, "now", "Confirming…");
            rc = await wr(p, h);
          }
          if (leg.crossChain) {
            step(i, "now", "Arriving…");
            const got = await until(provider === "relay" ? leg.track : first);
            carry = { raw: got ?? BigInt(leg.toAmountMin), decimals: leg.toDecimals, max: got ?? BigInt(leg.toAmount), hubToken: l.toToken };
          } else {
            let exact = receivedIn(rc.logs, l.toToken, evm.address!);
            // Some Relay fills land a moment later from its solver: wait for it.
            if (exact === 0n && provider === "relay" && leg.track) await until(leg.track);
            if (exact > BigInt(leg.toAmount) * 2n) exact = 0n; // never trust a log above the quote
            carry = { raw: exact > 0n ? exact : BigInt(leg.toAmountMin), decimals: leg.toDecimals };
          }
          step(i, "done");
        } else if (l.kind === "cctp") {
          // Burn on the source chain: USDC → Circle → native USDC on Starknet.
          const amount: bigint = carry ? carry.raw : BigInt(l.amount);
          const b: { approval: { token: string; spender: string; amount: string }; tx: { to: string; data: string; value: string }; domain: number } = await postJson<{ approval: { token: string; spender: string; amount: string }; tx: { to: string; data: string; value: string }; domain: number }>("/api/starknet/route", { cctpBurn: { chainId: l.chainId, amount: String(amount), starknet: starknetTo, mode: l.mode } });
          const p = await ensureChain(evm.connector as never, { chainId: chain.chainId!, name: chain.name, native: chain.native, rpcUrls: chain.rpc, explorerTx: chain.explorerTx });
          step(i, "now", "Checking your balance…");
          const have = await tokenBalance(p, l.usdc, evm.address!).catch(() => null);
          if (have !== null && have < amount) throw new Error(`Your wallet has ${fmtN(Number(have) / 1e6)} USDC on ${chain.name}; this needs ${fmtN(Number(amount) / 1e6)}. Lower the amount - nothing was sent.`);
          const cur = await allowance(p, b.approval.token, evm.address!, b.approval.spender);
          if (cur < amount) {
            if (cur > 0n) await wr(p, String(await p.request({ method: "eth_sendTransaction", params: [await withGasRoom(p, { from: evm.address!, to: b.approval.token, data: approveData(b.approval.spender, 0n), value: "0x0" })] })));
            step(i, "now", "Approve USDC in your wallet");
            await wr(p, String(await p.request({ method: "eth_sendTransaction", params: [await withGasRoom(p, { from: evm.address!, to: b.approval.token, data: approveData(b.approval.spender, amount), value: "0x0" })] })));
          }
          const btx = { from: evm.address!, to: b.tx.to, data: b.tx.data, value: "0x0" };
          await preflight(p, btx, "The Circle burn");
          step(i, "now", CONFIRM);
          const h = String(await p.request({ method: "eth_sendTransaction", params: [await withGasRoom(p, btx)] }));
          addPending({ domain: b.domain, tx: h, starknet: starknetTo, at: Date.now() }); // finishable later, whatever happens next
          step(i, "now", "Confirming…");
          const rc = await wr(p, h);
          if (!rc.logs.some((g) => g.topics[0]?.toLowerCase() === DFB_TOPIC)) { dropPending(h); throw new Error("the transfer wasn't burned (no Circle event in the receipt) - your USDC is still in your wallet"); }
          cctp = { domain: b.domain, tx: h };
          carry = null;
          step(i, "done");
          const f = feeAfter(i);
          if (f >= 0) await payFee(f).catch(() => step(f, "fail", "not sent"));
        } else if (l.kind === "cctpMint") {
          if (!cctp) throw new Error("nothing to mint");
          const { domain, tx }: { domain: number; tx: string } = cctp;
          let minted: string | null = null;
          for (let k = 0; k < 1200 && minted === null; k++) {
            live();
            const st: { status?: string; amount?: string; calls?: { contract_address: string; entry_point: string; calldata: string[] }[] } | null = await fetch(withBase(`/api/starknet/route?cctpStatus=${tx}&domain=${domain}&starknet=${starknetTo}`)).then((r) => r.json()).catch(() => null);
            if (st?.status === "minted") minted = st.amount ?? "0";
            else if (st?.status === "ready") {
              if (l.relayer) {
                step(i, "now", "Minting…");
                const r = await postJson<{ hash: string }>("/api/starknet/route", { cctpRelay: { domain, tx, starknet: starknetTo } }).catch(() => null);
                if (r?.hash) await waitStarknetTx(r.hash).finally(() => afterTx(snTo));
              } else {
                step(i, "now", "Confirm in your Starknet wallet");
                const sh = await executeStarknet(conn!, st.calls ?? []);
                step(i, "now", "Minting…");
                const w = await waitStarknetTx(sh).finally(() => afterTx(snTo));
                if (w.state === "reverted") throw new Error(`the claim reverted on Starknet (${(w.reason ?? "").slice(0, 120)}) - your transfer is safe, claim it again`);
              }
            } else {
              step(i, "now", `Circle is confirming the transfer${k > 15 ? " (standard takes ~15-20 min)" : ""}…`);
              await new Promise((res) => setTimeout(res, k < 30 ? 4000 : 10_000));
            }
          }
          if (minted === null) throw new Error("still waiting on Circle - this transfer is saved: come back and press Finish");
          dropPending(tx);
          afterTx(snTo); // minted on Starknet
          carry = { raw: BigInt(minted), decimals: 6 };
          step(i, "done");
        } else if (l.kind === "layerswap") {
          let raw = carry?.raw ?? null;
          const hub = HUB_CHAIN[l.network];
          if (carry?.hubToken && hub) {
            // On the hub, bridge what actually arrived (between the minimum and the quote).
            const hp = await ensureChain(evm.connector as never, { chainId: hub.chainId, name: hub.name, native: hub.native, rpcUrls: hub.rpc, explorerTx: hub.explorerTx });
            const hubToken = carry.hubToken;
            const b = await Promise.resolve().then(() => hp.request({ method: "eth_call", params: [{ to: hubToken, data: "0x70a08231" + evm.address!.slice(2).toLowerCase().padStart(64, "0") }, "latest"] })).then((x) => BigInt(String(x) === "0x" ? "0x0" : String(x))).catch(() => null);
            if (b !== null && b > 0n) raw = b < carry.raw ? b : b > (carry.max ?? carry.raw) ? carry.max ?? carry.raw : b;
          }
          // Rounded down to 6 decimals exactly (a float floor(x * 1e6) can drop a whole unit).
          const amt = raw !== null && carry ? Number(carry.decimals > 6 ? raw / 10n ** BigInt(carry.decimals - 6) : raw * 10n ** BigInt(6 - carry.decimals)) / 1e6 : l.amount;
          const created = await postJson<{ id: string; deposit: { kind: string; chainId?: number; to: string; data?: string; value?: string; amount?: number; symbol?: string; network?: string; tx?: string } }>("/api/starknet/bridge", { direction: "in", network: l.network, sourceToken: l.sourceToken, destinationToken: l.destinationToken, amount: amt, starknetAddress: starknetTo, otherAddress: chain.kind === "solana" ? sol?.address ?? "" : evm.address ?? "", refuel });
          const d = created.deposit;
          if (d.kind === "evm") {
            const c = hub ?? { chainId: chain.chainId!, name: chain.name, native: chain.native, rpc: chain.rpc, explorerTx: chain.explorerTx };
            const p = await ensureChain(evm.connector as never, { chainId: d.chainId!, name: c.name, native: c.native, rpcUrls: c.rpc, explorerTx: c.explorerTx });
            const dtx = { from: evm.address!, to: d.to, data: d.data, value: d.value === "0" || !d.value ? "0x0" : d.value };
            // The wallet must hold what the deposit sends: say so plainly rather than let the
            // wallet show "reverted during simulation".
            step(i, "now", "Checking your balance…");
            if (dtx.value === "0x0" && d.data && /^0x(a9059cbb|95777d59)/i.test(d.data)) {
              const need = BigInt("0x" + d.data.slice(74, 138));
              const have = await tokenBalance(p, d.to, evm.address!).catch(() => null);
              if (have !== null && have < need) throw new Error(`Your wallet has ${fmtN(Number(have) / 10 ** (carry?.decimals ?? fromTok?.decimals ?? 18))} ${l.sourceToken} on ${c.name}; this deposit needs ${amt} ${l.sourceToken}. Lower the amount - nothing was sent.`);
            } else {
              const have = await Promise.resolve().then(() => p.request({ method: "eth_getBalance", params: [evm.address, "latest"] })).then((x) => BigInt(String(x))).catch(() => null);
              if (have !== null && have <= BigInt(dtx.value)) throw new Error(`Your wallet doesn't have ${amt} ${l.sourceToken} plus gas on ${c.name}. Lower the amount - nothing was sent.`);
            }
            await preflight(p, dtx, "The bridge deposit");
            step(i, "now", CONFIRM);
            const dh = String(await p.request({ method: "eth_sendTransaction", params: [await withGasRoom(p, dtx)] }));
            step(i, "now", "Confirming…");
            await wr(p, dh); // a revert stops here, with nothing left waiting on the bridge
            const f = feeAfter(i);
            if (f >= 0) {
              // (A refused or failed fee transfer never stops tracking a deposit already on its way.)
              await payFee(f).catch(() => step(f, "fail", "not sent"));
              step(i, "now", "On its way to Starknet…");
            }
          } else if (d.kind === "solana") {
            step(i, "now", "Confirm in your Solana wallet");
            await solanaSendTx(sol!, d.tx!);
            afterTx(srcTag);
          } else if (d.kind === "address") {
            setRun((r) => (r ? { ...r, deposit: { to: d.to, amount: d.amount!, symbol: d.symbol!, network: d.network! } } : r));
            step(i, "now", "Waiting for your deposit…");
          }
          step(i, "now", "On its way to Starknet…");
          let status = "";
          // Deposit-address chains (Bitcoin confirmations…) can take hours: wait that long.
          const tries = chain.kind === "deposit" ? 4800 : 900;
          // Every 4 s for the first minute, then slower (at most 30 s; statusDelay), and no read while the tab is hidden:
          // Layerswap's budget is shared by every user of the site.
          for (let k = 0; k < tries && status !== "completed"; k++) {
            live();
            await new Promise((res) => setTimeout(res, statusDelay(k)));
            if (typeof document !== "undefined" && document.hidden) continue;
            const s = await fetch(withBase(`/api/starknet/bridge?status=${created.id}`)).then((r) => r.json()).catch(() => null);
            status = s?.status ?? "";
            if (["failed", "expired", "refunded", "cancelled"].includes(status)) throw new Error(`the bridge ${status}${s?.fail ? `: ${s.fail}` : ""}`);
          }
          if (status !== "completed") throw new Error("the bridge is still running - it will land in your Starknet wallet");
          afterTx([snTo, srcTag]); // arrived: both sides
          setRun((r) => (r ? { ...r, deposit: undefined } : r));
          carry = null;
          step(i, "done");
        } else {
          // Swap what actually arrived (never more than the plan); the balance can lag delivery.
          step(i, "now", "Landing…");
          let h: { raw: string; decimals: number } | undefined;
          let use = 0n;
          const base = arrivalBase.get(snAddress(l.sell)) ?? 0n;
          for (let k = 0; k < 20 && use === 0n; k++) {
            live();
            if (k) await new Promise((res) => setTimeout(res, 3000));
            const bal = await fetch(withBase(`/api/starknet/balances?owner=${starknetTo}&extra=${l.sell}`)).then((r) => r.json()).catch(() => null);
            h = (bal?.holdings ?? []).find((x: { address: string }) => snAddress(x.address) === snAddress(l.sell));
            if (h) use = arrivedAmount(BigInt(h.raw), base, BigInt(l.amount));
          }
          if (use <= 0n) throw new Error(`${l.sellSymbol} hasn't shown up in your Starknet wallet yet - swap it from the Trade tab`);
          const dec = h?.decimals ?? 18;
          // (purpose "bridge-in": this swap carries the bridge's one fee, at the bridge rate it quoted)
          type ArrivalSwap = { calls: { contract_address: string; entry_point: string; calldata: string[] }[]; buy?: { minimum?: string; expected?: string; decimals?: number }; platformFee?: { bps: number } | null };
          const quoteArrival = () => postJson<ArrivalSwap>("/api/starknet/swap", { taker: starknetTo, sell: l.sell, buy: l.buy, amount: rawToDec(use, dec), slippageBps: ARRIVAL_SLIPPAGE_BPS, purpose: "bridge-in" });
          let plan = await quoteArrival();
          // Price protection (audit M2): the fresh minimum vs what the route PLANNED for what arrived. A move past the
          // slippage is never taken silently: the run stops and asks; the arrived tokens stay in the wallet.
          const ap = h ? arrivalPlan(l, { before: base, now: BigInt(h.raw) }) : null;
          if (ap) {
            const big = (v?: string) => { try { return BigInt(v ?? "0"); } catch { return 0n; } };
            const chk = arrivalPriceCheck(ap, { minimum: big(plan.buy?.minimum), fill: big(plan.buy?.expected), feeBps: plan.platformFee?.bps ?? 0 });
            if (!chk.ok) {
              step(i, "now", "Price moved: your choice");
              const swap = await new Promise<boolean>((res) => {
                movedAnswer.current = res;
                setRun((r) => (r ? { ...r, priceMoved: { sellSymbol: l.sellSymbol, buySymbol: l.buySymbol, planned: chk.floor.toString(), minimum: chk.minimum.toString(), decimals: plan.buy?.decimals ?? route.receiveDecimals, movedPct: chk.movedPct } } : r));
              });
              setRun((r) => (r ? { ...r, priceMoved: undefined } : r));
              live();
              if (!swap) throw new Error("__kept:" + l.sellSymbol);
              // swap now: a fresh quote, signed only if it still guarantees at least what the user accepted (the card may
              // be minutes old; audit 2026-12-07 A4). Lower: the run stops, the arrived tokens stay in the wallet.
              plan = await quoteArrival();
              if (big(plan.buy?.minimum) < chk.minimum) throw new Error(`the price moved again since you accepted it - your ${l.sellSymbol} is still in your wallet; swap it from the Trade tab`);
            }
          }
          // STRK for future fees (token page, on by default): when the wallet holds less than the reserve after the
          // bridge (a Layerswap gas top-up counts), a small part of what arrived becomes STRK, in the SAME transaction
          // (one signature, one simulation). The buy is re-planned for the rest; its price check scales with it.
          const STRK_SN = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
          if (reserveOpt && reserveOpt > 0n && snAddress(l.sell) !== snAddress(STRK_SN) && snAddress(l.buy) !== snAddress(STRK_SN)) {
            const need = reserveTopUp(await snBal(STRK_SN), reserveOpt);
            if (need > 0n) {
              const cost = await postJson<{ buy?: { expected?: string } }>("/api/starknet/swap", { taker: starknetTo, sell: STRK_SN, buy: l.sell, amount: rawToDec(need, 18), slippageBps: ARRIVAL_SLIPPAGE_BPS, quoteOnly: true }).then((q) => BigInt(q.buy?.expected ?? "0")).catch(() => 0n);
              const sp = reserveSplit(use, need, cost);
              if (sp.reserve > 0n) {
                const [gas, rest] = await Promise.all([
                  postJson<ArrivalSwap>("/api/starknet/swap", { taker: starknetTo, sell: l.sell, buy: STRK_SN, amount: rawToDec(sp.reserve, dec), slippageBps: ARRIVAL_SLIPPAGE_BPS, purpose: "bridge-in" }),
                  postJson<ArrivalSwap>("/api/starknet/swap", { taker: starknetTo, sell: l.sell, buy: l.buy, amount: rawToDec(sp.rest, dec), slippageBps: ARRIVAL_SLIPPAGE_BPS, purpose: "bridge-in" }),
                ]).catch(() => [null, null] as const);
                // either quote missing: no reserve this time, the whole arrival buys (never a failed buy for gas)
                // and the buy keeps the price the full arrival was checked at (its minimum, pro rata, within 1%)
                const minOf = (x: ArrivalSwap | null) => { try { return BigInt(x?.buy?.minimum ?? "0"); } catch { return 0n; } };
                const fair = (minOf(plan) * sp.rest * 99n) / (use * 100n);
                if (gas?.calls?.length && rest?.calls?.length && minOf(rest) >= fair) plan = { ...plan, calls: [...gas.calls, ...rest.calls] };
              }
            }
          } else if (reserveOpt && reserveOpt > 0n && snAddress(l.sell) === snAddress(STRK_SN) && snAddress(l.buy) !== snAddress(STRK_SN)) {
            // arrived AS STRK: the reserve simply stays out of the buy (capped at a quarter, same as the split)
            const held = await snBal(STRK_SN);
            const need = reserveTopUp(held === null ? null : held - use, reserveOpt);
            const keep = need < use / 4n ? need : use / 4n;
            if (keep > 0n) {
              const restRaw = use - keep;
              const rest = await postJson<ArrivalSwap>("/api/starknet/swap", { taker: starknetTo, sell: l.sell, buy: l.buy, amount: rawToDec(restRaw, dec), slippageBps: ARRIVAL_SLIPPAGE_BPS, purpose: "bridge-in" }).catch(() => null);
              const minOf = (x: ArrivalSwap | null) => { try { return BigInt(x?.buy?.minimum ?? "0"); } catch { return 0n; } };
              if (rest?.calls?.length && minOf(rest) >= (minOf(plan) * restRaw * 99n) / (use * 100n)) plan = { ...plan, calls: rest.calls };
            }
          }
          step(i, "now", "Confirm in your Starknet wallet");
          const sh = await executeStarknet(conn!, plan.calls);
          // Done only once the swap has LANDED (a submitted swap can still revert).
          step(i, "now", "Swapping…");
          const w = await waitStarknetTx(sh).finally(() => afterTx(snTo));
          if (w.state === "reverted") throw new Error(`the swap on Starknet reverted${w.reason ? `: ${w.reason}` : ""} - your ${l.sellSymbol} is still in your wallet`);
          if (w.state === "timeout") throw new Error(`the swap is still pending - check your Starknet wallet (${l.sellSymbol} stays there if it fails)`);
          clearArrival(starknetTo, l.sell);
          step(i, "done");
        }
      }
      setRun((r) => (r ? { ...r, done: true } : r));
      afterTx([snTo, srcTag]);
      rememberStarknetToken(starknetTo, route.receive);
      toast({ kind: "ok", text: `Done: ${route.receiveSymbol} is in your Starknet wallet`, coin: { src: toTok?.logo, address: toTok?.address, symbol: route.receiveSymbol, chain: "STARKNET" } });
      onDone?.();
    } catch (e) {
      afterTx([snTo, srcTag]); // whatever was sent before the failure
      if ((e as Error)?.message === "__left") return;
      const kept = /^__kept:(.*)$/.exec((e as Error)?.message ?? "");
      if (kept) {
        // the user kept what arrived: not an error, and nothing was swapped
        setRun((r) => (r ? { ...r, kept: kept[1], priceMoved: undefined, steps: r.steps.map((s) => (s.state === "now" ? { ...s, state: "fail", note: "Kept" } : s)) } : r));
        return;
      }
      console.error("[bridge] step failed:", e); // the raw error, for support (the UI shows a readable one)
      const m = walletError(e);
      const cancelled = /reject|denied|cancel|abort/i.test(m);
      setRun((r) => (r ? { ...r, error: cancelled ? "Cancelled - the step that was waiting sent nothing." : m, steps: r.steps.map((s) => (s.state === "now" ? { ...s, state: "fail" } : s)) } : r));
    } finally {
      endArrivalRun(starknetTo); // (while this run works, its own arrival isn't offered as "waiting")
    }
  }

  return { auto, opening, openAndBuy, brand, toast, evm, snAddr, conn, chainsQ, chains, fromKey, setFromKey, chain, fromTok, setFromTok, toTok, setToTok, amount, setAmount, refuel, setRefuel, refuelTouched, pasted, setPasted, routes, setRoutes, pick, setPick, err, setErr, loading, setLoading, run, setRun, seq, starknetTo, quoteTo, abort, pending, setPending, finishing, setFinishing, finish, solWallets, sol, connectSol, srcToks, snToks, route, needsSn, noSignerRoute, needsEvm, needsSol, owner, balQ, balRaw, reserveRaw, spendRaw, wantRaw, short, shortForGas, allGas, gasCoin, gasReserveRaw, gasShortNow, gasEmptyNow, gasSymbol, gasDecimals, snLive, step, go, chooseMoved };
}

