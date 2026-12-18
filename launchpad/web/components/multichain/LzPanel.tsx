"use client";
// A token on other chains over LayerZero (lib/multichain/lz.ts + lzClient.ts, contracts/src/crosschain/lz). Hidden unless
// NEXT_PUBLIC_MULTICHAIN_LZ is on. Three faces:
//   - nobody has set it up: the CREATOR (or the platform owner) picks chains and turns each one on (home first: it is the
//     lock; then Base / BNB Chain, which anyone may finish). Refused when the token already moves over Hyperlane.
//   - "Where it lives": every chain of the route, read on chain (lock at home, supply elsewhere, your balance). "-" = unread.
//   - the send box: amount rounded to LayerZero's 6 shared decimals (the remainder stays in your wallet, shown), the fee
//     quoted on chain before you sign, and a move list whose only finished state is "landed" on the destination.
import { useCallback, useEffect, useMemo, useState } from "react";
import { useAccount } from "wagmi";
import { erc20Abi, formatUnits, getAddress, isAddress, parseUnits, type Address } from "viem";
import { errText } from "@/lib/client/walletBatch";
import { useToast } from "@/components/Toast";
import { DASH } from "@/lib/format";
import { HYPEREVM_CHAIN_ID, LZ_CHAINS, lzChainById } from "@/lib/multichain/lzChains";
import { bridgeConflict, buildLzSpec, chainName, inboundWaitSec, lzStatusText, messageAmount, lzEnabled, lzRouteAddress, lzSpecProblem, lzTokenOn, PLATFORM_OWNER_LZ, removeDust, MAX_SEND, type LzMoveStatus, type LzPacket, type LzSpec } from "@/lib/multichain/lz";
import { hyperlaneTaken, lzCanonical, lzClient, lzCreate, lzFactoryLive, lzGasPrice, lzMoveStatus, lzInboundRoom, lzQuote, lzRetry, lzRouteState, lzSend, type LzRouteState } from "@/lib/multichain/lzClient";

const same = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
/** Gas of one factory.create, measured on mainnet forks (UniLzFork.t.sol, 3-chain route), rounded up. */
export const LZ_CREATE_GAS_HOME = 4_800_000n; // measured 3,388,312 (3-chain route) .. 4,692,349 (6 chains), adapter
export const LZ_CREATE_GAS_REMOTE = 5_000_000n; // measured 3,653,642 (3 chains) .. 4,889,448 (6 chains), OFT

// the creator's choice from /create (LzCreateOption), picked up here once
const pendingKey = (t: string) => `unipad:lz-pending:${t.toLowerCase()}`;
export function loadLzPending(t: string): number[] | null {
  try {
    const v = JSON.parse(localStorage.getItem(pendingKey(t)) ?? "null") as { chains?: number[]; at?: number } | null;
    return v?.chains?.length && Date.now() - (v.at ?? 0) < 7 * 86_400_000 ? v.chains : null;
  } catch { return null; }
}
export function saveLzPending(t: string, chains: number[]) {
  try { localStorage.setItem(pendingKey(t), JSON.stringify({ chains, at: Date.now() })); } catch { /* private mode */ }
}

interface Move { from: number; to: number; amount: string; hash: string; packet: LzPacket | null; at: number; status: LzMoveStatus | null }
const movesKey = (t: string) => `unipad:lz-moves:${t.toLowerCase()}`;
const bigReplacer = (_k: string, v: unknown) => (typeof v === "bigint" ? `${v}n` : v);
const bigReviver = (_k: string, v: unknown) => (typeof v === "string" && /^\d+n$/.test(v) ? BigInt(v.slice(0, -1)) : v);

export function LzPanel({ token, homeChainId, creator, symbol }: { token: string; homeChainId: number; creator?: string | null; symbol: string }) {
  const { address } = useAccount();
  const toast = useToast();
  const t = useMemo(() => getAddress(token), [token]);
  const homeLz = !!lzChainById(homeChainId)?.live;
  const manager = !!address && (same(address, creator) || same(address, PLATFORM_OWNER_LZ));
  const [spec, setSpec] = useState<LzSpec | null | undefined>(undefined); // undefined = reading, null = none
  const [hyper, setHyper] = useState<boolean | null>(null);
  const [factoryLive, setFactoryLive] = useState<Record<number, boolean | null>>({});
  const [meta, setMeta] = useState<{ name: string; symbol: string; decimals: number; supply: bigint } | null>(null);
  const [st, setSt] = useState<LzRouteState | null>(null);
  const [pick, setPick] = useState<Record<number, boolean>>({});
  const [gas, setGas] = useState<Record<number, bigint | null>>({});
  const [busy, setBusy] = useState("");
  const [from, setFrom] = useState(homeChainId);
  const [to, setTo] = useState(0);
  const [amount, setAmount] = useState("");
  const [recipient, setRecipient] = useState("");
  const [fee, setFee] = useState<bigint | null | "err">(null);
  const [moves, setMoves] = useState<Move[]>([]);
  // seconds until the destination's inbound cap has room for a verified-but-not-executed move (null = never in one go)
  const [waits, setWaits] = useState<Record<string, number | null>>({});

  const offered = useMemo(() => LZ_CHAINS.filter((c) => c.live && c.chainId !== homeChainId), [homeChainId]);

  useEffect(() => {
    try { setMoves(JSON.parse(localStorage.getItem(movesKey(t)) ?? "[]", bigReviver)); } catch { /* none */ }
    const p = loadLzPending(t);
    setPick(Object.fromEntries((p ?? offered.map((c) => c.chainId)).map((c) => [c, true])));
  }, [t, offered]);
  // functional updates only: a send finishing during a status poll must never be dropped by a stale copy of the list
  const updateMoves = useCallback((f: (prev: Move[]) => Move[]) => {
    setMoves((prev) => {
      const next = f(prev);
      try { localStorage.setItem(movesKey(t), JSON.stringify(next.slice(0, 20), bigReplacer)); } catch { /* private mode */ }
      return next;
    });
  }, [t]);

  const load = useCallback(async () => {
    if (!homeLz) return;
    const [r, h] = await Promise.all([lzCanonical(homeChainId, t, creator), hyperlaneTaken(homeChainId, t, creator)]);
    setSpec(r === undefined ? undefined : r?.spec ?? null);
    setHyper(h);
    const pc = lzClient(homeChainId);
    Promise.all([
      pc.readContract({ address: t, abi: erc20Abi, functionName: "name" }),
      pc.readContract({ address: t, abi: erc20Abi, functionName: "symbol" }),
      pc.readContract({ address: t, abi: erc20Abi, functionName: "decimals" }),
      pc.readContract({ address: t, abi: erc20Abi, functionName: "totalSupply" }),
    ]).then(([name, sym, decimals, supply]) => setMeta({ name, symbol: sym, decimals, supply })).catch(() => setMeta(null));
  }, [homeLz, homeChainId, t, creator]);
  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    if (!spec) return;
    void lzRouteState(spec, address).then(setSt).catch(() => setSt(null));
  }, [spec, address, moves.filter((m) => m.status === "landed").length]);

  // factory live + setup gas per chain (for the creator's setup card)
  useEffect(() => {
    if (spec !== null || !manager) return;
    const ids = [homeChainId, ...offered.map((c) => c.chainId)];
    void Promise.all(ids.map(async (id) => [id, await lzFactoryLive(id), await lzGasPrice(id, id === HYPEREVM_CHAIN_ID)] as const)).then((rows) => {
      setFactoryLive(Object.fromEntries(rows.map(([id, l]) => [id, l])));
      setGas(Object.fromEntries(rows.map(([id, , g]) => [id, g])));
    });
  }, [spec, manager, homeChainId, offered]);

  // poll pending moves on their DESTINATION until they land
  const openKey = moves.filter((m) => m.packet && m.status !== "landed").map((m) => m.hash).join();
  useEffect(() => {
    if (!openKey) return;
    const id = setInterval(async () => {
      const open = moves.filter((m) => m.packet && m.status !== "landed");
      const got = await Promise.all(open.map(async (m) => [m.hash, await lzMoveStatus(m.packet!, m.at)] as const));
      const upd = new Map(got.filter(([, st]) => st));
      if (upd.size) updateMoves((prev) => prev.map((m) => (upd.has(m.hash) && m.status !== "landed" ? { ...m, status: upd.get(m.hash)! } : m)));
      // verified at the destination but not executed (the executor's attempt reverted, e.g. on the inbound rate limit):
      // when does the bucket have room again?
      const held = open.filter((m) => { const st = upd.get(m.hash) ?? m.status; return st === "verified" || st === "stuck"; });
      const w: Record<string, number | null> = {};
      await Promise.all(held.map(async (m) => {
        const r = await lzInboundRoom(m.packet!);
        const amt = messageAmount(m.packet!.message);
        w[m.hash] = r && amt != null ? inboundWaitSec(amt, r.available, r.rateLimit, r.window) : null;
      }));
      setWaits(w);
    }, 6000);
    return () => clearInterval(id);
  }, [openKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const conflict = bridgeConflict({ hyperlane: hyper, layerzero: false }, "layerzero");
  const draft = useMemo(() => {
    if (!meta || !creator || meta.decimals !== 18) return null;
    const chains = [homeChainId, ...Object.entries(pick).filter(([, v]) => v).map(([k]) => Number(k))];
    try { return buildLzSpec({ homeChainId, token: t, creator: same(address, PLATFORM_OWNER_LZ) && !same(address, creator) ? PLATFORM_OWNER_LZ : creator, name: meta.name, symbol: meta.symbol, chains, totalSupply: meta.supply }); } catch { return null; }
  }, [meta, creator, address, homeChainId, pick, t]);

  async function turnOn(s: LzSpec, chainId: number) {
    if (!address) return;
    setBusy(`on:${chainId}`);
    try {
      await lzCreate(s, chainId, address);
      toast({ kind: "ok", text: `${chainName(chainId)} is on` });
      if (chainId === s.homeChainId) setSpec(s);
      else void lzRouteState(s, address).then(setSt);
    } catch (e) { toast({ kind: "err", text: errText(e) }); } finally { setBusy(""); }
  }

  // ── send box ──
  const parsed = useMemo(() => { try { return amount ? parseUnits(amount, 18) : 0n; } catch { return null; } }, [amount]);
  const rounded = parsed == null ? null : removeDust(parsed);
  const rcpt = recipient.trim() === "" ? address : isAddress(recipient.trim()) ? getAddress(recipient.trim()) : null;
  useEffect(() => {
    setFee(null);
    if (!spec || !to || !rounded?.sent || !rcpt) return;
    const id = setTimeout(() => { lzQuote(spec, from, to, rounded.sent, rcpt).then(setFee).catch(() => setFee("err")); }, 300);
    return () => clearTimeout(id);
  }, [spec, from, to, rounded?.sent, rcpt]); // eslint-disable-line react-hooks/exhaustive-deps

  async function retry(m: Move) {
    if (!address || !m.packet) return;
    setBusy(`retry:${m.hash}`);
    try {
      await lzRetry(m.packet, address);
      toast({ kind: "ok", text: "Delivered" });
      const st = await lzMoveStatus(m.packet, m.at);
      if (st) updateMoves((prev) => prev.map((x) => (x.hash === m.hash ? { ...x, status: st } : x)));
    } catch (e) { toast({ kind: "err", text: errText(e) }); } finally { setBusy(""); }
  }

  async function send() {
    if (!spec || !address || !rounded?.sent || !rcpt || !to) return;
    setBusy("send");
    try {
      // a transfer tax at home may take a cut on the way into the lock: allow at most 30% (the pad's highest launch tax)
      const min = from === spec.homeChainId ? removeDust((rounded.sent * 70n) / 100n).sent : rounded.sent;
      const r = await lzSend({ spec, from, to, amount: rounded.sent, minAmount: min, account: address, recipient: rcpt, onStage: (s) => setBusy(s) });
      updateMoves((prev) => [{ from, to, amount: formatUnits(rounded.sent, 18), hash: r.hash, packet: r.packet, at: r.at, status: (r.packet ? "sent" : null) as LzMoveStatus | null }, ...prev.filter((m) => m.hash !== r.hash)]);
      setAmount("");
    } catch (e) { toast({ kind: "err", text: errText(e) }); } finally { setBusy(""); }
  }

  if (!lzEnabled() || !homeLz) return null;
  const fmt = (v: bigint | null | undefined) => (v == null ? DASH : Number(formatUnits(v, 18)).toLocaleString(undefined, { maximumFractionDigits: 6 }));
  const native = (id: number) => lzChainById(id)?.native ?? "";

  return (
    <section className="glass space-y-3 p-4" aria-label="LayerZero chains">
      <div className="flex items-center justify-between"><h3 className="font-display text-sm font-bold">Other chains · LayerZero</h3><span className="text-[11px] text-mut">verified by LayerZero Labs + Twinstake</span></div>
      {spec === undefined && <p className="text-[12px] text-mut">Reading the route…</p>}

      {spec === null && (manager ? (
        conflict ? <p className="text-[12px] text-warn">{conflict}</p> : !draft ? <p className="text-[12px] text-mut">{meta && meta.decimals !== 18 ? "Only 18-decimal tokens can use LayerZero here." : "Reading the token…"}</p> : (
          <div className="space-y-2">
            <p className="text-[12px] text-mut">Put ${symbol} on more chains over LayerZero. It is locked on {chainName(homeChainId)} and minted 1:1 elsewhere. Nobody, UniPad included, can change the route after it is set up. Pick one bridge per token: Hyperlane or LayerZero.</p>
            {offered.map((c) => (
              <label key={c.chainId} className="flex items-center gap-2 text-[13px]">
                <input type="checkbox" checked={!!pick[c.chainId]} onChange={(e) => setPick({ ...pick, [c.chainId]: e.target.checked })} />
                {c.name}
              </label>
            ))}
            <p className="text-[11px] text-mut">Rate limit: at most {fmt(draft.limit)} ${symbol} per chain pair per hour leaves a chain (10% of supply).</p>
            {lzSpecProblem(draft) ? <p className="text-[12px] text-warn">{lzSpecProblem(draft)}</p> : (
              <div className="space-y-1">
                {draft.chains.map((id) => {
                  const g = gas[id];
                  const cost = g == null ? DASH : `${Number(formatUnits((id === homeChainId ? LZ_CREATE_GAS_HOME : LZ_CREATE_GAS_REMOTE) * g, 18)).toPrecision(2)} ${native(id)}`;
                  return (
                    <div key={id} className="flex items-center justify-between text-[12px]">
                      <span>{chainName(id)} {id === homeChainId ? "(home, lock)" : ""} <span className="text-mut">gas ≈ {cost}</span></span>
                      {factoryLive[id] === false ? <span className="text-mut">not available yet</span> : (
                        <button type="button" className="btn-primary btn-sm" disabled={!!busy || factoryLive[id] !== true || (id !== homeChainId)} onClick={() => void turnOn(draft, id)}>
                          {busy === `on:${id}` ? "Turning on…" : id === homeChainId ? "Turn on (first)" : "after home"}
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )
      ) : <p className="text-[12px] text-mut">Not on other chains over LayerZero.</p>)}

      {spec && (
        <>
          <div className="space-y-1">
            <div className="text-[11px] uppercase tracking-wide text-mut">Where it lives</div>
            {spec.chains.map((id) => {
              const m = st?.members.find((x) => x.chainId === id);
              const home = id === spec.homeChainId;
              return (
                <div key={id} className="flex items-center justify-between gap-2 text-[12px]">
                  <span>{chainName(id)}{home ? " (home)" : ""} <span className="font-mono text-mut">{lzTokenOn(spec, id).slice(0, 8)}…</span></span>
                  <span className="text-right">
                    {m?.live === false ? (
                      <>{id === HYPEREVM_CHAIN_ID && <span className="mr-2 text-[11px] text-mut">needs big blocks on your HyperEVM account</span>}<button type="button" className="btn-ghost btn-sm" disabled={!!busy || !address || (home && !same(address, spec.creator))} onClick={() => void turnOn(spec, id)}>{busy === `on:${id}` ? "Turning on…" : "Turn on"}</button></>
                    ) : (
                      <>{home ? `locked ${fmt(st?.locked)}` : `supply ${fmt(m?.supply)}`} · yours {fmt(m?.mine)}</>
                    )}
                  </span>
                </div>
              );
            })}
          </div>

          <div className="space-y-2 border-t border-white/10 pt-3">
            <div className="text-[11px] uppercase tracking-wide text-mut">Send</div>
            <div className="flex gap-2 text-[13px]">
              <select className="input" value={from} onChange={(e) => setFrom(Number(e.target.value))} aria-label="From chain">
                {spec.chains.map((id) => <option key={id} value={id}>{chainName(id)}</option>)}
              </select>
              <span className="self-center">→</span>
              <select className="input" value={to} onChange={(e) => setTo(Number(e.target.value))} aria-label="To chain">
                <option value={0}>Pick a chain</option>
                {spec.chains.filter((id) => id !== from).map((id) => <option key={id} value={id}>{chainName(id)}</option>)}
              </select>
            </div>
            <input className="input w-full" inputMode="decimal" placeholder={`Amount of $${symbol}`} value={amount} onChange={(e) => setAmount(e.target.value.replace(",", "."))} />
            <input className="input w-full font-mono text-[12px]" placeholder="To address (empty = you)" value={recipient} onChange={(e) => setRecipient(e.target.value)} />
            {rounded && rounded.dust > 0n && <p className="text-[11px] text-mut">LayerZero carries 6 decimals: {fmt(rounded.sent)} moves, {formatUnits(rounded.dust, 18)} stays in your wallet.</p>}
            {rounded && rounded.sent > MAX_SEND && <p className="text-[11px] text-warn">Too much for one message.</p>}
            {(() => { const room = st?.members.find((x) => x.chainId === from)?.outRoom[to]; return to && room != null && rounded && rounded.sent > room ? <p className="text-[11px] text-warn">Over this lane&apos;s rate limit right now: {fmt(room)} can leave. It refills over the hour.</p> : null; })()}
            {from === spec.homeChainId && <p className="text-[11px] text-mut">If ${symbol} charges a transfer tax, the lock credits what it receives after the tax.</p>}
            <div className="flex items-center justify-between text-[12px]">
              <span className="text-mut">LayerZero fee: {fee === null ? DASH : fee === "err" ? "could not quote" : `${Number(formatUnits(fee, 18)).toPrecision(3)} ${native(from)}`}</span>
              <button type="button" className="btn-primary btn-sm" disabled={!!busy || !address || !to || !rcpt || !rounded?.sent || typeof fee !== "bigint" || rounded.sent > MAX_SEND || st?.members.find((x) => x.chainId === to)?.live !== true} onClick={() => void send()}>
                {busy && busy !== "send" && !busy.startsWith("on:") ? busy : "Send"}
              </button>
            </div>
          </div>

          {/* in flight: a status line only (never a row, never a balance) until it executes on the destination */}
          {moves.filter((m) => m.status !== "landed").slice(0, 4).map((m) => {
            const w = waits[m.hash];
            const held = m.status === "verified" || m.status === "stuck";
            return (
              <div key={m.hash} className="flex items-center justify-between gap-2 border-t border-white/10 pt-2 text-[12px] text-mut" role="status">
                <span>Moving {m.amount} ${symbol} {chainName(m.from)} → {chainName(m.to)}: {lzStatusText(m.status)}{held && w !== undefined && (w === null ? " · over the arrival limit for one message" : w > 0 ? ` · arrival limit frees up in ~${Math.ceil(w / 60)} min` : "")}</span>
                {held && m.packet && w === 0 && (
                  <button type="button" className="btn-ghost btn-sm" disabled={!!busy || !address} onClick={() => void retry(m)}>{busy === `retry:${m.hash}` ? "Retrying…" : "Retry delivery"}</button>
                )}
              </div>
            );
          })}

          {moves.some((m) => m.status === "landed") && (
            <div className="space-y-1 border-t border-white/10 pt-3">
              <div className="text-[11px] uppercase tracking-wide text-mut">Your moves</div>
              {moves.filter((m) => m.status === "landed").slice(0, 8).map((m) => (
                <div key={m.hash} className="flex items-center justify-between text-[12px]">
                  <span>{m.amount} ${symbol} · {chainName(m.from)} → {chainName(m.to)}</span>
                  <span className="text-up">landed</span>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}

export { lzRouteAddress };
