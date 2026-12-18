"use client";
// UniPad Tools: bulk USDC between Solana and Arc (up to 200 wallets) + vanity wallets, entirely in the browser.
//   Solana → Arc   ONE Fast-Transfer burn from the visitor's Solana wallet, forwarded by Circle to a hub wallet
//                  on Arc; the hub pays UniPad's 1% and then every Arc wallet by multi-send (seconds end to end).
//   Arc → Solana   every chosen Arc wallet sweeps to the hub; the hub pays the 1%, then ONE forwarded burn.
//   Vanity         Arc wallets derived from the visitor's seed (recoverable: seed + offset), Solana keypairs
//                  generated here (download them: they cannot be re-derived).
// The Arc wallets are derived from one signature the visitor's Solana wallet makes (lib/solarc/plan.ts):
// nothing is stored on a server, and every key exists only in this tab.
import { splitListLine } from "@/lib/tools/listLine";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { hexToBytes, isAddress, type Address, type Hex } from "viem";
import { useAccount, useSignMessage } from "wagmi";
import { ConnectWallet } from "@/components/ConnectWallet";
import { isElyspadHost } from "@/lib/site";
import type { WalletAccount } from "@wallet-standard/base";
import { address as solAddress, type Address as SolAddress } from "@solana/kit";
import bs58 from "bs58";
import { feeAt } from "@/lib/bundleFund";
import { useSolanaWallet } from "@/lib/sol/wallet";
import { SolConnectList } from "@/components/sol/SolWallet";
import { BulkMove } from "./BulkMove";
import { RoutingReturn } from "./RoutingReturn";
import { Collect } from "./Collect";
import { ExportKeys } from "./ExportKeys";
import { feeBpsFor } from "@/lib/bulk/feeFree";
import { ChainPicker } from "./ChainPicker";
import { WITHIN_CHAINS, bulkChain } from "@/lib/bulk/chains";
import { evmBalances } from "@/lib/client/bulk";
import { Bolt, Coins, ShieldCheck } from "@/components/icons";
import {
  SOLARC_DERIVE_MESSAGE, SOLARC_DOMAIN, SOLARC_FEE_BPS, solarcDeriveMessage, solarcDeriveMessageV3, SOLARC_MAX_WALLETS, addressOfKey, arcKeyAt, burnFor, drawAmounts, keyPlus, planArcToSol, planSolToArc, seedFromSignature, usdcMicro, usdcText,
  protocolFee, vanityBaseKey, vanityRecovery, type ArcToSolPlan, type SolToArcPlan,
} from "@/lib/solarc/plan";
import { ARC_CCTP_DOMAIN, SOLANA_CCTP_DOMAIN } from "@/lib/solarc/solCctp";
import {
  ARC_EXPLORER, SOLSCAN, arcBalances, arcBurnToSolana, arcGasPrice, arcMultisend, arcSend, circleFees, circleMessage, feeWallet, midBurnToArc, midLamportsLive, midSecret, midWallet,
  solBalances, solBurnToArc, solFundMiddles, solManyBalances, solUsdcAccountExists, solana, usdcWeiToMicro, type MidWallet,
} from "@/lib/client/solarc";

const WALLET_CHAIN = "solana:mainnet";
const SCALE = 10n ** 12n;
type Tier = "low" | "med" | "high";
type RowState = "waiting" | "sent" | "landed" | "failed";
interface Row { wallet: string; amount: string; state: RowState; detail: string; links: Array<{ label: string; href: string }> }
interface ArcWallet { label: string; address: Address; key: Hex; vanity?: string }
interface VanityEntry { n: number; offset: string; address: Address }

const short = (a: string) => (a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
const lower = (a: string) => a.toLowerCase();
const TONE: Record<RowState, string> = { waiting: "text-mut", sent: "text-fg", landed: "text-up", failed: "text-danger" };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const errText = (e: unknown) => (e instanceof Error ? e.message.split("\n")[0].slice(0, 300) : String(e));
const copyLines = (lines: string[]) => { void navigator.clipboard?.writeText(lines.join("\n")); };
const SIZES = [10, 50, 100, 200] as const;
// Vanity offsets belong to the seed they were ground from: the older wallets keep the original key.
// Three signing messages so far, each its own wallet set: "current" (plain text, 2026-10-31), "signin" (the SIWS form,
// live a few hours on 2026-10-31 until Phantom flagged its fixed date as invalid) and "older" (the first, before 31 Oct).
type Era = "current" | "signin" | "older";
const vanityKey = (owner: string, era: Era) => (era === "older" ? `solarc-vanity:${owner}` : era === "signin" ? `solarc-vanity-v2:${owner}` : `solarc-vanity-v3:${owner}`);
const ERA_MESSAGE: Record<Era, (owner: string) => string> = { current: solarcDeriveMessageV3, signin: solarcDeriveMessage, older: () => SOLARC_DERIVE_MESSAGE };
const readVanity = (owner: string, era: Era): VanityEntry[] => { try { const v = JSON.parse(localStorage.getItem(vanityKey(owner, era)) || "[]"); return Array.isArray(v) ? v : []; } catch { return []; } };
const saveVanity = (owner: string, era: Era, list: VanityEntry[]) => { try { localStorage.setItem(vanityKey(owner, era), JSON.stringify(list)); } catch { /* the recovery codes are also shown */ } };

// ── UI kit: one look for every panel (numbered steps, quiet fields, a receipt before every send) ─────────
function Panel({ step, title, sub, right, done, children }: { step?: number | string; title: string; sub?: ReactNode; right?: ReactNode; done?: boolean; children?: ReactNode }) {
  return (
    <section className="card space-y-4 p-5">
      <header className="flex items-start gap-3">
        {step !== undefined && <span className={"mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-[13px] font-bold " + (done ? "bg-up/15 text-up" : "bg-acc/15 text-acc")}>{done ? "✓" : step}</span>}
        <div className="min-w-0 flex-1">
          <h2 className="text-[16px] font-semibold leading-tight text-fg">{title}</h2>
          {sub && <p className="mt-1 text-[13px] leading-relaxed text-mut">{sub}</p>}
        </div>
        {right && <div className="shrink-0">{right}</div>}
      </header>
      {children}
    </section>
  );
}
function Seg<T extends string>({ value, options, onChange, disabled }: { value: T; options: ReadonlyArray<readonly [T, string]>; onChange: (v: T) => void; disabled?: boolean }) {
  return <div className="seg" role="group">{options.map(([k, t]) => <button key={k} type="button" className="seg-btn" aria-pressed={value === k} disabled={disabled} onClick={() => onChange(k)}>{t}</button>)}</div>;
}
function Field({ label, hint, children, className = "" }: { label: string; hint?: ReactNode; children: ReactNode; className?: string }) {
  return <label className={"block space-y-1.5 " + className}><span className="text-[12px] font-medium text-mut">{label}</span>{children}{hint && <span className="block text-[12px] text-mut">{hint}</span>}</label>;
}
/** The cost summary shown before every send: plain lines, one bold total, problems in red, then the one button. */
function Receipt({ lines, total, problems = [], notes = [], action }: { lines: Array<[string, ReactNode]>; total?: [string, ReactNode]; problems?: string[]; notes?: ReactNode[]; action: ReactNode }) {
  return (
    <div className="tile space-y-2 p-4">
      {lines.map(([k, v]) => <div key={k} className="flex items-baseline justify-between gap-3 text-[13px]"><span className="text-mut">{k}</span><span className="num text-right text-fg">{v}</span></div>)}
      {total && <div className="flex items-baseline justify-between gap-3 border-t border-white/10 pt-2 text-[15px] font-semibold"><span className="text-fg">{total[0]}</span><span className="num text-right text-acc">{total[1]}</span></div>}
      {notes.map((n, i) => <p key={i} className="text-[12px] text-mut">{n}</p>)}
      {problems.map((p) => <p key={p} className="rounded-md bg-danger/10 px-2.5 py-1.5 text-[12px] text-danger">{p}</p>)}
      <div className="pt-1">{action}</div>
    </div>
  );
}
function More({ label = "Options", children }: { label?: string; children: ReactNode }) {
  return <details className="group rounded-lg border border-white/[0.06] px-3 py-2"><summary className="cursor-pointer list-none text-[12px] font-medium text-mut hover:text-fg">{label} <span className="inline-block transition group-open:rotate-90">›</span></summary><div className="space-y-3 pt-3">{children}</div></details>;
}
const Problem = ({ text }: { text: string }) => (text ? <p role="alert" className="rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-[12px] text-danger">{text}</p> : null);
const TIERS = [["low", "Normal"], ["med", "Faster"], ["high", "Fastest"]] as const;
/** One selectable wallet list (Arc or Solana): generate N, select by chip, export, live balances. */
function WalletList({ count, setCount, n, picked, total, totalLabel = "USDC held", chips, actions, items }: {
  count: string; setCount: (v: string) => void; n: number; picked: number; total: string; totalLabel?: string;
  chips: Array<[string, () => void]>; actions: Array<[string, () => void, boolean?]>;
  /** funded: true = it holds something on the chain shown, false = read and empty, undefined = not read yet */
  items: Array<{ key: string; label: string; address: string; value: string; on: boolean; toggle: () => void; funded?: boolean }>;
}) {
  const [onlyFunded, setOnlyFunded] = useState(false);
  const shown = onlyFunded ? items.filter((x) => x.funded) : items;
  const fundedCount = items.filter((x) => x.funded).length;
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-3 gap-2 text-center">
        <div className="tile"><div className="num text-[17px] font-semibold text-fg">{items.length}</div><div className="text-[11px] text-mut">wallets</div></div>
        <div className="tile"><div className="num text-[17px] font-semibold text-acc">{picked}</div><div className="text-[11px] text-mut">selected</div></div>
        <div className="tile"><div className="num truncate text-[17px] font-semibold text-fg">{total}</div><div className="text-[11px] text-mut">{totalLabel}</div></div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-[12px] font-medium text-mut">How many</span>
        <div className="seg flex-1">{SIZES.map((k) => <button key={k} type="button" className="seg-btn" aria-pressed={n === k} onClick={() => setCount(String(k))}>{k}</button>)}</div>
        <input className="input w-20 py-1.5 text-center text-[13px]" inputMode="numeric" value={count} onChange={(e) => setCount(e.target.value)} aria-label="How many wallets" />
      </div>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="mr-1 text-[12px] text-mut">Select</span>
        {chips.map(([t, f]) => <button key={t} type="button" className="chip-mut hover:text-fg" onClick={f}>{t}</button>)}
        <button type="button" aria-pressed={onlyFunded} onClick={() => setOnlyFunded((v) => !v)}
          className={onlyFunded ? "chip-ok" : "chip-mut hover:text-fg"} title="Show only wallets that hold something on this chain">
          {onlyFunded ? `showing ${fundedCount} with balance` : `only with balance (${fundedCount})`}
        </button>
        <span className="ml-auto flex gap-1.5">{actions.map(([t, f, off]) => <button key={t} type="button" className="btn-ghost btn-sm" disabled={!!off} onClick={f}>{t}</button>)}</span>
      </div>
      <div className="max-h-72 divide-y divide-white/[0.05] overflow-auto rounded-xl border border-white/[0.07]">
        {shown.map((x) => (
          <button key={x.key} type="button" onClick={x.toggle} aria-pressed={x.on}
            className={"flex w-full items-center gap-3 px-3 py-2 text-left text-[12px] transition " + (x.on ? "bg-acc/[0.08]" : "hover:bg-white/[0.03]")}>
            <span className={"flex h-4 w-4 shrink-0 items-center justify-center rounded border text-[10px] " + (x.on ? "border-acc bg-acc text-ink" : "border-white/25")}>{x.on ? "✓" : ""}</span>
            <span className="w-12 shrink-0 text-mut">{x.label}</span>
            <span className="truncate font-mono text-fg/80" title={x.address}>{short(x.address)}</span>
            <span className="num ml-auto shrink-0 text-fg">{x.value}</span>
          </button>
        ))}
        {!items.length && <p className="px-3 py-6 text-center text-[13px] text-mut">No wallets yet.</p>}
        {items.length > 0 && !shown.length && <p className="px-3 py-6 text-center text-[13px] text-mut">No wallet holds anything on this chain yet{items.some((x) => x.funded === undefined) ? " (some are still being read)" : ""}.</p>}
      </div>
    </div>
  );
}

/** Ask the connected Solana wallet to sign the fixed message: the seed of every wallet here. Current wallets sign the
 *  unipad.club-bound message; "older" ones the original message (wallets made before 2026-10-31). */
async function signSeed(wallet: { features: Record<string, unknown> }, account: WalletAccount, era: Era): Promise<Hex> {
  const f = wallet.features["solana:signMessage"] as { signMessage: (...i: { account: WalletAccount; message: Uint8Array }[]) => Promise<readonly { signature: Uint8Array }[]> } | undefined;
  if (!f) throw new Error("This wallet cannot sign messages. Use Phantom, Solflare or Backpack.");
  const [out] = await f.signMessage({ account, message: new TextEncoder().encode(ERA_MESSAGE[era](account.address)) });
  return seedFromSignature(out.signature);
}

/** `mode` set: the /tools hub opens one tool (multisender or vanity) and hides the switch between them. */
export function SolArcTools({ mode: fixed }: { mode?: "move" | "vanity" } = {}) {
  const w = useSolanaWallet(WALLET_CHAIN);
  // An EVM wallet (MetaMask, Rabby…) can unlock the same kind of derived wallets: its signature of the same message
  // (with ITS address as the owner) is the seed. The Elysium site leads with it — its visitors hold EVM wallets.
  const evm = useAccount();
  const { signMessageAsync } = useSignMessage();
  const [evmOwner, setEvmOwner] = useState<string | null>(null);
  /** A send is running: the routing wallet is in use, so its send-back is locked (one emptied a run mid-way, 2026-11-03). */
  const [moving, setMoving] = useState(false);
  const [elysite, setElysite] = useState(false);
  useEffect(() => { if (isElyspadHost(window.location.hostname)) { setElysite(true); setWalletTab("arc"); setBalChain("elysium"); } }, []);
  const [seed, setSeed] = useState<Hex | null>(null);
  const [count, setCount] = useState("10");
  const [vanity, setVanity] = useState<VanityEntry[]>([]);
  const [balances, setBalances] = useState<Map<string, bigint>>(new Map());
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [mode, setMode] = useState<"move" | "vanity">(fixed ?? "move");
  useEffect(() => { if (fixed) setMode(fixed); }, [fixed]);
  const [tab, setTab] = useState<"sol-arc" | "chain" | "arc-sol">("sol-arc");
  const [error, setError] = useState("");
  const [tick, setTick] = useState(0);
  const owner = evmOwner ?? w.address ?? "";

  const [era, setEra] = useState<Era>("current");
  const [walletTab, setWalletTab] = useState<"arc" | "sol">("sol");
  const [exporting, setExporting] = useState<"evm" | "solana" | null>(null);
  const [exportRun, setExportRun] = useState(0);
  const exportNow = (k: "evm" | "solana") => { setExporting(k); setExportRun((v) => v + 1); };
  const sw = useSolWallets(seed, setError);
  const arcFails = useRef(0), chainFails = useRef(0);
  // a different account's wallets: start clean — except the owner an unlock just set (its seed is already this account's)
  const unlockedOwner = useRef("");
  useEffect(() => { if (owner && owner === unlockedOwner.current) return; setSeed(null); setSelected(new Set()); setVanity([]); }, [owner]);
  const n = Math.max(0, Math.min(SOLARC_MAX_WALLETS, Math.floor(Number(count) || 0)));
  const wallets = useMemo((): ArcWallet[] => {
    if (!seed) return [];
    const derived = Array.from({ length: n }, (_, i) => { const key = arcKeyAt(seed, i); return { label: `#${i + 1}`, address: addressOfKey(key), key }; });
    const vanityWallets = vanity.map((v) => { const key = keyPlus(vanityBaseKey(seed, v.n), BigInt(v.offset)); return { label: "vanity", address: addressOfKey(key), key, vanity: vanityRecovery(v.n, v.offset) }; });
    return [...vanityWallets, ...derived];
  }, [seed, n, vanity]);
  const keyOf = useMemo(() => new Map(wallets.map((x) => [lower(x.address), x.key])), [wallets]);

  const walletKey = useMemo(() => wallets.map((x) => x.address).join(), [wallets]);
  useEffect(() => { setBalances(new Map()); }, [seed]); // another account's wallets: start clean
  useFreshRead(walletKey, wallets.length > 0, tick, () => arcBalances(wallets.map((x) => x.address)),
    (b) => { arcFails.current = 0; setError((e) => (e.startsWith("Arc balances unread") ? "" : e)); setBalances((m) => { const n2 = new Map(m); b.forEach((v, k) => n2.set(k, v)); return n2; }); setArcAt(Date.now()); },
    (e) => softFail(arcAt > 0, arcFails, () => setTick((v) => v + 1), () => setError(`Arc balances unread: ${errText(e)}`)));
  useEffect(() => { const t = setTimeout(() => setTick((v) => v + 1), 15_000); return () => clearTimeout(t); }, [tick]);
  // the EVM list can show any chain's balances (USDC + gas coin); Arc stays the default and feeds the Arc tools
  const [balChain, setBalChain] = useState("arc");
  const [chainBal, setChainBal] = useState<Map<string, { usdc: bigint; gas: bigint }>>(new Map());
  const [arcAt, setArcAt] = useState(0), [chainAt, setChainAt] = useState(0);
  useEffect(() => { setChainBal(new Map()); }, [balChain, walletKey]);
  useFreshRead(`${balChain}|${walletKey}`, balChain !== "arc" && wallets.length > 0, tick, () => evmBalances(bulkChain(balChain), wallets.map((x) => x.address)),
    (b) => { chainFails.current = 0; setError((e) => (e.endsWith("balances unread") || e.includes(" balances unread: ") ? "" : e)); setChainBal((m) => { const n2 = new Map(m); b.forEach((v, k) => n2.set(k, v)); return n2; }); setChainAt(Date.now()); },
    (e) => softFail(chainAt > 0, chainFails, () => setTick((v) => v + 1), () => setError(`${bulkChain(balChain).name} balances unread: ${errText(e)}`)));
  /** Holds anything on the chain shown: USDC on Arc (its gas coin IS USDC); USDC or the gas coin elsewhere. undefined = unread. */
  const evmFunded = (address: string): boolean | undefined => {
    if (balChain === "arc") { const v = balances.get(lower(address)); return v === undefined ? undefined : v > 0n; }
    const v = chainBal.get(lower(address)); return v === undefined ? undefined : v.usdc > 0n || v.gas > 0n;
  };
  /** Re-read just these wallets (a transfer of theirs was sent or landed) and merge them in: seconds, not a full sweep. */
  const pendingFew = useRef(new Set<string>());
  const fewTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshFew = useCallback((addrs: string[]) => {
    addrs.forEach((a) => pendingFew.current.add(a));
    if (fewTimer.current) return;
    fewTimer.current = setTimeout(() => {
      fewTimer.current = null;
      const list = [...pendingFew.current]; pendingFew.current.clear();
      const evm = list.filter((a) => a.startsWith("0x")) as Address[], sol = list.filter((a) => !a.startsWith("0x"));
      if (evm.length) {
        arcBalances(evm).then((b) => setBalances((m) => { const n2 = new Map(m); b.forEach((v, k) => n2.set(k, v)); return n2; }), () => {});
        if (balChain !== "arc") evmBalances(bulkChain(balChain), evm).then((b) => setChainBal((m) => { const n2 = new Map(m); b.forEach((v, k) => n2.set(k, v)); return n2; }), () => {});
      }
      if (sol.length) sw.refreshFew(sol);
    }, 1_500);
  }, [balChain, sw]);
  // coming back to the tab (after a wallet popup, another app) reads every balance again
  useEffect(() => {
    const again = () => { if (document.visibilityState === "visible") { setTick((v) => v + 1); sw.refresh(); } };
    document.addEventListener("visibilitychange", again); window.addEventListener("focus", again);
    return () => { document.removeEventListener("visibilitychange", again); window.removeEventListener("focus", again); };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const [, setNow] = useState(0);
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 5_000); return () => clearInterval(t); }, []);
  const evmUnread = wallets.filter((x) => !(balChain === "arc" ? balances : chainBal).has(lower(x.address))).length;
  const ago = (at: number) => (!at ? "reading…" : `updated ${Math.max(0, Math.round((Date.now() - at) / 1000))} s ago`);

  const unlockEvm = async () => {
    setError("");
    try {
      const address = evm.address;
      if (!address) throw new Error("Connect an EVM wallet first.");
      const signature = await signMessageAsync({ message: solarcDeriveMessageV3(address) });
      const next = seedFromSignature(hexToBytes(signature));
      unlockedOwner.current = address; setSelected(new Set()); setEra("current"); setEvmOwner(address); setVanity(readVanity(address, "current")); setSeed(next);
    } catch (e) { setError(errText(e)); }
  };
  // the EVM wallet that unlocked was switched or disconnected: its wallets are not this account's
  useEffect(() => { if (evmOwner && evm.address?.toLowerCase() !== evmOwner.toLowerCase()) { setEvmOwner(null); setSeed(null); } }, [evm.address, evmOwner]);
  const unlock = async (which: Era = "current") => {
    setError("");
    try {
      const signer = w.capture();
      const next = await signSeed(signer.wallet as never, signer.account, which);
      unlockedOwner.current = signer.address; setEvmOwner(null);
      setSelected(new Set()); setEra(which); setVanity(readVanity(signer.address, which)); setSeed(next);
    } catch (e) { setError(errText(e)); }
  };
  const toggle = (a: string) => setSelected((s) => { const x = new Set(s); if (x.has(lower(a))) x.delete(lower(a)); else if (x.size < SOLARC_MAX_WALLETS) x.add(lower(a)); return x; });
  const chosen = wallets.filter((x) => selected.has(lower(x.address)));
  const addVanity = useCallback((entry: VanityEntry) => {
    if (!owner) return;
    setVanity((list) => { const next = [entry, ...list.filter((v) => lower(v.address) !== lower(entry.address))]; saveVanity(owner, era, next); return next; });
    setSelected((s) => new Set([...s, lower(entry.address)]));
  }, [owner, era]);

  const totalArc = usdcText(usdcWeiToMicro(wallets.reduce((s, x) => s + (balances.get(lower(x.address)) ?? 0n), 0n)));
  const TABS = [["sol-arc", "Solana → Arc"], ["chain", "Solana wallets"], ["arc-sol", "Arc → Solana"]] as const;
  const TAB_HINT: Record<typeof tab, string> = {
    "sol-arc": "Send USDC from your Solana wallet to many Arc wallets in one transfer.",
    chain: "Fund your Solana wallets with SOL and USDC from your wallet, then send them on to Arc.",
    "arc-sol": "Collect USDC from many Arc wallets and send it to one Solana wallet.",
  };
  return (
    <div className="space-y-4">
      {!fixed && <div role="tablist" className="grid grid-cols-2 gap-1 rounded-2xl border border-white/[0.08] bg-white/[0.02] p-1">
        {([["move", "Move USDC", "Bulk, any chain to any chain"], ["vanity", "Vanity wallets", "Pick how the address looks"]] as const).map(([k, t, d]) => (
          <button key={k} type="button" role="tab" aria-selected={mode === k} onClick={() => setMode(k)}
            className={"rounded-xl px-3 py-2.5 text-left transition " + (mode === k ? "bg-acc/15 ring-1 ring-acc/40" : "hover:bg-white/[0.04]")}>
            <div className={"text-[15px] font-semibold " + (mode === k ? "text-fg" : "text-mut")}>{t}</div>
            <div className="text-[12px] text-mut">{d}</div>
          </button>
        ))}
      </div>}
      <Panel step={1} done={!!seed} title={seed ? "Wallet connected" : elysite ? "Connect your wallet" : "Connect your Solana wallet"}
        sub={evmOwner ? undefined : !w.address ? (elysite ? "MetaMask, Rabby or any EVM wallet, or a Solana wallet. Your keys never leave this browser." : "Phantom, Solflare or Backpack. Your keys never leave this browser.") : undefined}>
        {evmOwner ? (
          <div className="tile flex items-center justify-between gap-3 px-3 py-2.5">
            <div className="min-w-0"><div className="text-[13px] font-semibold text-fg">EVM wallet</div><div className="num truncate text-[12px] text-mut">{short(evmOwner)}</div></div>
            <div className="flex items-center gap-2">{seed && <span className="chip-ok">unlocked</span>}<button type="button" className="btn-ghost btn-sm" onClick={() => { setEvmOwner(null); setSeed(null); }}>Lock</button></div>
          </div>
        ) : (elysite || !w.address) && (
          <div className="space-y-2">
            {elysite && <p className="text-[12px] font-semibold text-fg">EVM wallet</p>}
            {evm.address
              ? <button type="button" className={(elysite ? "btn-primary btn-lg" : "btn-ghost btn-sm") + " w-full"} onClick={() => void unlockEvm()}>Unlock my wallets with {short(evm.address)}</button>
              : elysite ? <ConnectWallet fullWidth /> : null}
            {(evm.address || elysite) && <p className="text-center text-[12px] text-mut">You sign a short message from <b className="text-fg">{SOLARC_DOMAIN}</b>. Free, sends nothing, and brings back the same wallets every visit.</p>}
            {elysite && !w.address && <p className="pt-1 text-[12px] font-semibold text-fg">or a Solana wallet</p>}
          </div>
        )}
        {evmOwner ? null : !w.address ? <SolConnectList w={w} title="Choose a wallet" onError={setError} /> : (
          <div className="tile flex items-center justify-between gap-3 px-3 py-2.5">
            <div className="min-w-0"><div className="text-[13px] font-semibold text-fg">{w.wallet?.name}</div><div className="num truncate text-[12px] text-mut">{short(w.address)}</div></div>
            <div className="flex items-center gap-2">{seed && <span className="chip-ok">unlocked</span>}<button type="button" className="btn-ghost btn-sm" onClick={() => void w.disconnect()}>Disconnect</button></div>
          </div>
        )}
        {w.address && !seed && !evmOwner && (
          <div className="space-y-2">
            <button type="button" className="btn-primary btn-lg w-full" onClick={() => void unlock()}>Unlock my wallets</button>
            <p className="text-center text-[12px] text-mut">Your wallet asks you to sign a short message from <b className="text-fg">{SOLARC_DOMAIN}</b>. Free, sends nothing, and brings back the same wallets every visit. Only sign it on this site.</p>
          </div>
        )}
        {w.address && seed && era !== "current" && (
          <div className="space-y-1.5 rounded-lg border border-warn/40 bg-warn/5 p-3 text-[12px] text-warn">
            <p>These are your <b>older</b> wallets ({era === "signin" ? "made on 31 Oct 2026 with the sign-in request" : "made before 31 Oct 2026"}). Move what they hold to your current wallets, then stop using them.</p>
            <button type="button" className="font-semibold underline" onClick={() => void unlock("current")}>Back to my current wallets</button>
          </div>
        )}
        {w.address && (
          <More label="Used these tools before? Open older wallets">
            <div className="flex flex-wrap gap-2">
              <button type="button" className="btn-ghost btn-sm" onClick={() => void unlock("signin")}>Made on 31 Oct (sign-in request)</button>
              <button type="button" className="btn-ghost btn-sm" onClick={() => void unlock("older")}>Made before 31 Oct</button>
            </div>
          </More>
        )}
      </Panel>

      {seed && mode === "move" && (
        <Panel step={2} title="Generate wallets" sub="Made from your signature: the same ones come back every visit. Export keys to open them in any wallet app.">
          <div className="grid grid-cols-2 gap-1.5">
            {([["sol", "Solana wallets", sw.picked.size, sw.mids.length], ["arc", "EVM wallets", selected.size, wallets.length]] as const).map(([k, t, on, all]) => (
              <button key={k} type="button" aria-pressed={walletTab === k} onClick={() => setWalletTab(k)}
                className={"rounded-xl border px-3 py-2.5 text-left transition " + (walletTab === k ? "border-acc/50 bg-acc/10" : "border-white/[0.08] hover:border-white/20")}>
                <div className={"text-[14px] font-semibold " + (walletTab === k ? "text-fg" : "text-mut")}>{t}</div>
                <div className="num text-[12px] text-mut">{on} of {all} selected</div>
              </button>
            ))}
          </div>
          {walletTab === "arc" && (
            <div className="grid grid-cols-1 items-end gap-2 sm:grid-cols-[1fr_220px]">
              <p className="pb-2 text-[12px] text-mut">One address works on every EVM chain. Pick the chain to see balances on.</p>
              <ChainPicker label="Balances on" value={balChain} onChange={setBalChain} chains={WITHIN_CHAINS.filter((c) => c.family === "evm")} />
            </div>
          )}
          <p className="flex items-center gap-1.5 text-[11px] text-mut"><span className="inline-block h-1.5 w-1.5 animate-pulse rounded-full bg-up" />Live balances · {walletTab === "arc" ? ago(balChain === "arc" ? arcAt : chainAt) : ago(sw.at)} · refresh every 15 s{walletTab === "arc" && (balChain === "arc" ? arcAt : chainAt) > 0 && evmUnread > 0 ? <span className="text-warn"> · {evmUnread} unread, the RPC is busy; retrying</span> : null}</p>
          {walletTab === "arc" ? <>
          <WalletList count={count} setCount={setCount} n={n} picked={selected.size} total={balChain === "arc" ? totalArc : bulkChain(balChain).usdc ? usdcText(wallets.reduce((s, x) => s + (chainBal.get(lower(x.address))?.usdc ?? 0n), 0n)) : (Number(wallets.reduce((s, x) => s + (chainBal.get(lower(x.address))?.gas ?? 0n), 0n)) / 1e18).toFixed(5)}
              totalLabel={balChain !== "arc" && !bulkChain(balChain).usdc ? `${bulkChain(balChain).gasSymbol} held` : "USDC held"}
              chips={[["all", () => setSelected(new Set(wallets.slice(0, SOLARC_MAX_WALLETS).map((x) => lower(x.address))))], ["none", () => setSelected(new Set())],
                ["with balance", () => setSelected(new Set(wallets.filter((x) => evmFunded(x.address)).slice(0, SOLARC_MAX_WALLETS).map((x) => lower(x.address))))], ["refresh", () => setTick((v) => v + 1)]]}
              actions={[["Copy", () => copyLines((chosen.length ? chosen : wallets).map((x) => x.address)), !wallets.length],
                ["Export keys", () => exportNow("evm"), !wallets.length]]}
              items={wallets.map((x) => ({ key: x.address, label: x.label, address: x.address, on: selected.has(lower(x.address)), toggle: () => toggle(x.address), funded: evmFunded(x.address),
                value: balChain === "arc"
                  ? (balances.has(lower(x.address)) ? `${usdcText(usdcWeiToMicro(balances.get(lower(x.address))!))} USDC` : arcAt ? "unread · retrying" : "reading…")
                  : (chainBal.has(lower(x.address)) ? `${usdcText(chainBal.get(lower(x.address))!.usdc)} USDC · ${(Number(chainBal.get(lower(x.address))!.gas) / 1e18).toFixed(5)} ${bulkChain(balChain).gasSymbol}` : chainAt ? "unread · retrying" : "reading…") }))} />
            {exporting === "evm" && <ExportKeys key={exportRun} kind="evm" total={wallets.length} selected={chosen.length} onClose={() => setExporting(null)}
              rows={async (which) => (which === "all" ? wallets : chosen).map((x) => ({ label: x.label, address: x.address, secret: x.key, recovery: x.vanity }))} />}
            <Collect kind="evm" owner={null} mids={[]} gens={chosen.length ? chosen : wallets} onDone={() => setTick((v) => v + 1)} />
            {vanity.length > 0 && <More label="Vanity recovery codes"><p className="text-[12px] text-mut">With your wallet signature these rebuild each vanity key: {vanity.map((v) => `${short(v.address)} ${vanityRecovery(v.n, v.offset)}`).join(" · ")}</p></More>}
          </> : <>
          <WalletList count={sw.count} setCount={sw.setCount} n={sw.n} picked={sw.picked.size} total={usdcText(sw.mids.reduce((s, m) => s + (sw.has(m)?.usdc ?? 0n), 0n))}
            chips={[["all", () => sw.pick(() => true)], ["none", () => sw.setPicked(new Set())], ["with USDC", () => sw.pick((m) => (sw.has(m)?.usdc ?? 0n) > 0n)], ["empty", () => sw.pick((m) => !!sw.has(m) && sw.has(m)!.usdc === 0n && sw.has(m)!.lamports === 0n)], ["refresh", sw.refresh]]}
            actions={[["Copy", () => copyLines((sw.selected.length ? sw.selected : sw.mids).map((m) => m.address)), !sw.mids.length], ["Export keys", () => exportNow("solana"), !sw.mids.length]]}
            items={sw.mids.map((m) => ({ key: m.address, label: `#${m.index + 1}`, address: m.address, on: sw.picked.has(m.address), toggle: () => sw.toggle(m.address),
              funded: sw.has(m) ? sw.has(m)!.usdc > 0n || sw.has(m)!.lamports > 0n : undefined,
              value: sw.has(m) ? `${usdcText(sw.has(m)!.usdc)} USDC · ${(Number(sw.has(m)!.lamports) / 1e9).toFixed(4)} SOL` : sw.at ? "unread · retrying" : "reading…" }))} />
            {exporting === "solana" && <ExportKeys key={exportRun} kind="solana" total={sw.mids.length} selected={sw.selected.length} onClose={() => setExporting(null)}
              rows={(which) => sw.exportRows(which)} />}
            <Collect kind="sol" owner={w.address} mids={sw.selected.length ? sw.selected : sw.mids} gens={[]} onDone={sw.refresh} />
          </>}
        </Panel>
      )}

      {seed && mode === "move" && <BulkMove w={w} seed={seed} evmAll={wallets} evmPicked={chosen} solPicked={sw.selected} onDone={() => { setTick((v) => v + 1); sw.refresh(); }} onWallets={refreshFew} onExport={exportNow} onBusy={setMoving} />}
      {seed && mode === "move" && <More label="Routing wallet: money a stopped run left in it"><RoutingReturn seed={seed} defaultTo={evm.address ?? evmOwner ?? undefined} locked={moving} /></More>}
      {seed && mode === "move" && (
        <More label="Solana ⇄ Arc shortcuts">
          <div className="space-y-3">
            <p className="text-[12px] text-mut">{TAB_HINT[tab]}</p>
            <div className="grid grid-cols-3 gap-1.5">
              {TABS.map(([k, t]) => <button key={k} type="button" aria-pressed={tab === k} onClick={() => setTab(k)}
                className={"rounded-xl border px-3 py-2.5 text-[13px] font-semibold transition " + (tab === k ? "border-acc/50 bg-acc/10 text-fg" : "border-white/[0.08] text-mut hover:border-white/20 hover:text-fg")}>{t}</button>)}
            </div>
            {tab === "sol-arc" && <SolToArc w={w} seed={seed} chosen={chosen} />}
            {tab === "chain" && <SolChain w={w} chosen={chosen} sw={sw} />}
            {tab === "arc-sol" && <ArcToSol w={w} chosen={chosen} keyOf={keyOf} balances={balances} onDone={() => setTick((v) => v + 1)} />}
          </div>
        </More>
      )}
      {seed && mode === "vanity" && <Vanity seed={seed} vanity={vanity} onArc={addVanity} />}
      {seed && mode === "vanity" && vanity.length > 0 && <More label="Vanity recovery codes"><p className="text-[12px] text-mut">With your wallet signature these rebuild each vanity key: {vanity.map((v) => `${short(v.address)} ${vanityRecovery(v.n, v.offset)}`).join(" · ")}</p></More>}
      <Problem text={error} />
      {!fixed && <div className="grid grid-cols-1 gap-2 pt-2 text-[12px] text-mut sm:grid-cols-3">
        <div className="tile flex items-center gap-2"><ShieldCheck size={15} className="shrink-0 text-acc" />Keys stay in your browser</div>
        <div className="tile flex items-center gap-2"><Bolt size={15} className="shrink-0 text-acc" />Native USDC by Circle, nothing wrapped</div>
        <div className="tile flex items-center gap-2"><Coins size={15} className="shrink-0 text-acc" />{SOLARC_FEE_BPS / 100}% between chains, free within one</div>
      </div>}
    </div>
  );
}

function Rows({ rows, title }: { rows: Row[]; title: string }) {
  const counts = rows.reduce((s, r) => ({ ...s, [r.state]: (s[r.state] ?? 0) + 1 }), {} as Record<string, number>);
  const pct = rows.length ? Math.round(((counts.landed ?? 0) + (counts.failed ?? 0)) * 100 / rows.length) : 0;
  return (
    <Panel title={title} right={<span className="num text-[13px] text-mut">{counts.landed ?? 0}/{rows.length} done</span>}>
      <div className="h-1.5 overflow-hidden rounded-full bg-white/[0.06]"><div className="h-full rounded-full bg-acc transition-all" style={{ width: `${pct}%` }} /></div>
      <div className="flex flex-wrap gap-1.5">{(["landed", "sent", "waiting", "failed"] as const).filter((k) => counts[k]).map((k) => <span key={k} className={k === "landed" ? "chip-ok" : k === "failed" ? "chip-bad" : "chip-mut"}>{counts[k]} {k}</span>)}</div>
      <div className="max-h-96 divide-y divide-white/[0.05] overflow-auto rounded-xl border border-white/[0.07]">
        {rows.map((r) => (
          <div key={r.wallet} className="px-3 py-2 text-[12px]">
            <div className="flex items-center justify-between gap-2">
              <span className="truncate font-mono text-fg/80" title={r.wallet}>{short(r.wallet)}{r.amount ? <span className="num text-mut"> · {r.amount} USDC</span> : null}</span>
              <span className={"flex shrink-0 items-center gap-1.5 " + TONE[r.state]}><span className="h-1.5 w-1.5 rounded-full bg-current" />{r.state}</span>
            </div>
            <div className={"mt-0.5 text-[11px] " + (r.state === "failed" ? "text-danger" : "text-mut")}>{r.detail}</div>
            {r.links.length > 0 && <div className="mt-0.5 flex flex-wrap gap-x-3">{r.links.map((l) => <a key={l.href} className="text-[11px] text-mut hover:text-acc" href={l.href} target="_blank" rel="noreferrer">{l.label} ↗</a>)}</div>}
          </div>
        ))}
      </div>
    </Panel>
  );
}

type Wallet = ReturnType<typeof useSolanaWallet>;

// ── Solana → Arc ─────────────────────────────────────────────────────────────────────────────
function SolToArc({ w, seed, chosen }: { w: Wallet; seed: Hex; chosen: ArcWallet[] }) {
  const [paste, setPaste] = useState("");
  const [sizing, setSizing] = useState<"same" | "range">("same");
  const [amount, setAmount] = useState("5");
  const [max, setMax] = useState("10");
  const [tier, setTier] = useState<Tier>("low");
  const [review, setReview] = useState<{ plan: SolToArcPlan; burn: bigint; maxFee: bigint; fastBps: number; usdc: bigint | null; lamports: bigint | null; hubKey: Hex } | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [rows, setRows] = useState<Row[]>([]);
  const seedRef = useRef(Math.random().toString(36).slice(2));

  const destinations = useMemo(() => {
    const pasted = paste.split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);
    return { list: [...chosen.map((x) => x.address), ...pasted], bad: pasted.filter((x) => !isAddress(x)) };
  }, [chosen, paste]);
  // The hub must be a wallet whose key is here: the first chosen wallet, else derived #1.
  const hubKey = chosen[0]?.key ?? arcKeyAt(seed, 0);

  const preview = async () => {
    setError(""); setReview(null); setBusy("preview");
    try {
      if (destinations.bad.length) throw new Error(`Not an Arc address: ${destinations.bad[0]}`);
      if (!destinations.list.length) throw new Error("Choose Arc wallets above, or paste Arc addresses.");
      const amounts = drawAmounts(destinations.list.length, sizing === "same" ? { kind: "same", amount: usdcMicro(amount) } : { kind: "range", min: usdcMicro(amount, "Minimum"), max: usdcMicro(max, "Maximum"), seed: seedRef.current });
      const plan = planSolToArc(destinations.list.map((to, i) => ({ to: to as Address, amount: amounts[i] })), addressOfKey(hubKey), feeBpsFor(w.address));
      const fees = await circleFees(SOLANA_CCTP_DOMAIN, ARC_CCTP_DOMAIN);
      if (!fees.forward) throw new Error("Circle is not forwarding to Arc right now; try again shortly.");
      const fastBps = fees.fastBps ?? fees.standardBps;
      const { burn, maxFee } = burnFor(plan.arrive, fastBps, fees.forward[tier]);
      const bal = await solBalances(w.address!);
      setReview({ plan, burn, maxFee, fastBps, usdc: bal.usdc, lamports: bal.lamports, hubKey });
    } catch (e) { setError(errText(e)); } finally { setBusy(""); }
  };

  const start = async () => {
    if (!review || !w.address) return;
    const { plan, burn, maxFee, hubKey: key } = review;
    setBusy("start"); setError("");
    const hub = plan.hub;
    const rowOf = (to: string, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (lower(r.wallet) === lower(to) ? { ...r, ...patch } : r)));
    const hubIsDest = plan.credits.some((c) => lower(c.to) === lower(hub));
    setRows([...(hubIsDest ? [] : [{ wallet: hub, amount: "", state: "waiting" as RowState, detail: "hub (pays the others)", links: [] }]),
      ...plan.credits.map((c) => ({ wallet: c.to, amount: usdcText(c.amount), state: "waiting" as RowState, detail: lower(c.to) === lower(hub) ? "hub · burn not sent yet" : "waiting for the hub", links: [] }))]);
    try {
      const before = (await arcBalances([hub])).get(lower(hub)) ?? 0n;
      const signer = w.capture();
      let sig = "";
      sig = await solBurnToArc({ signer, walletChain: WALLET_CHAIN, amount: burn, maxFee, hub, onSent: (s) => { sig = s; rowOf(hub, { state: "sent", detail: "burned on Solana · Circle attesting", links: [{ label: "Solana burn", href: `${SOLSCAN}/tx/${s}` }] }); } });
      const burnLink = { label: "Solana burn", href: `${SOLSCAN}/tx/${sig}` };
      // Wait for Circle's mint on the hub: its balance rises by what arrives (forwarded, seconds on Fast Transfer).
      let mintTx: string | null = null;
      for (let i = 0; ; i++) {
        if (i > 900) throw new Error("Circle has not delivered after 15 minutes. The burn is safe: the USDC arrives on the hub, and you can pay out from there.");
        const [msg, bal] = await Promise.all([circleMessage(SOLANA_CCTP_DOMAIN, sig).catch(() => null), arcBalances([hub]).catch(() => new Map<string, bigint>())]);
        mintTx = msg?.forwardTxHash ?? mintTx;
        const now = bal.get(lower(hub)) ?? before;
        rowOf(hub, { detail: msg ? (msg.status === "complete" ? `attested · ${msg.forwardState?.toLowerCase() ?? "delivering"}` : "Circle attesting") : "waiting for Circle" });
        if (now - before >= plan.arrive * SCALE) break;
        await sleep(1_000);
      }
      const mintLinks = mintTx ? [burnLink, { label: "Arc mint", href: `${ARC_EXPLORER}/tx/${mintTx}` }] : [burnLink];
      rowOf(hub, { state: hubIsDest ? "landed" : "sent", detail: hubIsDest ? "on Arc (hub) ✓" : "on Arc · paying out", links: mintLinks });
      const gasPrice = await arcGasPrice();
      if (plan.fee > 0n) { const fee = await arcSend(key, feeWallet, plan.fee * SCALE, gasPrice); await fee.done; }
      for (const p of plan.payouts) rowOf(p.to, { state: "sent", detail: "hub paying" });
      await arcMultisend(key, plan.payouts, gasPrice, (hash, recipients) => { for (const to of recipients) rowOf(to, { links: [{ label: "Arc payout", href: `${ARC_EXPLORER}/tx/${hash}` }] }); });
      for (const p of plan.payouts) rowOf(p.to, { state: "landed", detail: "on Arc ✓" });
      if (!hubIsDest) rowOf(hub, { state: "landed", detail: "hub paid everyone ✓" });
    } catch (e) {
      const why = errText(e);
      setError(why);
      setRows((rs) => rs.map((r) => (r.state === "landed" ? r : { ...r, state: "failed", detail: r.state === "sent" && lower(r.wallet) === lower(review.plan.hub) ? `${why}` : `not paid: ${why}` })));
    } finally { setBusy(""); }
  };

  const shortUsdc = review && review.usdc !== null && review.usdc < review.burn;
  const shortSol = review && review.lamports !== null && review.lamports < 4_000_000n;
  return (
    <div className="space-y-4">
      <Panel title="Solana → Arc" sub={<>One transfer from your wallet lands on wallet <span className="num text-fg">{short(addressOfKey(hubKey))}</span>, which pays the rest on Arc. Arrives in seconds.</>}>
        <Seg value={sizing} onChange={setSizing} options={[["same", "Same amount"], ["range", "Random range"]]} />
        <div className="grid grid-cols-2 gap-3">
          <Field label={sizing === "same" ? "USDC per wallet" : "Minimum USDC"}><input className="input" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
          {sizing === "range" && <Field label="Maximum USDC"><input className="input" inputMode="decimal" value={max} onChange={(e) => setMax(e.target.value)} /></Field>}
        </div>
        <More label="Also send to other Arc addresses · delivery speed">
          <Field label="Arc addresses (one per line)"><textarea className="input h-20 font-mono text-[12px]" value={paste} onChange={(e) => setPaste(e.target.value)} placeholder="0x…" /></Field>
          <Field label="Circle delivery"><Seg value={tier} onChange={setTier} options={TIERS} /></Field>
        </More>
        <button type="button" className="btn-ghost w-full" disabled={!!busy || !destinations.list.length} onClick={() => void preview()}>{busy === "preview" ? "Pricing…" : destinations.list.length ? `Review sending to ${destinations.list.length} Arc wallet${destinations.list.length === 1 ? "" : "s"}` : "Select Arc wallets above"}</button>
        {review && (
          <Receipt
            lines={[["Wallets", String(review.plan.credits.length)], ["Circle fee", `${usdcText(review.maxFee)} USDC`], [`UniPad fee (${SOLARC_FEE_BPS / 100}%)`, `${usdcText(review.plan.fee)} USDC`], ["Arc gas (unused stays on the hub)", `${usdcText(review.plan.gas)} USDC`], ["Wallets receive", `${usdcText(review.plan.credits.reduce((s, c) => s + c.amount, 0n))} USDC`]]}
            total={["You send", `${usdcText(review.burn)} USDC`]}
            notes={["Plus about 0.003 SOL of Solana fees and rent."]}
            problems={[...(shortUsdc ? [`Your wallet holds ${usdcText(review.usdc!)} USDC.`] : []), ...(shortSol ? ["Your wallet needs at least 0.004 SOL."] : [])]}
            action={<button type="button" className="btn-primary btn-lg w-full" disabled={!!busy || !!shortUsdc || !!shortSol} onClick={() => void start()}>{busy === "start" ? "Sending…" : `Send to ${review.plan.credits.length} Arc wallet${review.plan.credits.length === 1 ? "" : "s"}`}</button>} />
        )}
        <Problem text={error} />
      </Panel>
      {rows.length > 0 && <Rows rows={rows} title="Progress" />}
    </div>
  );
}

// ── Solana wallets: generate many, fund them from one, send them to many Arc wallets ─────────────
// The Solana wallets here are DERIVED from the same signature as the Arc wallets (lib/solarc/plan.ts solMidKeyAt):
// the same ones come back on every visit, nothing is stored anywhere, and "Export keys" hands out their secrets.
//   Fund      the visitor's wallet sends USDC and/or SOL to the selected ones: one wallet prompt for all of them
//             (8 wallets per transaction), free of UniPad's fee.
//   To Arc    each selected one burns its WHOLE USDC to an Arc wallet, the k-th selected → the k-th chosen Arc wallet,
//             each its own forwarded Fast Transfer, paying its own Solana fee. UniPad's 1% is paid on Arc after landing.
interface SolRowBal { usdc: bigint; lamports: bigint }
/** A balance read that is never thrown away half-way: a refresh asked for while one is running is queued and runs
 *  right after it (it used to cancel the running one, so during a multisend, with a refresh every few seconds and a
 *  200-wallet read taking longer than that, no read ever finished and the balances froze). Only a change of the
 *  wallet set (`key`) drops an older read's answer. */
function useFreshRead<T>(key: string, enabled: boolean, tick: number, read: () => Promise<T>, apply: (v: T) => void, fail: (e: unknown) => void) {
  const st = useRef({ busy: false, queued: false, gen: 0, key: "" });
  const fns = useRef({ read, apply, fail });
  fns.current = { read, apply, fail };
  useEffect(() => {
    const s = st.current;
    if (s.key !== key) { s.key = key; s.gen++; }
    if (!enabled) return;
    if (s.busy) { s.queued = true; return; }
    const run = () => {
      s.busy = true;
      const g = s.gen;
      fns.current.read().then((v) => { if (g === s.gen) fns.current.apply(v); }, (e) => { if (g === s.gen) fns.current.fail(e); })
        .finally(() => { s.busy = false; if (s.queued) { s.queued = false; run(); } });
    };
    run();
  }, [key, enabled, tick]);
}
/** A balance refresh that fails (a rate limit, a busy RPC) is retried quietly: the last balances stay on screen, and
 *  an error shows only when nothing has been read after 3 tries in a row. */
function softFail(have: boolean, fails: { current: number }, retry: () => void, report: () => void) {
  fails.current += 1;
  if (have || fails.current < 3) setTimeout(retry, Math.min(3_000 * fails.current, 12_000));
  else report();
}
/** The visitor's Solana wallets (derived like the Arc ones): count, live balances, selection, key export. Lives in
 *  the top component so the wallet list (step 2) and the operations (step 3) share one selection. */
function useSolWallets(seed: Hex | null, onError: (e: string) => void) {
  const [count, setCount] = useState("10");
  const [mids, setMids] = useState<MidWallet[]>([]);
  const [bal, setBal] = useState<Map<string, SolRowBal>>(new Map());
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [tick, setTick] = useState(0);
  const [at, setAt] = useState(0);
  const fails = useRef(0);
  const n = Math.max(1, Math.min(SOLARC_MAX_WALLETS, Math.floor(Number(count) || 0)));
  useEffect(() => { setPicked(new Set()); setBal(new Map()); }, [seed]);
  useEffect(() => { if (!seed) { setMids([]); return; } let live = true; Promise.all(Array.from({ length: n }, (_, i) => midWallet(seed, i))).then((m) => { if (live) setMids(m); }); return () => { live = false; }; }, [seed, n]);
  const midKey = useMemo(() => mids.map((m) => m.address).join(), [mids]);
  useFreshRead(midKey, mids.length > 0, tick, () => solManyBalances(mids.map((m) => m.address)),
    (b) => { fails.current = 0; setBal(b); setAt(Date.now()); },
    (e) => softFail(at > 0, fails, () => setTick((v) => v + 1), () => onError(`Solana balances unread: ${errText(e)}`)));
  useEffect(() => { const t = setTimeout(() => setTick((v) => v + 1), 15_000); return () => clearTimeout(t); }, [tick]);
  const selected = mids.filter((m) => picked.has(m.address));
  const has = (m: MidWallet) => bal.get(m.address);
  return {
    count, setCount, n, mids, bal, setBal, picked, setPicked, selected, has, at,
    refresh: () => setTick((v) => v + 1),
    /** Re-read just these Solana wallets and merge them in. */
    refreshFew: (addrs: string[]) => { solManyBalances(addrs as SolAddress[]).then((b) => setBal((m) => { const n2 = new Map(m); b.forEach((v, k) => n2.set(k, v)); return n2; }), () => {}); },
    toggle: (a: string) => setPicked((s) => { const x = new Set(s); if (x.has(a)) x.delete(a); else x.add(a); return x; }),
    pick: (f: (m: MidWallet) => boolean) => setPicked(new Set(mids.filter(f).map((m) => m.address))),
    /** Every wallet (or only the selected ones) with its base58 secret key, in wallet order. */
    exportRows: async (which: "all" | "selected") => {
      if (!seed) return [];
      const list = which === "all" ? mids : selected;
      return Promise.all(list.map(async (m) => ({ label: `#${m.index + 1}`, address: m.address, secret: await midSecret(seed, m.index) })));
    },
  };
}
type SolWallets = ReturnType<typeof useSolWallets>;

function SolChain({ w, chosen, sw }: { w: Wallet; chosen: ArcWallet[]; sw: SolWallets }) {
  const { mids, setBal, picked, selected } = sw;
  const [usdc, setUsdc] = useState("5");
  const [usdcMax, setUsdcMax] = useState("10");
  const [solEach, setSolEach] = useState("");
  const [solMax, setSolMax] = useState("");
  const [fundSizing, setFundSizing] = useState<"same" | "range">("same");
  const [pasteSol, setPasteSol] = useState("");
  const [sendSizing, setSendSizing] = useState<"all" | "same" | "range">("all");
  const [sendAmt, setSendAmt] = useState("5");
  const [sendMax, setSendMax] = useState("10");
  const [thenArc, setThenArc] = useState(true);
  const [tier, setTier] = useState<Tier>("low");
  const [need, setNeed] = useState<bigint | null>(null);
  const [fund, setFund] = useState<{ legs: Array<{ to: SolAddress; usdc: bigint; lamports: bigint }>; ataRent: bigint; usdc: bigint | null; sol: bigint | null } | null>(null);
  const [send, setSend] = useState<{ legs: Array<{ mid: MidWallet; arc: ArcWallet; usdc: bigint; maxFee: bigint }>; skipped: Array<{ mid: string; why: string }>; fee: bigint; fastBps: number; forward: bigint } | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [rows, setRows] = useState<Row[]>([]);
  const setTick = (_: (v: number) => number) => sw.refresh();
  const rowOf = (mid: string, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (r.wallet === mid ? { ...r, ...patch, links: patch.links ? [...r.links, ...patch.links] : r.links } : r)));
  const sol = (l: bigint) => (Number(l) / 1e9).toFixed(4);

  useEffect(() => { midLamportsLive().then((l) => { setNeed(l); setSolEach((v) => v || sol(l)); }, () => setSolEach((v) => v || "0.004")); }, []);
  const chosenKey = chosen.map((x) => x.address).join(",");
  useEffect(() => { setFund(null); }, [picked, usdc, usdcMax, solEach, solMax, fundSizing, pasteSol]);
  useEffect(() => { setSend(null); }, [picked, sendSizing, sendAmt, sendMax, tier, chosenKey]);


  // ── one Solana wallet → many ──
  const previewFund = async () => {
    setError(""); setFund(null); setBusy("preview-fund");
    try {
      // Targets: the selected wallets above, plus any Solana addresses pasted (one per line, "address" or "address, USDC").
      const own = new Set(mids.map((m) => m.address as string));
      const pasted: Array<{ to: SolAddress; usdc: bigint | null }> = [];
      const seenTo = new Set<string>(selected.map((x) => x.address));
      for (const [n, raw] of pasteSol.split(/\n/).entries()) {
        const line = raw.trim();
        if (!line) continue;
        const [addr, amt] = splitListLine(line, n + 1);
        let to: SolAddress;
        try { to = solAddress(addr); } catch { throw new Error(`Line ${n + 1}: not a Solana address (${addr.slice(0, 12)}…).`); }
        if (to === w.address) throw new Error(`Line ${n + 1}: that is your own wallet.`);
        if (seenTo.has(to)) { if (!own.has(to)) throw new Error(`Line ${n + 1}: ${short(to)} is listed twice.`); continue; }
        seenTo.add(to);
        pasted.push({ to, usdc: amt ? usdcMicro(amt, `Line ${n + 1} amount`) : null });
      }
      const targets = [...selected.map((x) => ({ to: x.address, usdc: null as bigint | null })), ...pasted];
      if (!targets.length) throw new Error("Select Solana wallets above, or paste Solana addresses.");
      if (targets.length > SOLARC_MAX_WALLETS) throw new Error(`At most ${SOLARC_MAX_WALLETS} wallets per run (${targets.length} given).`);
      const usdcOf = (t: string, label: string) => (t.trim() === "" || /^0*\.?0*$/.test(t.trim()) ? 0n : usdcMicro(t, label));
      const solOf = (t: string, label: string) => {
        const m = /^(\d{1,6})(?:\.(\d{1,9}))?$/.exec(t.trim() || "0");
        if (!m) throw new Error(`${label}: a plain number with at most 9 decimals.`);
        return BigInt(m[1]) * 1_000_000_000n + BigInt(((m[2] ?? "") + "000000000").slice(0, 9));
      };
      // Same amount for every wallet, or each drawn at random between min and max (a fresh draw per preview).
      const draw = (min: bigint, max: bigint, tag: string) => (fundSizing === "range" && max !== min
        ? (min <= 0n ? (() => { throw new Error(`The ${tag} range needs a minimum above zero.`); })() : drawAmounts(targets.length, { kind: "range", min, max, seed: `${tag}:${Math.random()}` }))
        : targets.map(() => min));
      const u = usdcOf(usdc, fundSizing === "range" ? "Min USDC" : "USDC each"), uMax = fundSizing === "range" ? usdcOf(usdcMax, "Max USDC") : u;
      const l = solOf(solEach, fundSizing === "range" ? "Min SOL" : "SOL each"), lMax = fundSizing === "range" && solMax.trim() ? solOf(solMax, "Max SOL") : l;
      if (uMax < u || lMax < l) throw new Error("Each maximum must be at least its minimum.");
      if (!u && !uMax && !l && !lMax) throw new Error("Send some USDC, some SOL, or both.");
      const us = draw(u, uMax, "USDC"), ls = draw(l, lMax, "SOL");
      const [ataRent, b] = await Promise.all([solana().call<number>("getMinimumBalanceForRentExemption", [165]).then(BigInt), solBalances(w.address!)]);
      setFund({ legs: targets.map((x, i) => ({ to: x.to, usdc: x.usdc ?? us[i], lamports: ls[i] })), ataRent, usdc: b.usdc, sol: b.lamports });
    } catch (e) { setError(errText(e)); } finally { setBusy(""); }
  };
  const runFund = async () => {
    if (!fund || !w.address) return;
    setBusy("fund"); setError("");
    setRows(fund.legs.map((l) => ({ wallet: l.to, amount: l.usdc ? usdcText(l.usdc) : "", state: "waiting" as RowState, detail: "funding from your wallet", links: [] })));
    const ok: string[] = [], failed: string[] = [];
    try {
      await solFundMiddles({
        signer: w.capture(), walletChain: WALLET_CHAIN, legs: fund.legs,
        onSent: (to, sig) => { for (const a of to) rowOf(a, { state: "sent", detail: "sent on Solana · confirming", links: [{ label: "Solana transfer", href: `${SOLSCAN}/tx/${sig}` }] }); },
        onDone: (to, err) => { for (const a of to) { (err ? failed : ok).push(a); rowOf(a, err ? { state: "failed", detail: `not funded: ${err}` } : { state: "landed", detail: "funded on Solana ✓" }); } },
      });
    } catch (e) { setError(errText(e)); setRows((rs) => rs.map((r) => (r.state === "waiting" ? { ...r, state: "failed", detail: `not funded: ${errText(e)}` } : r))); }
    setBusy(""); setTick((v) => v + 1);
    if (failed.length) setError(`${failed.length} wallet(s) were not funded.${thenArc ? " Sending to Arc is paused: preview it again to send the funded ones." : ""}`);
    else if (thenArc && ok.length && fund.legs.some((l) => l.usdc > 0n)) { await sleep(1_500); await previewSend(new Set(ok), true); }
  };

  // ── many Solana → many Arc ──
  const previewSend = async (only?: Set<string>, autostart = false) => {
    setError(""); setSend(null); setBusy("preview-send");
    try {
      const from = only ? mids.filter((m) => only.has(m.address)) : selected;
      if (!from.length) throw new Error("Select the Solana wallets that send.");
      if (!chosen.length) throw new Error("Choose the Arc wallets that receive, above (the k-th selected Solana wallet → the k-th chosen Arc wallet).");
      const fees = await circleFees(SOLANA_CCTP_DOMAIN, ARC_CCTP_DOMAIN);
      if (!fees.forward) throw new Error("Circle is not forwarding to Arc right now; try again shortly.");
      const fastBps = fees.fastBps ?? fees.standardBps, forward = fees.forward[tier];
      const [b, burnNeed] = await Promise.all([solManyBalances(from.map((m) => m.address)), need !== null ? Promise.resolve(need) : midLamportsLive()]);
      setBal((prev) => new Map([...prev, ...b]));
      const minSol = burnNeed - 250_000n + 100_000n; // message rent + rent-exempt floor + a burn's fee
      const legs: NonNullable<typeof send>["legs"] = [], skipped: NonNullable<typeof send>["skipped"] = [];
      // All = each wallet's whole USDC; same = one amount each; range = each drawn between min and max.
      const pairs = from.slice(0, chosen.length);
      const want: Array<bigint | null> = sendSizing === "all" ? pairs.map(() => null)
        : sendSizing === "same" ? pairs.map(() => usdcMicro(sendAmt, "USDC each"))
        : drawAmounts(pairs.length, { kind: "range", min: usdcMicro(sendAmt, "Min USDC"), max: usdcMicro(sendMax, "Max USDC"), seed: `send:${Math.random()}` });
      pairs.forEach((mid, i) => {
        const x = b.get(mid.address);
        if (!x) return skipped.push({ mid: mid.address, why: "balance unread" });
        const amount = want[i] ?? x.usdc;
        if (amount > x.usdc) return skipped.push({ mid: mid.address, why: `holds ${usdcText(x.usdc)} USDC, below the ${usdcText(amount)} to send` });
        const maxFee = protocolFee(amount, fastBps) + forward;
        if (amount <= maxFee) return skipped.push({ mid: mid.address, why: amount ? `${usdcText(amount)} USDC is below Circle's fee` : "no USDC" });
        if (x.lamports < minSol) return skipped.push({ mid: mid.address, why: `needs ${sol(minSol)} SOL for the transfer, holds ${sol(x.lamports)}` });
        legs.push({ mid, arc: chosen[i], usdc: amount, maxFee });
      });
      for (const mid of from.slice(chosen.length)) skipped.push({ mid: mid.address, why: "no Arc wallet left to pair with: choose more above" });
      const fee = feeAt(legs.reduce((s, l) => s + l.usdc - l.maxFee, 0n), feeBpsFor(w.address));
      const plan = { legs, skipped, fee, fastBps, forward };
      setSend(plan);
      if (autostart && legs.length) await runSend(plan);
    } catch (e) { setError(errText(e)); } finally { setBusy((v) => (v === "preview-send" ? "" : v)); }
  };
  const runSend = async (plan = send) => {
    if (!plan || !plan.legs.length) return;
    setBusy("send"); setError("");
    setRows([...plan.legs.map((l) => ({ wallet: l.mid.address, amount: usdcText(l.usdc), state: "waiting" as RowState, detail: `→ Arc ${short(l.arc.address)}`, links: [] })),
      ...plan.skipped.map((s) => ({ wallet: s.mid, amount: "", state: "failed" as RowState, detail: `skipped: ${s.why}`, links: [] }))]);
    const sigs = new Map<string, { sig: string; leg: (typeof plan.legs)[number] }>();
    try {
      for (let i = 0; i < plan.legs.length; i += 8) {
        await Promise.all(plan.legs.slice(i, i + 8).map(async (l) => {
          try {
            const sig = await midBurnToArc({ mid: l.mid, amount: l.usdc, maxFee: l.maxFee, to: l.arc.address, onSent: (s) => rowOf(l.mid.address, { state: "sent", detail: "burned on Solana · Circle attesting", links: [{ label: "Solana burn", href: `${SOLSCAN}/tx/${s}` }] }) });
            sigs.set(l.mid.address, { sig, leg: l });
          } catch (e) { rowOf(l.mid.address, { state: "failed", detail: `not sent (the USDC is still on this wallet): ${errText(e)}` }); }
        }));
      }
      const open = new Map(sigs);
      const landed: Array<(typeof plan.legs)[number]> = [];
      for (let t = 0; open.size && t < 900; t++) {
        await Promise.all([...open].map(async ([mid, { sig, leg }]) => {
          const msg = await circleMessage(SOLANA_CCTP_DOMAIN, sig).catch(() => null);
          if (msg?.forwardTxHash) { open.delete(mid); landed.push(leg); rowOf(mid, { state: "landed", detail: `on Arc ✓ (${short(leg.arc.address)})`, links: [{ label: "Arc mint", href: `${ARC_EXPLORER}/tx/${msg.forwardTxHash}` }] }); }
          else if (msg?.forwardState === "FAILED") { open.delete(mid); rowOf(mid, { state: "failed", detail: "Circle could not deliver; the burn is attested and can be minted by hand from the bridge page" }); }
          else rowOf(mid, { detail: msg ? (msg.status === "complete" ? `attested · ${msg.forwardState?.toLowerCase() ?? "delivering"}` : "Circle attesting") : "waiting for Circle" });
        }));
        if (open.size) await sleep(1_000);
      }
      // UniPad's 1% of what landed, paid on Arc by the receiving wallets (usually the first covers it in one transfer).
      let due = feeAt(landed.reduce((s, l) => s + l.usdc - l.maxFee, 0n), feeBpsFor(w.address));
      if (due > 0n) {
        const gasPrice = await arcGasPrice();
        const b = await arcBalances(landed.map((l) => l.arc.address));
        const reserve = TRANSFER_GAS_UNITS_WEI(gasPrice);
        for (const l of landed) {
          if (due <= 0n) break;
          const can = ((b.get(lower(l.arc.address)) ?? 0n) - reserve) / SCALE;
          const pay = can < due ? can : due;
          if (pay <= 0n) continue;
          const sent = await arcSend(l.arc.key, feeWallet, pay * SCALE, gasPrice);
          await sent.done; due -= pay;
        }
      }
      if (open.size) throw new Error("Circle has not delivered every transfer after 15 minutes; the burns are safe and Circle keeps trying.");
    } catch (e) { setError(errText(e)); } finally { setBusy(""); setTick((v) => v + 1); }
  };

  const fundSol = fund ? fund.legs.reduce((s, l) => s + l.lamports, 0n) + (fund.legs[0].usdc ? fund.ataRent * BigInt(fund.legs.length) : 0n) + 15_000n * BigInt(Math.ceil(fund.legs.length / 8) + 1) : 0n;
  const fundUsdc = fund ? fund.legs.reduce((s, l) => s + l.usdc, 0n) : 0n;
  const shortUsdc = fund && fund.usdc !== null && fund.usdc < fundUsdc;
  const shortSol = fund && fund.sol !== null && fund.sol < fundSol;
  return (
    <div className="space-y-4">
      <Panel step="A" title="Fund many Solana wallets" sub={<>From your wallet <span className="num text-fg">{short(w.address ?? "")}</span> to the {picked.size} Solana wallets selected above, and any addresses you paste. One approval. No UniPad fee.</>}>
        <Seg value={fundSizing} onChange={setFundSizing} options={[["same", "Same amount"], ["range", "Random range"]]} />
        <div className="grid grid-cols-2 gap-3">
          <Field label={fundSizing === "range" ? "USDC from" : "USDC each"}><input className="input" inputMode="decimal" value={usdc} onChange={(e) => setUsdc(e.target.value)} placeholder="0" /></Field>
          {fundSizing === "range" && <Field label="USDC to"><input className="input" inputMode="decimal" value={usdcMax} onChange={(e) => setUsdcMax(e.target.value)} /></Field>}
          <Field label={fundSizing === "range" ? "SOL from" : "SOL each"} hint={need !== null ? `${sol(need)} covers a later transfer to Arc` : undefined}><input className="input" inputMode="decimal" value={solEach} onChange={(e) => setSolEach(e.target.value)} /></Field>
          {fundSizing === "range" && <Field label="SOL to"><input className="input" inputMode="decimal" value={solMax} onChange={(e) => setSolMax(e.target.value)} placeholder="same" /></Field>}
        </div>
        <More label="Paste other Solana addresses">
          <Field label="One per line; add an amount to override it" hint={<span className="font-mono">address, 2.5</span>}>
            <textarea className="input h-24 font-mono text-[12px]" value={pasteSol} onChange={(e) => setPasteSol(e.target.value)} placeholder={"Solana address\naddress, 2.5"} />
          </Field>
        </More>
        <label className="flex items-center gap-2 text-[13px] text-mut"><input type="checkbox" className="accent-[rgb(var(--ui-rgb))]" checked={thenArc} onChange={(e) => setThenArc(e.target.checked)} />Then send them on to Arc (step B) automatically</label>
        <button type="button" className="btn-ghost w-full" disabled={!!busy || (!picked.size && !pasteSol.trim())} onClick={() => void previewFund()}>{busy === "preview-fund" ? "Checking…" : "Review"}</button>
        {fund && (
          <Receipt
            lines={[["Wallets", String(fund.legs.length)], ["SOL (sends, new USDC accounts, fees)", `≈ ${sol(fundSol)} SOL`], ["Transactions, one approval", String(Math.ceil(fund.legs.length / 8))]]}
            total={["You send", `${usdcText(fundUsdc)} USDC`]}
            problems={[...(shortUsdc ? [`Your wallet holds ${usdcText(fund.usdc!)} USDC.`] : []), ...(shortSol ? [`Your wallet holds ${sol(fund.sol!)} SOL.`] : [])]}
            action={<button type="button" className="btn-primary btn-lg w-full" disabled={!!busy || !!shortUsdc || !!shortSol} onClick={() => void runFund()}>{busy === "fund" ? "Sending…" : `Send to ${fund.legs.length} Solana wallets${thenArc && fund.legs.some((l) => l.usdc > 0n) ? ", then to Arc" : ""}`}</button>} />
        )}
      </Panel>

      <Panel step="B" title="Send Solana wallets to Arc" sub={`The 1st selected goes to the 1st Arc wallet you picked, the 2nd to the 2nd (${Math.min(picked.size, chosen.length)} pairs). Each pays its own small fee in SOL.`}>
        <Seg value={sendSizing} onChange={setSendSizing} options={[["all", "Everything"], ["same", "Same amount"], ["range", "Random range"]]} />
        {sendSizing !== "all" && <div className="grid grid-cols-2 gap-3">
          <Field label={sendSizing === "range" ? "Minimum USDC" : "USDC each"}><input className="input" inputMode="decimal" value={sendAmt} onChange={(e) => setSendAmt(e.target.value)} /></Field>
          {sendSizing === "range" && <Field label="Maximum USDC"><input className="input" inputMode="decimal" value={sendMax} onChange={(e) => setSendMax(e.target.value)} /></Field>}
        </div>}
        <More label="Delivery speed"><Seg value={tier} onChange={setTier} options={TIERS} /></More>
        <button type="button" className="btn-ghost w-full" disabled={!!busy || !picked.size || !chosen.length} onClick={() => void previewSend()}>{busy === "preview-send" ? "Pricing…" : !chosen.length ? "Select Arc wallets above" : "Review"}</button>
        {send && (
          <Receipt
            lines={[["Transfers", `${send.legs.length}${send.skipped.length ? ` (${send.skipped.length} skipped)` : ""}`], ["Leaves Solana", `${usdcText(send.legs.reduce((s, l) => s + l.usdc, 0n))} USDC`], ["Circle fee", `${usdcText(send.legs.reduce((s, l) => s + l.maxFee, 0n))} USDC`], [`UniPad fee (${SOLARC_FEE_BPS / 100}%)`, `${usdcText(send.fee)} USDC`]]}
            total={["Arc wallets receive", `≈ ${usdcText(send.legs.reduce((s, l) => s + l.usdc - l.maxFee, 0n) - send.fee)} USDC`]}
            notes={[...send.skipped.slice(0, 4).map((s) => `${short(s.mid)}: ${s.why}`), ...(send.skipped.length > 4 ? [`…and ${send.skipped.length - 4} more skipped`] : [])]}
            action={<button type="button" className="btn-primary btn-lg w-full" disabled={!!busy || !send.legs.length} onClick={() => void runSend()}>{busy === "send" ? "Sending…" : `Send ${send.legs.length} wallet${send.legs.length === 1 ? "" : "s"} to Arc`}</button>} />
        )}
        <Problem text={error} />
      </Panel>
      {rows.length > 0 && <Rows rows={rows} title="Progress" />}
    </div>
  );
}
const TRANSFER_GAS_UNITS_WEI = (gasPrice: bigint) => 26_250n * gasPrice;

// ── Arc → Solana ─────────────────────────────────────────────────────────────────────────────
function ArcToSol({ w, chosen, keyOf, balances, onDone }: { w: Wallet; chosen: ArcWallet[]; keyOf: Map<string, Hex>; balances: Map<string, bigint>; onDone: () => void }) {
  const [recipient, setRecipient] = useState("");
  const [tier, setTier] = useState<Tier>("high");
  const [review, setReview] = useState<{ plan: ArcToSolPlan; gasPrice: bigint; createAccount: boolean; to: SolAddress; tier: Tier } | null>(null);
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [rows, setRows] = useState<Row[]>([]);
  useEffect(() => { if (!recipient && w.address) setRecipient(w.address); }, [w.address, recipient]);
  const hub = useMemo(() => [...chosen].sort((a, b) => Number((balances.get(lower(b.address)) ?? 0n) - (balances.get(lower(a.address)) ?? 0n) > 0n ? 1 : -1))[0]?.address, [chosen, balances]);

  const preview = async () => {
    setError(""); setReview(null); setBusy("preview");
    try {
      if (!chosen.length || !hub) throw new Error("Choose the Arc wallets that send.");
      let to: SolAddress;
      try { to = solAddress(recipient.trim()); } catch { throw new Error("Enter a Solana address to receive."); }
      const [bal, gasPrice, exists] = await Promise.all([arcBalances(chosen.map((x) => x.address)), arcGasPrice(), solUsdcAccountExists(to)]);
      const createAccount = exists !== true;
      const fees = await circleFees(ARC_CCTP_DOMAIN, SOLANA_CCTP_DOMAIN, createAccount);
      if (!fees.forward) throw new Error("Circle is not forwarding to Solana right now; try again shortly.");
      setReview({ plan: planArcToSol({ senders: chosen.map((x) => x.address), hub, balancesWei: bal, gasPriceWei: gasPrice, forwardFee: fees.forward[tier], feeBps: feeBpsFor(w.address) }), gasPrice, createAccount, to, tier });
    } catch (e) { setError(errText(e)); } finally { setBusy(""); }
  };

  const start = async () => {
    if (!review) return;
    const { plan, gasPrice, createAccount, to } = review;
    const hubKey = keyOf.get(lower(plan.hub));
    if (!hubKey) { setError("The hub's key is not unlocked."); return; }
    setBusy("start"); setError("");
    const rowOf = (a: string, patch: Partial<Row>) => setRows((rs) => rs.map((r) => (lower(r.wallet) === lower(a) ? { ...r, ...patch } : r)));
    setRows([
      { wallet: plan.hub, amount: usdcText(usdcWeiToMicro(balances.get(lower(plan.hub)) ?? 0n)), state: "waiting", detail: "hub · bridges once everyone has swept", links: [] },
      ...plan.sweeps.map((s) => ({ wallet: s.from, amount: usdcText(usdcWeiToMicro(s.valueWei)), state: "waiting" as RowState, detail: "sweeping to the hub", links: [] })),
      ...plan.skipped.map((s) => ({ wallet: s.from, amount: "", state: "failed" as RowState, detail: `skipped: ${s.reason}`, links: [] })),
    ]);
    try {
      const swept = await Promise.allSettled(plan.sweeps.map(async (s) => {
        const sent = await arcSend(keyOf.get(lower(s.from))!, plan.hub, s.valueWei, gasPrice);
        rowOf(s.from, { state: "sent", detail: "swept · confirming", links: [{ label: "Arc sweep", href: `${ARC_EXPLORER}/tx/${sent.hash}` }] });
        await sent.done;
        rowOf(s.from, { detail: "on the hub · waiting for the bridge" });
      }));
      swept.forEach((r, i) => { if (r.status === "rejected") rowOf(plan.sweeps[i].from, { state: "failed", detail: `sweep failed: ${errText(r.reason)}` }); });
      // Re-price on what the hub actually holds now.
      const hubBal = (await arcBalances([plan.hub])).get(lower(plan.hub)) ?? 0n;
      // Circle's delivery price, read again right before the burn: a maxFee below the live price is not forwarded.
      const live = await circleFees(ARC_CCTP_DOMAIN, SOLANA_CCTP_DOMAIN, createAccount);
      const forwardFee = live.forward ? live.forward[review.tier] : plan.maxFee;
      const final = planArcToSol({ senders: [plan.hub], hub: plan.hub, balancesWei: new Map([[lower(plan.hub), hubBal]]), gasPriceWei: gasPrice, forwardFee, feeBps: feeBpsFor(w.address) });
      if (final.feeWei > 0n) { const fee = await arcSend(hubKey, feeWallet, final.feeWei, gasPrice); await fee.done; }
      let burnHash: Hex | null = null;
      await arcBurnToSolana(hubKey, { burn: final.burn, maxFee: final.maxFee, recipient: to, createAccount, gasPrice }, (kind, hash) => {
        if (kind === "burn") burnHash = hash;
        rowOf(plan.hub, { state: "sent", detail: kind === "approve" ? "approving" : "burned on Arc · Circle attesting", links: [{ label: `Arc ${kind}`, href: `${ARC_EXPLORER}/tx/${hash}` }] });
      });
      for (let i = 0; ; i++) {
        if (i > 900) throw new Error("Circle has not delivered after 15 minutes; the burn is attested and Circle keeps trying.");
        const msg = await circleMessage(ARC_CCTP_DOMAIN, burnHash!).catch(() => null);
        if (msg?.forwardTxHash) {
          const link = { label: "Solana mint", href: `${SOLSCAN}/tx/${msg.forwardTxHash}` };
          setRows((rs) => rs.map((r) => (r.state === "failed" ? r : { ...r, state: "landed", detail: `on Solana ✓ (${usdcText(final.receive)} USDC to ${short(to)})`, links: [...r.links, link] })));
          break;
        }
        if (msg?.forwardState === "FAILED") throw new Error("Circle could not deliver on Solana; the burn is attested and can be minted by hand from the bridge page.");
        rowOf(plan.hub, { detail: msg ? `Circle ${msg.status === "complete" ? `delivering (${msg.forwardState?.toLowerCase() ?? "queued"})` : "attesting"}` : "waiting for Circle" });
        await sleep(1_000);
      }
    } catch (e) {
      const why = errText(e);
      setError(why);
      setRows((rs) => rs.map((r) => (r.state === "landed" || r.state === "failed" ? r : { ...r, state: "failed", detail: r.detail.startsWith("on the hub") ? `on the hub (safe there), not bridged: ${why}` : why })));
    } finally { setBusy(""); onDone(); }
  };

  return (
    <div className="space-y-4">
      <Panel title="Arc → Solana" sub={<>The {chosen.length} selected wallet{chosen.length === 1 ? "" : "s"} gather on <span className="num text-fg">{hub ? short(hub) : "-"}</span>, then go to Solana in one transfer: one Circle fee, not one per wallet.</>}>
        <Field label="Solana wallet that receives"><input className="input font-mono text-[12px]" value={recipient} onChange={(e) => setRecipient(e.target.value.trim())} /></Field>
        <More label="Delivery speed"><Seg value={tier} onChange={setTier} options={TIERS} /></More>
        <button type="button" className="btn-ghost w-full" disabled={!!busy || !chosen.length} onClick={() => void preview()}>{busy === "preview" ? "Pricing…" : chosen.length ? "Review" : "Select Arc wallets above"}</button>
        {review && (
          <Receipt
            lines={[["Wallets gathering", `${review.plan.sweeps.length}${review.plan.skipped.length ? ` (${review.plan.skipped.length} skipped)` : ""}`], ["Gathered on Arc", `${usdcText(usdcWeiToMicro(review.plan.hubWei))} USDC`], [`UniPad fee (${SOLARC_FEE_BPS / 100}%)`, `${usdcText(usdcWeiToMicro(review.plan.feeWei))} USDC`], [`Circle fee${review.createAccount ? " (opens the USDC account)" : ""}`, `${usdcText(review.plan.maxFee)} USDC`]]}
            total={["Arrives on Solana", `≈ ${usdcText(review.plan.receive)} USDC`]}
            action={<button type="button" className="btn-primary btn-lg w-full" disabled={!!busy} onClick={() => void start()}>{busy === "start" ? "Sending…" : "Send to Solana"}</button>} />
        )}
        <Problem text={error} />
      </Panel>
      {rows.length > 0 && <Rows rows={rows} title="Progress" />}
    </div>
  );
}

// ── Vanity ───────────────────────────────────────────────────────────────────────────────────
function Vanity({ seed, vanity, onArc }: { seed: Hex; vanity: VanityEntry[]; onArc: (v: VanityEntry) => void }) {
  const [chain, setChain] = useState<"arc" | "sol">("arc");
  const [prefix, setPrefix] = useState("");
  const [suffix, setSuffix] = useState("0000");
  const [caseSensitive, setCaseSensitive] = useState(true);
  const [count, setCount] = useState("1");
  const [rate, setRate] = useState(0);
  const [tried, setTried] = useState(0);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState("");
  const [solFound, setSolFound] = useState<Array<{ address: string; secret: string }>>([]);
  const workers = useRef<Worker[]>([]);
  const stop = () => { for (const x of workers.current) x.terminate(); workers.current = []; setRunning(false); };
  useEffect(() => stop, []);

  const valid = chain === "arc" ? /^[0-9a-fA-F]{0,8}$/.test(prefix.replace(/^0x/i, "")) && /^[0-9a-fA-F]{0,10}$/.test(suffix) && (prefix + suffix).length > 0 && (prefix.replace(/^0x/i, "") + suffix).length <= 10
    : /^[1-9A-HJ-NP-Za-km-z]{0,8}$/.test(prefix) && /^[1-9A-HJ-NP-Za-km-z]{0,8}$/.test(suffix) && (prefix + suffix).length > 0 && (prefix + suffix).length <= 7;
  const expected = chain === "arc" ? 16 ** (prefix.replace(/^0x/i, "") + suffix).length : 58 ** (prefix + suffix).length / (caseSensitive ? 1 : 2 ** (prefix + suffix).replace(/[^a-zA-Z]/g, "").length);

  const start = () => {
    setError(""); stop();
    const want = Math.max(1, Math.min(SOLARC_MAX_WALLETS, Math.floor(Number(count) || 1)));
    const cores = Math.max(1, Math.min(16, navigator.hardwareConcurrency || 4));
    let found = 0;
    const counts = new Array(cores).fill(0), rates = new Array(cores).fill(0);
    let nextN = vanity.reduce((m, v) => Math.max(m, v.n + 1), 0);
    setRunning(true); setTried(0); setRate(0);
    const spawn = (i: number) => {
      const worker = chain === "arc"
        ? new Worker(new URL("../../lib/solarc/arcVanity.worker.ts", import.meta.url), { type: "module" })
        : new Worker(new URL("../../lib/solarc/solVanity.worker.ts", import.meta.url), { type: "module" });
      workers.current[i] = worker;
      const n = nextN++;
      const base = chain === "arc" ? vanityBaseKey(seed, n) : null;
      worker.onmessage = (e) => {
        const m = e.data;
        if (m.type === "progress") { counts[i] = m.tried; rates[i] = m.perSecond; setTried(counts.reduce((a, b) => a + b, 0)); setRate(rates.reduce((a, b) => a + b, 0)); return; }
        if (m.type === "error") { setError(m.message); stop(); return; }
        if (m.type !== "found") return;
        worker.terminate();
        if (chain === "arc") {
          const key = keyPlus(base!, BigInt(m.offset));
          const addr = addressOfKey(key);
          if (lower(addr) !== lower(m.address)) { setError("A vanity hit did not verify and was discarded."); spawn(i); return; }
          onArc({ n, offset: m.offset, address: addr });
        } else {
          try {
            const bytes = bs58.decode(m.secret);
            if (bytes.length !== 64 || bs58.encode(bytes.slice(32)) !== m.address) throw new Error();
            setSolFound((list) => [{ address: m.address, secret: m.secret }, ...list]);
          } catch { setError("A vanity hit did not verify and was discarded."); spawn(i); return; }
        }
        if (++found >= want) { stop(); return; }
        spawn(i);
      };
      worker.postMessage(chain === "arc" ? { type: "start", baseKey: base, start: "0", prefix: prefix.replace(/^0x/i, ""), suffix } : { type: "start", prefix, suffix, caseSensitive });
    };
    for (let i = 0; i < cores; i++) spawn(i);
  };
  const download = (f: { address: string; secret: string }) => {
    const blob = new Blob([JSON.stringify(Array.from(bs58.decode(f.secret)))], { type: "application/json" });
    const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = `${f.address}.json`;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2_000);
  };
  const seconds = rate > 0 ? expected / rate : null;

  return (
    <Panel title="Vanity wallets" sub="Addresses that start or end the way you want, found on this device.">
      <Seg value={chain} disabled={running} onChange={(k) => { setChain(k); setSuffix(k === "arc" ? "0000" : ""); }} options={[["arc", "Arc"], ["sol", "Solana"]]} />
      <div className="grid grid-cols-[1fr_1fr_5rem] gap-3">
        <Field label="Starts with"><input className="input font-mono" value={prefix} disabled={running} onChange={(e) => setPrefix(e.target.value.trim())} placeholder={chain === "arc" ? "dead" : "pump"} /></Field>
        <Field label="Ends with"><input className="input font-mono" value={suffix} disabled={running} onChange={(e) => setSuffix(e.target.value.trim())} placeholder={chain === "arc" ? "0000" : ""} /></Field>
        <Field label="How many"><input className="input" inputMode="numeric" value={count} disabled={running} onChange={(e) => setCount(e.target.value)} /></Field>
      </div>
      {chain === "sol" && <label className="flex items-center gap-2 text-[13px] text-mut"><input type="checkbox" checked={caseSensitive} disabled={running} onChange={(e) => setCaseSensitive(e.target.checked)} />Exact upper/lower case</label>}
      <p className="text-[12px] text-mut">{valid ? <>About {Math.round(expected).toLocaleString("en-US")} tries each{rate ? ` · ${Math.round(rate).toLocaleString("en-US")}/s here · roughly ${seconds! < 60 ? `${Math.ceil(seconds!)} s` : seconds! < 3600 ? `${Math.ceil(seconds! / 60)} min` : `${(seconds! / 3600).toFixed(1)} h`} each` : ""}</> : chain === "arc" ? "Use 0-9 and a-f, up to 10 characters in all." : "Base58 only (no 0, O, I or l), up to 7 characters in all."}</p>
      {!running ? <button type="button" className="btn-primary btn-lg w-full" disabled={!valid} onClick={start}>Find vanity wallets</button> : <button type="button" className="btn-ghost w-full" onClick={stop}>Stop · {tried.toLocaleString("en-US")} tried</button>}
      <p className="text-[12px] text-mut">{chain === "arc" ? "Found Arc wallets join your list above, selected, and come back every visit." : "Solana vanity keys can't be rebuilt from your signature: download each one before you fund it."}</p>
      {solFound.map((f) => (
        <div key={f.address} className="tile flex items-center justify-between gap-2">
          <span className="truncate font-mono text-[12px] text-fg">{f.address}</span>
          <button type="button" className="btn-ghost btn-sm shrink-0" onClick={() => download(f)}>Download key</button>
        </div>
      ))}
      <Problem text={error} />
    </Panel>
  );
}
