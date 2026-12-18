"use client";
// A launched Arc token on other chains through Circle (lib/cctpx.ts, lib/client/cctpx.ts; the same flow as $UNIPAD and
// the Uni stocks on /owner). Two faces:
//   - the CREATOR, while the token isn't on a chosen chain yet: "Go multichain": register it with Circle on Arc (once,
//     permanent) and pay Circle's per-chain setup fee from their own wallet;
//   - every HOLDER, once it is somewhere: "Move to another chain" (Arc -> chain) and "Bring back to Arc" (chain -> Arc),
//     delivered by Circle, so no gas is needed on the receiving side.
import { useCallback, useEffect, useMemo, useState } from "react";
import { useAccount } from "wagmi";
import { formatEther, formatUnits, getAddress, parseUnits, type Address } from "viem";
import { errText, isRejection } from "@/lib/client/walletBatch";
import { useToast } from "@/components/Toast";
import { CCTPX_DESTINATIONS, DEFAULT_DOMAINS, type CctpxDestination } from "@/lib/cctpx";
import { cctpxStatus, client, deployHeld, deployQuote, moveFromArc, moveToArc, registerAndWrap, wrappedBalances, ARC_CHAIN_ID, type CctpxStatus } from "@/lib/client/cctpx";
import { ERC20_MIN_ABI } from "@/lib/cctpx";
import { StarknetChainRow } from "@/components/cctpx/StarknetChainRow";
import { ElysiumChainRow } from "@/components/cctpx/ElysiumChainRow";

const same = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const pendingKey = (token: string) => `unipad:cctpx-pending:${token.toLowerCase()}`;
/** /create: the creator ticked "Also on OP, Base and Arbitrum"; their token page opens this panel with those chains picked. */
export function savePendingCircle(token: string, domains: readonly number[] = DEFAULT_DOMAINS) {
  try { localStorage.setItem(pendingKey(token), JSON.stringify({ domains, at: Date.now() })); } catch { /* private mode: the panel still offers it */ }
}
function loadPending(token: string): number[] | null {
  try {
    const v = JSON.parse(localStorage.getItem(pendingKey(token)) ?? "null") as { domains?: number[]; at?: number } | null;
    return v?.domains?.length && Date.now() - (v.at ?? 0) < 7 * 86_400_000 ? v.domains : null;
  } catch { return null; }
}
const clearPending = (token: string) => { try { localStorage.removeItem(pendingKey(token)); } catch { /* ignore */ } };

export function CircleChainsPanel({ token, symbol, decimals = 18, creator }: { token: string; symbol: string; decimals?: number; creator?: string | null }) {
  const { address } = useAccount();
  const toast = useToast();
  const [st, setSt] = useState<CctpxStatus | null>(null);
  const [fees, setFees] = useState<Record<number, bigint | null>>({});
  const [pick, setPick] = useState<Record<number, boolean>>(Object.fromEntries(DEFAULT_DOMAINS.map((d) => [d, true])));
  const [bal, setBal] = useState<{ arc: bigint | null; remote: Record<number, bigint | null> }>({ arc: null, remote: {} });
  const [dest, setDest] = useState<number>(6);
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState("");
  const [step, setStep] = useState("");
  const t = useMemo(() => getAddress(token), [token]);
  const isCreator = same(address, creator);
  const [pending, setPending] = useState<number[] | null>(null);
  useEffect(() => {
    const p = loadPending(t);
    setPending(p);
    if (p) setPick(Object.fromEntries(p.map((d) => [d, true])));
  }, [t]);

  const refresh = useCallback(async () => {
    const s = await cctpxStatus(t).catch(() => null);
    setSt(s);
    if (s?.id) {
      const f: Record<number, bigint | null> = {};
      await Promise.all(CCTPX_DESTINATIONS.map(async (d) => { f[d.domain] = s.wrapped[d.domain] ? null : await deployQuote(s.id!, d.domain).then((q) => q.fee).catch(() => null); }));
      setFees(f);
    }
    if (address && s) {
      const [a, r] = await Promise.all([
        client(ARC_CHAIN_ID)!.readContract({ address: t, abi: ERC20_MIN_ABI, functionName: "balanceOf", args: [getAddress(address)] }).catch(() => null),
        wrappedBalances(t, getAddress(address), s).catch(() => ({})),
      ]);
      setBal({ arc: a, remote: r });
    }
  }, [t, address]);
  useEffect(() => { void refresh(); }, [refresh]);

  // Starknet isn't a Circle chain: its row (StarknetChainRow, Hyperlane) shows on its own when Circle has nothing here
  const snAlone = <StarknetChainRow token={t} symbol={symbol} creator={creator} standalone />;
  if (!st || st.registered === null) return snAlone;
  const live = CCTPX_DESTINATIONS.filter((d) => st.wrapped[d.domain]);
  const missing = CCTPX_DESTINATIONS.filter((d) => st.wrapped[d.domain] === false && !deployHeld(t, d.domain));
  // nothing to show a visitor until the creator has taken it somewhere
  if (!live.length && !isCreator) return snAlone;

  const chosen = missing.filter((d) => pick[d.domain]);
  const setupCost = chosen.reduce((a, d) => a + (fees[d.domain] ?? 0n), 0n);

  async function goMultichain() {
    if (!address || !chosen.length) return;
    setBusy("setup");
    try {
      const reviewed = Object.fromEntries(chosen.map((d) => [d.domain, fees[d.domain] ?? 0n])) as Record<number, bigint>;
      const r = await registerAndWrap({ tokens: [t], domains: chosen.map((d) => d.domain), payer: getAddress(address), reviewed, onStep: setStep });
      toast({ kind: "ok", text: r.deploys ? `${symbol} is on its way to ${chosen.map((d) => d.name).join(", ")}: Circle delivers in a few minutes.` : "Nothing left to set up." });
      clearPending(t);
      setPending(null);
    } catch (e) { if (!isRejection(e)) toast({ kind: "err", text: errText(e) }); }
    finally { setBusy(""); setStep(""); void refresh(); }
  }

  async function move(direction: "out" | "back", d: CctpxDestination) {
    if (!address) return;
    let amt: bigint;
    try { amt = parseUnits(amount.trim() || "0", decimals); } catch { toast({ kind: "err", text: "Enter an amount." }); return; }
    if (amt <= 0n) { toast({ kind: "err", text: "Enter an amount." }); return; }
    const have = direction === "out" ? bal.arc : bal.remote[d.domain];
    if (have != null && amt > have) { toast({ kind: "err", text: `You have ${formatUnits(have, decimals)} ${symbol} ${direction === "out" ? "on Arc" : `on ${d.name}`}.` }); return; }
    setBusy(`${direction}:${d.domain}`);
    try {
      const me = getAddress(address);
      const h = direction === "out"
        ? await moveFromArc({ token: t, amount: amt, dest: d, from: me, to: me, onStep: setStep })
        : await moveToArc({ token: t, amount: amt, src: d, from: me, to: me, onStep: setStep });
      toast({ kind: "ok", text: `Sent (${h.slice(0, 10)}…): your ${symbol} arrives ${direction === "out" ? `on ${d.name}` : "on Arc"} in a few minutes, delivered by Circle.` });
      setAmount("");
    } catch (e) { if (!isRejection(e)) toast({ kind: "err", text: errText(e) }); }
    finally { setBusy(""); setStep(""); void refresh(); }
  }

  const d = CCTPX_DESTINATIONS.find((x) => x.domain === dest) ?? live[0];
  return (
    <div className="card space-y-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-display text-[15px] font-bold">{symbol} on other chains</h3>
        {live.length > 0 && <span className="text-[11px] text-mut">{live.map((x) => x.name).join(" · ")}</span>}
      </div>

      {live.length > 0 && (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-1.5">
            {live.map((x) => (
              <button key={x.key} type="button" onClick={() => setDest(x.domain)} className={"rounded-full border px-3 py-1 text-[12px] " + (d?.domain === x.domain ? "border-acc/50 bg-acc/15 text-fg" : "border-white/10 text-mut")}>
                {x.name}{bal.remote[x.domain] ? ` · ${Number(formatUnits(bal.remote[x.domain]!, decimals)).toLocaleString()}` : ""}
              </button>
            ))}
          </div>
          <div className="flex gap-2">
            <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" placeholder={`Amount of ${symbol}`} aria-label={`Amount of ${symbol} to move`} className="input min-w-0 flex-1" />
            {bal.arc != null && <button type="button" onClick={() => setAmount(formatUnits(bal.arc!, decimals))} className="btn-ghost btn-sm">Max</button>}
          </div>
          {d && (
            <div className="grid grid-cols-2 gap-2">
              <button type="button" disabled={!address || !!busy} onClick={() => void move("out", d)} className="btn-primary btn-sm disabled:opacity-40">{busy === `out:${d.domain}` ? step || "Sending…" : `Move to ${d.name}`}</button>
              <button type="button" disabled={!address || !!busy || !bal.remote[d.domain]} onClick={() => void move("back", d)} className="btn-ghost btn-sm disabled:opacity-40">{busy === `back:${d.domain}` ? step || "Sending…" : "Bring back to Arc"}</button>
            </div>
          )}
          <p className="hint">Circle locks {symbol} on Arc and delivers the same amount on {d?.name ?? "the other chain"} (and back): no gas needed on the receiving side. Circle&apos;s fee is paid in the sending chain&apos;s coin.</p>
        </div>
      )}

      {isCreator && missing.length > 0 && (
        <div className="space-y-2 rounded-xl border border-white/[0.08] p-3">
          <div className="text-[13px] font-semibold">{pending ? "Finish going multichain" : "Go multichain"}</div>
          {pending && <p className="hint">You chose these chains at launch: confirm here to put {symbol} on them.</p>}
          <div className="flex flex-wrap gap-2 text-[12px]">
            {missing.map((x) => (
              <label key={x.key} className="flex items-center gap-1.5">
                <input type="checkbox" checked={!!pick[x.domain]} onChange={(e) => setPick((p) => ({ ...p, [x.domain]: e.target.checked }))} />
                {x.name} <span className="text-mut">{fees[x.domain] ? `${Number(formatEther(fees[x.domain]!)).toFixed(3)} USDC` : "-"}</span>
              </label>
            ))}
          </div>
          <button type="button" disabled={!!busy || !chosen.length || chosen.some((x) => !fees[x.domain])} onClick={() => void goMultichain()} className="btn-primary btn-sm disabled:opacity-40">
            {busy === "setup" ? step || "Sending…" : `Put ${symbol} on ${chosen.length} chain${chosen.length === 1 ? "" : "s"} · ${Number(formatEther(setupCost)).toFixed(3)} USDC`}
          </button>
          <p className="hint">{st.registered ? "" : "First time: one free registration with Circle on Arc (permanent). "}Then Circle&apos;s setup fee per chain, paid from your wallet on Arc. Your token stays the same on Arc.</p>
        </div>
      )}

      <StarknetChainRow token={t} symbol={symbol} creator={creator} />
      <ElysiumChainRow token={t} symbol={symbol} creator={creator} />
    </div>
  );
}
