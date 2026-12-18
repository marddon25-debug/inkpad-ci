"use client";
// /owner/layerzero: the platform owner deploys the ownerless UniLzFactory on each chain FROM THEIR OWN WALLET, then proves
// one real LayerZero message each way (dust, Arc -> Base -> Arc) before NEXT_PUBLIC_MULTICHAIN_LZ is switched on.
//   1. per chain: send the factory's init code to the deterministic deployer (same address everywhere; no constructor
//      arguments, every LayerZero address is a constant in its code). The page reads the chain back: code at the address,
//      the 6-chain table == lib/multichain/lzChains.ts, the route code hashes == lzCode.ts.
//   2. dust trip: deploy a throwaway 1,000,000 ULZP token on Arc, create its route on Arc (lock) and Base, send 1 ULZP to
//      Base, wait until the Base endpoint EXECUTED it, send 0.5 back, wait again, then check lock on Arc == supply on Base.
// Resumable: every step is re-read from the chain; the browser keeps only the probe token's address and the two packets.
import { useCallback, useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { erc20Abi, formatUnits, getAddress, parseUnits, type Address, type Hex } from "viem";
import { sendTransaction, waitForTransactionReceipt } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { ensureChain } from "@/lib/client/exec";
import { errText, isRejection } from "@/lib/client/walletBatch";
import { ConnectWallet } from "@/components/ConnectWallet";
import { DASH } from "@/lib/format";
import { LZ_CHAINS, DETERMINISTIC_DEPLOYER, HYPEREVM_CHAIN_ID } from "@/lib/multichain/lzChains";
import { LZ_ADAPTER_HASH, LZ_FACTORY_ADDRESS, LZ_FACTORY_INIT, LZ_FACTORY_SALT, LZ_OFT_HASH, LZ_PROBE_BYTECODE } from "@/lib/multichain/lzCode";
import { LZ_FACTORY_ABI, LZ_OFT_ABI } from "@/lib/multichain/lzAbi";
import { lzRouteAddress, lzEnabled, PLATFORM_OWNER_LZ, type LzPacket, type LzSpec } from "@/lib/multichain/lz";
import { hasCodeLz, hyperBigBlockFees, hyperUsesBigBlocks, lzClient, lzCreate, lzGasPrice, lzMoveStatus, lzNativeUsd, lzSend } from "@/lib/multichain/lzClient";

const ARC = 5042;
const BASE = 8453;
const KEY = "unipad:owner:layerzero:v1";
/** Factory deploy gas (init code 38.7 KB: SSTORE2 of both route codes + the factory), measured on forks, rounded up. */
const FACTORY_GAS = 10_000_000n; // eth_estimateGas 2026-12-05: 8,791,302 (Arc, Base, BNB Chain, HyperEVM), 9.03M on Robinhood (L1 data)
interface Saved { probe?: string; out?: { hash: string; packet: LzPacket | null; at: number }; back?: { hash: string; packet: LzPacket | null; at: number } }
const rev = (_k: string, v: unknown) => (typeof v === "string" && /^\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v);
const rep = (_k: string, v: unknown) => (typeof v === "bigint" ? `${v}n` : v);
const load = (): Saved => { try { return JSON.parse(localStorage.getItem(KEY) ?? "{}", rev); } catch { return {}; } };

interface ChainRead { live: boolean | null; tableOk: boolean | null; gasPrice: bigint | null; usd: number | null }

/** The dust probe's route: Arc lock + Base OFT, owner as creator, 1,000 ULZP per hour cap. */
const probeSpec = (probe: string): LzSpec => ({
  homeChainId: ARC, homeToken: getAddress(probe), creator: getAddress(PLATFORM_OWNER_LZ), name: "UniPad LZ Probe", symbol: "ULZP",
  supply: 0n, chains: [ARC, BASE], limit: parseUnits("1000", 18), window: 3600,
});

export default function OwnerLayerZeroPage() {
  const { address } = useAccount();
  const isOwner = !!address && address.toLowerCase() === PLATFORM_OWNER_LZ;
  const [reads, setReads] = useState<Record<number, ChainRead>>({});
  const [p, setP] = useState<Saved>({});
  const [route, setRoute] = useState<{ arc: boolean | null; base: boolean | null; locked: bigint | null; supply: bigint | null }>({ arc: null, base: null, locked: null, supply: null });
  const [status, setStatus] = useState<{ out: string | null; back: string | null }>({ out: null, back: null });
  const [busy, setBusy] = useState("");
  const [bigBlocks, setBigBlocks] = useState<boolean | null>(null);
  useEffect(() => { if (address) void hyperUsesBigBlocks(address).then(setBigBlocks); }, [address, busy]);
  const [err, setErr] = useState("");
  useEffect(() => { setP(load()); }, []);
  const save = (x: Saved) => { const n = { ...p, ...x }; setP(n); try { localStorage.setItem(KEY, JSON.stringify(n, rep)); } catch { /* private mode */ } };

  const readChains = useCallback(async () => {
    const rows = await Promise.all(LZ_CHAINS.map(async (c): Promise<[number, ChainRead]> => {
      const live = await hasCodeLz(c.chainId, LZ_FACTORY_ADDRESS);
      let tableOk: boolean | null = null;
      if (live) {
        try {
          const pc = lzClient(c.chainId);
          const [n, ah, oh] = await Promise.all([
            pc.readContract({ address: LZ_FACTORY_ADDRESS, abi: LZ_FACTORY_ABI, functionName: "chainCount" }),
            pc.readContract({ address: LZ_FACTORY_ADDRESS, abi: LZ_FACTORY_ABI, functionName: "ADAPTER_HASH" }),
            pc.readContract({ address: LZ_FACTORY_ADDRESS, abi: LZ_FACTORY_ABI, functionName: "OFT_HASH" }),
          ]);
          const rows = await Promise.all([...Array(Number(n)).keys()].map((i) => pc.readContract({ address: LZ_FACTORY_ADDRESS, abi: LZ_FACTORY_ABI, functionName: "chainAt", args: [BigInt(i)] })));
          tableOk = Number(n) === LZ_CHAINS.length && ah === LZ_ADAPTER_HASH && oh === LZ_OFT_HASH && rows.every((r) => {
            const w = LZ_CHAINS.find((x) => x.chainId === Number(r.chainId));
            return !!w && w.eid === r.eid && [r.endpoint, r.sendLib, r.receiveLib, r.executor, r.dvnLzLabs, r.dvnTwinstake].map((a) => a.toLowerCase()).join() === [w.endpoint, w.sendLib, w.receiveLib, w.executor, w.dvnLzLabs, w.dvnTwinstake].join() && Number(r.confirmations) === w.confirmations;
          });
        } catch { tableOk = null; }
      }
      const [gasPrice, usd] = await Promise.all([lzGasPrice(c.chainId, c.chainId === HYPEREVM_CHAIN_ID), lzNativeUsd(c.chainId)]);
      return [c.chainId, { live, tableOk, gasPrice, usd }];
    }));
    setReads(Object.fromEntries(rows));
  }, []);
  useEffect(() => { void readChains(); }, [readChains]);

  const readRoute = useCallback(async () => {
    if (!p.probe) return;
    const s = probeSpec(p.probe);
    const [arc, base] = await Promise.all([hasCodeLz(ARC, lzRouteAddress(s, ARC)), hasCodeLz(BASE, lzRouteAddress(s, BASE))]);
    const locked = arc ? await lzClient(ARC).readContract({ address: s.homeToken, abi: erc20Abi, functionName: "balanceOf", args: [lzRouteAddress(s, ARC)] }).catch(() => null) : null;
    const supply = base ? await lzClient(BASE).readContract({ address: lzRouteAddress(s, BASE), abi: LZ_OFT_ABI, functionName: "totalSupply" }).catch(() => null) : null;
    setRoute({ arc, base, locked, supply });
    setStatus({
      out: p.out?.packet ? await lzMoveStatus(p.out.packet, p.out.at) : null,
      back: p.back?.packet ? await lzMoveStatus(p.back.packet, p.back.at) : null,
    });
  }, [p]);
  useEffect(() => { void readRoute(); const id = setInterval(() => void readRoute(), 8000); return () => clearInterval(id); }, [readRoute]);

  async function run(label: string, f: () => Promise<void>) {
    setErr(""); setBusy(label);
    try { await f(); } catch (e) { setErr(errText(e).slice(0, 300)); } finally { setBusy(""); void readChains(); void readRoute(); }
  }
  const deployFactory = (chainId: number) => run(`factory:${chainId}`, async () => {
    if (!address) throw new Error("Connect the owner wallet.");
    // HyperEVM: 8.8M gas only fits a BIG block (small blocks hold 3M); refuses, in plain words, unless the account is on them
    const big = chainId === HYPEREVM_CHAIN_ID ? await hyperBigBlockFees(address) : null;
    await ensureChain(chainId);
    const h = await sendTransaction(wagmiConfig, { chainId, account: address, to: DETERMINISTIC_DEPLOYER, data: (LZ_FACTORY_SALT + LZ_FACTORY_INIT.slice(2)) as Hex, gas: FACTORY_GAS, ...(big ?? {}) } as never);
    const rc = await waitForTransactionReceipt(wagmiConfig, { chainId, hash: h, timeout: big ? 300_000 : undefined });
    if (rc.status !== "success") throw new Error("The factory deploy reverted.");
  });
  const deployProbe = () => run("probe", async () => {
    if (!address) throw new Error("Connect the owner wallet.");
    await ensureChain(ARC);
    const h = await sendTransaction(wagmiConfig, { chainId: ARC, account: address, data: LZ_PROBE_BYTECODE as Hex } as never);
    const rc = await waitForTransactionReceipt(wagmiConfig, { chainId: ARC, hash: h });
    if (rc.status !== "success" || !rc.contractAddress) throw new Error("The probe token deploy failed.");
    save({ probe: rc.contractAddress, out: undefined, back: undefined });
  });
  const createSide = (chainId: number) => run(`route:${chainId}`, async () => {
    if (!address || !p.probe) throw new Error("Connect the owner wallet.");
    await lzCreate(probeSpec(p.probe), chainId, address);
  });
  const sendDust = (from: number, to: number, amount: string, slot: "out" | "back") => run(slot, async () => {
    if (!address || !p.probe) throw new Error("Connect the owner wallet.");
    const amt = parseUnits(amount, 18);
    // marked BEFORE signing, so a closed tab cannot lead to a second send; cleared only if the wallet refused or it reverted
    save({ [slot]: { hash: "pending (check your wallet activity before sending again)", packet: null, at: Date.now() } });
    try {
      const r = await lzSend({ spec: probeSpec(p.probe), from, to, amount: amt, minAmount: amt, account: address as Address, recipient: address as Address, onStage: setBusy });
      save({ [slot]: { hash: r.hash, packet: r.packet, at: r.at } });
    } catch (e) {
      // clear the marker only when nothing went out (wallet refused) or it reverted; a receipt timeout keeps it, so a
      // broadcast send is never repeated by accident
      if (isRejection(e) || /reverted/i.test(errText(e))) save({ [slot]: undefined });
      throw e;
    }
  });

  const usd = (chainId: number, gas: bigint) => {
    const r = reads[chainId];
    if (!r?.gasPrice) return DASH;
    const native = Number(formatUnits(gas * r.gasPrice, 18));
    const c = LZ_CHAINS.find((x) => x.chainId === chainId)!;
    return `${native.toPrecision(2)} ${c.native}${r.usd ? ` ≈ $${(native * r.usd).toFixed(2)}` : ""}`;
  };
  const batch1 = (id: number) => LZ_CHAINS.find((c) => c.chainId === id)?.live;
  const factoriesReady = [ARC, BASE].every((id) => reads[id]?.live && reads[id]?.tableOk);
  const trip = p.out && p.back && status.out === "landed" && status.back === "landed" && route.locked != null && route.supply != null && route.locked === route.supply;

  return (
    <main className="mx-auto max-w-2xl space-y-3 px-4 py-8">
      <h1 className="font-display text-xl font-bold">LayerZero route factory</h1>
      <p className="text-sm text-mut">
        One ownerless factory per chain, from your wallet. It turns a UniPad token into a LayerZero route with peers, LayerZero Labs + Twinstake DVNs,
        pinned libraries and a rate limit, then gives up every key. The web option stays hidden ({lzEnabled() ? "now ON" : "NEXT_PUBLIC_MULTICHAIN_LZ off"}) until the dust trip below has landed both ways.
      </p>
      <ConnectWallet />
      <div className="glass space-y-2 p-4 text-[13px]">
        <b>Checklist (read before signing anything)</b>
        <ol className="list-decimal space-y-1 pl-5">
          <li><b>Deploy the factory on each chain.</b> One transaction per chain from this wallet. It only installs the ownerless factory; no token moves. 8.8M gas each (9.0M on Robinhood); at 2026-12-05 prices about $0.26 on Arc, $0.07 on Base, $0.19 on BNB Chain, $0.23 on Robinhood Chain, $0.01 on Monad, $0.05 on HyperEVM (live costs next to each button). Arc, Base and BNB Chain first; the dust trip below only needs Arc and Base.</li>
          <li><b>HyperEVM only: switch this wallet to big blocks first.</b> A HyperEVM small block holds 3M gas; the factory needs 8.8M and every route creation 3.4M to 4.9M, which only fit a big block (one per minute). Big blocks are a per-account setting on Hyperliquid: send its evmUserModify action with usingBigBlocks = true (from the Hyperliquid app or SDK; it needs an existing Hyperliquid account and costs nothing). This page cannot sign it for you; it reads the setting back and enables the HyperEVM button once it is on. Token creators who add HyperEVM to a route need the same setting once.</li>
          <li><b>Deploy the probe token on Arc.</b> A throwaway 1,000,000 ULZP token, all to you. About $0.02.</li>
          <li><b>Create the probe route on Arc, then on Base.</b> Arc gets the lock, Base gets the LayerZero copy. About $0.09 + $0.04.</li>
          <li><b>Send 1 ULZP Arc → Base, then 0.5 back.</b> Real LayerZero messages: about 0.26 USDC from Arc and about $0.26 of ETH from Base. Each step finishes only when the other chain has executed it. The page then checks that what is locked on Arc equals what exists on Base.</li>
          <li><b>Tell Claude the dust trip landed</b> (with the two transaction hashes) to switch the token-page option on.</li>
        </ol>
        <p><b>Funds needed in this wallet:</b> about 1 USDC on Arc, 0.0003 ETH on Base, 0.001 BNB on BNB Chain, 0.0003 ETH on Robinhood Chain, 2 MON on Monad, 0.002 HYPE on HyperEVM. Total cost about $1.70 for all six factories plus the dust trip.</p>
        <p><b>What can never change.</b> Each route the factory creates gives up its owner and its LayerZero delegate in the same transaction. After that NOBODY (not you, not UniPad, not the token&apos;s creator) can change its verifiers (DVNs: LayerZero Labs + Twinstake), its peers, its libraries, its executor, its arrival gas, its rate limit, or mint tokens. Fixed for ever: the chains of the route, the two DVNs, the block confirmations, the per-hour limit. The factory itself has no owner either; it only ever creates routes with these settings.</p>
        <p><b>If a DVN ever goes down or is retired:</b> existing routes cannot be repaired. Messages on them wait (nothing is lost; they can be retried if the DVN comes back). The fix is a NEW factory version with new DVNs, and new routes created through it; holders of an old route would move back home and over to the new route. Nobody can change an old route, by design: that is the same property that stops anyone from forging mints.</p>
      </div>
      {address && !isOwner && <p className="text-sm text-warn">Connect the owner wallet ({PLATFORM_OWNER_LZ.slice(0, 8)}…4444).</p>}

      <div className="glass space-y-2 p-4">
        <b>1. Deploy the factory</b>
        <p className="font-mono text-[11px] text-mut">{LZ_FACTORY_ADDRESS} (same on every chain)</p>
        {LZ_CHAINS.map((c) => {
          const r = reads[c.chainId];
          return (
            <div key={c.chainId} className="flex items-center justify-between gap-2 text-[13px]">
              <span>{c.name}{!c.live && <span className="text-mut"> (later)</span>} <span className="text-mut">gas {usd(c.chainId, FACTORY_GAS)}</span>
                {c.chainId === HYPEREVM_CHAIN_ID && !r?.live && <span className={bigBlocks ? "ml-1 text-[11px] text-up" : "ml-1 text-[11px] text-warn"}> big blocks: {bigBlocks === null ? DASH : bigBlocks ? "on ✓" : "OFF (needed)"}</span>}</span>
              {r?.live ? (
                <span className={r.tableOk ? "text-up" : "text-warn"}>{r.tableOk ? "live, table checked ✓" : r.tableOk === false ? "live, TABLE MISMATCH" : "live, table unread"}</span>
              ) : (
                <button type="button" className="btn-primary btn-sm" disabled={!isOwner || !!busy || r?.live !== false || !batch1(c.chainId) || (c.chainId === HYPEREVM_CHAIN_ID && bigBlocks !== true)} onClick={() => void deployFactory(c.chainId)}>
                  {busy === `factory:${c.chainId}` ? "Deploying…" : r?.live === null ? DASH : "Deploy"}
                </button>
              )}
            </div>
          );
        })}
      </div>

      <div className="glass space-y-2 p-4">
        <b>2. Dust round trip (Arc → Base → Arc)</b>
        <p className="text-[12px] text-mut">Costs: 2 route creations (≈3.6M gas each), 2 LayerZero messages (≈0.26 USDC from Arc, ≈$0.25 of ETH from Base), the probe token (≈0.6M gas).</p>
        <Row label="Probe token on Arc (1,000,000 ULZP to you)" done={!!p.probe} note={p.probe}>
          <button type="button" className="btn-primary btn-sm" disabled={!isOwner || !!busy || !factoriesReady} onClick={() => void deployProbe()}>{busy === "probe" ? "Deploying…" : "Deploy"}</button>
        </Row>
        <Row label="Route on Arc (lock)" done={route.arc === true} note={route.arc == null && p.probe ? DASH : undefined}>
          <button type="button" className="btn-primary btn-sm" disabled={!isOwner || !!busy || !p.probe || route.arc !== false} onClick={() => void createSide(ARC)}>{busy === `route:${ARC}` ? "Creating…" : "Create"}</button>
        </Row>
        <Row label="Route on Base (OFT)" done={route.base === true}>
          <button type="button" className="btn-primary btn-sm" disabled={!isOwner || !!busy || route.arc !== true || route.base !== false} onClick={() => void createSide(BASE)}>{busy === `route:${BASE}` ? "Creating…" : "Create"}</button>
        </Row>
        <Row label="Send 1 ULZP Arc → Base" done={status.out === "landed"} note={p.out ? (status.out ?? DASH) : undefined}>
          <button type="button" className="btn-primary btn-sm" disabled={!isOwner || !!busy || route.base !== true || !!p.out} onClick={() => void sendDust(ARC, BASE, "1", "out")}>{busy === "out" ? "Sending…" : "Send"}</button>
        </Row>
        <Row label="Send 0.5 ULZP Base → Arc" done={status.back === "landed"} note={p.back ? (status.back ?? DASH) : undefined}>
          <button type="button" className="btn-primary btn-sm" disabled={!isOwner || !!busy || status.out !== "landed" || !!p.back} onClick={() => void sendDust(BASE, ARC, "0.5", "back")}>{busy === "back" ? "Sending…" : "Send"}</button>
        </Row>
        <div className="text-[12px]">
          Locked on Arc: {route.locked == null ? DASH : formatUnits(route.locked, 18)} · supply on Base: {route.supply == null ? DASH : formatUnits(route.supply, 18)}
          {route.locked != null && route.supply != null && <span className={route.locked === route.supply ? " text-up" : " text-warn"}>{route.locked === route.supply ? " (equal ✓)" : " (NOT EQUAL)"}</span>}
        </div>
        {trip && <p className="text-sm text-up">Dust trip landed both ways and lock == minted. Tell Claude: “LayerZero dust trip landed” with the two transaction hashes below, to switch NEXT_PUBLIC_MULTICHAIN_LZ on.</p>}
        {(p.out || p.back) && <div className="font-mono text-[11px] text-mut">{p.out && <div>out: {p.out.hash}</div>}{p.back && <div>back: {p.back.hash}</div>}</div>}
      </div>
      {err && <p role="alert" className="text-sm text-warn">{err}</p>}
      {busy && !busy.includes(":") && !["probe", "out", "back"].includes(busy) && <p className="text-sm text-mut">{busy}</p>}
    </main>
  );
}

function Row({ label, done, note, children }: { label: string; done: boolean; note?: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-2 text-[13px]">
      <span>{label}{note && <span className="ml-1 font-mono text-[11px] text-mut">{note}</span>}</span>
      {done ? <span className="text-up">done ✓</span> : children}
    </div>
  );
}
