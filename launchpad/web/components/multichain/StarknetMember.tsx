"use client";
// Token page, a multi-chain route's STARKNET member (lib/multichain/starknet.ts). Everyone sees whether it is safe: the
// copy is read from Starknet and checked (Hyperlane's declared synthetic class, no owner, the mailbox's default security
// module and fee hook, exactly the route's routers, and no more copies than are locked on home). The creator runs the
// Starknet step of the rollout here, FIRST: turn it on (one multicall from the Starknet account the plan names). Anyone
// moves tokens in (to their Starknet wallet) or out (paying Starknet's flat protocol fee in STRK). No pool of its own:
// trading on Starknet comes with UniPad's home-priced (oracle-anchored) pool, designed by the keeper session; a Starknet
// pool step in a saved rollout is marked skipped.
import { useCallback, useEffect, useRef, useState } from "react";
import { erc20Abi, formatUnits, parseUnits, type Address } from "viem";
import { readContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { useToast } from "@/components/Toast";
import { explainTradeError } from "@/lib/client/tradeErrors";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { StarknetConnect } from "@/components/starknet/StarknetConnect";
import { fromBytes32, toBytes32, type RouteSpec } from "@/lib/multichain/core";
import { nextAction, setPool, setStep, type Rollout } from "@/lib/multichain/rollout";
import {
  checkStarknetMember, copySetupCalls, moveOutCalls, normSn, planCopy, starknetNetOf, starknetRouter, type StarknetMemberRead,
} from "@/lib/multichain/starknet";
import { deliveredOnStarknet, quoteOut, readStarknetMember, sendStarknet, snBalance } from "@/lib/client/multichainStarknet";
import { hubChain, moveTokens } from "@/lib/client/multichain";
import { visibleInterval } from "@/lib/client/visibleInterval";
import { StarknetMarketSetup } from "@/components/multichain/StarknetMarketSetup";
import { FAST_ORIGINS } from "@/lib/multichain/starknetRelay";
import { withBase } from "@/lib/basePath";

const isRejection = (e: unknown) => /reject|denied|cancel|abort/i.test(String((e as Error)?.message));
const fmt = (v: bigint | null | undefined, d: number) => (v == null ? "-" : Number(formatUnits(v, d)).toLocaleString("en-US", { maximumFractionDigits: 4 }));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The Starknet member of `spec`, if it has one: its domain, copy address and network config. */
export function starknetMemberOf(spec: RouteSpec) {
  const m = spec.ext.find((x) => !!starknetNetOf(x.domain));
  if (!m) return null;
  return { domain: m.domain, copy: normSn(m.router), net: starknetNetOf(m.domain)! };
}

export function StarknetMember(p: {
  spec: RouteSpec; homeChainId: number; routers: Record<number, Address> | null; live: number[];
  evmAddress?: Address; manager: boolean; onVerified: (ok: boolean | null) => void;
  rollout: Rollout | null; saveRo: (f: (r: Rollout) => Rollout) => void; locked: bigint | null;
}) {
  const toast = useToast();
  const m = starknetMemberOf(p.spec)!;
  const net = m.net;
  const { conn, address: snAddress } = useStarknetWallet();
  const [read, setRead] = useState<StarknetMemberRead | null | undefined>(undefined);
  const [problems, setProblems] = useState<string[] | null>(null);
  const [myBal, setMyBal] = useState<bigint | null>(null);
  const [busy, setBusy] = useState("");
  const [amount, setAmount] = useState("");
  const [dir, setDir] = useState<"in" | "out">("in");
  const [evmSide, setEvmSide] = useState<number>(p.spec.home);
  const [moves, setMoves] = useState<{ id: string; label: string; state: "transit" | "done" | "slow"; href: string }[]>([]);
  const running = useRef(false);
  const planned = p.rollout?.starknet ?? null;
  const act = p.rollout ? nextAction(p.rollout) : null;
  const myTurn = !!act && act.domain === m.domain;
  const { onVerified } = p;
  // the panel hands a new saveRo / rollout every render: read them through refs so `load` (≈15 Starknet reads) only
  // re-runs when what it reads changes
  const saveRef = useRef(p.saveRo);
  saveRef.current = p.saveRo;
  const saveRo = useCallback((f: (r: Rollout) => Rollout) => saveRef.current(f), []);
  const hasRollout = !!p.rollout;
  const decimals = p.spec.decimals;
  const name = (d: number) => hubChain(d)?.name ?? `Chain ${d}`;
  const homeLive = p.live.includes(p.spec.home);

  const load = useCallback(async () => {
    const r = await readStarknetMember(net.net, m.copy, p.spec.evm).catch(() => undefined);
    if (r === undefined) { setProblems(null); onVerified(null); return; } // unread: claim nothing
    setRead(r);
    // copies that may exist on Starknet: none before home is on; after, home's lock minus every other chain's copies
    let maxSupply: bigint | null = 0n;
    if (homeLive) {
      const others = await Promise.all(p.live.filter((d) => d !== p.spec.home && p.routers?.[d]).map((d) =>
        readContract(wagmiConfig, { chainId: d, address: p.routers![d], abi: erc20Abi, functionName: "totalSupply" }).catch(() => null)));
      const locked = p.locked;
      maxSupply = locked == null || others.some((x) => x == null) ? null : locked - others.reduce<bigint>((acc, x) => acc + (x ?? 0n), 0n);
    }
    const probs = p.routers ? checkStarknetMember(r, { net: net.net, home: p.spec.home, homeToken: p.spec.homeToken, name: p.spec.name, symbol: p.spec.symbol, decimals, routers: Object.fromEntries(p.spec.evm.map((d) => [d, p.routers![d]])), maxSupply }) : null;
    setProblems(probs);
    onVerified(probs ? probs.length === 0 : null);
    if (snAddress) setMyBal(await snBalance(net.net, m.copy, snAddress).catch(() => null));
    // fold the chain into the creator's saved rollout: live = deployed and checked; no pool of its own (see top)
    if (hasRollout) {
      saveRo((x) => {
        let n = x;
        const st = n.steps.find((s) => s.domain === m.domain);
        if (probs && probs.length === 0 && st?.state !== "live") n = setStep(n, m.domain, { state: "live", error: undefined });
        if (st?.pool && st.pool.state !== "skipped") n = setPool(n, m.domain, { state: "skipped" });
        return n;
      });
    }
  }, [net, m.copy, m.domain, p.spec, p.live.join(","), p.routers, p.locked, homeLive, hasRollout, snAddress, onVerified, saveRo]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { void load(); const id = visibleInterval(() => void load(), 15_000); return () => clearInterval(id); }, [load]);

  const plannedHere = !!planned && !!snAddress && BigInt(snAddress) === BigInt(planned.account);

  async function turnOn() {
    if (!conn || !planned || !p.routers || running.current) return;
    running.current = true;
    try {
      // a Uni stock's copy is built with its S- names (planCopy -> starknetCopyMeta); the spec keeps the Arc names
      const plan = planCopy(net.net, { home: p.spec.home, homeToken: p.spec.homeToken, deployer: p.spec.deployer, name: p.spec.name, symbol: p.spec.symbol, decimals, evm: p.spec.evm }, planned.account, planned.nonce);
      if (BigInt(plan.address) !== BigInt(m.copy)) throw new Error("This plan doesn't match the route's Starknet address.");
      setBusy("Confirm in your Starknet wallet…");
      saveRo((x) => setStep(x, m.domain, { state: "sending", error: undefined }));
      const tx = await sendStarknet(conn, copySetupCalls(plan, p.spec.home, Object.fromEntries(p.spec.evm.map((d) => [d, p.routers![d]]))));
      saveRo((x) => setStep(x, m.domain, { state: "live", tx }));
      toast({ kind: "ok", text: "The Starknet copy is on, ownerless" });
    } catch (e) {
      const msg = isRejection(e) ? "you declined it in the wallet" : (e as Error).message;
      saveRo((x) => setStep(x, m.domain, { state: "failed", error: msg }));
      if (!isRejection(e)) toast({ kind: "err", text: msg });
    } finally { running.current = false; setBusy(""); void load(); }
  }

  async function waitIn(messageId: string) {
    const end = Date.now() + 30 * 60_000;
    while (Date.now() < end) {
      if (await deliveredOnStarknet(net.net, messageId).catch(() => false)) return true;
      await sleep(1_500);
    }
    return false;
  }

  const raw = (() => { try { return amount.trim() ? parseUnits(amount.trim(), decimals) : 0n; } catch { return 0n; } })();
  const liveEvm = p.live;
  const side = liveEvm.includes(evmSide) ? evmSide : liveEvm[0] ?? p.spec.home;
  const ok = problems !== null && problems.length === 0;

  async function move() {
    if (raw <= 0n || !ok || running.current) return;
    running.current = true;
    try {
      if (dir === "in") {
        if (!p.evmAddress || !p.routers || !snAddress) throw new Error("Connect both wallets.");
        const r = await moveTokens({ spec: p.spec, routers: p.routers, from: side, to: m.domain, amount: raw, account: p.evmAddress, recipient: starknetRouter(snAddress), onStage: setBusy });
        const id = r.messageId;
        // fast lane: UniPad delivers it the moment both validators signed (Hyperlane's relayer stays the fallback)
        if (FAST_ORIGINS[side]) void fetch(withBase("/api/multichain/starknet/relay"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ origin: side, tx: r.hash }) }).catch(() => {});
        if (id) {
          setMoves((x) => [{ id, label: `${amount} → Starknet`, state: "transit" as const, href: `https://explorer.hyperlane.xyz/message/${id}` }, ...x].slice(0, 5));
          void waitIn(id).then((d) => setMoves((x) => x.map((y) => (y.id === id ? { ...y, state: d ? "done" : "slow" } : y))));
        }
      } else {
        if (!conn || !p.evmAddress) throw new Error("Connect both wallets.");
        const fee = await quoteOut(net.net, m.copy, side);
        const strkBal = await snBalance(net.net, net.strk, snAddress);
        if (strkBal < fee) throw new Error(`Moving out of Starknet costs ${fmt(fee, 18)} STRK (Hyperlane's fee); you have ${fmt(strkBal, 18)}.`);
        setBusy("Confirm in your Starknet wallet…");
        const tx = await sendStarknet(conn, moveOutCalls(net.net, m.copy, side, toBytes32(p.evmAddress), raw, fee));
        setMoves((x) => [{ id: tx, label: `${amount} → ${name(side)}`, state: "transit" as const, href: `https://explorer.hyperlane.xyz/?search=${tx}` }, ...x].slice(0, 5));
        // delivery on the EVM side: Hyperlane's explorer tracks it from the Starknet transaction
      }
      setAmount("");
      void load();
    } catch (e) {
      if (!isRejection(e)) toast({ kind: "err", text: (e as Error).message ?? explainTradeError(e) });
    } finally { running.current = false; setBusy(""); }
  }

  const step = p.rollout?.steps.find((s) => s.domain === m.domain);
  return (
    <div id="mc-starknet" className="space-y-2 text-[11px]" data-testid="starknet-member">
      <div className="flex items-center justify-between">
        <span className="font-semibold">{net.name}</span>
        <a href={`${net.explorer}/contract/${m.copy}`} target="_blank" rel="noreferrer" className="font-mono text-mut">{m.copy.slice(0, 8)}…{m.copy.slice(-4)} ↗</a>
      </div>
      {problems === null ? <p className="text-mut">Reading the Starknet copy…</p>
        : read === null ? <p className="text-mut">Not on Starknet yet.</p>
        : ok ? <p className="text-up">Checked on Starknet: Hyperlane&apos;s own synthetic, no owner, the security module this route needs, only this route&apos;s chains, no more copies than are locked on {name(p.spec.home)}.</p>
        : <ul role="alert" className="list-disc pl-4 text-warn">{problems.map((x) => <li key={x}>{x}</li>)}</ul>}

      {p.manager && step && (
        <div className="space-y-1.5 rounded-lg border border-acc/20 bg-acc/[0.04] p-2">
          <StarknetConnect compact />
          {planned && <p className="text-mut">Planned from Starknet account <span className="font-mono">{planned.account.slice(0, 8)}…{planned.account.slice(-4)}</span>{snAddress && !plannedHere ? ": connect that account to continue." : "."}</p>}
          {myTurn && act!.kind === "route" && (
            <button type="button" className="btn-primary w-full" disabled={!!busy || !plannedHere || !p.routers} onClick={() => void turnOn()}>
              {busy || "Turn on Starknet (one signature: deploy, connect, lock)"}
            </button>
          )}
          {step.error && <p className="text-warn">{step.error}</p>}
          <p className="text-mut">The copy is deployed, connected to the route&apos;s chains and made ownerless in one Starknet transaction (≈0.25 STRK). Trading on Starknet comes with UniPad&apos;s home-priced pool.</p>
        </div>
      )}

      {ok && homeLive && (
        <StarknetMarketSetup net={net.net} home={p.spec.home} token={fromBytes32(p.spec.homeToken)} copy={m.copy} manager={p.manager} evmAddress={p.evmAddress} snAddress={snAddress ?? undefined} />
      )}

      {ok && liveEvm.length > 0 && (
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center gap-1.5">
            <button type="button" className={`chip ${dir === "in" ? "border-acc/40 bg-acc/10 text-acc" : ""}`} onClick={() => setDir("in")}>To Starknet</button>
            <button type="button" className={`chip ${dir === "out" ? "border-acc/40 bg-acc/10 text-acc" : ""}`} onClick={() => setDir("out")}>From Starknet</button>
            <select aria-label={dir === "in" ? "From chain" : "To chain"} value={side} onChange={(e) => setEvmSide(Number(e.target.value))} className="input py-1 text-xs">
              {liveEvm.map((d) => <option key={d} value={d}>{dir === "in" ? "from" : "to"} {name(d)}</option>)}
            </select>
            {!snAddress && <StarknetConnect compact />}
          </div>
          <div className="flex gap-1.5">
            <input className="input flex-1 font-mono" inputMode="decimal" placeholder="0.0" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label={`${p.spec.symbol} to move`} />
            <button type="button" className="btn-primary px-3" disabled={raw <= 0n || !!busy || !snAddress || !p.evmAddress || (dir === "out" && myBal !== null && raw > myBal)} onClick={() => void move()}>
              {busy || "Move"}
            </button>
          </div>
          <p className="text-mut">On Starknet: {fmt(myBal, decimals)} {p.spec.symbol}. {dir === "out" ? "Leaving Starknet pays Hyperlane's flat fee (about 10 STRK, read at send time)." : "Arrives in about a minute."}</p>
          {moves.map((x) => (
            <div key={x.id} className="flex justify-between"><span className="text-mut">{x.label}</span>
              <a href={x.href} target="_blank" rel="noreferrer" className={x.state === "done" ? "text-up" : "text-acc"}>{x.state === "done" ? "arrived ✓" : x.state === "slow" ? "still on its way ↗" : "on its way… ↗"}</a></div>
          ))}
        </div>
      )}
    </div>
  );
}
