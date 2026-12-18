"use client";
/**
 * Sui section of the /owner dashboard (chain `sui` = testnet, `sui-mainnet` once move-mainnet.json has a
 * `sui` entry). Loaded with next/dynamic (ssr:false) from app/(site)/owner/page.tsx.
 *
 *  1. Overview: launchpad config, markets, platform fees EARNED per market + total (Sui pays fees out per
 *     trade, so nothing waits to be collected), treasury balance.
 *  2. Admin: AdminCap actions, offered only when the connected wallet owns THIS launchpad's AdminCap and
 *     the package has the function. Each one: build PTB (lib/sui/ownerAdmin.ts) -> dry-run (prepareSuiTx)
 *     -> the owner's wallet signs (signAndExecute).
 *  3. Mainnet publish (while no mainnet entry exists): the checked-in bytes
 *     (lib/generated/sui-launchpad-publish.json) as Publish + make_immutable, dry-run on MAINNET for the
 *     connected wallet, signed only by the owner. Afterwards: the ids, the move-mainnet.json entry to paste
 *     (never written from the browser), and the follow-up configure PTB.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type { LaunchpadChain } from "@/lib/chains";
import { useToast } from "@/components/Toast";
import { SuiConnectList, SuiWalletProviders, captureSigner, signAndExecute, useSuiSigner } from "@/components/move/SuiTrade";
import { useMoveUsd, usdText } from "@/components/move/useMoveUsd";
import { explainSuiError, formatSuiAmount, parseSuiAmount, prepareSuiTx, suiLaunchpadConfig, type SuiLaunchpadConfig } from "@/lib/move/suiLaunchpad";
import { suiMainnetConfig } from "@/lib/move/mainnet";
import moveMainnetJson from "@/lib/generated/move-mainnet.json";
import publishBytes from "@/lib/generated/sui-launchpad-publish.json";
import {
  actionSupported, adminActionProblem, buildAdminTx, buildConfigureTx, buildPublishTx, derivedPlatformFeeBps, feeTotals,
  mainnetJsonEntry, parseLaunchpadPublish, type OwnedRef, type SuiAdminAction, type SuiLaunchpadDeployment, type SuiMarketFeeRow, type SuiPublishBytes,
} from "@/lib/sui/ownerAdmin";
import { assertSuiNetwork, ownedAdminCap, packageFunctions, suiAddressSui, suiMarketFeeRows, suiOwnerOverview, type SuiOwnerOverview } from "@/lib/sui/ownerReads";

const PUB = publishBytes as unknown as SuiPublishBytes;
/** Mainnet endpoints, taken from lib/move/mainnet.ts so they never drift (placeholder ids, never used). */
const MAINNET_LP: SuiLaunchpadConfig = suiLaunchpadConfig(suiMainnetConfig({ network: "mainnet", packageId: "0x1", launchpadObject: "0x2" })!)!;
const MAINNET_CONFIGURED = !!suiMainnetConfig((moveMainnetJson as { sui: unknown }).sui);
/** prepareSuiTx's probe ceiling grows 5M MIST per "leg": 40 lifts it to 0.4 SUI (publish measured 0.1835 SUI). */
const PUBLISH_PROBE_LEGS = 40;
const RESULT_KEY = "unipad:sui-mainnet-publish";

const sui = (v: bigint | null | undefined) => (v === null || v === undefined ? "-" : `${formatSuiAmount(v, 9, 4)} SUI`);
const short = (a: string) => (a.length > 14 ? `${a.slice(0, 8)}…${a.slice(-6)}` : a);
const bpsPct = (b: bigint | null) => (b === null ? "-" : `${(Number(b) / 100).toFixed(2)}%`);
const parseBps = (s: string): bigint | null => (/^\d{1,5}$/.test(s.trim()) ? BigInt(s.trim()) : null);

function Row({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-white/5 py-1.5 text-sm last:border-0">
      <span className="text-mut">{k}</span>
      <span className="text-right font-mono text-fg">{v}</span>
    </div>
  );
}

function Copy({ text, label = "Copy" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button className="btn-ghost text-xs" onClick={() => navigator.clipboard?.writeText(text).then(() => { setDone(true); setTimeout(() => setDone(false), 1500); })}>
      {done ? "Copied" : label}
    </button>
  );
}

export function SuiOwnerPanel({ cfg }: { cfg: LaunchpadChain }) {
  const lp = useMemo(() => suiLaunchpadConfig(cfg.move), [cfg.move]);
  const [tab, setTab] = useState<"overview" | "publish">("overview");
  if (!lp) return <div className="glass p-4 text-sm text-mut">The Sui launchpad is not configured on {cfg.label}.</div>;
  const showPublish = !MAINNET_CONFIGURED;
  return (
    <div className="space-y-4">
      {showPublish && (
        <div className="flex gap-2">
          <button className={tab === "overview" ? "btn-primary text-sm" : "btn-ghost text-sm"} onClick={() => setTab("overview")}>{cfg.label}: overview + admin</button>
          <button className={tab === "publish" ? "btn-primary text-sm" : "btn-ghost text-sm"} onClick={() => setTab("publish")}>Sui MAINNET publish</button>
        </div>
      )}
      {tab === "overview" || !showPublish ? (
        <SuiWalletProviders key={`admin-${lp.network}`} lp={lp}><AdminSection cfg={cfg} lp={lp} /></SuiWalletProviders>
      ) : (
        <SuiWalletProviders key="publish-mainnet" lp={MAINNET_LP}><PublishSection /></SuiWalletProviders>
      )}
    </div>
  );
}

// ── 1 + 2: overview and AdminCap actions ──────────────────────────────────────────────────────

function AdminSection({ cfg, lp }: { cfg: LaunchpadChain; lp: SuiLaunchpadConfig }) {
  const toast = useToast();
  const signer = useSuiSigner(lp);
  const { account, wrongNetwork } = signer;
  const usd = useMoveUsd(cfg);
  const [fns, setFns] = useState<Set<string> | null>(null);
  const [ov, setOv] = useState<SuiOwnerOverview | null>(null);
  const [markets, setMarkets] = useState<{ rows: SuiMarketFeeRow[]; capped: boolean } | null>(null);
  const [err, setErr] = useState("");
  const [cap, setCap] = useState<OwnedRef | null | undefined>(undefined);
  const [tick, setTick] = useState(0);
  const [busy, setBusy] = useState("");

  useEffect(() => {
    let off = false;
    setErr("");
    (async () => {
      try {
        const f = await packageFunctions(lp);
        if (off) return;
        setFns(f);
        const [o, m] = await Promise.all([suiOwnerOverview(lp, f), suiMarketFeeRows(lp)]);
        if (!off) { setOv(o); setMarkets(m); }
      } catch (e) {
        if (!off) setErr(explainSuiError(e));
      }
    })();
    return () => { off = true; };
  }, [lp, tick]);

  useEffect(() => {
    let off = false;
    setCap(undefined);
    if (!account) return;
    ownedAdminCap(lp, account.address).then((c) => { if (!off) setCap(c); }).catch(() => { if (!off) setCap(null); });
    return () => { off = true; };
  }, [lp, account, tick]);

  const totals = markets ? feeTotals(markets.rows) : null;
  const s = ov?.state;

  const run = useCallback(async (label: string, actions: SuiAdminAction[]) => {
    if (!ov || !fns) return;
    for (const a of actions) {
      const p = adminActionProblem(a);
      if (p) { toast({ kind: "err", text: p }); return; }
      if (!actionSupported(a, fns)) { toast({ kind: "err", text: "This package version has no such function." }); return; }
    }
    setBusy(label);
    try {
      const who = captureSigner(signer);
      const fresh = await ownedAdminCap(lp, who.account.address); // the cap's version moves with every use
      if (!fresh) throw new Error("This wallet does not hold the launchpad's AdminCap.");
      const tx = buildAdminTx({ callPackage: lp.callPackageId ?? lp.packageId, launchpad: { objectId: ov.state.id, initialSharedVersion: ov.state.initialSharedVersion }, adminCap: fresh }, actions);
      const prepared = await prepareSuiTx(lp, tx, { sender: who.account.address, spend: 0n }); // dry-run: aborts surface here
      const done = await signAndExecute(lp, signer, who, prepared);
      toast({ kind: "ok", text: `${label}: done (${short(done.digest)})` });
      setTick((t) => t + 1);
    } catch (e) {
      toast({ kind: "err", text: explainSuiError(e) });
    } finally {
      setBusy("");
    }
  }, [ov, fns, signer, lp, toast]);

  return (
    <div className="space-y-4">
      {err && <div className="glass border-danger/40 p-4 text-sm text-danger">Couldn&apos;t read the Sui launchpad: {err} <button className="underline" onClick={() => setTick((t) => t + 1)}>Retry</button></div>}

      <div className="grid gap-4 md:grid-cols-2">
        <div className="glass p-4">
          <div className="label mb-2">Launchpad config ({lp.network})</div>
          {!s ? <div className="text-sm text-mut">Loading…</div> : (
            <>
              <Row k="Launchpad" v={<a className="hover:text-acc" target="_blank" rel="noreferrer" href={`${cfg.move?.explorer}/object/${s.id}`}>{short(s.id)}</a>} />
              <Row k="Treasury (fee address)" v={<a className="hover:text-acc" target="_blank" rel="noreferrer" href={`${cfg.move?.explorer}/account/${s.treasury}`}>{short(s.treasury)}</a>} />
              <Row k="Treasury balance" v={<>{sui(ov?.treasuryBalance)} {ov?.treasuryBalance != null && usdText(Number(ov.treasuryBalance) / 1e9, usd)}</>} />
              {ov?.platformFeeBps !== null && ov?.platformFeeBps !== undefined
                ? <Row k="Fee split (new markets)" v={`platform ${bpsPct(ov.platformFeeBps)} + creator ${bpsPct(ov.creatorFeeBps)}`} />
                : <Row k="Trade fee (new markets)" v={`${bpsPct(s.feeBps)}, creator share ${bpsPct(s.creatorShareBps)} of it`} />}
              <Row k="Platform share of creator fees" v={ov?.platformShareBps === null ? "n/a (package)" : bpsPct(ov?.platformShareBps ?? null)} />
              <Row k="Supply cut" v={ov?.supplyCutBps === null ? "n/a (package)" : bpsPct(ov?.supplyCutBps ?? null)} />
              <Row k="Create fee" v={sui(s.createFee)} />
              <Row k="Graduation fee" v={sui(s.graduationFee)} />
              <Row k="Launches paused" v={s.paused ? `yes (since epoch ${s.pausedEpoch})` : "no"} />
              <Row k="Launch count" v={s.launchCount.toString()} />
            </>
          )}
        </div>
        <div className="glass p-4">
          <div className="label mb-2">Platform fees earned</div>
          <p className="mb-2 text-[11px] leading-snug text-mut">Sui pays the platform fee to the market&apos;s treasury address on every trade. There is nothing to collect: these are running totals per market.</p>
          {!totals ? <div className="text-sm text-mut">Loading…</div> : (
            <>
              <Row k="Markets" v={`${totals.markets}${markets?.capped ? "+ (list capped)" : ""}`} />
              <Row k="Platform fees (all markets)" v={<>{sui(totals.treasuryFees)} {usdText(Number(totals.treasuryFees) / 1e9, usd)}</>} />
              <Row k="Creator fees paid out" v={sui(totals.creatorFees)} />
              {!usd && <div className="mt-1 text-[11px] text-mut">No USD figure on a test network.</div>}
            </>
          )}
        </div>
      </div>

      {markets && markets.rows.length > 0 && (
        <div className="glass overflow-x-auto p-4">
          <div className="label mb-2">Per market</div>
          <table className="w-full text-left text-xs">
            <thead className="text-mut"><tr><th className="py-1">#</th><th>Market</th><th>Coin</th><th>Fee</th><th>Platform part</th><th className="text-right">Platform fees earned</th><th className="text-right">Creator fees</th></tr></thead>
            <tbody>
              {markets.rows.map((r) => (
                <tr key={r.market} className="border-t border-white/5 font-mono">
                  <td className="py-1">{r.index.toString()}</td>
                  <td><a className="hover:text-acc" target="_blank" rel="noreferrer" href={`${cfg.move?.explorer}/object/${r.market}`}>{short(r.market)}</a></td>
                  <td>{r.coinType.split("::").pop()}</td>
                  <td>{bpsPct(r.feeBps)}</td>
                  <td>{bpsPct(derivedPlatformFeeBps(r.feeBps, r.creatorShareBps))}</td>
                  <td className="text-right">{sui(r.treasuryFees)}</td>
                  <td className="text-right">{sui(r.creatorFees)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="glass p-4">
        <div className="label mb-2">Admin (AdminCap holder only)</div>
        {!account ? <SuiConnectList title="Connect the Sui wallet that holds the AdminCap" />
          : wrongNetwork ? <div className="text-sm text-danger">Switch your wallet to Sui {lp.network}.</div>
          : cap === undefined ? <div className="text-sm text-mut">Checking {short(account.address)} for the AdminCap…</div>
          : cap === null ? <div className="text-sm text-mut">{short(account.address)} does not hold this launchpad&apos;s AdminCap. Read-only.</div>
          : !fns || !ov ? <div className="text-sm text-mut">Loading…</div>
          : <AdminForms fns={fns} ov={ov} markets={markets?.rows ?? []} busy={busy} run={run} mainnet={lp.network === "mainnet"} />}
      </div>
    </div>
  );
}

function AdminForms({ fns, ov, markets, busy, run, mainnet }: {
  fns: Set<string>; ov: SuiOwnerOverview; markets: SuiMarketFeeRow[]; busy: string; mainnet: boolean;
  run: (label: string, a: SuiAdminAction[]) => void;
}) {
  const s = ov.state;
  const [treasury, setTreasury] = useState("");
  const [pf, setPf] = useState(ov.platformFeeBps?.toString() ?? "");
  const [cf, setCf] = useState(ov.creatorFeeBps?.toString() ?? "");
  const [fee, setFee] = useState(s.feeBps.toString());
  const [share, setShare] = useState(s.creatorShareBps.toString());
  const [pshare, setPshare] = useState(ov.platformShareBps?.toString() ?? "");
  const [cut, setCut] = useState(ov.supplyCutBps?.toString() ?? "");
  const [createFee, setCreateFee] = useState(formatSuiAmount(s.createFee, 9));
  const [gradFee, setGradFee] = useState(formatSuiAmount(s.graduationFee, 9));
  const [mk, setMk] = useState("");
  const [mkFee, setMkFee] = useState("");
  const has = (k: SuiAdminAction["kind"]) => actionSupported(k, fns);
  const B = ({ label, onClick, disabled }: { label: string; onClick: () => void; disabled?: boolean }) => (
    <button className="btn-primary whitespace-nowrap text-xs" disabled={!!busy || disabled} onClick={onClick}>{busy === label ? "Signing…" : label}</button>
  );
  const input = "input w-full font-mono text-xs";
  const bad = (n: bigint | null) => n === null;
  const market = markets.find((m) => m.market === mk);
  return (
    <div className="space-y-3 text-sm">
      {mainnet && <p className="text-[11px] text-danger">Mainnet: every action is a real, final transaction signed by your wallet.</p>}
      <p className="text-[11px] text-mut">Each action is dry-run against the chain first; it reaches your wallet only if it would succeed. Settings apply to NEW markets only.</p>
      {has("treasury") && (
        <div className="flex gap-2"><input className={input} placeholder={`Treasury (now ${short(s.treasury)})`} value={treasury} onChange={(e) => setTreasury(e.target.value)} />
          <B label="Set treasury" onClick={() => run("Set treasury", [{ kind: "treasury", treasury }])} /></div>
      )}
      {has("feeSplit") ? (
        <div className="flex gap-2"><input className={input} placeholder="Platform fee bps (≤600)" value={pf} onChange={(e) => setPf(e.target.value)} /><input className={input} placeholder="Creator fee bps (≤500)" value={cf} onChange={(e) => setCf(e.target.value)} />
          <B label="Set fee split" disabled={bad(parseBps(pf)) || bad(parseBps(cf))} onClick={() => run("Set fee split", [{ kind: "feeSplit", platformFeeBps: parseBps(pf)!, creatorFeeBps: parseBps(cf)! }])} /></div>
      ) : has("legacyFee") && (
        <div className="flex gap-2"><input className={input} placeholder="Total fee bps" value={fee} onChange={(e) => setFee(e.target.value)} /><input className={input} placeholder="Creator share bps of fee" value={share} onChange={(e) => setShare(e.target.value)} />
          <B label="Set fee" disabled={bad(parseBps(fee)) || bad(parseBps(share))} onClick={() => run("Set fee", [{ kind: "legacyFee", feeBps: parseBps(fee)!, creatorShareBps: parseBps(share)! }])} /></div>
      )}
      {has("platformShare") && (
        <div className="flex gap-2"><input className={input} placeholder="Platform share of creator fees, bps (≤5000)" value={pshare} onChange={(e) => setPshare(e.target.value)} />
          <B label="Set platform share" disabled={bad(parseBps(pshare))} onClick={() => run("Set platform share", [{ kind: "platformShare", bps: parseBps(pshare)! }])} /></div>
      )}
      {has("supplyCut") && (
        <div className="flex gap-2"><input className={input} placeholder="Supply cut bps (≤100)" value={cut} onChange={(e) => setCut(e.target.value)} />
          <B label="Set supply cut" disabled={bad(parseBps(cut))} onClick={() => run("Set supply cut", [{ kind: "supplyCut", bps: parseBps(cut)! }])} /></div>
      )}
      {has("createFee") && (
        <div className="flex gap-2"><input className={input} placeholder="Create fee (SUI, ≤10)" value={createFee} onChange={(e) => setCreateFee(e.target.value)} />
          <B label="Set create fee" disabled={parseSuiAmount(createFee, 9) === null} onClick={() => run("Set create fee", [{ kind: "createFee", mist: parseSuiAmount(createFee, 9)! }])} /></div>
      )}
      {has("graduationFee") && (
        <div className="flex gap-2"><input className={input} placeholder="Graduation fee (SUI)" value={gradFee} onChange={(e) => setGradFee(e.target.value)} />
          <B label="Set graduation fee" disabled={parseSuiAmount(gradFee, 9) === null} onClick={() => run("Set graduation fee", [{ kind: "graduationFee", mist: parseSuiAmount(gradFee, 9)! }])} /></div>
      )}
      {has("paused") && (
        <div className="flex items-center justify-between gap-2"><span className="text-mut">New launches are {s.paused ? "PAUSED" : "open"} (trading is never paused).</span>
          <B label={s.paused ? "Unpause launches" : "Pause launches"} onClick={() => run(s.paused ? "Unpause launches" : "Pause launches", [{ kind: "paused", paused: !s.paused }])} /></div>
      )}
      {has("lowerPlatformFee") ? (
        <div className="flex gap-2">
          <select className={input} value={mk} onChange={(e) => setMk(e.target.value)}>
            <option value="">Lower one market&apos;s platform fee…</option>
            {markets.map((m) => <option key={m.market} value={m.market}>#{m.index.toString()} {m.coinType.split("::").pop()} (platform {bpsPct(derivedPlatformFeeBps(m.feeBps, m.creatorShareBps))})</option>)}
          </select>
          <input className={input} placeholder="New platform fee bps (lower only)" value={mkFee} onChange={(e) => setMkFee(e.target.value)} />
          <B label="Lower fee" disabled={!market || bad(parseBps(mkFee))} onClick={() => market && run("Lower fee", [{
            kind: "lowerPlatformFee", market: { objectId: market.market, initialSharedVersion: market.initialSharedVersion }, coinType: market.coinType,
            platformFeeBps: parseBps(mkFee)!, currentPlatformFeeBps: derivedPlatformFeeBps(market.feeBps, market.creatorShareBps),
          }])} />
        </div>
      ) : <p className="text-[11px] text-mut">Per-market fee lowering, platform share and supply cut need the current package (not in this network&apos;s release).</p>}
    </div>
  );
}

// ── 3: mainnet publish ────────────────────────────────────────────────────────────────────────

function PublishSection() {
  const toast = useToast();
  const signer = useSuiSigner(MAINNET_LP);
  const { account, wrongNetwork } = signer;
  const [bal, setBal] = useState<bigint | null>(null);
  const [dry, setDry] = useState<{ budget: bigint; who: string } | null>(null);
  const [ack, setAck] = useState(false);
  const [busy, setBusy] = useState("");
  const [dep, setDep] = useState<(SuiLaunchpadDeployment & { deployedAt: string }) | null>(null);
  const [treasury, setTreasury] = useState("");
  const [configured, setConfigured] = useState("");

  useEffect(() => {
    try { const raw = localStorage.getItem(RESULT_KEY); if (raw) setDep(JSON.parse(raw)); } catch { /* none */ }
  }, []);
  useEffect(() => {
    setBal(null); setDry(null);
    // The configure step's treasury starts as the owner's own (publishing) wallet; editable before confirming.
    if (account) setTreasury((t) => t.trim() ? t : account.address);
    if (account) suiAddressSui(MAINNET_LP, account.address).then(setBal).catch(() => setBal(null));
  }, [account]);

  async function dryRun() {
    setBusy("dry");
    try {
      const who = captureSigner(signer);
      await assertSuiNetwork(MAINNET_LP);
      const p = await prepareSuiTx(MAINNET_LP, buildPublishTx(PUB), { sender: who.account.address, spend: 0n, legs: PUBLISH_PROBE_LEGS });
      setDry({ budget: p.budget, who: who.account.address });
      toast({ kind: "ok", text: `Dry-run passed: gas budget ${formatSuiAmount(p.budget, 9, 4)} SUI` });
    } catch (e) {
      toast({ kind: "err", text: explainSuiError(e) });
    } finally { setBusy(""); }
  }

  async function publish() {
    if (!ack || !dry) return;
    setBusy("publish");
    try {
      const who = captureSigner(signer);
      if (who.account.address !== dry.who) throw new Error("The wallet changed since the dry-run. Dry-run again.");
      await assertSuiNetwork(MAINNET_LP);
      const prepared = await prepareSuiTx(MAINNET_LP, buildPublishTx(PUB), { sender: who.account.address, spend: 0n, legs: PUBLISH_PROBE_LEGS });
      const done = await signAndExecute(MAINNET_LP, signer, who, prepared);
      const d = { ...parseLaunchpadPublish(done, who.account.address), deployedAt: new Date().toISOString() };
      setDep(d);
      try { localStorage.setItem(RESULT_KEY, JSON.stringify(d)); } catch { /* shown on the page anyway */ }
      toast({ kind: "ok", text: `Published ${short(d.packageId)}` });
    } catch (e) {
      toast({ kind: "err", text: explainSuiError(e) });
    } finally { setBusy(""); }
  }

  async function configure() {
    if (!dep) return;
    setBusy("configure");
    try {
      const who = captureSigner(signer);
      const lp: SuiLaunchpadConfig = { ...MAINNET_LP, packageId: dep.packageId, callPackageId: dep.packageId, launchpadObject: dep.launchpadObject };
      const cap = await ownedAdminCap(lp, who.account.address);
      if (!cap) throw new Error("This wallet does not hold the new launchpad's AdminCap.");
      const tx = buildConfigureTx({ ...dep, adminCap: cap }, PUB.configure, treasury.trim());
      const prepared = await prepareSuiTx(lp, tx, { sender: who.account.address, spend: 0n });
      const done = await signAndExecute(lp, signer, who, prepared);
      setConfigured(done.digest);
      toast({ kind: "ok", text: `Configured (${short(done.digest)})` });
    } catch (e) {
      toast({ kind: "err", text: explainSuiError(e) });
    } finally { setBusy(""); }
  }

  const entry = dep ? JSON.stringify({ sui: mainnetJsonEntry(dep, dep.deployedAt) }, null, 2) : "";
  const c = PUB.configure;
  return (
    <div className="space-y-4">
      <div className="glass p-4">
        <div className="label mb-2">Package bytes (checked in)</div>
        <Row k="Package digest" v={<span className="break-all text-xs">{PUB.digest}</span>} />
        <Row k="Modules / dependencies" v={`${PUB.modules.length} / ${PUB.dependencies.map((d) => `0x${d.replace(/^0x0*/, "")}`).join(", ")}`} />
        <Row k="Upgrade policy" v="immutable (make_immutable in the same PTB)" />
        <Row k="Built with" v={`${PUB.cli ?? "?"}, framework ${PUB.frameworkRev?.slice(0, 10) ?? "?"}`} />
        <p className="mt-2 text-[11px] text-mut">From <code>node scripts/sui-build-publish-bytes.mjs</code> (keyless <code>sui move build --build-env mainnet</code>); <code>--check</code> rebuilds and compares. Measured publish cost ≈0.184 SUI (mainnet simulation 2026-10-27).</p>
      </div>

      {!dep && (
        <div className="glass space-y-3 p-4 text-sm">
          <div className="label">Publish on Sui MAINNET (owner wallet signs)</div>
          {!account ? <SuiConnectList title="Connect the owner's Sui wallet (mainnet)" />
            : wrongNetwork ? <div className="text-danger">Switch your wallet to Sui mainnet.</div>
            : (
              <>
                <Row k="Publisher (gets the AdminCap)" v={short(account.address)} />
                <Row k="Balance" v={sui(bal)} />
                <button className="btn-ghost text-xs" disabled={!!busy} onClick={dryRun}>{busy === "dry" ? "Dry-running…" : "Dry-run publish on mainnet"}</button>
                {dry && <Row k="Dry-run" v={`passed, gas budget ${formatSuiAmount(dry.budget, 9, 4)} SUI`} />}
                <label className="flex items-start gap-2 text-[12px] text-mut">
                  <input type="checkbox" checked={ack} onChange={(e) => setAck(e.target.checked)} />
                  <span>I am the platform owner. This publishes an IMMUTABLE package on Sui mainnet with real SUI; it cannot be undone or upgraded.</span>
                </label>
                <button className="btn-primary text-sm" disabled={!!busy || !dry || !ack} onClick={publish}>{busy === "publish" ? "Waiting for wallet…" : "Sign & publish (mainnet)"}</button>
              </>
            )}
        </div>
      )}

      {dep && (
        <div className="glass space-y-3 p-4 text-sm">
          <div className="label">Published</div>
          <Row k="Package" v={<a className="hover:text-acc" target="_blank" rel="noreferrer" href={`https://suiscan.xyz/mainnet/object/${dep.packageId}`}>{short(dep.packageId)}</a>} />
          <Row k="Launchpad" v={short(dep.launchpadObject)} />
          <Row k="Initial shared version" v={dep.launchpadInitialSharedVersion} />
          <Row k="AdminCap" v={short(dep.adminCap.objectId)} />
          <Row k="UpgradeCap" v={dep.upgradeCap ?? "none (immutable)"} />
          <Row k="Publish tx" v={short(dep.digest)} />
          <div>
            <div className="mb-1 flex items-center justify-between"><span className="text-mut">Put this in <code>lib/generated/move-mainnet.json</code> (keep the <code>aptos</code> key):</span><Copy text={entry} /></div>
            <pre className="overflow-x-auto rounded bg-black/30 p-2 text-[11px]">{entry}</pre>
          </div>
          <div className="space-y-2 border-t border-white/5 pt-3">
            <div className="label">Follow-up: configure (one AdminCap PTB)</div>
            <p className="text-[11px] text-mut">
              Platform {c.platformFeeBps} bps + creator {c.creatorFeeBps} bps per trade, platform share {c.platformShareBps} bps, supply cut {c.supplyCutBps} bps,
              create fee {formatSuiAmount(BigInt(c.createFee), 9)} SUI, virtual SUI {formatSuiAmount(BigInt(c.virtualNative), 9)}, graduation fee {formatSuiAmount(BigInt(c.graduationFee), 9)} SUI
              (contracts/ops/move-mainnet-2026-10-12/params.json{c.computedAt ? `, ${c.computedAt.slice(0, 10)}` : ""}). Treasury = the address below.
            </p>
            <div className="flex gap-2">
              <input className="input w-full font-mono text-xs" placeholder="Sui treasury (fee) address 0x…" value={treasury} onChange={(e) => setTreasury(e.target.value)} />
              <button className="btn-primary whitespace-nowrap text-xs" disabled={!!busy || !account || wrongNetwork || !treasury.trim()} onClick={configure}>{busy === "configure" ? "Signing…" : "Dry-run + sign configure"}</button>
            </div>
            {configured && <Row k="Configure tx" v={short(configured)} />}
          </div>
          <button className="text-[11px] text-mut underline" onClick={() => { try { localStorage.removeItem(RESULT_KEY); } catch { /* */ } setDep(null); }}>Forget this result on this browser</button>
        </div>
      )}
    </div>
  );
}

export default SuiOwnerPanel;
