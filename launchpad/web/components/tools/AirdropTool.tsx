"use client";
// Airdrop pools (UniAirdrop): create = fund a pool + publish the list on chain; claim = rebuild the list from the
// chain, find your row, claim with its proof (no server); my pools = take back what is left after the end date.
// Claim link: /tools?tool=airdrop&chain=<key>&pool=<id>
import { splitListLine } from "@/lib/tools/listLine";
import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { isAddress, type Address } from "viem";
import { bulkChain } from "@/lib/bulk/chains";
import { fromRaw, readToken, toRaw, tokenBalances, type SendToken } from "@/lib/client/tokens";
import { claimDrop, createAirdrop, isClaimed, isLive, poolList, poolsOf, readPool, reclaim, type Drop, type PoolView } from "@/lib/client/tools/uniTools";
import { ChainPicker } from "@/components/solarc/ChainPicker";
import { Field, Panel, Problem, Seg, short } from "@/components/solarc/ui";
import { Done, EvmConnect, errText, useEvm } from "./kit";
import { SetUp } from "./SetUp";
import { TOOL_CHAINS } from "./LockerTool";
import { RecipientCheck } from "@/components/RecipientCheck";

const DAY = 86_400;
const inputDate = (s: number) => new Date(s * 1000 - new Date().getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
const dateText = (s: number) => new Date(s * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/** "address, amount" per line (comma, tab, space or semicolon), or "address" alone with an equal share. */
function parseList(text: string, t: SendToken, equalEach: string): Drop[] {
  const seen = new Set<string>();
  const out: Drop[] = [];
  text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).forEach((line, i) => {
    const [a, amt] = splitListLine(line, i + 1);
    if (!isAddress(a)) throw new Error(`Line ${i + 1}: "${a.slice(0, 20)}" is not an address.`);
    if (seen.has(a.toLowerCase())) throw new Error(`Line ${i + 1}: ${short(a)} is listed twice.`);
    seen.add(a.toLowerCase());
    const raw = toRaw(amt ?? equalEach, t.decimals, `Line ${i + 1}`);
    if (raw <= 0n) throw new Error(`Line ${i + 1}: the amount must be above zero.`);
    if (raw >= 2n ** 128n) throw new Error(`Line ${i + 1}: amount too large.`);
    out.push({ account: a as Address, amount: raw });
  });
  if (!out.length) throw new Error("Paste the list: one wallet per line, with its amount.");
  return out;
}

export function AirdropTool() {
  const params = useSearchParams();
  const evm = useEvm();
  const linkPool = params.get("pool");
  const [key, setKey] = useState(params.get("chain") && TOOL_CHAINS.some((c) => c.key === params.get("chain")) ? params.get("chain")! : (TOOL_CHAINS.find((c) => c.key === "arc") ?? TOOL_CHAINS[0])?.key ?? "arc");
  const c = bulkChain(key);
  const [live, setLive] = useState<boolean | null>(null);
  const [tab, setTab] = useState<"create" | "claim" | "mine">(linkPool ? "claim" : "create");
  const [addr, setAddr] = useState("");
  const [token, setToken] = useState<SendToken | null>(null);
  const [bal, setBal] = useState<bigint | null>(null);
  const [text, setText] = useState("");
  const [equal, setEqual] = useState("");
  const [endAt, setEndAt] = useState(inputDate(Math.floor(Date.now() / 1000) + 30 * DAY));
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState<{ hash: string; note: string } | null>(null);
  const [created, setCreated] = useState<bigint | null>(null);
  const [poolId, setPoolId] = useState(linkPool ?? "");
  const [pool, setPool] = useState<{ p: PoolView; t: SendToken | null; list: Drop[]; mine: number; claimed: boolean } | null>(null);
  const [mine, setMine] = useState<Array<{ p: PoolView; t: SendToken | null }>>([]);
  const me = evm.evm?.address;

  useEffect(() => { setLive(null); isLive(c, "airdrop").then(setLive, () => setLive(false)); }, [c]);
  let preview: { n: number; total: bigint } | null = null, parseErr = "";
  if (token && text.trim()) { try { const l = parseList(text, token, equal); preview = { n: l.length, total: l.reduce((s, d) => s + d.amount, 0n) }; } catch (e) { parseErr = errText(e); } }

  const find = async () => {
    setBusy("find"); setError(""); setToken(null); setBal(null);
    try { const t = await readToken(c, addr); setToken(t); if (me) setBal((await tokenBalances(c, t, [me])).get(me.toLowerCase()) ?? 0n); }
    catch (e) { setError(errText(e)); } finally { setBusy(""); }
  };
  const create = async () => {
    setError(""); setDone(null); setCreated(null);
    try {
      const list = parseList(text, token!, equal);
      const total = list.reduce((s, d) => s + d.amount, 0n);
      if (bal !== null && total > bal) throw new Error(`The list needs ${fromRaw(total, token!.decimals)} ${token!.symbol}; you hold ${fromRaw(bal, token!.decimals)}.`);
      const end = Math.floor(new Date(endAt).getTime() / 1000);
      if (end < Date.now() / 1000 + 3600) throw new Error("Pick an end date at least an hour away.");
      const r = await createAirdrop(evm.evm!.info, me!, c, { token: token!.address as Address, list, end }, setBusy);
      setCreated(r.id); setDone({ hash: r.hashes[0], note: `Pool #${r.id} is live with ${list.length} wallets.` });
    } catch (e) { setError(errText(e)); } finally { setBusy(""); }
  };
  const open = async (id: string) => {
    setBusy("open"); setError(""); setPool(null);
    try {
      if (!/^\d+$/.test(id.trim())) throw new Error("Enter the pool number.");
      const p = await readPool(c, BigInt(id.trim()));
      if (!p) throw new Error(`No pool #${id} on ${c.name}.`);
      const [t, list] = await Promise.all([readToken(c, p.token).catch(() => null), poolList(c, p)]);
      const idx = me ? list.findIndex((d) => d.account.toLowerCase() === me.toLowerCase()) : -1;
      setPool({ p, t, list, mine: idx, claimed: idx >= 0 ? await isClaimed(c, p.id, idx) : false });
    } catch (e) { setError(errText(e)); } finally { setBusy(""); }
  };
  useEffect(() => { if (live && linkPool) void open(linkPool); }, [live, me]); // eslint-disable-line react-hooks/exhaustive-deps
  const claim = async () => {
    setBusy("claim"); setError("");
    try { const h = await claimDrop(evm.evm!.info, me!, c, pool!.p, pool!.list, pool!.mine); setDone({ hash: h, note: "Claimed." }); setPool((x) => (x ? { ...x, claimed: true } : x)); }
    catch (e) { setError(errText(e)); } finally { setBusy(""); }
  };
  const loadMine = async () => {
    if (!me || !live) return;
    const ps = await poolsOf(c, me).catch(() => []);
    setMine(await Promise.all(ps.map(async (p) => ({ p, t: await readToken(c, p.token).catch(() => null) }))));
  };
  useEffect(() => { if (tab === "mine") void loadMine(); }, [tab, me, live, c]); // eslint-disable-line react-hooks/exhaustive-deps
  const takeBack = async (id: bigint) => {
    setBusy(`re${id}`); setError("");
    try { setDone({ hash: await reclaim(evm.evm!.info, me!, c, id), note: "The rest is back in your wallet." }); await loadMine(); }
    catch (e) { setError(errText(e)); } finally { setBusy(""); }
  };
  const claimLink = (id: bigint) => `${window.location.origin}${window.location.pathname}?tool=airdrop&chain=${c.key}&pool=${id}`;
  const amt = (v: bigint, t: SendToken | null) => (t ? `${fromRaw(v, t.decimals)} ${t.symbol}` : String(v));

  return (
    <Panel title="Airdrop pool">
      <ChainPicker label="Chain" value={key} onChange={(k) => { setKey(k); setToken(null); setPool(null); setDone(null); }} chains={TOOL_CHAINS} />
      <EvmConnect state={evm} onError={setError} />
      {live === false && <SetUp c={c} tool="airdrop" evm={evm} onLive={() => setLive(true)} onError={setError} />}
      {live === null && <p className="text-[13px] text-mut">Checking {c.name}…</p>}
      {live && <>
        <Seg value={tab} onChange={setTab} options={[["create", "Create a pool"], ["claim", "Claim"], ["mine", "My pools"]]} />
        {tab === "create" && <>
          <Field label="Token address"><div className="flex gap-2"><input className="input flex-1 font-mono text-[13px]" value={addr} onChange={(e) => { setAddr(e.target.value); setToken(null); }} placeholder="0x…" /><button type="button" className="btn-ghost btn-sm" disabled={!!busy || !addr.trim()} onClick={() => void find()}>Find</button></div></Field>
          {token && <>
            <p className="text-[13px] text-mut">{token.symbol}{bal !== null ? <> · you hold <span className="num text-fg">{fromRaw(bal, token.decimals)}</span></> : ""}</p>
            <Field label="Wallets and amounts" hint="One per line: address, amount. Or only addresses with an equal amount below."><textarea className="input min-h-36 font-mono text-[12px]" value={text} onChange={(e) => setText(e.target.value)} placeholder={"0xabc…, 100\n0xdef…, 250"} /></Field>
            {c.chainId ? <RecipientCheck addresses={text.split(/\r?\n/).map((l) => l.trim().split(/[\s,;]+/)[0] ?? "")} chainId={c.chainId} /> : null}
            <Field label="Equal amount for lines without one (optional)"><input className="input" inputMode="decimal" value={equal} onChange={(e) => setEqual(e.target.value)} placeholder="e.g. 50" /></Field>
            <Field label="Claims close on" hint="After this date you can take back what nobody claimed"><input type="datetime-local" className="input" value={endAt} onChange={(e) => setEndAt(e.target.value)} /></Field>
            {preview && <div className="rounded-xl border border-acc/25 bg-acc/[0.06] px-3 py-2.5 text-[13px] text-fg"><span className="num">{preview.n} wallets · {fromRaw(preview.total, token.decimals)} {token.symbol} in the pool</span><div className="text-[12px] text-mut">Transactions: approve, create, and {Math.ceil(preview.n / 800)} to publish the list. No UniPad fee.</div></div>}
            {parseErr && <Problem text={parseErr} />}
            <button type="button" className="btn-primary w-full" disabled={!!busy || !me || !preview} onClick={() => void create()}>{busy || "Create the pool"}</button>
          </>}
          {created !== null && <div className="space-y-1.5 rounded-xl border border-up/30 bg-up/[0.06] p-3 text-[13px]"><p className="text-up">Share this link: each wallet opens it and claims.</p><div className="flex gap-2"><input readOnly className="input flex-1 text-[12px]" value={claimLink(created)} /><button type="button" className="btn-ghost btn-sm" onClick={() => void navigator.clipboard.writeText(claimLink(created))}>Copy</button></div></div>}
        </>}
        {tab === "claim" && <>
          <Field label="Pool number"><div className="flex gap-2"><input className="input flex-1" inputMode="numeric" value={poolId} onChange={(e) => setPoolId(e.target.value)} placeholder="e.g. 3" /><button type="button" className="btn-ghost btn-sm" disabled={!!busy || !poolId.trim()} onClick={() => void open(poolId)}>{busy === "open" ? "Reading…" : "Open"}</button></div></Field>
          {pool && (
            <div className="space-y-2 rounded-xl border border-white/[0.08] bg-white/[0.02] p-3 text-[13px]">
              <div className="grid grid-cols-2 gap-y-1 text-[12px] text-mut">
                <span>Token</span><span className="text-right text-fg">{pool.t?.symbol ?? short(pool.p.token)}</span>
                <span>Wallets</span><span className="num text-right text-fg">{pool.list.length}</span>
                <span>Claimed</span><span className="num text-right text-fg">{amt(pool.p.claimed, pool.t)} of {amt(pool.p.total, pool.t)}</span>
                <span>Closes</span><span className="text-right text-fg">{dateText(pool.p.end)}</span>
              </div>
              {!me ? <p className="text-mut">Connect your wallet to claim.</p>
                : pool.mine < 0 ? <p className="text-mut">This wallet ({short(me)}) is not on the list.</p>
                : pool.claimed ? <p className="text-up">You claimed {amt(pool.list[pool.mine].amount, pool.t)}.</p>
                : Date.now() / 1000 > pool.p.end ? <p className="text-mut">Claims closed on {dateText(pool.p.end)}.</p>
                : <button type="button" className="btn-primary w-full" disabled={!!busy} onClick={() => void claim()}>{busy === "claim" ? "Claiming…" : `Claim ${amt(pool.list[pool.mine].amount, pool.t)}`}</button>}
            </div>
          )}
        </>}
        {tab === "mine" && (
          <div className="space-y-2">
            {!me ? <p className="text-[13px] text-mut">Connect your wallet to see your pools.</p> : !mine.length ? <p className="text-[13px] text-mut">No pools from this wallet on {c.name}.</p> : mine.map(({ p, t }) => {
              const over = Date.now() / 1000 > p.end;
              return (
                <div key={String(p.id)} className="space-y-1.5 rounded-xl border border-white/[0.08] bg-white/[0.02] p-3 text-[13px]">
                  <div className="flex justify-between"><span className="font-semibold text-fg">Pool #{String(p.id)} · {t?.symbol ?? short(p.token)}</span><span className={over ? "chip-mut" : "chip-ok"}>{over ? "closed" : "open"}</span></div>
                  <p className="text-[12px] text-mut">Claimed <span className="num text-fg">{amt(p.claimed, t)}</span> of {amt(p.total, t)} · closes {dateText(p.end)}</p>
                  <div className="flex flex-wrap gap-1.5">
                    <button type="button" className="btn-ghost btn-sm" onClick={() => void navigator.clipboard.writeText(claimLink(p.id))}>Copy claim link</button>
                    {over && !p.reclaimed && p.claimed < p.total && <button type="button" className="btn-primary btn-sm" disabled={!!busy} onClick={() => void takeBack(p.id)}>Take back {amt(p.total - p.claimed, t)}</button>}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </>}
      {done && <Done c={c} hash={done.hash}>{done.note}</Done>}
      <Problem text={error} />
    </Panel>
  );
}
