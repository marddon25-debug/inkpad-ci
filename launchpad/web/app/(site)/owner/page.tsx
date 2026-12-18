"use client";
import { useCallback, useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { readContract, writeContract, waitForTransactionReceipt, switchChain, getAccount, signMessage } from "wagmi/actions";
import { type Address, getAddress, isAddress } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { lockerAbi } from "@/lib/generated/locker.abi";
import { tokenPad } from "@/lib/client/tokenPad";
import { useChain } from "@/components/ChainProvider";
import { withBase } from "@/lib/basePath";
import { ConnectWallet } from "@/components/ConnectWallet";
import { useToast } from "@/components/Toast";
import { Avatar, Skeleton } from "@/components/ui";
import { Lock, ArrowLeft, ShieldCheck, Check, Close, Info, Rocket, Refresh, CaretDown } from "@/components/icons";
import { shortAddr } from "@/lib/format";
import { FeeBreakeven } from "@/components/FeePanel";
import { PlatformLpFees } from "@/components/PlatformLpFees";
import { RelayFeeClaim } from "@/components/RelayFeeClaim";
import { SystemHealth } from "@/components/owner/SystemHealth";
import { OpsWallets } from "@/components/owner/OpsWallets";
import { SecurityCleanup } from "@/components/owner/SecurityCleanup";
import { OwnerTaxPanel } from "@/components/owner/OwnerTaxPanel";
import { OwnerStarknetPanel } from "@/components/owner/OwnerStarknetPanel";
import { STOCK_DEPLOY_CONSOLE, STOCK_DEPLOY_PATH } from "@/lib/stockDeploy/flag";
import { OwnerStockDeskPanel } from "@/components/owner/OwnerStockDeskPanel";
import { OwnerBigBuys } from "@/components/owner/OwnerBigBuys";
import { OwnerWarpPanel } from "@/components/owner/OwnerWarpPanel";
import { OwnerMirrorPanel } from "@/components/owner/OwnerMirrorPanel";
import { OwnerMirrorsDeploy } from "@/components/owner/OwnerMirrorsDeploy";
import { OwnerMirrorsV2 } from "@/components/owner/OwnerMirrorsV2";
import { OwnerUniStockCrosschain } from "@/components/owner/OwnerUniStockCrosschain";
import { OwnerUniStockSafety } from "@/components/owner/OwnerUniStockSafety";
import { OwnerMirrorsStock } from "@/components/owner/OwnerMirrorsStock";
import { OwnerMirrorsCheck } from "@/components/owner/OwnerMirrorsCheck";
import { OwnerMirrorsRelay } from "@/components/owner/OwnerMirrorsRelay";
import { OwnerMirrorsExpress } from "@/components/owner/OwnerMirrorsExpress";
import { OwnerMirrorsFee } from "@/components/owner/OwnerMirrorsFee";
import { OwnerStakingPanel } from "@/components/owner/OwnerStakingPanel";
import { OwnerMirrorsFees } from "@/components/owner/OwnerMirrorsFees";
import { FeeSweep } from "@/components/FeeSweep";
import { ReferralPoolOwner } from "@/components/ReferralPoolOwner";
import { DeployBundleRouter } from "@/components/owner/DeployBundleRouter";
import { DeployTwapExecutor } from "@/components/owner/DeployTwapExecutor";
import { DeployArcCleanLauncher } from "@/components/owner/DeployArcCleanLauncher";
import { DeployArcPairCleanLauncher } from "@/components/owner/DeployArcPairCleanLauncher";
import { DeployEvmPad } from "@/components/owner/DeployEvmPad";
import { OwnerPayouts } from "@/components/OwnerPayouts";
import type { TokenSummary } from "@/components/TokenCard";
import Link from "next/link";
import dynamic from "next/dynamic";
const SuiOwnerPanel = dynamic(() => import("@/components/sui/SuiOwnerPanel").then((m) => m.SuiOwnerPanel), { ssr: false });
// Solana program deploy: wallet-standard + @solana/kit load only when this card is on screen.
const DeploySolanaPad = dynamic(() => import("@/components/owner/DeploySolanaPad").then((m) => m.DeploySolanaPad), { ssr: false });
const AptosOwnerPanel = dynamic(() => import("@/components/aptos/AptosOwnerPanel").then((m) => m.AptosOwnerPanel), { ssr: false });

interface LockRow {
  token: TokenSummary;
  unlockTime: number;
  withdrawn: boolean;
  unlockable: boolean;
  /** The locker of the pad that launched this token: a replaced pad keeps its own. */
  locker: Address;
}

// ── Mainnet deploy preflight ────────────────────────────────────────────────────────
// Mirrors lib/server/preflight.ts. Every field here comes from the API; nothing is
// evaluated client-side, so the panel cannot be greener than the server's answer.
interface PfCheck { id: string; label: string; status: "pass" | "fail" | "warn"; detail: string; fix?: string }
interface PfReport {
  chain: string; label: string; chainId: number | null; scheduled?: boolean; ok: boolean;
  failed: number; warned: number; checks: PfCheck[]; nextSeq: Record<string, number>; at?: number;
}
interface PfTarget { key: string; label: string; chainId: number | null; scheduled?: boolean }

function PreflightPanel({ isOwner }: { isOwner: boolean }) {
  const toast = useToast();
  const [targets, setTargets] = useState<PfTarget[]>([]);
  const [target, setTarget] = useState("");
  const [report, setReport] = useState<PfReport | null>(null);
  // When `report` is the LAST stored result shown while a fresh check runs: its time. Never shown as a verdict.
  const [staleAt, setStaleAt] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [note, setNote] = useState("");
  const [signing, setSigning] = useState("");

  useEffect(() => {
    fetch(withBase("/api/preflight"), { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => {
        const t: PfTarget[] = d.targets ?? [];
        setTargets(t);
        setTarget((cur) => cur || t[0]?.key || "");
      })
      .catch(() => { /* panel stays empty rather than throwing */ });
  }, []);

  const run = useCallback(async () => {
    if (!target) return;
    setLoading(true);
    // Paint the last result at once (labelled with its age, no verdict) while the fresh check runs.
    const cacheKey = `unipad.preflight.${target}`;
    setReport((cur) => {
      if (cur?.chain === target) return cur;
      try { const c = JSON.parse(localStorage.getItem(cacheKey) || "null") as PfReport | null; if (c?.chain === target) { setStaleAt(c.at ?? null); return c; } } catch { /* none */ }
      return null;
    });
    try {
      const d = await fetch(withBase(`/api/preflight?chain=${encodeURIComponent(target)}`), { cache: "no-store" }).then((r) => r.json());
      if (d.error) throw new Error(d.error);
      setReport(d);
      setStaleAt(null);
      try { localStorage.setItem(cacheKey, JSON.stringify(d)); } catch { /* full / blocked */ }
    } catch (e: any) {
      setReport(null);
      setStaleAt(null);
      toast({ kind: "err", text: e?.message ?? "Preflight failed" });
    } finally {
      setLoading(false);
    }
  }, [target, toast]);

  useEffect(() => { run(); }, [run]);

  // The attestation is the operator SAYING the external audit is done. We verify the
  // signature, not the claim - the panel says so, and so does the stored record.
  async function attest(id: string, value: boolean) {
    if (!isOwner || !report) return;
    const seq = report.nextSeq?.[id] ?? 0;
    const body = String(note ?? "").slice(0, 300);
    const message = [
      "0xvault.fun deploy attestation",
      `chain: ${report.chain}`,
      `item: ${id}`,
      `acknowledged: ${value}`,
      `seq: ${seq}`,
      `note: ${body}`,
    ].join("\n");
    setSigning(id);
    try {
      const signature = await signMessage(wagmiConfig, { message });
      const d = await fetch(withBase("/api/preflight"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chain: report.chain, id, value, seq, note: body, signature }),
      }).then((r) => r.json());
      if (d.error) throw new Error(d.error);
      toast({ kind: "ok", text: value ? "Attestation recorded" : "Attestation withdrawn" });
      setNote("");
      run();
    } catch (e: any) {
      toast({ kind: "err", text: e?.shortMessage ?? e?.message ?? "Attestation failed" });
    } finally {
      setSigning("");
    }
  }

  const tone = (s: PfCheck["status"]) => (s === "pass" ? "chip-ok" : s === "warn" ? "chip-warn" : "chip-bad");
  const openChecks = report?.checks.filter((check) => check.status !== "pass") ?? [];
  const passedChecks = report?.checks.filter((check) => check.status === "pass") ?? [];

  return (
    <div className="glass mb-4 p-4">
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Rocket size={16} className="text-acc" />
          <h2 className="font-display font-bold">Mainnet deploy preflight</h2>
        </div>
        <div className="flex items-center gap-2">
          <select aria-label="Preflight network" value={target} onChange={(e) => setTarget(e.target.value)} className="input w-auto py-1.5 text-xs">
            {targets.map((t) => <option key={t.key} value={t.key}>{t.label} ({t.scheduled ? "deployment pending" : t.chainId})</option>)}
          </select>
          <button onClick={run} disabled={loading} className="btn-ghost btn-sm" title="re-run every check">
            <Refresh size={12} /> {loading ? "…" : "Re-run"}
          </button>
        </div>
      </div>
      <p className="hint mb-3">
        Deploying with any of these red risks real user funds.
      </p>

      {report === null ? (
        loading ? <Skeleton className="h-28 rounded-xl" /> : <p className="hint">No report - re-run.</p>
      ) : (
        <>
          {staleAt !== null ? (
            <div className="mb-3 rounded-xl border border-white/10 bg-white/[0.03] p-3 text-sm text-mut">
              <b className="text-fg">Rechecking {report.label}…</b>
              <span className="ml-1">Below is the last check{report.at ? `, from ${Math.max(1, Math.round((Date.now() - report.at) / 60_000))} min ago` : ""} - not a verdict until the fresh check finishes.</span>
            </div>
          ) : (
          <div className={`mb-3 rounded-xl border p-3 text-sm ${report.ok ? "border-up/40 bg-up/10 text-up" : "border-danger/40 bg-danger/10 text-danger"}`}>
            <b>{report.ok ? `Clear to deploy on ${report.label}` : `Do NOT deploy on ${report.label}`}</b>
            <span className="ml-1 opacity-80">
              {report.ok
                ? report.warned > 0 ? `- ${report.warned} warning(s), no blockers.` : "- every blocker resolved."
                : `- ${report.failed} blocker(s) open.`}
            </span>
          </div>
          )}

          <div className="grid gap-2">
            {openChecks.map((c) => (
              <details key={c.id} className="polish-disclosure group rounded-xl border border-white/[0.07] bg-white/[0.02]">
                <summary className="flex min-h-11 cursor-pointer items-center gap-2.5 px-3 py-2.5">
                  <span className={tone(c.status)}>
                    {c.status === "warn" ? <Info size={11} /> : <Close size={11} />} {c.status}
                  </span>
                  <span className="min-w-0 flex-1 text-sm font-semibold">{c.label}</span>
                  <CaretDown size={14} className="disclosure-caret shrink-0 text-mut transition-transform" />
                </summary>
                <div className="border-t border-white/[0.06] px-3 py-3 text-[13px] leading-relaxed text-mut">
                  <p>{c.detail}</p>
                  {c.fix && <p className="mt-2 text-warn">Next: {c.fix}</p>}
                </div>
              </details>
            ))}
            {passedChecks.length > 0 && (
              <details className="polish-disclosure rounded-xl border border-up/15 bg-up/[0.035]">
                <summary className="flex min-h-11 cursor-pointer items-center gap-2.5 px-3 py-2.5">
                  <span className="chip-ok"><Check size={11} /> pass</span>
                  <span className="min-w-0 flex-1 text-sm font-semibold text-up">{passedChecks.length} checks passed</span>
                  <CaretDown size={14} className="disclosure-caret shrink-0 text-mut transition-transform" />
                </summary>
                <div className="grid gap-1 border-t border-up/10 px-3 py-3 sm:grid-cols-2">
                  {passedChecks.map((c) => (
                    <div key={c.id} className="flex items-center gap-2 text-[13px] text-mut">
                      <Check size={12} className="shrink-0 text-up" />
                      <span className="truncate" title={c.detail}>{c.label}</span>
                    </div>
                  ))}
                </div>
              </details>
            )}
          </div>

          {report.scheduled ? (
            <div className="mt-3 border-t border-white/[0.06] pt-3 text-xs text-mut">
              Deployment planning. Launch and attestation actions remain disabled until our audited contracts are deployed and verified.
            </div>
          ) : (
            <div className="mt-3 border-t border-white/[0.06] pt-3">
              <div className="label mb-1.5">Operator attestation</div>
              <p className="hint mb-2">
                Signing states that <b className="text-fg">you</b> confirm the external v4 audit is done. The app verifies
                the signature, not the claim.
              </p>
              <div className="flex flex-wrap gap-2">
                <input
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  placeholder="Auditor + report reference"
                  className="input min-w-0 flex-1 text-xs"
                  maxLength={300}
                />
                <button onClick={() => attest("v4-audit", true)} disabled={!isOwner || signing !== "" || staleAt !== null} className="btn-primary btn-sm">
                  {signing === "v4-audit" ? "…" : "Attest"}
                </button>
                <button onClick={() => attest("v4-audit", false)} disabled={!isOwner || signing !== "" || staleAt !== null} className="btn-ghost btn-sm">Withdraw</button>
              </div>
              {!isOwner && <p className="mt-2 text-[11px] text-warn">Connect the platform-owner wallet to sign.</p>}
            </div>
          )}
        </>
      )}
    </div>
  );
}

export default function OwnerDashboard() {
  const { chain, cfg } = useChain();
  const { address, isConnected } = useAccount();
  const toast = useToast();
  const locker = cfg.contracts.locker as Address;

  const [owner, setOwner] = useState<string | null>(null);
  const [ownerErr, setOwnerErr] = useState(false); // distinguishes a failed owner read from loading
  const [rows, setRows] = useState<LockRow[] | null>(null);
  const [busy, setBusy] = useState("");
  const [vCreator, setVCreator] = useState("");
  const [vList, setVList] = useState<string[]>([]);
  const [vBusy, setVBusy] = useState(false);

  const isOwner = isConnected && address && owner && address.toLowerCase() === owner.toLowerCase();

  const load = useCallback(async () => {
    if (cfg.kind === "move") { setRows([]); return; } // Move chains carry no EVM locker - never touch viem/wagmi here
    setOwnerErr(false);
    try {
      const o = (await readContract(wagmiConfig, { chainId: cfg.chainId, address: locker, abi: lockerAbi, functionName: "owner" })) as string;
      setOwner(o);
      const tokens: TokenSummary[] = await fetch(withBase(`/api/tokens?chain=${chain}`), { cache: "no-store" }).then((r) => r.json()).then((d) => d.tokens ?? []);
      const locked = tokens.filter((t) => t.lpMode === "lock" && t.lockUnlockTime > 0 && !t.lpToPlatform); // Arc venue locks: not in these lockers
      const out: LockRow[] = [];
      for (const t of locked) {
        try {
          // Each launch's lock lives in the locker of the pad that launched it. Asking only the
          // current locker dropped every earlier launch off this list without a word.
          const owned = await tokenPad(cfg, t.address);
          const lk = (owned?.wiring.locker ?? locker) as Address;
          const info = (await readContract(wagmiConfig, { chainId: cfg.chainId, address: lk, abi: lockerAbi, functionName: "lockInfo", args: [t.address as Address] })) as any;
          // lockInfo -> (pool, creator, unlockTime, exists, withdrawn, unlockable)
          if (info[3]) out.push({ token: t, unlockTime: Number(info[2]), withdrawn: info[4], unlockable: info[5], locker: lk });
        } catch { /* skip */ }
      }
      setRows(out);
    } catch {
      setOwner(null); // don't leave the prior chain's owner set on a failed read
      setOwnerErr(true);
      setRows([]);
    }
  }, [chain, cfg, locker]);

  useEffect(() => {
    setOwner(null); // clear the previous chain's owner synchronously on switch
    setRows(null);
    load();
  }, [load]);

  async function act(fn: "unlock" | "extend", token: string, unlockTime = 0, viaLocker: Address = locker) {
    if (!isOwner) return;
    let args: any[] = [];
    // unlock(token): the single-arg form. The locker's two-arg unlock(token, to) now
    // REQUIRES to == the position's creator, so passing the owner's own address (the old
    // behaviour here) reverts every time. The one-arg form settles fees (50/50) and pays
    // the principal to the beneficiary - which is the only place it can go.
    if (fn === "unlock") args = [token];
    if (fn === "extend") {
      // genuinely add 90 days on top of the current lock (not now+90d)
      const base = Math.max(Math.floor(Date.now() / 1000), unlockTime);
      args = [token, BigInt(base + 90 * 86400)];
    }
    const fnName = fn === "unlock" ? "unlock" : "extendLock";
    setBusy(token + fn);
    try {
      // Make sure the wallet is on the selected chain before signing (mirrors the
      // trade/launch exec path) - otherwise writeContract throws an opaque mismatch.
      if (getAccount(wagmiConfig).chainId !== cfg.chainId) await switchChain(wagmiConfig, { chainId: cfg.chainId });
      const hash = await writeContract(wagmiConfig, { chainId: cfg.chainId, address: viaLocker, abi: lockerAbi, functionName: fnName as any, args: args as any });
      await waitForTransactionReceipt(wagmiConfig, { hash, chainId: cfg.chainId });
      toast({ kind: "ok", text: fn === "unlock" ? "LP released to the beneficiary (fees settled 50/50)" : "Lock extended +90d" });
      load();
    } catch (e: any) {
      toast({ kind: "err", text: e?.shortMessage ?? "Transaction failed" });
    } finally {
      setBusy("");
    }
  }

  const loadVerified = useCallback(async () => {
    try {
      const d = await fetch(withBase("/api/verify"), { cache: "no-store" }).then((r) => r.json());
      setVList((d.verified ?? []).map((a: string) => a.toLowerCase()));
    } catch { /* keep prior list */ }
  }, []);

  useEffect(() => { loadVerified(); }, [loadVerified]);

  // Platform owner attests a creator's KYC status by signing a canonical message off-chain.
  // The server verifies the signer == platform owner before writing (no gas, instant).
  async function verifyCreator(setTo: boolean) {
    if (!isOwner) return;
    const raw = vCreator.trim();
    if (!isAddress(raw)) { toast({ kind: "err", text: "Enter a valid 0x address" }); return; }
    const creator = getAddress(raw);
    const issued = Date.now(); // signed: makes this decision single-use (lib/server/ownerDecision.ts)
    const message = `0xvault.fun creator verification\ncreator: ${creator}\nverified: ${setTo}\nissued: ${issued}`;
    setVBusy(true);
    try {
      const signature = await signMessage(wagmiConfig, { message });
      const d = await fetch(withBase("/api/verify"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ creator, verified: setTo, signature, issued }),
      }).then((r) => r.json());
      if (d.error) throw new Error(d.error);
      toast({ kind: "ok", text: setTo ? "Creator KYC-verified" : "Verification revoked" });
      setVCreator("");
      loadVerified();
    } catch (e: any) {
      toast({ kind: "err", text: e?.shortMessage ?? e?.message ?? "Verification failed" });
    } finally {
      setVBusy(false);
    }
  }

  // Move chains (Sui/Aptos) carry no EVM locker/timelock - the whole dashboard is EVM-only,
  // so short-circuit to an on-brand empty state instead of firing a viem read at chainId 0.
  if (cfg.kind === "move") {
    return (
      <div>
        <Link href="/" className="mb-4 inline-flex items-center gap-1.5 text-sm text-mut transition hover:text-acc"><ArrowLeft size={14} /> Discover</Link>
        <div className="mb-1 flex items-center gap-2">
          <Lock size={18} className="text-acc" />
          <h1 className="font-display text-2xl font-extrabold">Owner dashboard</h1>
        </div>
        {cfg.move?.vm === "sui" ? <div className="mt-6"><SuiOwnerPanel cfg={cfg} /></div> : cfg.move?.vm === "aptos" ? <div className="mt-6"><AptosOwnerPanel cfg={cfg} /></div> : <div className="glass mt-6 p-10 text-center">
          <Lock size={28} className="mx-auto mb-3 text-mut" />
          <p className="text-sm text-fg">Owner dashboard isn&apos;t available on <b>{cfg.label}</b>.</p>
          <p className="mx-auto mt-1.5 max-w-md text-[11px] leading-snug text-mut">
            This EVM-only timelock tooling doesn&apos;t apply to Move chains - LP on {cfg.label} is managed by its own on-chain module.
          </p>
        </div>}
      </div>
    );
  }

  return (
    <div>
      <Link href="/" className="mb-4 inline-flex items-center gap-1.5 text-sm text-mut transition hover:text-acc"><ArrowLeft size={14} /> Discover</Link>
      <div className="mb-1 flex items-center gap-2">
        <Lock size={18} className="text-acc" />
        <h1 className="font-display text-2xl font-extrabold">Owner dashboard</h1>
      </div>
      <p className="mb-6 text-sm text-mut">
        Timelocked LP on <b className="text-fg">{cfg.label}</b>.{" "}
        <Link href="/owner/radar" className="text-acc underline-offset-2 hover:underline">Chain Radar: upcoming chains and their updates</Link>{" · "}
        <Link href="/owner/stats" className="text-acc underline-offset-2 hover:underline">STARKPad numbers: traders, volume and fees</Link>
      </p>

      {ownerErr && !owner && (
        <div className="glass mb-4 border-danger/40 p-4 text-sm text-danger">Couldn’t read the platform owner on {cfg.label} - the RPC may be unreachable. <button onClick={() => load()} className="underline">Retry</button></div>
      )}
      {owner && (
        <div className="glass mb-4 flex flex-wrap items-center justify-between gap-2 p-4 text-sm">
          <div>
            <div className="label">Platform owner</div>
            <div className="font-mono">{shortAddr(owner)}</div>
          </div>
          {!isConnected ? (
            <ConnectWallet />
          ) : isOwner ? (
            <span className="chip border-up/40 bg-up/10 text-up">you are the owner</span>
          ) : (
            <span className="chip border-warn/40 bg-warn/10 text-warn">connect owner wallet</span>
          )}
        </div>
      )}

      {/* Gates the mainnet deploy. Readable by anyone who can reach this page (every check
          is a public fact); only the attestation is owner-gated. */}
      <PreflightPanel isOwner={!!isOwner} />

      {/* Is the free launch paying for itself? Derived entirely from public chain state, so
          it renders for anyone who can reach this page - only the ACTIONS below are gated. */}
      <FeeBreakeven />

      {/* The platform's half of every locked position's trading fees - readable and
          collectable by anyone (the split is enforced on-chain), surfaced here so it is
          actually harvested instead of sitting in the pools. */}
      <PlatformLpFees />

      {/* Every outside service the app depends on, live. */}
      <div className="mb-4"><SystemHealth /></div>
      {/* Every platform wallet that pays gas: balance, burn, days left, REFILL + alerts. */}
      <OpsWallets owner={isOwner ? address : null} />
      {/* Allowance revokes from the 2026-11-02 on-chain audit (one owner signature each). */}
      <SecurityCleanup isOwner={!!isOwner} />
      <OwnerTaxPanel />
      <OwnerStarknetPanel />
      {/* STARKPad stock route B "Day 1" deploy from the browser wallets (dark unless NEXT_PUBLIC_STOCK_DEPLOY_CONSOLE=1) */}
      {STOCK_DEPLOY_CONSOLE && (
        <Link href={STOCK_DEPLOY_PATH} className="glass mb-4 flex items-center justify-between gap-2 p-4 text-sm">
          <span><b className="font-display">Stocks deploy</b> <span className="text-mut">· STARKPad stock route B, Day 1, signed step by step in your wallets</span></span>
          <span className="text-acc">Open</span>
        </Link>
      )}
      <OwnerStockDeskPanel />
      <OwnerBigBuys />
      <OwnerWarpPanel />
      <OwnerUniStockSafety />
      <OwnerMirrorsDeploy />
      <OwnerMirrorsV2 />
      <OwnerUniStockCrosschain />
      <OwnerMirrorsCheck />
      <OwnerMirrorsExpress />
      <OwnerMirrorsFee />
      <OwnerMirrorsFees />
      <OwnerMirrorsStock />
      <OwnerStakingPanel />
      <OwnerMirrorsRelay />
      <OwnerMirrorPanel />

      {/* Bridge fees: the bridge fee Relay accrues off-chain under the fee wallet (claim it here), and
          the CCTP fee balances sitting on each source chain (sweep them to Arc). */}
      <div className="mb-4"><RelayFeeClaim /></div>
      <div className="mb-4"><FeeSweep /></div>

      {/* Scanner-plain launchers (owner decision 2026-11-03: EVERY new launch uses the un-flaggable UniPadToken).
          - USDC launches: DeployArcCleanLauncher -> registers "arc-clean-launcher"; arcNewLaunchLauncherFor prefers it.
          - Stock pairs: DeployArcPairCleanLauncher -> registers "arc-pair-launcher" (replaces the old flagged pair card).
          Both mint the immutable UniPadToken (no allowlist / exempt / setters), so Quick Intel can't flag new tokens.
          Old launchers' live tokens keep trading via the legacy list. */}
      <DeployArcCleanLauncher />
      <DeployArcPairCleanLauncher />
      <DeployBundleRouter />
      <DeployTwapExecutor />
      {/* Anti-snipe pad for Robinhood Chain / BNB Chain: deploy -> verify -> switch manifest (lib/padNext.ts). */}
      <DeployEvmPad />
      <DeploySolanaPad />

      {/* Referral payout POOL: fund it + publish the root so referrers self-withdraw their share. */}
      <div className="mb-4"><ReferralPoolOwner /></div>

      {/* Referral ledger (records of who is owed what; the pool above is how they're paid). */}
      <div className="mb-4"><OwnerPayouts /></div>

      <div className="glass mb-4 p-4">
        <div className="mb-1 flex items-center gap-2">
          <ShieldCheck size={16} className="text-acc" />
          <h2 className="font-display font-bold">Creator verification (KYC)</h2>
        </div>
        <p className="mb-3 text-[11px] leading-snug text-mut">
          Shows the <span className="text-up">KYC ✓</span> badge. Owner-signed, no gas.
        </p>
        <div className="flex flex-wrap gap-2">
          <input
            value={vCreator}
            onChange={(e) => setVCreator(e.target.value)}
            placeholder="Creator wallet 0x…"
            className="input min-w-0 flex-1 font-mono text-xs"
          />
          <button onClick={() => verifyCreator(true)} disabled={!isOwner || vBusy} className="btn-primary px-3 py-1.5 text-xs">
            {vBusy ? "…" : "Verify"}
          </button>
          <button onClick={() => verifyCreator(false)} disabled={!isOwner || vBusy} className="btn-ghost px-3 py-1.5 text-xs">Revoke</button>
        </div>
        {!isOwner && <p className="mt-2 text-[11px] text-warn">Connect the owner wallet to sign.</p>}
        {vList.length > 0 && (
          <div className="mt-3 border-t border-white/[0.06] pt-2">
            <div className="label mb-1.5">Verified creators ({vList.length})</div>
            <div className="flex flex-wrap gap-1.5">
              {vList.map((a) => (
                <button
                  key={a}
                  onClick={() => setVCreator(a)}
                  title="load into field"
                  className="chip border-up/40 bg-up/10 font-mono text-up transition hover:border-up/60"
                >
                  <Check size={11} /> {shortAddr(a)}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>

      {rows === null ? (
        <div className="space-y-2">{Array.from({ length: 3 }).map((_, i) => <Skeleton key={i} className="h-16 rounded-xl" />)}</div>
      ) : rows.length === 0 ? (
        <div className="glass p-10 text-center text-sm text-mut">No timelocked LP on this chain.</div>
      ) : (
        <div className="grid gap-2">
          {rows.map(({ token, unlockTime, withdrawn, unlockable, locker: rowLocker }) => (
            <div key={token.address} className="glass flex flex-wrap items-center gap-3 p-3">
              <Avatar address={token.address} symbol={token.symbol} size={40} logo={token.logo} />
              <div className="min-w-0 flex-1">
                <div className="truncate font-display font-semibold">{token.name} <span className="font-mono text-xs text-mut">${token.symbol}</span></div>
                <div className="text-[11px] text-mut">
                  {withdrawn ? "unlocked / withdrawn" : `locked until ${new Date(unlockTime * 1000).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" })}`}
                  {!withdrawn && (unlockable ? " · unlockable now" : " · still locked")}
                </div>
              </div>
              {isOwner && !withdrawn && (
                <div className="flex flex-wrap gap-1.5">
                  <button onClick={() => act("unlock", token.address, 0, rowLocker)} disabled={!unlockable || busy !== ""} className="btn-primary px-3 py-1.5 text-xs" title="pays the beneficiary - the owner cannot redirect it">
                    {busy === token.address + "unlock" ? "…" : "Release to beneficiary"}
                  </button>
                  <button onClick={() => act("extend", token.address, unlockTime, rowLocker)} disabled={busy !== ""} className="btn-ghost px-3 py-1.5 text-xs">{busy === token.address + "extend" ? "…" : "Extend +90d"}</button>
                  {/* No Transfer button: transferBeneficiary is beneficiary-only on the
                      deployed locker, so an owner-side button could only ever revert. */}
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      <details className="polish-disclosure mt-4 text-[13px] text-mut">
        <summary className="inline-flex cursor-pointer items-center gap-1.5 font-semibold transition hover:text-fg">
          About burned LP <CaretDown size={13} className="disclosure-caret transition-transform" />
        </summary>
        <p className="mt-2 max-w-2xl leading-relaxed">Burned liquidity and its fees are owned by 0x…dEaD and cannot be collected by anyone.</p>
      </details>
    </div>
  );
}
