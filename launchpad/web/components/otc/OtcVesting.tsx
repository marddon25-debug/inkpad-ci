"use client";
// Vesting: the connected wallet's positions (claim, sell on the desk, give) and the lock-tokens
// sheet (cliff + linear schedule for any beneficiary).
import { useCallback, useEffect, useState } from "react";
import { isAddress } from "viem";
import { OTC_TRADE_CHAINS, otcChain, explorerTx, type OtcChain } from "@/lib/otc/config";
import { fromRaw, toRaw, duration, short } from "@/lib/otc/format";
import { vestedAt } from "@/lib/otc/risk";
import { isSolAddress } from "@/lib/otc/b58";
import type { OtcVestView, SolExtra } from "@/lib/server/otc/chain";
import { evmCreateVest, evmRelease, evmReleasePartial, evmTransferVest } from "@/lib/client/otc/evm";
import { solCreateVest, solRelease, solReleasePartial, solTransferVest } from "@/lib/client/otc/sol";
import { fmtWei, unitsToInput } from "@/lib/format";
import { ExternalLink } from "@/components/icons";
import { ChainLogo } from "@/components/ChainLogo";
import { DurationSelect } from "@/components/DurationSelect";
import { CLIFF_PRESETS, daysText, type DurationValue } from "@/lib/duration";
import { LastTx, getJson, useAct, useOtcWallet } from "./shared";
import { AmountPicker, Coin, Field, Sheet } from "./ui";
import type { SellPreset } from "./OtcSell";
import { recipientBlockReason, solRecipientBlockReason } from "@/lib/recipientSafety";

type V = OtcVestView & Partial<SolExtra>;
const DAY = 86_400;
const LOGO_KEY: Record<string, string> = { "solana-devnet": "solana" };

export function OtcVesting({ onSell, lockOpen, setLockOpen }: { onSell: (p: SellPreset) => void; lockOpen: boolean; setLockOpen: (v: boolean) => void }) {
  const w = useOtcWallet();
  const { busy, stage, run, last } = useAct();
  const [vests, setVests] = useState<V[] | null>(null);
  const [give, setGive] = useState<{ id: string; to: string } | null>(null);
  const [claimOpen, setClaimOpen] = useState<{ id: string; amt: string } | null>(null);
  const [hist, setHist] = useState<Record<string, { claims: { tx: string; at: number; amount: string }[]; complete: boolean } | "loading" | "error">>({});
  const [err, setErr] = useState("");
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => { const t = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 2000); return () => clearInterval(t); }, []);

  const load = useCallback(async () => {
    const out: V[] = [];
    for (const c of OTC_TRADE_CHAINS) {
      const me = w.addressOn(c);
      if (!me) continue;
      try { out.push(...(await getJson<{ vests: V[] }>(`/api/otc/vests?chain=${c.key}&owner=${me}`)).vests); } catch { /* that chain stays empty */ }
    }
    setVests(out);
  }, [w.evm, w.sol]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [load]);

  const loadHist = (v: V) => {
    const key = `${v.chain}:${v.id}`;
    setHist((h) => ({ ...h, [key]: "loading" }));
    getJson<{ claims: { tx: string; at: number; amount: string }[]; complete: boolean }>(`/api/otc/claims?chain=${v.chain}&vest=${v.id}`)
      .then((j) => setHist((h) => ({ ...h, [key]: j })))
      .catch(() => setHist((h) => ({ ...h, [key]: "error" })));
  };
  /** Claims everything vested, or `part` tokens of it (partial claim). */
  const claim = async (v: V, part: bigint | null) => {
    const c = otcChain(v.chain)!;
    const me = w.addressOn(c);
    if (!me) return w.connect(c);
    setErr("");
    let shares: bigint | null = null;
    if (part != null && c.family === "evm") {
      // tokens -> shares at the ratio the server read (claimableShares : claimableTokens), rounded UP
      // so the payout is never a unit short; the contract caps a claim at what is due
      const ct = BigInt(v.claimableTokens || "0"), cs = BigInt(v.claimableShares || "0");
      shares = ct > 0n ? (part * cs + ct - 1n) / ct : 0n;
      if (shares > cs) shares = cs;
      if (shares === 0n) return setErr("That amount is too small to claim.");
    }
    const ok = await run(`r${v.id}`, c, (s) => c.family === "evm"
      ? (shares != null ? evmReleasePartial(w.connector, c, me, BigInt(v.id), shares, s) : evmRelease(w.connector, c, me, BigInt(v.id), s))
      : part != null
        ? solReleasePartial(c, me, { id: v.id, token: v.token, tokenProgram: v.tokenProgram!, rentPayer: v.rentPayer! }, part, s)
        : solRelease(c, me, { id: v.id, token: v.token, tokenProgram: v.tokenProgram!, beneficiary: v.beneficiary, rentPayer: v.rentPayer! }, s), "Claimed.");
    if (ok) { setClaimOpen(null); load(); if (hist[`${v.chain}:${v.id}`]) loadHist(v); }
  };
  const sendGive = (v: V) => async () => {
    setErr("");
    const c = otcChain(v.chain)!;
    const me = w.addressOn(c);
    const to = give?.to.trim() ?? "";
    if (!me) return w.connect(c);
    if (c.family === "evm" ? !isAddress(to) : !isSolAddress(to)) return setErr("Not a valid address on this network.");
    { const blocked = recipientBlockReason(to) ?? solRecipientBlockReason(to); if (blocked) return setErr(blocked); }
    const ok = await run(`g${v.id}`, c, (s) => c.family === "evm" ? evmTransferVest(w.connector, c, me, BigInt(v.id), to, s) : solTransferVest(c, me, v.id, to, s), "Position sent.");
    if (ok) { setGive(null); load(); }
  };

  return (
    <section>
      {!w.evm && !w.sol ? (
        <div className="glass grid place-items-center gap-2 p-10 text-center">
          <p className="font-semibold text-white">Connect a wallet to see your positions</p>
          <button type="button" className="btn btn-primary btn-sm" onClick={() => w.connect(undefined)}>Connect wallet</button>
        </div>
      ) : vests === null ? (
        <div className="grid gap-3 md:grid-cols-2">{[0, 1].map((i) => <div key={i} className="glass h-32 animate-pulse" />)}</div>
      ) : vests.length === 0 ? (
        <div className="glass grid place-items-center gap-2 p-10 text-center">
          <p className="font-semibold text-white">No vesting positions</p>
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => setLockOpen(true)}>Lock tokens</button>
        </div>
      ) : (
        <ul className="grid gap-3 md:grid-cols-2">
          {vests.map((v) => {
            const c = otcChain(v.chain)!;
            const d = v.meta?.decimals ?? 0;
            const total = BigInt(v.totalTokens || "0");
            const rem = BigInt(v.remainingTokens || "0");
            // Claimable ticks live: vested-by-now (in tokens, same linear rule as the escrows) minus what was released.
            const released = total - rem;
            const due = vestedAt(total, v.start, v.cliff, v.duration, now) - released;
            const claimable = due > 0n ? due : 0n;
            const symbol = v.meta?.symbol ?? short(v.token);
            const locked = rem - claimable > 0n ? rem - claimable : 0n;
            const perDay = v.duration > 0 ? (total * 86_400n) / BigInt(v.duration) : 0n;
            const firstUnlock = v.start + v.cliff, end = v.start + v.duration;
            const nextText = now < firstUnlock ? `cliff ends ${new Date(firstUnlock * 1000).toLocaleDateString()}` : now < end ? `${fromRaw(perDay, d)} ${symbol}/day` : "fully unlocked";
            // the server's claimable (what partial claims convert against) can lag the live tick
            const serverClaimable = BigInt(v.claimableTokens || "0");
            const partMax = c.family === "evm" ? (serverClaimable < claimable ? serverClaimable : claimable) : claimable;
            const co = claimOpen?.id === v.id ? claimOpen : null;
            const partRaw = co ? toRaw(co.amt, d) : null;
            const partAll = !!co && (!co.amt.trim() || co.amt.trim() === unitsToInput(partMax, d));
            const partBad = !!co && !partAll && (!partRaw || partRaw > partMax);
            const h = hist[`${v.chain}:${v.id}`];
            const pctOut = total > 0n ? Number(((total - rem) * 1000n) / total) / 10 : 0;
            const pctNow = total > 0n ? Number(((total - rem + claimable) * 1000n) / total) / 10 : 0;
            return (
              <li key={`${v.chain}:${v.id}`} className="glass p-4">
                <div className="flex items-start gap-3">
                  <Coin logo={v.meta?.logo} symbol={symbol} address={v.token} size={36} />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[15px] font-semibold text-white">{fromRaw(rem, d)} {symbol}</div>
                    <div className="flex flex-wrap items-center gap-x-2 text-[11px] text-mut">
                      <span className="inline-flex items-center gap-1"><ChainLogo bare chainKey={LOGO_KEY[c.key] ?? c.key} size={14} />{c.label}</span>
                      <span>{c.family === "evm" ? `#${v.id}` : short(v.id)}</span>
                      {v.listed && <span className="chip chip-warn !py-0 !text-[10px]">listed</span>}
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="font-mono text-[13px] text-up">{fromRaw(claimable, d)}</div>
                    <div className="text-[11px] text-mut">claimable</div>
                  </div>
                </div>
                <div className="relative mt-3 h-1.5 overflow-hidden rounded-full bg-white/[0.06]" role="progressbar" aria-valuenow={pctNow} aria-valuemin={0} aria-valuemax={100} aria-label="Vested">
                  <div className="absolute inset-y-0 left-0 bg-acc/40" style={{ width: `${pctNow}%` }} />
                  <div className="absolute inset-y-0 left-0 bg-acc" style={{ width: `${pctOut}%` }} />
                </div>
                <div className="mt-1.5 flex justify-between text-[11px] text-mut">
                  <span>{v.cliff ? `${duration(v.cliff)} cliff · ` : ""}{duration(v.duration)} linear · {nextText}</span>
                  <span>ends {new Date(end * 1000).toLocaleDateString()}</span>
                </div>
                <div className="mt-2.5 grid grid-cols-3 gap-2 text-center">
                  {[["Claimed", total - rem], ["Claimable", claimable], ["Locked", locked]].map(([k, val]) => (
                    <div key={k as string} className="rounded-lg border border-white/[0.06] bg-white/[0.02] px-1.5 py-1.5">
                      <div className="text-[10px] text-mut">{k as string}</div>
                      <div className={`truncate font-mono text-[12px] ${k === "Claimable" ? "text-up" : "text-white"}`}>{fmtWei(val as bigint, d)}</div>
                    </div>
                  ))}
                </div>
                {co && (
                  <div className="mt-3 space-y-2">
                    <AmountPicker value={co.amt} onChange={(x) => setClaimOpen({ id: v.id, amt: x })} max={partMax} decimals={d} symbol={symbol} logo={v.meta?.logo} address={v.token} maxLabel="Claimable" inputLabel="Amount to claim" error={partBad ? "More than what has vested." : null} extra={!co.amt.trim() ? "Empty claims everything vested." : undefined} />
                    <div className="grid grid-cols-2 gap-2">
                      <button type="button" className="btn btn-primary btn-sm" disabled={!!busy || partBad || claimable === 0n} onClick={() => claim(v, partAll ? null : partRaw)}>{busy === `r${v.id}` ? stage || "…" : partAll ? "Claim all" : `Claim ${co.amt.trim()}`}</button>
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => setClaimOpen(null)}>Cancel</button>
                    </div>
                  </div>
                )}
                {!v.listed && (give?.id === v.id ? (
                  <div className="mt-3 flex gap-2">
                    <input className="input h-9 min-w-0 flex-1 font-mono text-[12px]" placeholder="Recipient address" value={give.to} onChange={(e) => setGive({ id: v.id, to: e.target.value })} aria-label="Recipient" />
                    <button type="button" className="btn btn-primary btn-sm" disabled={!!busy} onClick={sendGive(v)}>{busy === `g${v.id}` ? "…" : "Send"}</button>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setGive(null)}>Cancel</button>
                  </div>
                ) : (
                  <div className="mt-3 grid grid-cols-3 gap-2">
                    <button type="button" className="btn btn-primary btn-sm" disabled={!!busy || claimable === 0n || !!co} onClick={() => setClaimOpen({ id: v.id, amt: "" })}>{busy === `r${v.id}` ? stage || "…" : "Claim"}</button>
                    <button type="button" className="btn btn-ghost btn-sm" disabled={!!busy || rem === 0n} onClick={() => onSell({ chain: v.chain, kind: "vest", vestId: v.id, label: claimable > 0n ? `${fromRaw(rem, d)} ${symbol} left. Claim the ${fromRaw(claimable, d)} vested first: a buyer gets it otherwise.` : `${fromRaw(rem, d)} ${symbol} left` })}>Sell</button>
                    <button type="button" className="btn btn-ghost btn-sm" disabled={!!busy} onClick={() => setGive({ id: v.id, to: "" })}>Give</button>
                  </div>
                ))}
                <div className="mt-2.5 border-t border-white/[0.06] pt-2">
                  {!h ? (
                    <button type="button" className="text-[11px] text-mut hover:text-white" onClick={() => loadHist(v)}>Claim history</button>
                  ) : h === "loading" ? (
                    <p className="text-[11px] text-mut">Loading history…</p>
                  ) : h === "error" ? (
                    <p className="text-[11px] text-warn">History unavailable. <button type="button" className="underline" onClick={() => loadHist(v)}>Retry</button></p>
                  ) : (
                    <ul className="space-y-1 text-[11px]">
                      {h.claims.map((x) => (
                        <li key={x.tx + x.amount} className="flex items-center justify-between gap-2">
                          <span className="text-mut">{x.at ? new Date(x.at * 1000).toLocaleString() : "-"}</span>
                          <a href={explorerTx(c, x.tx)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-mono text-fg hover:text-white">{fromRaw(x.amount, d)} {symbol}<ExternalLink size={10} /></a>
                        </li>
                      ))}
                      {!h.claims.length && <li className="text-mut">{h.complete ? "No claims yet." : "No claims found in recent history."}</li>}
                      {h.claims.length > 0 && !h.complete && <li className="text-mut">Older claims not scanned.</li>}
                    </ul>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {err && <p role="alert" className="mt-2 text-[12px] text-danger">{err}</p>}
      <LastTx last={last} />
      <Sheet open={lockOpen} onClose={() => setLockOpen(false)} title="Lock tokens">
        <CreateVest onDone={() => { load(); }} />
      </Sheet>
    </section>
  );
}

function CreateVest({ onDone }: { onDone: () => void }) {
  const w = useOtcWallet();
  const { busy, stage, run, last } = useAct();
  const [chainKey, setChainKey] = useState(OTC_TRADE_CHAINS[0]?.key ?? "");
  const c = otcChain(chainKey) as OtcChain | undefined;
  const [token, setToken] = useState("");
  const [amount, setAmount] = useState("");
  const [ben, setBen] = useState("");
  const [cliffPick, setCliffPick] = useState<DurationValue>({ kind: "preset", days: 30 });
  const [durPick, setDurPick] = useState<DurationValue>({ kind: "preset", days: 365 });
  const cliff = daysText(cliffPick), dur = daysText(durPick);
  const [err, setErr] = useState("");
  const me = c ? w.addressOn(c) : null;

  const submit = async () => {
    setErr("");
    if (!c) return;
    if (!me) return w.connect(c);
    const evm = c.family === "evm";
    const ok = (x: string) => (evm ? isAddress(x) : isSolAddress(x));
    if (!ok(token.trim())) return setErr("Enter a token address.");
    const beneficiary = ben.trim() || me;
    if (!ok(beneficiary)) return setErr("Beneficiary is not a valid address.");
    const meta = await getJson<{ meta: { decimals: number | null } }>(`/api/otc/token?chain=${c.key}&address=${token.trim()}`).catch(() => null);
    const dec = meta?.meta.decimals;
    if (dec == null) return setErr("Could not read the token.");
    const raw = toRaw(amount, dec);
    if (!raw) return setErr("Enter an amount.");
    const d = Math.round(Number(dur) * DAY), cl = Math.round(Number(cliff) * DAY);
    if (!(d > 0) || cl < 0 || cl > d) return setErr("Length > 0 and cliff ≤ length.");
    const res = await run("vest", c, (s) => evm ? evmCreateVest(w.connector, c, me, token.trim(), raw, beneficiary, 0, cl, d, s) : solCreateVest(c, me, token.trim(), raw, beneficiary, 0, cl, d, s), "Tokens locked.");
    if (res) onDone();
  };

  return (
    <div className="space-y-3.5">
      <Field label="Network">
        <select className="input w-full" value={chainKey} onChange={(e) => setChainKey(e.target.value)}>
          {OTC_TRADE_CHAINS.map((x) => <option key={x.key} value={x.key}>{x.label}</option>)}
        </select>
      </Field>
      <Field label="Token"><input className="input w-full font-mono" value={token} onChange={(e) => setToken(e.target.value)} spellCheck={false} placeholder={c?.family === "evm" ? "0x…" : "Mint"} /></Field>
      <Field label="Amount"><input className="input w-full font-mono" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0" /></Field>
      <Field label="Beneficiary" hint="empty = you"><input className="input w-full font-mono" value={ben} onChange={(e) => setBen(e.target.value)} spellCheck={false} /></Field>
      <div className="grid grid-cols-2 gap-2">
        <Field label="Cliff"><DurationSelect label="Vesting cliff" value={cliffPick} onChange={setCliffPick} allowNone presets={CLIFF_PRESETS} custom="days" summary="length" /></Field>
        <Field label="Length"><DurationSelect label="Vesting length" value={durPick} onChange={setDurPick} custom="days" summary="length" /></Field>
      </div>
      {err && <p role="alert" className="text-[12px] text-danger">{err}</p>}
      <button type="button" className="btn btn-primary btn-lg w-full" disabled={!!busy} onClick={submit}>{busy ? stage || "Working…" : me ? "Lock tokens" : "Connect wallet"}</button>
      <p className="text-center text-[11px] text-mut">Irrevocable. No UniPad fee.</p>
      <LastTx last={last} />
    </div>
  );
}
