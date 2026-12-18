"use client";
// Token locker and LP locker (one contract, UniLocker). Lock: approve + lock, then a proof link. My locks: every lock
// the connected wallet receives, with withdraw / collect fees / extend. ?chain=<key>&lock=<id> opens a lock's proof.
import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { formatUnits, isAddress, type Address } from "viem";
import { WITHIN_CHAINS, bulkChain, type BulkChain } from "@/lib/bulk/chains";
import { readToken, toRaw, tokenBalances, type SendToken } from "@/lib/client/tokens";
import { isLive, lockNft, lockToken, lockerCall, locksOf, readLock, toolAddress, type LockView } from "@/lib/client/tools/uniTools";
import { CREATE2_CHAINS } from "@/lib/generated/uniTools";
import { ChainPicker } from "@/components/solarc/ChainPicker";
import { Field, Panel, Problem, Seg, short } from "@/components/solarc/ui";
import { Done, EvmConnect, errText, useEvm } from "./kit";
import { SetUp } from "./SetUp";
import { recipientBlockReason } from "@/lib/recipientSafety";
import { RecipientCheck } from "@/components/RecipientCheck";
import { DurationSelect } from "@/components/DurationSelect";
import { resolveDuration, type DurationValue } from "@/lib/duration";

// zkSync and Abstract run EVM bytecode through an emulator: the deployer is there, but the address is unproven, so not yet
// + inbox chains (Elysium): the deterministic deployer is there (eth_getCode 2026-11-08), sends go via the inbox
export const TOOL_CHAINS = WITHIN_CHAINS.filter((c) => c.family === "evm" && ((CREATE2_CHAINS as readonly string[]).includes(c.key) || !!c.inbox) && c.key !== "zksync" && c.key !== "abstract");
const DAY = 86_400;
/** Each chain's position manager (the NFT contract of its main DEX), filled in for "Position" LP locks. Arc's pools are
 *  Uniswap v4: its positions lock and unlock like any other, but v4 fees cannot be collected while locked. */
const POSM: Record<string, { address: Address; label: string; v4?: boolean }> = {
  arc: { address: "0x6049c9a0e26405c0985f9e3685c87d0ae917f82b", label: "Uniswap v4 positions", v4: true },
  eth: { address: "0xC36442b4a4522E871399CD717aBDD847Ab11FE88", label: "Uniswap v3 positions" },
  arb: { address: "0xC36442b4a4522E871399CD717aBDD847Ab11FE88", label: "Uniswap v3 positions" },
  opt: { address: "0xC36442b4a4522E871399CD717aBDD847Ab11FE88", label: "Uniswap v3 positions" },
  pol: { address: "0xC36442b4a4522E871399CD717aBDD847Ab11FE88", label: "Uniswap v3 positions" },
  bas: { address: "0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1", label: "Uniswap v3 positions" },
  bsc: { address: "0x7b8A01B39D58278b5DE7e48c8449c9f4F5170613", label: "Uniswap v3 positions" },
};
const isV4 = (a: string) => Object.values(POSM).some((p) => p.v4 && p.address.toLowerCase() === a.toLowerCase());
/** Locks seen this visit, per chain + wallet: shown at once on return, then refreshed. */
const lockCache = new Map<string, LockView[]>();
const dateText = (s: number) => new Date(s * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const toUnix = (v: string) => Math.floor(new Date(v).getTime() / 1000);
const inputDate = (s: number) => new Date(s * 1000 - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
const proofLink = (c: BulkChain, id: bigint, kind: "token" | "lp") => `${typeof window !== "undefined" ? window.location.origin : ""}${window.location.pathname}?tool=${kind === "lp" ? "lp-locker" : "locker"}&chain=${c.key}&lock=${id}`;

/** Exact token amount (no float rounding), with thousands separators. */
const exact = (v: bigint, d: number) => { const [i, f] = formatUnits(v, d).split("."); return `${BigInt(i).toLocaleString("en-US")}${f ? `.${f}` : ""}`; };

function LockCard({ c, l, t, mine, onAct, busy }: { c: BulkChain; l: LockView; t?: SendToken; mine: boolean; onAct?: (fn: "withdraw" | "collectFees" | "extend", arg?: number) => void; busy?: boolean }) {
  const now = Date.now() / 1000;
  // "Extend by": presets count from the lock's CURRENT end, never from now.
  const [ext, setExt] = useState<DurationValue>({ kind: "preset", days: 30 });
  const extTo = resolveDuration(ext, { baseSec: l.end }).unlockAt;
  const nft = l.kind === 1;
  const open = now >= l.end;
  const finished = l.withdrawn >= l.amount;
  const amt = (v: bigint) => (t ? `${exact(v, t.decimals)} ${t.symbol}` : String(v));
  return (
    <div className="space-y-2 rounded-xl border border-white/[0.08] bg-white/[0.02] p-3 text-[13px]">
      <div className="flex items-center justify-between"><span className="font-semibold text-fg">Lock #{String(l.id)} · {nft ? `position #${l.tokenId}` : (t?.symbol ?? "token")}</span><span className={finished ? "chip-mut" : open ? "chip-ok" : "chip-mut"}>{finished ? "withdrawn" : open ? "unlocked" : "locked"}</span></div>
      <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[12px] text-mut">
        {!nft && <><span>Locked</span><span className="num text-right text-fg">{amt(l.amount)}</span></>}
        {!nft && l.withdrawn > 0n && <><span>Withdrawn</span><span className="num text-right text-fg">{amt(l.withdrawn)}</span></>}
        {!nft && !finished && <><span>Withdrawable now</span><span className="num text-right text-fg">{amt(l.claimableNow)}</span></>}
        <span>Unlocks</span><span className="text-right text-fg">{dateText(l.end)}</span>
        {l.start < l.end && !nft && <><span>Vesting from</span><span className="text-right text-fg">{dateText(l.start)}</span></>}
        <span>Beneficiary</span><span className="num text-right text-fg">{short(l.beneficiary)}</span>
        <span>Asset</span><a className="num text-right text-acc underline" href={`${c.explorer}/address/${l.asset}`} target="_blank" rel="noreferrer">{short(l.asset)}</a>
      </div>
      {mine && onAct && (
        <div className="flex flex-wrap gap-1.5 pt-1">
          {(nft ? open : l.claimableNow > 0n) && <button type="button" className="btn-primary btn-sm" disabled={busy} onClick={() => onAct("withdraw")}>Withdraw</button>}
          {nft && !finished && !isV4(l.asset) && <button type="button" className="btn-ghost btn-sm" disabled={busy} onClick={() => onAct("collectFees")}>Collect fees</button>}
          {!finished && <span className="flex w-full flex-wrap items-start gap-1.5 sm:w-auto"><DurationSelect className="w-44" compact label={`Extend lock ${String(l.id)} by`} value={ext} onChange={setExt} baseSec={l.end} presets={[30, 90, 180, 365, 730]} custom="datetime" unlockWord="New unlock" /><button type="button" className="btn-ghost btn-sm" disabled={busy || !(extTo > l.end)} onClick={() => onAct("extend", extTo)}>Extend</button></span>}
        </div>
      )}
    </div>
  );
}

export function LockerTool({ kind }: { kind: "token" | "lp" }) {
  const params = useSearchParams();
  const evm = useEvm();
  const [key, setKey] = useState(params.get("chain") && TOOL_CHAINS.some((c) => c.key === params.get("chain")) ? params.get("chain")! : (TOOL_CHAINS.find((c) => c.key === "arc") ?? TOOL_CHAINS[0])?.key ?? "arc");
  const c = bulkChain(key);
  const [live, setLive] = useState<boolean | null>(null);
  const [tab, setTab] = useState<"lock" | "mine">("lock");
  const [lpType, setLpType] = useState<"v2" | "v3">(POSM[key]?.v4 ? "v3" : "v2");
  const [addr, setAddr] = useState("");
  const [tokenId, setTokenId] = useState("");
  const [token, setToken] = useState<SendToken | null>(null);
  const [bal, setBal] = useState<bigint | null>(null);
  const [amount, setAmount] = useState("");
  const [schedule, setSchedule] = useState<"cliff" | "vest">("cliff");
  const [startAt, setStartAt] = useState(inputDate(Math.floor(Date.now() / 1000) + 60 * 5));
  const [endPick, setEndPick] = useState<DurationValue>({ kind: "preset", days: 180 });
  const [to, setTo] = useState("");
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState<{ hash: string; id?: bigint } | null>(null);
  const [mine, setMine] = useState<LockView[]>([]);
  const [syms, setSyms] = useState<Map<string, SendToken>>(new Map());
  const [proof, setProof] = useState<LockView | null>(null);
  const me = evm.evm?.address;

  useEffect(() => { setLive(null); isLive(c, "locker").then(setLive, () => setLive(false)); }, [c]);
  // a "Position" lock on a chain we know: the position manager is filled in; Arc has no v2 LP tokens, so it opens there
  useEffect(() => { if (kind === "lp") { if (POSM[key]?.v4) setLpType("v3"); if (lpType === "v3" && POSM[key]) setAddr(POSM[key].address); } }, [key, lpType, kind]); // eslint-disable-line react-hooks/exhaustive-deps
  // ?lock=<id>: show that lock's proof
  useEffect(() => {
    const id = params.get("lock");
    if (!id || !/^\d+$/.test(id) || !live) return;
    readLock(c, BigInt(id)).then(async (l) => { setProof(l); if (l && l.kind === 0) { const t = await readToken(c, l.asset).catch(() => null); if (t) setSyms((m) => new Map(m).set(l.asset.toLowerCase(), t)); } }, () => setProof(null));
  }, [params, c, live]);
  const loadMine = async () => {
    if (!me || !live) return;
    const ck = `${c.key}:${me.toLowerCase()}`;
    if (lockCache.has(ck)) setMine(lockCache.get(ck)!);
    const list = await locksOf(c, me).catch(() => lockCache.get(ck) ?? []);
    // a lock stays listed under its old beneficiary after a transfer: keep only the ones this wallet can act on
    const mineNow = list.filter((l) => l.beneficiary.toLowerCase() === me.toLowerCase() && (kind === "lp" ? true : l.kind === 0));
    lockCache.set(ck, mineNow); setMine(mineNow);
    const ts = await Promise.all([...new Set(list.filter((l) => l.kind === 0 && !syms.has(l.asset.toLowerCase())).map((l) => l.asset))].map((a) => readToken(c, a).catch(() => null)));
    setSyms((m) => { const n = new Map(m); ts.forEach((t) => t && n.set(t.address.toLowerCase(), t)); return n; });
  };
  useEffect(() => { void loadMine(); }, [me, live, c, tab]); // eslint-disable-line react-hooks/exhaustive-deps

  const find = async () => {
    setBusy("find"); setError(""); setToken(null); setBal(null);
    try { const t = await readToken(c, addr); setToken(t); if (me) setBal((await tokenBalances(c, t, [me])).get(me.toLowerCase()) ?? 0n); }
    catch (e) { setError(errText(e)); } finally { setBusy(""); }
  };
  const lock = async () => {
    setBusy("lock"); setError(""); setDone(null);
    try {
      const now = Date.now() / 1000;
      const end = resolveDuration(endPick, { baseSec: Math.floor(now) }).unlockAt;
      if (!(end > now + 60)) throw new Error("Pick an unlock date in the future.");
      const beneficiary = (to.trim() || me) as Address;
      if (!isAddress(beneficiary)) throw new Error("The receiving wallet is not a valid address.");
      { const blocked = recipientBlockReason(beneficiary); if (blocked) throw new Error(blocked); }
      if (kind === "lp" && lpType === "v3") {
        if (!isAddress(addr.trim())) throw new Error("Paste the position manager's address (0x…).");
        if (!/^\d+$/.test(tokenId.trim())) throw new Error("Enter the position id (a number).");
        setDone(await lockNft(evm.evm!.info, me!, c, { nft: addr.trim() as Address, tokenId: BigInt(tokenId.trim()), beneficiary, end }));
      } else {
        const raw = toRaw(amount, token!.decimals);
        if (raw <= 0n) throw new Error("Enter an amount above zero.");
        if (bal !== null && raw > bal) throw new Error(`You hold ${exact(bal, token!.decimals)} ${token!.symbol}.`);
        const start = schedule === "vest" ? toUnix(startAt) : end;
        if (start > end) throw new Error("Vesting must start before it ends.");
        setDone(await lockToken(evm.evm!.info, me!, c, { token: token!.address as Address, amount: raw, beneficiary, start, end }));
        setAmount(""); setBal((await tokenBalances(c, token!, [me!]).catch(() => null))?.get(me!.toLowerCase()) ?? null);
      }
      void loadMine();
    } catch (e) { setError(errText(e)); } finally { setBusy(""); }
  };
  const act = async (l: LockView, fn: "withdraw" | "collectFees" | "extend", arg?: number) => {
    setBusy(`act${l.id}`); setError("");
    try { const h = await lockerCall(evm.evm!.info, me!, c, fn, fn === "extend" ? [l.id, BigInt(arg!)] : [l.id]); setDone({ hash: h }); await loadMine(); }
    catch (e) { setError(errText(e)); } finally { setBusy(""); }
  };

  return (
    <div className="space-y-4">
      {proof && (
        <Panel title={`Lock #${String(proof.id)} on ${c.name}`} sub={<>Read from the UniLocker contract <span className="num">{short(toolAddress("locker"))}</span>: it has no owner, so only the beneficiary can ever withdraw.</>}>
          <LockCard c={c} l={proof} t={syms.get(proof.asset.toLowerCase())} mine={false} />
        </Panel>
      )}
      <Panel title={kind === "lp" ? "Lock liquidity" : "Lock tokens"}>
        <ChainPicker label="Chain" value={key} onChange={(k) => { setKey(k); setToken(null); setDone(null); }} chains={TOOL_CHAINS} />
        <EvmConnect state={evm} onError={setError} />
        {live === false && <SetUp c={c} tool="locker" evm={evm} onLive={() => setLive(true)} onError={setError} />}
        {live && <>
          <Seg value={tab} onChange={setTab} options={[["lock", "New lock"], ["mine", `My locks${mine.length ? ` (${mine.length})` : ""}`]]} />
          {tab === "lock" ? <>
            {kind === "lp" && <Seg value={lpType} onChange={(v) => { setLpType(v); setToken(null); setAddr(""); }} options={[["v2", "LP token (v2)"], ["v3", POSM[key]?.v4 ? "Position (v4)" : "Position (v3)"]]} />}
            {kind === "lp" && lpType === "v3" ? <>
              <Field label="Position manager" hint={POSM[key] ? `${POSM[key].label} on ${c.name}, filled in.${POSM[key].v4 ? " Fees stay in a v4 position while it is locked and come back with it." : ""}` : "The NFT contract of the DEX (e.g. Uniswap's position manager)."}><input className="input font-mono text-[13px]" value={addr} onChange={(e) => setAddr(e.target.value)} placeholder="0x…" /></Field>
              <Field label="Position id"><input className="input" inputMode="numeric" value={tokenId} onChange={(e) => setTokenId(e.target.value)} placeholder="e.g. 123456" /></Field>
            </> : <>
              <Field label={kind === "lp" ? "LP token address" : "Token address"}><div className="flex gap-2"><input className="input flex-1 font-mono text-[13px]" value={addr} onChange={(e) => { setAddr(e.target.value); setToken(null); }} placeholder="0x…" /><button type="button" className="btn-ghost btn-sm" disabled={!!busy || !addr.trim()} onClick={() => void find()}>Find</button></div></Field>
              {token && <>
                <p className="text-[13px] text-mut">{token.symbol}{bal !== null ? <> · you hold <span className="num text-fg">{exact(bal, token.decimals)}</span></> : ""}</p>
                <Field label="Amount"><div className="flex gap-2"><input className="input flex-1" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.0" />{bal ? <button type="button" className="btn-ghost btn-sm" onClick={() => setAmount(formatUnits(bal, token.decimals))}>Max</button> : null}</div></Field>
                {kind === "token" && <Seg value={schedule} onChange={setSchedule} options={[["cliff", "All at once on a date"], ["vest", "Release gradually (vesting)"]]} />}
              </>}
            </>}
            {kind === "token" && schedule === "vest" && <Field label="Vesting starts"><input type="datetime-local" className="input" value={startAt} onChange={(e) => setStartAt(e.target.value)} /></Field>}
            <Field label={schedule === "vest" && kind === "token" ? "Fully unlocked in" : "Lock for"}>
              <DurationSelect label={schedule === "vest" && kind === "token" ? "Fully unlocked after" : "Lock for"} value={endPick} onChange={setEndPick} custom="datetime"
                unlockWord={schedule === "vest" && kind === "token" ? "Fully unlocked" : "Unlocks"} />
            </Field>
            <Field label="Who can withdraw" hint="Leave empty for your own wallet"><input className="input font-mono text-[13px]" value={to} onChange={(e) => setTo(e.target.value)} placeholder={me ?? "0x…"} /></Field>
            {c.family === "evm" && c.chainId ? <RecipientCheck addresses={[to]} chainId={c.chainId} /> : null}
            <button type="button" className="btn-primary w-full" disabled={!!busy || !me || (kind === "lp" && lpType === "v3" ? !addr || !tokenId : !token || !amount)} onClick={() => void lock()}>{busy === "lock" ? "Locking…" : "Approve and lock"}</button>
            <p className="text-[12px] text-mut">No UniPad fee. The locker has no owner: nobody, UniPad included, can move what you lock.</p>
          </> : (
            <div className="space-y-2">
              {!me ? <p className="text-[13px] text-mut">Connect your wallet to see your locks.</p> : mine.length ? mine.map((l) => <LockCard key={String(l.id)} c={c} l={l} t={syms.get(l.asset.toLowerCase())} mine busy={busy === `act${l.id}`} onAct={(fn, a) => void act(l, fn, a)} />) : <p className="text-[13px] text-mut">No locks for this wallet on {c.name}.</p>}
            </div>
          )}
        </>}
        {live === null && <div className="animate-pulse space-y-2" aria-label={`Checking ${c.name}`}><div className="h-9 rounded-xl bg-white/[0.05]" /><div className="h-9 rounded-xl bg-white/[0.04]" /><div className="h-11 rounded-xl bg-white/[0.04]" /></div>}
        {done && <Done c={c} hash={done.hash}>{done.id !== undefined ? <>Locked as #{String(done.id)}. <button type="button" className="underline" onClick={() => void navigator.clipboard.writeText(proofLink(c, done.id!, kind))}>Copy proof link</button></> : "Done."}</Done>}
        <Problem text={error} />
      </Panel>
    </div>
  );
}
