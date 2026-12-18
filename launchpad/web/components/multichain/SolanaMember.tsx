"use client";
// Token page, a multi-chain route's SOLANA member (lib/multichain/solana.ts). Everyone sees whether it is safe: the
// program is read from Solana and checked (pinned code, no upgrade authority, no owner, exactly the route's routers, only
// the program can mint, and no more copies than are locked on home). The creator runs the Solana step of the rollout
// here, with a Solana wallet, FIRST: turn it on (≈2.09 SOL of rent, from the browser that planned it). Then anyone moves
// tokens in (to their Solana wallet) or out. No pool of its own: trading on Solana comes with UniPad's home-priced
// (oracle-anchored) pool, designed by the keeper session; a Solana pool step in a saved rollout is marked skipped.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { erc20Abi, formatUnits, parseUnits, type Address, type Hex } from "viem";
import { readContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import type { Address as SolAddress } from "@solana/kit";
import { useToast } from "@/components/Toast";
import { withBase } from "@/lib/basePath";
import { explainTradeError } from "@/lib/client/tradeErrors";
import { solRpc, type SolRpc } from "@/lib/sol/padSol";
import { useSolanaWallet, walletSign } from "@/lib/sol/wallet";
import { SolConnectList, shortSol } from "@/components/sol/SolWallet";
import { SolanaMarketTrade } from "@/components/multichain/SolanaMarketTrade";
import { MARKET_PROGRAM } from "@/lib/multichain/solanaMarket";
import type { HubNet, RouteSpec } from "@/lib/multichain/core";
import { nextAction, setPool, setStep, type Rollout } from "@/lib/multichain/rollout";
import {
  SOLANA_WARP, SYNTHETIC_SO, isSolanaDomain, keyBytes, keyFromBytes, localDecimals, maxToSolana, solanaCanSendTo, solanaMembers, solanaSetupCost, solanaStep, unhex, warpPdas, hex,
} from "@/lib/multichain/solana";
import {
  closeOwnProgram, deliveredOnSolana, forgetMemberKeys, loadKeys, loadMemberKeys, moveFromSolana, pinnedProgram, readSolanaMember, runSolanaSetup, solanaBalance, type SolanaMemberRead,
} from "@/lib/client/multichainSolana";
import { deliveredOn, hubChain, moveTokens, quoteMove } from "@/lib/client/multichain";
import { visibleInterval } from "@/lib/client/visibleInterval";

const rpcs = new Map<string, SolRpc>();
const rpcOf = (url: string) => { let r = rpcs.get(url); if (!r) { r = solRpc(url); rpcs.set(url, r); } return r; };
const isRejection = (e: unknown) => /reject|denied|cancel/i.test(String((e as Error)?.message));
const sol = (l: bigint | null | undefined) => (l == null ? "-" : (Number(l) / 1e9).toLocaleString("en-US", { maximumFractionDigits: 4 }));

/** The Solana member of `spec`, if it has one: its domain, program and cluster config. */
export function solanaMemberOf(spec: RouteSpec): { domain: number; program: SolAddress; net: (typeof SOLANA_WARP)[HubNet] } | null {
  const m = spec.ext.find((x) => isSolanaDomain(x.domain));
  if (!m) return null;
  const net = Object.values(SOLANA_WARP).find((n) => n.domain === m.domain)!;
  return { domain: m.domain, program: keyFromBytes(unhex(m.router)), net };
}

type Move = { id: string; label: string; check: () => Promise<boolean>; state: "transit" | "done" | "slow"; messageId: string };

export function SolanaMember(p: {
  spec: RouteSpec; homeChainId: number; token: string; routers: Record<number, Address> | null; live: number[];
  evmAddress?: Address; manager: boolean; onVerified: (ok: boolean | null) => void;
  rollout: Rollout | null; saveRo: (f: (r: Rollout) => Rollout) => void; locked: bigint | null; onReplan: () => Promise<void>;
}) {
  const toast = useToast();
  const m = solanaMemberOf(p.spec)!;
  const net = m.net;
  const hubNet: HubNet = net.net;
  const rpc = rpcOf(net.rpcUrl);
  const w = useSolanaWallet(net.walletChain);
  const [read, setRead] = useState<SolanaMemberRead | null>(null);
  const [mint, setMint] = useState<SolAddress | null>(null);
  const [bal, setBal] = useState<bigint | null>(null);
  const [busy, setBusy] = useState("");
  const [frontRun, setFrontRun] = useState(false);
  const [dir, setDir] = useState<"in" | "out">("in");
  const [evmSide, setEvmSide] = useState<number>(p.homeChainId);
  const [amount, setAmount] = useState("");
  const [fee, setFee] = useState<bigint | null>(null);
  const [moves, setMoves] = useState<Move[]>([]);
  const keys = useMemo(() => (p.manager ? loadMemberKeys(hubNet, p.homeChainId, p.token) : null), [p.manager, hubNet, p.homeChainId, p.token, m.program]); // eslint-disable-line react-hooks/exhaustive-deps
  const members = useMemo(() => (p.routers ? solanaMembers(p.spec, p.routers) : null), [p.spec, p.routers]);
  const step = solanaStep(p.spec.decimals);
  const ldec = localDecimals(p.spec.decimals);
  const homeLive = p.live.includes(p.spec.home);
  // nothing may exist on Solana before home is on; afterwards no more than is locked there minus the other chains'
  // copies. Unknown (a read failed) = not verified: the check fails closed.
  const [capKnown, setCapKnown] = useState(true);
  const verified = !!read && read.problems.length === 0 && capKnown;
  const deployed = !!read?.snapshot.program;
  const roStep = p.rollout?.steps.find((s) => s.domain === m.domain) ?? null;
  const act = p.rollout ? nextAction(p.rollout) : null;
  const myAct = act && act.domain === m.domain ? act : null;
  const { onVerified } = p;
  // the panel's saver is a new function every render: hold the latest without making `load` change with it
  const saveRef = useRef(p.saveRo);
  saveRef.current = p.saveRo;
  const saveRo = useCallback((f: (r: Rollout) => Rollout) => saveRef.current(f), []);

  const load = useCallback(async () => {
    if (!members) return;
    const pdas = await warpPdas(m.program, net.mailbox);
    setMint(pdas.mint);
    let supplyCap: bigint | undefined = 0n;
    if (homeLive) {
      const remotes = p.live.filter((d) => d !== p.spec.home && p.spec.evm.includes(d) && p.routers?.[d]);
      const others = await Promise.all(remotes.map((d) => readContract(wagmiConfig, { chainId: d, address: p.routers![d], abi: erc20Abi, functionName: "totalSupply" }).catch(() => null)));
      if (p.locked == null || others.some((x) => x == null)) supplyCap = undefined;
      else {
        const free = p.locked - others.reduce<bigint>((sum, x) => sum + (x ?? 0n), 0n);
        supplyCap = free > 0n ? free / step : 0n;
      }
    }
    setCapKnown(supplyCap !== undefined);
    const r = await readSolanaMember(rpc, { net, program: m.program, pdas, name: p.spec.name, symbol: p.spec.symbol, evmDecimals: p.spec.decimals, members }, { supplyCap }).catch(() => null);
    if (!r) return;
    setRead(r);
    const ok = r.problems.length === 0 && supplyCap !== undefined;
    onVerified(ok);
    if (ok) forgetMemberKeys(hubNet, p.homeChainId, p.token); // immutable now: the page keys control nothing
    setBal(w.address ? await solanaBalance(rpc, pdas.mint, w.address).catch(() => null) : null);
    // fold what Solana shows into the creator's saved rollout (the chain is the truth)
    saveRo((ro) => {
      const s = ro.steps.find((x) => x.domain === m.domain);
      if (!s) return ro;
      let next = ro;
      if (ok && s.state !== "live") next = setStep(next, m.domain, { state: "live", error: undefined });
      if (s.pool && s.pool.state !== "skipped") next = setPool(next, m.domain, { state: "skipped" }); // no own pool on Solana (see top)
      return next;
    });
  }, [members, m.program, m.domain, net, rpc, p.spec, hubNet, p.homeChainId, p.token, w.address, homeLive, p.live.join(","), p.locked, p.routers, onVerified, saveRo]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void load(); const id = visibleInterval(() => void load(), 15_000); return () => clearInterval(id); }, [load]);

  const signer = () => {
    const s = w.capture();
    return { address: s.address, sign: (txs: Parameters<typeof walletSign>[2]) => walletSign(s, net.walletChain, txs) };
  };

  // ── the creator's Solana steps ──
  async function turnOn() {
    if (!keys || !members) return;
    setBusy("Starting…");
    setFrontRun(false);
    saveRo((ro) => setStep(ro, m.domain, { state: "sending", error: undefined }));
    try {
      const bytes = await pinnedProgram(async () => new Uint8Array(await (await fetch(withBase(`/hyperlane/${SYNTHETIC_SO.file}`))).arrayBuffer()));
      await runSolanaSetup({
        rpc, net, signer: signer(), keys: await loadKeys(keys), program: bytes,
        name: p.spec.name, symbol: p.spec.symbol, evmDecimals: p.spec.decimals, members, onProgress: (x) => setBusy(x.text),
      });
      toast({ kind: "ok", text: `$${p.spec.symbol} is set up on Solana` });
    } catch (e) {
      const msg = (e as Error)?.message ?? String(e);
      if (/initialized this program first/.test(msg)) setFrontRun(true);
      saveRo((ro) => setStep(ro, m.domain, { state: "failed", error: isRejection(e) ? "you declined it in the wallet" : msg }));
      if (!isRejection(e)) toast({ kind: "err", text: msg });
    } finally { setBusy(""); void load(); }
  }

  async function closeAndReplan() {
    setBusy("Closing the program…");
    try {
      await closeOwnProgram(rpc, signer(), m.program, net.mailbox);
      forgetMemberKeys(hubNet, p.homeChainId, p.token);
      await p.onReplan(); // a closed program id can never be deployed again: a new one, a new plan
      setFrontRun(false);
      toast({ kind: "ok", text: "Closed: its rent is back in your wallet, and Solana has a new program id. Turn it on again." });
    } catch (e) { if (!isRejection(e)) toast({ kind: "err", text: explainTradeError(e) }); }
    finally { setBusy(""); }
  }

  // ── moves: into Solana from any live EVM member; out only to the ones Solana's gas paymaster can price ──
  const evmIn = p.live.filter((d) => p.spec.evm.includes(d));
  const evmOut = evmIn.filter((d) => solanaCanSendTo(hubNet, d));
  const evmList = dir === "in" ? evmIn : evmOut;
  const evmId = evmList.includes(evmSide) ? evmSide : evmList[0] ?? p.homeChainId;
  const raw = (() => {
    try {
      if (!amount.trim()) return 0n;
      if (dir === "in") return (parseUnits(amount.trim(), p.spec.decimals) / step) * step; // whole Solana units only
      return parseUnits(amount.trim(), ldec);
    } catch { return 0n; }
  })();
  useEffect(() => {
    setFee(null);
    if (dir !== "in" || !p.routers?.[evmId] || !verified) return;
    quoteMove(evmId, m.domain, p.routers[evmId]).then(setFee).catch(() => setFee(null));
  }, [dir, evmId, p.routers, m.domain, verified]);

  function track(mv: Omit<Move, "state">) {
    setMoves((x) => [{ ...mv, state: "transit" as const }, ...x].slice(0, 5));
    void (async () => {
      const end = Date.now() + 30 * 60_000;
      while (Date.now() < end) {
        if (await mv.check().catch(() => false)) {
          setMoves((x) => x.map((y) => (y.id === mv.id ? { ...y, state: "done" } : y)));
          toast({ kind: "ok", text: `${mv.label}: arrived` });
          void load();
          return;
        }
        await new Promise((r) => setTimeout(r, 4_000));
      }
      setMoves((x) => x.map((y) => (y.id === mv.id ? { ...y, state: "slow" } : y)));
    })();
  }

  async function send() {
    if (raw <= 0n || !evmList.includes(evmId)) return;
    setBusy("send");
    try {
      if (dir === "in") {
        if (!p.evmAddress || !p.routers || !w.address) return;
        if (raw > maxToSolana(p.spec.decimals)) throw new Error("That is more than one transfer can bring to Solana.");
        const to = `0x${hex(keyBytes(w.address))}` as Hex;
        const r = await moveTokens({ spec: p.spec, routers: p.routers, from: evmId, to: m.domain, amount: raw, account: p.evmAddress, recipient: to, onStage: setBusy });
        if (r.messageId) track({ id: r.hash, label: `${amount.trim()} $${p.spec.symbol} → Solana`, messageId: r.messageId, check: () => deliveredOnSolana(rpc, net, r.messageId!) });
      } else {
        if (!p.evmAddress) return;
        const r = await moveFromSolana({ rpc, net, program: m.program, signer: signer(), destination: evmId, recipient: p.evmAddress, amount: raw });
        track({ id: r.signature, label: `${amount.trim()} $${p.spec.symbol} → ${hubChain(evmId)?.name ?? evmId}`, messageId: r.messageId, check: () => deliveredOn(evmId, r.messageId) });
      }
      setAmount("");
    } catch (e) {
      if (!isRejection(e)) toast({ kind: "err", text: (e as Error)?.message ?? explainTradeError(e) });
    } finally { setBusy(""); }
  }

  const cost = solanaSetupCost({ members: p.spec.evm.length, name: p.spec.name, symbol: p.spec.symbol });
  const name = (d: number) => hubChain(d)?.name ?? `Chain ${d}`;
  const label = !read ? "reading…" : verified ? "live, verified" : !deployed ? "not on yet" : read.problems.length === 0 && !capKnown ? "checking supply…" : "NOT safe";
  const noExit = evmIn.filter((d) => !solanaCanSendTo(hubNet, d));
  const connect = <SolConnectList w={w} title="Connect a Solana wallet" onError={(x) => toast({ kind: "err", text: x })} />;

  return (
    <div className={`space-y-2 text-[11px] ${read && deployed && !verified ? "rounded-lg border border-warn/40 bg-warn/[0.05] p-2" : ""}`} data-testid="solana-member">
      <div className="flex items-center justify-between">
        <span className="font-semibold">Solana{net.cluster === "devnet" ? " devnet" : ""}</span>
        <a href={net.explorer("address", m.program)} target="_blank" rel="noreferrer" className={verified ? "text-up" : deployed ? "text-warn" : "text-mut"}>{label} ↗</a>
      </div>
      {read && deployed && !verified && (
        <ul className="list-disc space-y-0.5 pl-4 text-warn">
          {read.problems.map((x) => <li key={x}>{x}</li>)}
          <li>Don&apos;t move tokens to Solana on this route until every point above is fixed.</li>
        </ul>
      )}
      {verified && (
        <p className="text-mut">
          {sol(read!.supply)} on Solana · Hyperlane&apos;s own program, immutable and ownerless
        </p>
      )}

      {/* the creator's Solana step: turn it on, before any EVM chain */}
      {p.manager && myAct && myAct.kind === "route" && (
        <div className="space-y-1.5 rounded-lg border border-acc/20 bg-acc/[0.04] p-2">
          {(
            <p className="text-mut">
              Solana goes first: its program id is already in this route, and no other chain is turned on until it checks out here.
              It costs ≈{sol(cost.total)} SOL (the program&apos;s rent, kept for good: nobody can close an immutable program; the program is written through a
              temporary buffer whose rent comes back in the deploy). Four wallet prompts.
            </p>
          )}
          {!w.address ? connect
            : w.wrongNetwork ? <p className="text-warn">Switch your wallet to Solana {net.cluster}.</p>
            : !keys && !deployed ? <p className="text-warn">This Solana program can only be deployed from the browser that planned the chains (its key is kept there). Open the token page in that browser.</p>
            : (
              <button type="button" className="btn-primary w-full" disabled={!!busy} onClick={() => void turnOn()}>
                {busy || (deployed ? "Finish Solana setup" : `Turn on Solana (${shortSol(w.address)})`)}
              </button>
            )}
          {roStep?.state === "failed" && roStep.error && <p className="text-warn">{roStep.error}</p>}
          {frontRun && <button type="button" className="btn-ghost btn-sm w-full" disabled={!!busy || p.live.length > 0} onClick={() => void closeAndReplan()}>Close the program, get its rent back and start Solana again</button>}
        </div>
      )}

      {/* the copy's market (one price), when one is open for it */}
      {verified && mint && MARKET_PROGRAM[hubNet] && (
        <SolanaMarketTrade rpc={rpc} program={MARKET_PROGRAM[hubNet]!} mint={mint} symbol={p.spec.symbol} signer={w.address && !w.wrongNetwork ? signer : null} onDone={() => void load()} />
      )}

      {/* moves, once Solana and at least one EVM chain are live */}
      {verified && evmIn.length > 0 && (
        <div className="space-y-1.5">
          <div className="flex gap-1">
            <button type="button" onClick={() => setDir("in")} className={`chip text-[10px] ${dir === "in" ? "border-acc/40 bg-acc/10 text-acc" : ""}`}>To Solana</button>
            <button type="button" onClick={() => setDir("out")} className={`chip text-[10px] ${dir === "out" ? "border-acc/40 bg-acc/10 text-acc" : ""}`}>From Solana</button>
            {evmList.length > 0 && (
              <select aria-label={dir === "in" ? "From chain" : "To chain"} value={evmId} onChange={(e) => setEvmSide(Number(e.target.value))} className="input ml-auto py-0.5 text-[11px]">
                {evmList.map((d) => <option key={d} value={d}>{dir === "in" ? "from " : "to "}{name(d)}</option>)}
              </select>
            )}
          </div>
          {dir === "out" && noExit.length > 0 && (
            <p className="text-mut">From Solana, tokens can&apos;t go straight to {noExit.map(name).join(" or ")} yet (Hyperlane has no gas price for it there).{evmOut.length ? " Send them to another chain of the route first." : " No other chain of this route is on yet."}</p>
          )}
          {!w.address ? connect : evmList.length > 0 && (<>
            <div className="flex gap-1.5">
              <input className="input flex-1 font-mono" inputMode="decimal" placeholder="0.0" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label={`${p.spec.symbol} to move`} />
              {dir === "out" && <button type="button" disabled={!bal} onClick={() => bal && setAmount(formatUnits(bal, ldec))} className="btn-ghost btn-sm px-3 text-[12px] disabled:opacity-40">Max</button>}
            </div>
            <div className="flex justify-between text-mut">
              <span>{dir === "in" ? `To ${shortSol(w.address)}` : `To ${p.evmAddress ? `${p.evmAddress.slice(0, 6)}…${p.evmAddress.slice(-4)}` : "your EVM wallet"}`}</span>
              <span>Solana balance {bal == null ? "-" : formatUnits(bal, ldec)}{dir === "in" && fee != null ? ` · gas ≈ ${Number(formatUnits(fee, 18)).toLocaleString("en-US", { maximumFractionDigits: 5 })} ${hubChain(evmId)?.native ?? ""}` : dir === "out" ? " · gas paid in SOL" : ""}</span>
            </div>
            {dir === "in" && ldec < p.spec.decimals && <p className="text-mut">Solana holds {ldec} decimals: amounts are rounded down to that.</p>}
            <button type="button" className="btn-primary w-full" onClick={() => void send()} disabled={!!busy || raw <= 0n || !p.evmAddress || (dir === "out" && bal !== null && raw > bal)}>
              {busy === "send" ? "Sending…" : busy || (dir === "in" ? "Move to Solana" : `Move to ${name(evmId)}`)}
            </button>
          </>)}
          {moves.map((x) => (
            <div key={x.id} className="flex items-center justify-between">
              <span className="text-mut">{x.label}</span>
              <a href={`https://explorer.hyperlane.xyz/message/${x.messageId}`} target="_blank" rel="noreferrer" className={x.state === "done" ? "text-up" : "text-acc"}>
                {x.state === "done" ? "arrived ✓" : x.state === "slow" ? "still on its way ↗" : "on its way… ↗"}
              </a>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
