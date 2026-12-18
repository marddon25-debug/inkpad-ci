"use client";
// Owner card: deploy the Solana launch program (contracts/solana/pad_launch, anti-snipe tax in SOL up to 99.9%
// for at most 10 minutes + a tax-exempt whitelist) from the owner's own Solana wallet. No key file, no server key.
//
//   1. costs first: program rent (about 1.3 SOL, stays), buffer rent (about 1.3 SOL, comes back at deploy), fees
//   2. open the buffer (1 signature) -> upload about 190 pieces (no prompts) -> read back and compare
//   3. deploy (1 signature): your wallet becomes the upgrade authority
//   4. InitializeConfig (1 signature): your wallet becomes the config admin, the treasury is set
//   5. the upgrade authority is your decision: keep it, move it to a multisig, or make the program immutable
//
// lib/sol/programDeploy.ts is the engine; scripts/sol-program-deploy-rehearsal.mjs runs the same engine with
// throwaway keys. The site only starts using the program when lib/chains.ts names its id and `deployed: true`.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { address as toAddress, type Address, type Transaction } from "@solana/kit";
import { SOLANA_CHAINS } from "@/lib/chains";
import { SOL_PROGRAM } from "@/lib/generated/solProgram";
import { withBase } from "@/lib/basePath";
import { useSolanaWallet, walletSign } from "@/lib/sol/wallet";
import { isSolAddress } from "@/lib/sol/padSol";
import { useToast } from "@/components/Toast";

type Engine = typeof import("@/lib/sol/programDeploy");
type Costs = import("@/lib/sol/programDeploy").DeployCosts;
type Status = import("@/lib/sol/programDeploy").DeployStatus;
type Keys = import("@/lib/sol/programDeploy").DeployKeys;
type Addrs = import("@/lib/sol/programDeploy").DeployAddrs;

const sol = (l: bigint) => (Number(l) / 1e9).toLocaleString("en-US", { maximumFractionDigits: 4 });
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const errText = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 240);
const storeKey = (chain: string, owner: string) => `solPadDeploy:v1:${chain}:${owner}`;
async function sha256Hex(b: Uint8Array) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", b as BufferSource));
  return Array.from(d, (x) => x.toString(16).padStart(2, "0")).join("");
}

export function DeploySolanaPad() {
  const toast = useToast();
  const [key, setKey] = useState("");
  const cfg = SOLANA_CHAINS.find((c) => c.key === key) ?? null;
  const w = useSolanaWallet(cfg?.walletChain ?? "solana:mainnet");
  const owner = w.address;
  const [eng, setEng] = useState<Engine | null>(null);
  const so = useRef<Uint8Array | null>(null);
  const [keys, setKeys] = useState<Keys | null>(null);
  const [addrs, setAddrs] = useState<Addrs | null>(null);
  const [costs, setCosts] = useState<Costs | null>(null);
  const [bal, setBal] = useState<bigint | null>(null);
  const [status, setStatus] = useState<Status | null>(null);
  const [treasury, setTreasury] = useState("");
  const [nextAuth, setNextAuth] = useState("");
  const [confirmFinal, setConfirmFinal] = useState("");
  const [busy, setBusy] = useState("");
  const [progress, setProgress] = useState("");
  const [err, setErr] = useState("");

  const rpc = useMemo(() => (eng && cfg ? eng.deployRpc(cfg.rpcUrl) : null), [eng, cfg]);

  // Reads only: the shipped program (hash-checked), the saved throwaway keys, the costs, where the deploy stands.
  const load = useCallback(async () => {
    if (!cfg || !owner) return;
    setErr(""); setBusy("Reading the cluster");
    try {
      const e = eng ?? (await import("@/lib/sol/programDeploy"));
      if (!eng) setEng(e);
      if (!so.current) {
        const bytes = new Uint8Array(await (await fetch(withBase(SOL_PROGRAM.path), { cache: "no-store" })).arrayBuffer());
        if (bytes.length !== SOL_PROGRAM.bytes || (await sha256Hex(bytes)) !== SOL_PROGRAM.sha256) throw new Error("The program file does not match the build this site shipped. Nothing was sent.");
        so.current = bytes;
      }
      const r = e.deployRpc(cfg.rpcUrl);
      const saved = (() => { try { return localStorage.getItem(storeKey(cfg.key, owner)); } catch { return null; } })();
      const k = saved ? await e.restoreKeys(saved) : await e.newDeployKeys();
      const a = await e.addrsOf(k);
      setKeys(k); setAddrs(a);
      const [c, b, s] = await Promise.all([e.deployCosts(r, so.current.length), r.balance(owner), e.deployStatus(r, a, so.current)]);
      setCosts(c); setBal(b); setStatus(s);
      setTreasury((t) => t || s.config?.treasury || owner);
    } catch (e) { setErr(errText(e)); } finally { setBusy(""); }
  }, [cfg, owner, eng]);
  useEffect(() => { void load(); }, [load]);

  const sign = useCallback(async (txs: Transaction[]) => walletSign(w.capture(), cfg!.walletChain, txs), [w, cfg]);
  const step = useCallback(async (label: string, fn: (e: Engine, r: NonNullable<typeof rpc>, k: Keys, a: Addrs, bytes: Uint8Array) => Promise<void>) => {
    if (!eng || !rpc || !keys || !addrs || !so.current || !owner || !cfg) return;
    setErr(""); setBusy(label);
    try {
      await fn(eng, rpc, keys, addrs, so.current);
      const [b, s] = await Promise.all([rpc.balance(owner), eng.deployStatus(rpc, addrs, so.current)]);
      setBal(b); setStatus(s);
    } catch (e) { setErr(errText(e)); } finally { setBusy(""); setProgress(""); }
  }, [eng, rpc, keys, addrs, owner, cfg]);

  const open = () => step("Opening the buffer", async (e, r, k, _a, bytes) => {
    // the throwaway keys are saved BEFORE the buffer exists, so a closed tab can always resume or recover the rent
    try { localStorage.setItem(storeKey(cfg!.key, owner!), await e.serializeKeys(k)); } catch { throw new Error("This browser will not store the deploy keys (private mode?). Use a normal window so an interrupted deploy can resume."); }
    await e.openBuffer(r, owner!, k, bytes.length, sign);
  });
  const upload = () => step("Uploading the program", (e, r, k, _a, bytes) => e.writeBuffer(r, k, bytes, (d, t) => setProgress(`${d} of ${t} pieces on-chain`)));
  const deploy = () => step("Deploying", async (e, r, k, _a, bytes) => { await e.deployProgram(r, owner!, k, bytes.length, sign); toast({ kind: "ok", text: "Program deployed. Your wallet is its upgrade authority." }); });
  const init = () => step("Initializing the config", async (e, r, _k, a) => {
    if (!isSolAddress(treasury.trim())) throw new Error("The treasury is not a Solana address.");
    await e.initConfig(r, owner!, a.program, toAddress(treasury.trim()), sign);
  });
  const abandon = () => step("Closing the buffer", async (e, r, k) => { await e.closeBuffer(r, owner!, k); try { localStorage.removeItem(storeKey(cfg!.key, owner!)); } catch { /* nothing to clear */ } toast({ kind: "ok", text: "Buffer closed. Its rent is back in your wallet." }); });
  const moveAuthority = () => step("Moving the upgrade authority", async (e, r, _k, a) => {
    if (!isSolAddress(nextAuth.trim())) throw new Error("That is not a Solana address.");
    await e.setUpgradeAuthority(r, owner!, a.program, toAddress(nextAuth.trim()), sign);
  });
  const makeImmutable = () => step("Making the program immutable", (e, r, _k, a) => e.setUpgradeAuthority(r, owner!, a.program, null, sign).then(() => undefined));

  const stage = status?.stage ?? "none";
  const deployed = stage === "deployed" || stage === "initialized";
  const lacking = costs && bal !== null && stage === "none" && bal < costs.needAtOnce ? costs.needAtOnce - bal : 0n;
  const checks = eng && status && addrs && owner && deployed
    ? eng.deployChecks(status, addrs, owner, (isSolAddress(treasury.trim()) ? treasury.trim() : owner) as Address, { feeBps: 100n })
    : null;
  const iAmAuthority = !!status && !!owner && status.upgradeAuthority === owner;
  const allOk = !!checks && checks.every((c) => c.ok);
  const btn = "btn btn-primary w-full disabled:opacity-50";

  return (
    <div className="glass mb-4 p-4" data-card="sol-pad-deploy">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="font-display font-bold">Solana launch program</h3>
        {allOk && <span className="rounded-full border border-up/40 bg-up/10 px-2 py-0.5 text-[11px] font-semibold text-up">Verified</span>}
      </div>
      <p className="mb-3 text-[12px] text-mut">
        Deploys the UniPad launch program from your Solana wallet: bonding curve in SOL, anti-snipe buy tax up to 99.9% for at most
        10 minutes taken in SOL, a tax-exempt whitelist sealed at launch, sells never taxed that way. Whoever deploys becomes the
        program&apos;s upgrade authority and config admin. Nothing on the site changes until the program id is put in the site config.
      </p>
      <label className="mb-3 flex flex-wrap items-center gap-2 text-[12px]">
        <span className="text-mut">Cluster</span>
        <select value={key} onChange={(e) => { setKey(e.target.value); setStatus(null); setCosts(null); setKeys(null); setAddrs(null); setTreasury(""); }} className="rounded-lg border border-white/[0.1] bg-black/30 px-2 py-1 text-fg">
          <option value="">Choose a cluster</option>
          {SOLANA_CHAINS.map((c) => <option key={c.key} value={c.key}>{c.label}{c.mainnet ? " (mainnet, real SOL)" : " (rehearsal)"}</option>)}
        </select>
      </label>

      {!cfg ? null : !owner ? (
        <div className="flex flex-wrap gap-2">
          {w.wallets.length === 0 && <p className="text-[12px] text-mut">No Solana wallet found in this browser (Phantom, Solflare, Backpack).</p>}
          {w.wallets.map((x) => <button key={x.name} type="button" className="btn btn-sm" disabled={!!w.connecting} onClick={() => void w.connect(x)}>Connect {x.name}</button>)}
        </div>
      ) : (
        <div className="space-y-3 text-[12px]">
          {costs && (
            <div className="rounded-xl border border-white/[0.07] bg-black/20 px-3 py-2">
              <div className="mb-1 font-semibold text-fg">1. Cost ({(costs.soLen / 1024).toFixed(0)} KB program, {costs.writes} upload transactions)</div>
              <div className="grid gap-x-4 gap-y-0.5 sm:grid-cols-2">
                <div><span className="text-mut">Program rent (stays) </span><span className="text-fg">{sol(costs.programDataRent + costs.programRent)} SOL</span></div>
                <div><span className="text-mut">Buffer rent (returned at deploy) </span><span className="text-fg">{sol(costs.bufferRent)} SOL</span></div>
                <div><span className="text-mut">Fees </span><span className="text-fg">about {sol(costs.fees)} SOL</span></div>
                <div><span className="text-mut">Net cost </span><span className="text-fg">{sol(costs.netCost)} SOL</span></div>
                <div><span className="text-mut">Hold to start </span><span className="text-fg">{sol(costs.needAtOnce)} SOL</span></div>
                <div><span className="text-mut">Your wallet ({short(owner)}) </span><span className={lacking > 0n ? "text-down" : "text-fg"}>{bal === null ? "-" : sol(bal)} SOL</span></div>
              </div>
              {lacking > 0n && <p className="mt-1 text-down">Send {sol(lacking)} SOL to {short(owner)} on {cfg.label} first.</p>}
            </div>
          )}

          {addrs && status && (
            <div className="rounded-xl border border-white/[0.07] bg-black/20 px-3 py-2">
              <div className="mb-1 font-semibold text-fg">2. Deploy</div>
              <div><span className="text-mut">Program id </span><span className="font-mono text-fg">{addrs.program}</span></div>
              <div className="text-mut">{{
                none: "Not started.",
                "buffer-open": `Buffer open: ${costs ? costs.writes - status.missing.length : 0} of ${costs?.writes ?? 0} pieces uploaded.`,
                "buffer-written": "Uploaded and read back: every byte matches the build.",
                deployed: "Deployed. The config is not initialized yet.",
                initialized: "Deployed and initialized.",
              }[stage]}</div>
              <div className="mt-2 space-y-2">
                {stage === "none" && <button type="button" className={btn} disabled={!!busy || lacking > 0n} onClick={() => void open()}>Open the buffer (1 signature)</button>}
                {stage === "buffer-open" && <button type="button" className={btn} disabled={!!busy} onClick={() => void upload()}>{status.missing.length === costs?.writes ? "Upload the program (no wallet prompts)" : "Continue the upload"}</button>}
                {stage === "buffer-written" && <button type="button" className={btn} disabled={!!busy} onClick={() => void deploy()}>Deploy (1 signature)</button>}
                {stage === "deployed" && iAmAuthority && (
                  <>
                    <label className="flex flex-wrap items-center gap-2">
                      <span className="text-mut">Treasury (receives fees and the anti-snipe tax)</span>
                      <input value={treasury} onChange={(e) => setTreasury(e.target.value)} spellCheck={false} className="min-w-0 flex-1 rounded-lg border border-white/[0.1] bg-black/30 px-2 py-1 font-mono text-fg" aria-label="Treasury address" />
                    </label>
                    <button type="button" className={btn} disabled={!!busy} onClick={() => void init()}>Initialize the config (1 signature)</button>
                  </>
                )}
                {(stage === "buffer-open" || stage === "buffer-written") && (
                  <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => void abandon()}>Abandon: close the buffer and get its rent back</button>
                )}
              </div>
            </div>
          )}

          {busy && <p className="text-mut">{busy}…{progress ? ` ${progress}` : ""}</p>}
          {err && <p className="text-down">{err}</p>}

          {checks && (
            <div className="rounded-xl border border-white/[0.07] bg-black/20 px-3 py-2">
              <div className="mb-1 font-semibold text-fg">3. On-chain checks ({checks.filter((c) => c.ok).length} of {checks.length} pass)</div>
              {checks.map((c) => (
                <div key={c.label} className="flex gap-2">
                  <span className={c.ok ? "text-up" : "text-down"}>{c.ok ? "Pass" : "Fail"}</span>
                  <span className="text-fg">{c.label}</span>
                  <span className="min-w-0 flex-1 truncate text-mut" title={c.detail}>{c.detail}</span>
                </div>
              ))}
            </div>
          )}

          {deployed && status && (
            <div className="rounded-xl border border-white/[0.07] bg-black/20 px-3 py-2" data-section="upgrade-authority">
              <div className="mb-1 font-semibold text-fg">4. Upgrade authority: your decision</div>
              <p className="text-mut">
                Whoever holds it can replace the program&apos;s code, and with it every market&apos;s funds. Now: <span className="font-mono text-fg">{status.immutable ? "nobody (immutable)" : status.upgradeAuthority}</span>.
              </p>
              {status.immutable ? (
                <p className="mt-1 text-up">The program can never be changed again.</p>
              ) : !iAmAuthority ? (
                <p className="mt-1 text-mut">Another key holds it. Connect that wallet to change it.</p>
              ) : (
                <div className="mt-2 space-y-2">
                  <p><b className="text-fg">Keep it.</b> <span className="text-mut">Nothing to sign. You can fix a bug later; you must keep this wallet safe.</span></p>
                  <div>
                    <p><b className="text-fg">Move it to a multisig.</b> <span className="text-mut">Paste the multisig vault address (for example a Squads vault). Check it twice: a wrong address cannot be undone by you.</span></p>
                    <div className="mt-1 flex flex-wrap gap-2">
                      <input value={nextAuth} onChange={(e) => setNextAuth(e.target.value)} spellCheck={false} placeholder="Multisig address" className="min-w-0 flex-1 rounded-lg border border-white/[0.1] bg-black/30 px-2 py-1 font-mono text-fg" aria-label="New upgrade authority" />
                      <button type="button" className="btn btn-sm" disabled={!!busy || !isSolAddress(nextAuth.trim()) || nextAuth.trim() === owner} onClick={() => void moveAuthority()}>Move</button>
                    </div>
                  </div>
                  <div>
                    <p><b className="text-fg">Make it immutable.</b> <span className="text-mut">Nobody, including you, can ever change or fix the program. This can be done at any later time, and never undone. Type IMMUTABLE to enable the button.</span></p>
                    <div className="mt-1 flex flex-wrap gap-2">
                      <input value={confirmFinal} onChange={(e) => setConfirmFinal(e.target.value)} placeholder="IMMUTABLE" className="w-40 rounded-lg border border-white/[0.1] bg-black/30 px-2 py-1 font-mono text-fg" aria-label="Type IMMUTABLE to confirm" />
                      <button type="button" className="btn btn-sm text-down" disabled={!!busy || confirmFinal !== "IMMUTABLE" || stage !== "initialized"} onClick={() => void makeImmutable()}>Make immutable forever</button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}

          {allOk && addrs && (
            <div className="rounded-xl border border-up/30 bg-up/5 px-3 py-2">
              <div className="mb-1 font-semibold text-fg">5. Turn it on for the site</div>
              <p className="text-mut">In <span className="font-mono">lib/chains.ts</span>, entry <span className="font-mono">{cfg.key}</span>: set the program id below and <span className="font-mono">deployed: true</span>, then release. To turn it off again, set <span className="font-mono">deployed: false</span>.</p>
              <pre className="mt-1 overflow-auto rounded-lg bg-black/40 p-2 font-mono text-[11px] text-fg">{`programId: "${addrs.program}",\ndeployed: true,`}</pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
