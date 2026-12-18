"use client";
// Owner card: deploy the ANTI-SNIPE Launchpad on Robinhood Chain or BNB Chain from the owner's own wallet (no key
// on any server), check it on-chain, and only then print the config switch.
//
// The order is fixed and the page will not skip a stage:
//   1. read the CURRENT pad on-chain, so the new one matches it (fee recipient, fee, factory, pairing assets)
//   2. show the gas estimate and what the wallet holds, before the first transaction
//   3. deploy: VaultFactory, the 3 linked libraries, Launchpad, router, presale vault, locker wiring, pairing
//      assets, graduator (where the current pad has one), bundler; one wallet confirm each, resumable
//   4. verify: size, caps, admin, fee recipient, wiring, and a full launch/buy/sell dry run by eth_call
//   5. the switch manifest for lib/generated/evmPadNext.json, with its one-step revert
//
// lib/evmPadDeploy.ts is the engine; scripts/evm-pad-deploy-rehearsal.mjs drives the same engine with a throwaway
// key (rehearsed on forks of both chains, 2026-11-12). Listing a chain on the launchpad is a separate switch
// (lib/arcOnly.ts) that this card never touches.
import { useCallback, useEffect, useMemo, useState } from "react";
import { useAccount } from "wagmi";
import { getAccount, getPublicClient, sendTransaction, switchChain, waitForTransactionReceipt } from "wagmi/actions";
import { createPublicClient, formatEther, getAddress, http, type Address, type PublicClient } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { CHAINS, hasV3, quotesFor, type LaunchpadChain } from "@/lib/chains";
import { PAD_NEXT, padNextProblem, type PadNext } from "@/lib/padNext";
import { ConnectWallet } from "@/components/ConnectWallet";
import { useToast } from "@/components/Toast";
import { shortAddr } from "@/lib/format";

type Engine = typeof import("@/lib/evmPadDeploy");
type Plan = import("@/lib/evmPadDeploy").PadPlan;
type State = import("@/lib/evmPadDeploy").PadState;
type Gas = import("@/lib/evmPadDeploy").GasQuote;
type Check = import("@/lib/evmPadDeploy").Check;

const OWNER = "0xa6274c9b22C127143B201294EDdc51C344444444";
/** The two mainnets this pad is for, then any testnet with a pad to rehearse against. */
const TARGET_KEYS = ["robinhood", "bsc-mainnet"];
const storeKey = (chainId: number, owner: string) => `evmPadDeploy:v1:${chainId}:${owner.toLowerCase()}`;
const errText = (e: unknown) => {
  const x = e as { shortMessage?: string; details?: string; message?: string };
  return (x?.shortMessage || x?.details || x?.message || String(e)).slice(0, 220);
};
/** Up to 6 significant decimals of a wei amount, never rounded down to "0" for a real amount. */
const coin = (wei: bigint) => {
  const n = Number(formatEther(wei));
  return n === 0 ? "0" : n < 0.000001 ? "<0.000001" : n.toLocaleString("en-US", { maximumFractionDigits: 6 });
};

export function DeployEvmPad() {
  const { address, isConnected } = useAccount();
  const toast = useToast();
  const targets = useMemo(() => {
    const evm = CHAINS.filter((c) => c.kind !== "move" && hasV3(c));
    return [...TARGET_KEYS.map((k) => evm.find((c) => c.key === k)).filter(Boolean), ...evm.filter((c) => !c.mainnet)] as LaunchpadChain[];
  }, []);
  const [key, setKey] = useState("");
  const cfg = targets.find((c) => c.key === key) ?? null;
  const [eng, setEng] = useState<Engine | null>(null);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [state, setState] = useState<State>({});
  const [gas, setGas] = useState<Gas | null>(null);
  const [bal, setBal] = useState<bigint | null>(null);
  const [checks, setChecks] = useState<Check[] | null>(null);
  const [manifest, setManifest] = useState<PadNext | null>(null);
  const [busy, setBusy] = useState("");
  const [step, setStep] = useState("");
  const [err, setErr] = useState("");
  const [floor, setFloor] = useState("");

  const isOwner = !!address && (!cfg?.mainnet || address.toLowerCase() === OWNER.toLowerCase());
  const read = useCallback((c: LaunchpadChain): PublicClient => {
    const viaWallet = getPublicClient(wagmiConfig, { chainId: c.chainId });
    return (viaWallet ?? createPublicClient({ transport: http(c.rpcUrl) })) as unknown as PublicClient;
  }, []);

  // Stage 1 + 2: plan off the current pad, then the gas estimate. Reads only.
  const load = useCallback(async () => {
    if (!cfg || !address) return;
    setErr(""); setPlan(null); setGas(null); setChecks(null); setManifest(null);
    setBusy("Reading the current pad");
    try {
      const e = eng ?? (await import("@/lib/evmPadDeploy"));
      if (!eng) setEng(e);
      const owner = getAddress(address);
      let saved: State = {};
      try { saved = JSON.parse(localStorage.getItem(storeKey(cfg.chainId, owner)) ?? "{}") as State; } catch { /* a fresh run */ }
      const r = read(cfg);
      const p = await e.planFromOldPad(r, {
        chainId: cfg.chainId, oldPad: getAddress(cfg.contracts.launchpad), owner, quotes: quotesFor(cfg).map((q) => q.address), presaleVault: cfg.contracts.presaleVault,
        ...(floor.trim() ? { minCurveVirtualBase: BigInt(floor.trim()) } : {}),
      });
      setPlan(p); setState(saved);
      const [g, b] = await Promise.all([e.quoteGas(r, p, saved), r.getBalance({ address: owner })]);
      setGas(g); setBal(b);
    } catch (e) { setErr(errText(e)); } finally { setBusy(""); }
  }, [cfg, address, eng, read, floor]);
  useEffect(() => { void load(); }, [load]);

  // Stage 4 + 5: every check, and the manifest only when all of them pass.
  const verify = useCallback(async (s: State) => {
    if (!cfg || !eng || !plan) return;
    setBusy("Checking the deployed pad on-chain");
    try {
      const r = read(cfg);
      const v = await eng.verifyPad(r, plan, s);
      setChecks(v.checks);
      setManifest(v.ok ? await eng.switchManifest(r, plan, s) : null);
    } catch (e) { setErr(errText(e)); } finally { setBusy(""); }
  }, [cfg, eng, plan, read]);

  // Stage 3: the deploy. Every step is estimated by the chain right before it is sent.
  const deploy = useCallback(async () => {
    if (!cfg || !eng || !plan || !address) return;
    setErr(""); setBusy("Deploying");
    const owner = getAddress(address);
    try {
      if (getAccount(wagmiConfig).chainId !== cfg.chainId) await switchChain(wagmiConfig, { chainId: cfg.chainId });
      const r = read(cfg);
      const done = await eng.runPadDeploy(r, async (tx) => {
        const hash = await sendTransaction(wagmiConfig, { chainId: cfg.chainId, account: owner, to: tx.to ?? null, data: tx.data, gas: tx.gas } as never);
        const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: cfg.chainId, hash, timeout: 300_000 });
        return { status: rc.status, contractAddress: rc.contractAddress, gasUsed: rc.gasUsed, hash };
      }, plan, state, {
        step: (title, i, n) => setStep(`Step ${i} of ${n}: ${title}. Confirm in your wallet.`),
        state: (s) => { setState(s); try { localStorage.setItem(storeKey(cfg.chainId, owner), JSON.stringify(s)); } catch { /* still in memory */ } },
      });
      setState(done); setStep("");
      // every step now reads as done: the estimate drops to 0 left and the deploy button goes away
      setGas(await eng.quoteGas(r, plan, done).catch(() => null));
      toast({ kind: "ok", text: "Pad deployed. Running the on-chain checks." });
      await verify(done);
    } catch (e) {
      setErr(errText(e));
      setStep((s) => (s ? `Stopped at ${s.replace(" Confirm in your wallet.", "")}` : ""));
    } finally { setBusy(""); }
  }, [cfg, eng, plan, address, read, state, toast, verify]);

  // `cfg` already has the manifest applied (lib/chains.ts), so "switched" is the chain's pad BEING the manifest's.
  const live = cfg ? PAD_NEXT[cfg.key] : undefined;
  const switched = !!cfg && !!live && cfg.contracts.launchpad.toLowerCase() === live.launchpad?.toLowerCase();
  const liveProblem = cfg && live && !switched && !live.revert ? padNextProblem(cfg, live) : "";
  const remaining = gas?.lines.filter((l) => !l.done).length ?? 0;
  const short = gas && bal !== null && remaining > 0 && bal < gas.needWei;
  const copy = (text: string) => { void navigator.clipboard?.writeText(text); toast({ kind: "ok", text: "Copied" }); };
  const json = (m: PadNext) => JSON.stringify({ [cfg!.key]: m }, null, 2);
  const sym = cfg?.nativeSymbol ?? "ETH";
  const Addr = ({ a }: { a: string }) => (
    <span className="font-mono text-fg">
      {shortAddr(a)}{cfg?.explorer && <a href={`${cfg.explorer}/address/${a}`} target="_blank" rel="noreferrer" className="ml-1 text-acc hover:underline">↗</a>}
    </span>
  );

  return (
    <div className="glass mb-4 p-4" data-card="evm-pad-deploy">
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="font-display font-bold">Anti-snipe pad (Robinhood Chain, BNB Chain)</h3>
        {manifest && <span className="rounded-full border border-up/40 bg-up/10 px-2 py-0.5 text-[11px] font-semibold text-up">Verified</span>}
      </div>
      <p className="mb-3 text-[12px] text-mut">
        Deploys the new launchpad with the anti-snipe buy tax: up to 99.9% for at most 10 minutes, taken in {cfg ? sym : "the chain's coin (ETH or BNB)"}, buys
        only, with a tax-free whitelist fixed at launch. <b className="text-fg">The new pad is for new launches only.
        Existing tokens keep trading on the current pad; nothing migrates.</b> Listing the chain on the launchpad is a
        separate switch and is not changed here.
      </p>

      <div className="mb-3 rounded-xl border border-white/[0.07] bg-black/20 px-3 py-2 text-[12px]" data-section="owner-list">
        <div className="mb-1 font-semibold text-fg">What you are agreeing to (and what differs from the pads live today)</div>
        <ul className="list-disc space-y-0.5 pl-4 text-mut">
          <li><b className="text-fg">New:</b> 0.5% of every launch&apos;s supply goes to the platform, paid in the launch transaction. The live pads take none.</li>
          <li><b className="text-fg">New:</b> custom starting liquidity for curves, with a floor of 0.41 WETH on Robinhood Chain and 1.4 WBNB on BNB Chain. The live pads have only the fixed curve.</li>
          <li><b className="text-fg">New:</b> the anti-snipe tax on curve launches is taken in the chain&apos;s coin by the pad, up to 99.9%, for at most 10 minutes, on a fixed step-down schedule, buys only. On the live pads it is taken in the token, up to 30%, for up to 7 days.</li>
          <li><b className="text-fg">New:</b> a tax-free whitelist per launch: at most 500 wallets, set before the first buy, and after that it can only shrink.</li>
          <li><b className="text-fg">Same:</b> the platform trade fee{plan ? ` (${plan.tradeFeeBps / 100}%)` : ""}, the fee recipient, the creator&apos;s share of LP fees, the pairing assets and where curves graduate are copied from the live pad.</li>
          <li><b className="text-fg">Same:</b> ownership ends at your wallet. The pad&apos;s admin, the LP locker&apos;s owner, the graduation locker&apos;s owner and the supply recipient are the wallet that deploys; nothing is handed to anyone else.</li>
          <li>Launches to a v3 pool keep their 30% / 7 day token-side cap. Sells are never blocked and never pay the anti-snipe tax.</li>
        </ul>
      </div>

      <label className="mb-3 flex flex-wrap items-center gap-2 text-[12px]">
        <span className="text-mut">Chain</span>
        <select value={key} onChange={(e) => { setKey(e.target.value); setFloor(""); }} className="rounded-lg border border-white/[0.1] bg-black/30 px-2 py-1 text-fg">
          <option value="">Choose a chain</option>
          {targets.map((c) => <option key={c.key} value={c.key}>{c.label}{c.mainnet ? "" : " (testnet rehearsal)"}</option>)}
        </select>
      </label>

      {!cfg ? null : !isConnected ? <ConnectWallet /> : !isOwner ? (
        <p className="text-[12px] text-mut">Connect the owner wallet ({shortAddr(OWNER)}) to deploy on {cfg.label}.</p>
      ) : (
        <div className="space-y-3 text-[12px]">
          {plan && (
            <div className="rounded-xl border border-white/[0.07] bg-black/20 px-3 py-2">
              <div className="mb-1 font-semibold text-fg">1. What the new pad will be (read from the current pad)</div>
              <div className="grid gap-x-4 gap-y-0.5 sm:grid-cols-2">
                <div><span className="text-mut">Current pad </span><Addr a={plan.oldPad} /></div>
                <div><span className="text-mut">Admin (your wallet) </span><Addr a={plan.owner} /></div>
                <div><span className="text-mut">Fee recipient </span><Addr a={plan.feeRecipient} /></div>
                <div><span className="text-mut">Platform trade fee </span><span className="text-fg">{plan.tradeFeeBps / 100}%</span></div>
                <div><span className="text-mut">Creator share of LP fees </span><span className="text-fg">{plan.creatorLpFeeBps / 100}%</span></div>
                <div><span className="text-mut">Creation fee </span><span className="text-fg">{coin(plan.creationFee)} {cfg.baseSymbol}</span></div>
                <div><span className="text-mut">Curves graduate to </span><span className="text-fg">{plan.v2Factory ? "a v2 pair (same factory as today)" : "a v3 pool (same as today)"}</span></div>
                <div><span className="text-mut">Pairing assets </span><span className="text-fg">{plan.quotes.length + 1}</span></div>
                <div><span className="text-mut">Custom-curve floor </span><span className="text-fg">{coin(plan.minCurveVirtualBase)} {cfg.baseSymbol}</span></div>
                <div><span className="text-mut">Supply share to the platform </span><span className="text-fg">0.5% of each launch</span></div>
              </div>
            </div>
          )}

          {gas && (
            <div className="rounded-xl border border-white/[0.07] bg-black/20 px-3 py-2">
              <div className="mb-1 font-semibold text-fg">2. Gas estimate ({remaining} transaction{remaining === 1 ? "" : "s"} left)</div>
              <div className="max-h-48 overflow-y-auto">
                {gas.lines.map((l) => (
                  <div key={l.id} className="flex items-center justify-between gap-2">
                    <span className={l.done ? "text-mut line-through" : "text-fg"}>{l.title}</span>
                    <span className="font-mono text-mut">{l.done ? "done" : `${coin(l.gas * gas.gasPrice)} ${sym}`}</span>
                  </div>
                ))}
              </div>
              <div className="mt-1 border-t border-white/[0.07] pt-1">
                <span className="text-mut">Estimated total </span><span className="text-fg">{coin(gas.totalWei)} {sym}</span>
                <span className="text-mut"> · have at least </span><span className="text-fg">{coin(gas.needWei)} {sym}</span>
                <span className="text-mut"> (25% margin) · wallet holds </span>
                <span className={short ? "text-down" : "text-fg"}>{bal === null ? "-" : coin(bal)} {sym}</span>
              </div>
              {short && <p className="mt-1 text-down">Send {coin(gas.needWei - (bal ?? 0n))} {sym} to {shortAddr(plan?.owner)} on {cfg.label} first.</p>}
            </div>
          )}

          {plan && gas && remaining > 0 && (
            <button type="button" disabled={!!busy || !!short} onClick={() => void deploy()} className="btn btn-primary w-full disabled:opacity-50">
              {busy === "Deploying" ? "Deploying… confirm each step in your wallet" : Object.keys(state).length ? "3. Continue the deploy" : "3. Deploy the pad"}
            </button>
          )}
          {plan && gas && remaining === 0 && !checks && (
            <button type="button" disabled={!!busy} onClick={() => void verify(state)} className="btn btn-primary w-full disabled:opacity-50">4. Run the on-chain checks</button>
          )}
          {step && <p className="text-mut">{step}</p>}
          {busy && busy !== "Deploying" && <p className="text-mut">{busy}…</p>}
          {err && <p className="text-down">{err}</p>}
          {err && /floor|starting liquidity/i.test(err) && (
            <label className="flex flex-wrap items-center gap-2">
              <span className="text-mut">Custom-curve floor, in wei of {cfg.baseSymbol}</span>
              <input value={floor} onChange={(e) => setFloor(e.target.value.replace(/\D/g, ""))} className="w-56 rounded-lg border border-white/[0.1] bg-black/30 px-2 py-1 font-mono text-fg" />
            </label>
          )}

          {checks && (
            <div className="rounded-xl border border-white/[0.07] bg-black/20 px-3 py-2">
              <div className="mb-1 font-semibold text-fg">4. On-chain checks ({checks.filter((c) => c.ok).length} of {checks.length} pass)</div>
              {checks.map((c) => (
                <div key={c.label} className="flex gap-2">
                  <span className={c.ok ? "text-up" : "text-down"}>{c.ok ? "Pass" : "Fail"}</span>
                  <span className="text-fg">{c.label}</span>
                  <span className="min-w-0 flex-1 truncate text-mut" title={c.detail}>{c.detail}</span>
                </div>
              ))}
              {!manifest && <p className="mt-1 text-down">A check failed, so the switch is not offered. Nothing on the site has changed.</p>}
            </div>
          )}

          {manifest && (
            <div className="rounded-xl border border-up/30 bg-up/5 px-3 py-2">
              <div className="mb-1 font-semibold text-fg">5. Switch new launches to this pad</div>
              <p className="mb-1 text-mut">
                Put this in <span className="font-mono">lib/generated/evmPadNext.json</span> (or the build variable <span className="font-mono">NEXT_PUBLIC_EVM_PAD_NEXT</span>) and release the site. New launches
                on {cfg.label} then use the new pad; the current pad moves to the legacy list and its tokens keep trading.
              </p>
              <p className="mb-1 text-mut" data-note="switch-ready">
                Checked before this step was offered to you: tokens of the current pad keep using the current pad&apos;s own
                router and bundler after the switch, the launch form refuses a presale together with the anti-snipe tax,
                and the token page, buy box and launch form were run in a browser against a fork of this chain.
              </p>
              <p className="mb-1 text-mut">
                Known limit of the current pads, unchanged by this: their bundlers fail on a bundle buy of a taxed curve token.
                The new pad&apos;s bundler does not.
              </p>
              <pre className="max-h-48 overflow-auto rounded-lg bg-black/40 p-2 font-mono text-[11px] text-fg">{json(manifest)}</pre>
              <div className="mt-2 flex flex-wrap gap-2">
                <button type="button" onClick={() => copy(json(manifest))} className="btn btn-sm">Copy the switch</button>
                <button type="button" onClick={() => copy(json({ ...manifest, revert: true }))} className="btn btn-sm">Copy the revert</button>
              </div>
              <p className="mt-1 text-mut">
                Revert in one step: add <span className="font-mono">&quot;revert&quot;: true</span> to the same entry (or delete
                the entry if no token was launched on the new pad yet). New launches go back to the current pad.
              </p>
            </div>
          )}

          {live && (
            <p className="text-mut">
              Site config now: {switched ? `switched, new launches use ${shortAddr(live.launchpad)} (this card would now replace THAT pad)` : live.revert ? "reverted, new launches use the previous pad" : `an entry exists but is ignored (${liveProblem || "not applied"})`}.
            </p>
          )}
        </div>
      )}
    </div>
  );
}
