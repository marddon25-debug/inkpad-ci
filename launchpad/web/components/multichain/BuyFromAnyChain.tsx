"use client";
// "Buy from any chain" for an Arc-home multi-chain token: pay USDC on Base, Solana-side EVM chains, Ethereum, Arbitrum…
// and the buy fills the ONE Arc pool (UniDoorArc), so it moves the same price every chain shows. Tokens arrive on Arc or
// on any chain of the token's route. A buy whose burn landed but was not filled yet is remembered and can be finished.
import { useEffect, useMemo, useState } from "react";
import { formatUnits, parseUnits, type Address, type Hex } from "viem";
import { getBytecode, readContract } from "wagmi/actions";
import { wagmiConfig } from "@/lib/wagmi";
import { useToast } from "@/components/Toast";
import { explainTradeError } from "@/lib/client/tradeErrors";
import { arcTokenLauncher } from "@/lib/client/arcTokenLauncher";
import { DOOR_ARC } from "@/lib/generated/uniWarpHub";
import { burnForDoor, doorSources, fastFeeBps, fillOnArc, relayDoor, waitDoorAttestation } from "@/lib/client/door";
import { DEFAULT_DOOR_SLIPPAGE_BPS, DEFAULT_RELAYER_FEE, DOOR_DEADLINE_SECONDS, b32, doorGasUsdc, doorMinOut, doorSpend, type DoorOrder } from "@/lib/multichain/door";
import { quoteMove } from "@/lib/client/multichain";

const LAUNCH_ABI = [{ type: "function", name: "getLaunch", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "tuple", components: [
  { name: "creator", type: "address" }, { name: "pool", type: "address" }, { name: "poolId", type: "bytes32" }, { name: "quote", type: "address" },
  { name: "createdAt", type: "uint64" }, { name: "platformBuyBps", type: "uint16" }, { name: "platformSellBps", type: "uint16" },
  { name: "creatorBuyBps", type: "uint16" }, { name: "creatorSellBps", type: "uint16" }, { name: "allocatedBps", type: "uint16" },
  { name: "openMarketCapUsdc", type: "uint256" }, { name: "initialBuyUsdc", type: "uint256" },
] }] }] as const;
const PENDING_KEY = "unipad:door:pending:v1";
type Pending = { src: number; domain: number; tx: Hex; at: number };
const readPending = (): Pending | null => { try { const p = JSON.parse(localStorage.getItem(PENDING_KEY) ?? "null"); return p && /^0x[0-9a-f]{64}$/i.test(p.tx) ? p : null; } catch { return null; } };
const writePending = (p: Pending | null) => { try { if (p) localStorage.setItem(PENDING_KEY, JSON.stringify(p)); else localStorage.removeItem(PENDING_KEY); } catch { /* storage blocked */ } };

export function BuyFromAnyChain({ token, symbol, decimals, priceUsd, account, liveChains, chainName, homeRouter, onDone }: {
  token: Address; symbol: string; decimals: number; priceUsd: number; account?: Address; liveChains: number[]; chainName: (d: number) => string; homeRouter: Address | null; onDone: () => void;
}) {
  const toast = useToast();
  const sources = useMemo(() => doorSources(), []);
  const [doorLive, setDoorLive] = useState<boolean | null>(null);
  const [src, setSrc] = useState<number>(sources.find((s) => s.id === 8453)?.id ?? sources[0]?.id ?? 0);
  const [deliver, setDeliver] = useState<number>(5042);
  const [usdc, setUsdc] = useState("");
  const [feeBps, setFeeBps] = useState<number | null>(null);
  const [launch, setLaunch] = useState<{ launcher: Address; buyFeeBps: number } | null>(null);
  const [busy, setBusy] = useState("");
  const [pending, setPending] = useState<Pending | null>(null);
  const [att, setAtt] = useState<{ message: Hex; attestation: Hex } | null>(null);

  useEffect(() => {
    setPending(readPending());
    getBytecode(wagmiConfig, { chainId: 5042, address: DOOR_ARC }).then((c) => setDoorLive(!!c && c !== "0x")).catch(() => setDoorLive(null));
    arcTokenLauncher(token).then(async (l) => {
      if (!l) return;
      const g = await readContract(wagmiConfig, { chainId: 5042, address: l.launcher, abi: LAUNCH_ABI, functionName: "getLaunch", args: [token] });
      setLaunch({ launcher: l.launcher, buyFeeBps: g.platformBuyBps + g.creatorBuyBps });
    }).catch(() => {});
  }, [token]);
  const source = sources.find((s) => s.id === src);
  useEffect(() => { setFeeBps(null); if (source) fastFeeBps(source.domain).then(setFeeBps).catch(() => setFeeBps(null)); }, [source]);
  useEffect(() => { if (liveChains.includes(src)) setDeliver(src); }, [src, liveChains]);
  // the Hyperlane gas the door holds back for a delivery off Arc (it is not spent on the token)
  const [gasWei, setGasWei] = useState<bigint | null>(0n);
  useEffect(() => {
    if (deliver === 5042 || !homeRouter) { setGasWei(0n); return; }
    setGasWei(null);
    quoteMove(5042, deliver, homeRouter).then((q) => setGasWei(q)).catch(() => setGasWei(null));
  }, [deliver, homeRouter]);

  const crossDeliveryEarly = deliver !== 5042;
  const amount = (() => { try { return usdc.trim() ? parseUnits(usdc.trim(), 6) : 0n; } catch { return 0n; } })();
  const spend = feeBps === null || (crossDeliveryEarly && gasWei === null) ? 0n : doorSpend(amount, feeBps, DEFAULT_RELAYER_FEE, crossDeliveryEarly ? doorGasUsdc(gasWei ?? 0n) : 0n);
  const minOut = launch ? doorMinOut(spend, priceUsd, launch.buyFeeBps, DEFAULT_DOOR_SLIPPAGE_BPS, decimals) : null;
  const crossDelivery = deliver !== 5042;
  const why = !account ? "Connect a wallet" : doorLive === false ? "Opens once UniPad's Arc door is deployed" : !source ? "No source chain in this build"
    : feeBps === null ? "Circle's fast lane is not open from this chain" : !launch ? "Not an Arc launcher token" : amount <= 0n ? "Enter an amount"
    : !minOut ? "No live price to guard the buy" : crossDelivery && !homeRouter ? "This chain is not turned on for the token" : "";

  async function finish(p: Pending, a?: { message: Hex; attestation: Hex }) {
    if (!account) return;
    const at = a ?? (await waitDoorAttestation(p.domain, p.tx, 30 * 60_000, setBusy));
    setAtt(at);
    setBusy("Filling on Arc…");
    const r = await relayDoor(p.domain, p.tx);
    if (!r.ok) {
      setBusy("");
      toast({ kind: "info", text: "Almost there: sign one transaction on Arc to fill it (needs a little USDC on Arc for gas)." });
      return;
    }
    writePending(null); setPending(null); setAtt(null);
    toast({ kind: "ok", text: `Bought $${symbol} on Arc's pool` });
    onDone();
  }

  async function go() {
    if (!account || !source || !launch || !minOut || feeBps === null) return;
    setBusy("Preparing…");
    try {
      const order: DoorOrder = {
        version: 1, token, launcher: launch.launcher, minOut, deadline: BigInt(Math.floor(Date.now() / 1000) + DOOR_DEADLINE_SECONDS),
        outDomain: deliver, outRecipient: b32(account), homeRouter: (homeRouter ?? "0x0000000000000000000000000000000000000000") as Address,
        arcFallback: account, refundDomain: source.domain, refundRecipient: b32(account), relayerFee: DEFAULT_RELAYER_FEE,
      };
      const tx = await burnForDoor({ src: source, amount, order, account, feeBps, onStage: setBusy });
      const p = { src: source.id, domain: source.domain, tx, at: Date.now() };
      writePending(p); setPending(p); setUsdc("");
      await finish(p);
    } catch (e) {
      if (!/reject|denied|cancel/i.test(String((e as Error)?.message))) toast({ kind: "err", text: explainTradeError(e) });
    } finally { setBusy(""); }
  }

  async function fillMyself() {
    if (!account || !att) return;
    setBusy("Confirm on Arc…");
    try {
      await fillOnArc(att.message, att.attestation, account);
      writePending(null); setPending(null); setAtt(null);
      toast({ kind: "ok", text: `Bought $${symbol} on Arc's pool` });
      onDone();
    } catch (e) {
      if (!/reject|denied|cancel/i.test(String((e as Error)?.message))) toast({ kind: "err", text: explainTradeError(e) });
    } finally { setBusy(""); }
  }

  // until UniPad's Arc door is deployed there is nothing to offer (no disabled card on every Arc page)
  if (!sources.length || doorLive !== true) return null;
  return (
    <div className="space-y-2 rounded-lg border border-white/[0.07] bg-black/20 p-3" data-testid="buy-any-chain">
      <div className="flex items-center justify-between">
        <span className="text-xs font-semibold">Buy from any chain</span>
        <span className="text-[10px] text-mut">one pool on Arc · one price</span>
      </div>
      <div className="grid grid-cols-2 gap-1.5">
        <label className="text-[10px] text-mut">Pay USDC on
          <select aria-label="Pay from chain" value={src} onChange={(e) => setSrc(Number(e.target.value))} className="input mt-0.5 w-full py-1.5 text-xs">
            {sources.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
          </select>
        </label>
        <label className="text-[10px] text-mut">Receive ${symbol} on
          <select aria-label="Receive on chain" value={deliver} onChange={(e) => setDeliver(Number(e.target.value))} className="input mt-0.5 w-full py-1.5 text-xs">
            {[5042, ...liveChains.filter((d) => d !== 5042)].map((d) => <option key={d} value={d}>{chainName(d)}</option>)}
          </select>
        </label>
      </div>
      <input className="input w-full font-mono" inputMode="decimal" placeholder="USDC" value={usdc} onChange={(e) => setUsdc(e.target.value)} aria-label="USDC to spend" />
      <div className="space-y-0.5 text-[11px] text-mut">
        <div className="flex justify-between"><span>Circle fast fee + relayer</span><span className="font-mono">{feeBps === null ? "-" : `${feeBps} bps + ${formatUnits(DEFAULT_RELAYER_FEE, 6)} USDC`}</span></div>
        <div className="flex justify-between"><span>You get at least</span><span className="font-mono">{minOut ? `${Number(formatUnits(minOut, decimals)).toLocaleString(undefined, { maximumFractionDigits: 2 })} $${symbol}` : "-"}</span></div>
      </div>
      <button type="button" className="btn-primary w-full" disabled={!!why || !!busy} onClick={() => void go()}>{busy || why || `Buy with ${usdc || "0"} USDC from ${source?.name}`}</button>
      {pending && !busy && (
        <div className="text-[11px]">
          <span className="text-mut">A buy from {sources.find((s) => s.id === pending.src)?.name ?? "another chain"} is waiting to be filled. </span>
          {att ? (
            <button type="button" className="text-acc underline" onClick={() => void fillMyself()}>Fill it on Arc</button>
          ) : (
            <button type="button" className="text-acc underline" onClick={() => void finish(pending).catch((e) => toast({ kind: "err", text: explainTradeError(e) }))}>Check and fill</button>
          )}
        </div>
      )}
      <p className="text-[10px] leading-relaxed text-mut">
        Your USDC crosses with Circle (CCTP) to UniPad&apos;s Arc door, which buys on the token&apos;s one Arc pool, so the price you move is the price on every chain.
        It lands in ~30-60 s. If the price moves more than {DEFAULT_DOOR_SLIPPAGE_BPS / 100}% first, nothing is bought and the USDC goes back to you on {source?.name ?? "your chain"}.
      </p>
    </div>
  );
}
