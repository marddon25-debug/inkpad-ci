"use client";
// The small /tools: on-chain message, token burn, approval revoke, bulk balance checker. Each picks a chain, uses
// the right wallet for it (Solana wallet on Solana, an EVM extension elsewhere) and shows the transaction link.
import { useState } from "react";
import { isAddress, type Address, type Hex } from "viem";
import { address as solAddress, type Address as SolAddress } from "@solana/kit";
import { WITHIN_CHAINS, bulkChain, type BulkChain } from "@/lib/bulk/chains";
import { evmBalances } from "@/lib/client/bulk";
import { solManyBalances } from "@/lib/client/solarc";
import { fromRaw, readToken, toRaw, tokenBalances, type SendToken, exactRaw } from "@/lib/client/tokens";
import { allowanceOf, evmBurn, evmMessage, approvalsOf, evmRevoke, readEvmMessage, solBurn, solMessage } from "@/lib/client/tools/actions";
import type { SolanaWalletState } from "@/lib/sol/wallet";
import { SolConnectList } from "@/components/sol/SolWallet";
import { ChainPicker } from "@/components/solarc/ChainPicker";
import { Field, Panel, Problem, Seg, short } from "@/components/solarc/ui";
import { Done, EvmConnect, errText, useEvm } from "./kit";
import { recipientBlockReason, solRecipientBlockReason } from "@/lib/recipientSafety";
import { RecipientCheck } from "@/components/RecipientCheck";

const WALLET_CHAIN = "solana:mainnet";
const EVM_CHAINS = WITHIN_CHAINS.filter((c) => c.family === "evm");

/** The wallet for the picked chain, connected or a connect prompt. */
function WalletFor({ c, sol, evm, onError }: { c: BulkChain; sol: SolanaWalletState; evm: ReturnType<typeof useEvm>; onError: (e: string) => void }) {
  if (c.family === "sol") return sol.address
    ? <div className="tile flex items-center justify-between px-3 py-2.5 text-[13px]"><span className="font-semibold text-fg">{sol.wallet?.name}</span><span className="num text-mut">{short(sol.address)}</span></div>
    : <SolConnectList w={sol} title="Connect a Solana wallet" onError={onError} />;
  return <EvmConnect state={evm} onError={onError} />;
}
const ready = (c: BulkChain, sol: SolanaWalletState, evm: ReturnType<typeof useEvm>) => (c.family === "sol" ? !!sol.address : !!evm.evm);

// ── on-chain message ──
export function MessageTool({ sol }: { sol: SolanaWalletState }) {
  const evm = useEvm();
  const [key, setKey] = useState("arc");
  const [mode, setMode] = useState<"send" | "read">("send");
  const [to, setTo] = useState("");
  const [text, setText] = useState("");
  const [hash, setHash] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState<string>("");
  const [read, setRead] = useState<{ from: string; to: string | null; text: string } | null>(null);
  const c = bulkChain(key);
  const bytes = new TextEncoder().encode(text).length;
  const send = async () => {
    setBusy(true); setError(""); setDone("");
    try {
      if (c.family === "sol") {
        if (to.trim()) { try { solAddress(to.trim()); } catch { throw new Error("That is not a Solana address."); } }
        setDone(await solMessage(sol.capture(), WALLET_CHAIN, to.trim() || null, text));
      } else {
        if (!isAddress(to.trim())) throw new Error("Paste the recipient's address (0x…).");
        { const blocked = recipientBlockReason(to.trim()); if (blocked) throw new Error(blocked); }
        setDone(await evmMessage(evm.evm!.info, evm.evm!.address, c, to.trim() as Address, text));
      }
    } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };
  const lookup = async () => {
    setBusy(true); setError(""); setRead(null);
    try { if (!/^0x[0-9a-fA-F]{64}$/.test(hash.trim())) throw new Error("Paste a transaction hash (0x… 66 characters)."); setRead(await readEvmMessage(c, hash.trim() as Hex)); }
    catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };
  return (
    <Panel title="On-chain message" sub="Write a message into a transaction, to any wallet. It stays on the chain for good and anyone can read it.">
      <Seg value={mode} onChange={setMode} options={[["send", "Send a message"], ["read", "Read a message"]]} />
      <ChainPicker label="Chain" value={key} onChange={setKey} chains={mode === "read" ? EVM_CHAINS : WITHIN_CHAINS} />
      {mode === "send" ? <>
        <WalletFor c={c} sol={sol} evm={evm} onError={setError} />
        <Field label={c.family === "sol" ? "To (optional)" : "To"}><input className="input font-mono text-[13px]" value={to} onChange={(e) => setTo(e.target.value)} placeholder={c.family === "sol" ? "Solana address" : "0x…"} /></Field>
        {c.family === "evm" && c.chainId ? <RecipientCheck addresses={[to]} chainId={c.chainId} /> : null}
        <Field label="Message" hint={<span className="num">{bytes} bytes{c.family === "sol" ? " of 560" : ""}</span>}>
          <textarea className="input min-h-28 text-[14px]" value={text} onChange={(e) => setText(e.target.value)} placeholder="gm. Saw your wallet, let's talk." />
        </Field>
        <p className="text-[12px] text-mut">Costs only the network fee. {c.family === "sol" ? "Sent with Solana's Memo program." : "Sent as the transaction's input data, which every explorer shows."}</p>
        <button type="button" className="btn-primary w-full" disabled={busy || !ready(c, sol, evm) || !text.trim()} onClick={() => void send()}>{busy ? "Sending…" : "Send message"}</button>
        {done && <Done c={c} hash={done}>Message sent.</Done>}
      </> : <>
        <Field label="Transaction hash"><input className="input font-mono text-[13px]" value={hash} onChange={(e) => setHash(e.target.value)} placeholder="0x…" /></Field>
        <button type="button" className="btn-primary w-full" disabled={busy || !hash.trim()} onClick={() => void lookup()}>{busy ? "Reading…" : "Read message"}</button>
        {read && <div className="space-y-1 rounded-xl border border-white/[0.08] p-3"><p className="text-[12px] text-mut">From <span className="num">{short(read.from)}</span>{read.to ? <> to <span className="num">{short(read.to)}</span></> : null}</p><p className="whitespace-pre-wrap break-words text-[14px] text-fg">{read.text}</p></div>}
      </>}
      <Problem text={error} />
    </Panel>
  );
}

// ── burn ──
export function BurnTool({ sol }: { sol: SolanaWalletState }) {
  const evm = useEvm();
  const [key, setKey] = useState("arc");
  const [addr, setAddr] = useState("");
  const [token, setToken] = useState<SendToken | null>(null);
  const [bal, setBal] = useState<bigint | null>(null);
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState<{ hash: string; note: string } | null>(null);
  const c = bulkChain(key);
  const me = c.family === "sol" ? sol.address : evm.evm?.address;
  const find = async () => {
    setBusy(true); setError(""); setToken(null); setBal(null);
    try {
      const t = await readToken(c, addr); setToken(t);
      if (me) setBal((await tokenBalances(c, t, [me])).get(c.family === "evm" ? me.toLowerCase() : me) ?? 0n);
    } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };
  const burn = async () => {
    setBusy(true); setError(""); setDone(null);
    try {
      const raw = toRaw(amount, token!.decimals);
      if (raw <= 0n) throw new Error("Enter an amount above zero.");
      if (bal !== null && raw > bal) throw new Error(`You hold ${fromRaw(bal, token!.decimals)} ${token!.symbol}.`);
      if (c.family === "sol") setDone({ hash: await solBurn(sol.capture(), WALLET_CHAIN, { mint: token!.address, program: token!.program!, decimals: token!.decimals }, raw), note: "Burned: the token's supply went down." });
      else { const r = await evmBurn(evm.evm!.info, evm.evm!.address, c, token!.address as Address, raw); setDone({ hash: r.hash, note: r.how === "burn" ? "Burned: the token's supply went down." : "Sent to the dead address 0x…dEaD (this token has no burn function)." }); }
      setBal((b) => (b === null ? b : b - raw));
    } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };
  return (
    <Panel title="Burn tokens" sub="Destroy tokens you hold, for good. Uses the token's own burn when it has one.">
      <ChainPicker label="Chain" value={key} onChange={(k) => { setKey(k); setToken(null); }} chains={WITHIN_CHAINS} />
      <WalletFor c={c} sol={sol} evm={evm} onError={setError} />
      <Field label="Token address"><div className="flex gap-2"><input className="input flex-1 font-mono text-[13px]" value={addr} onChange={(e) => { setAddr(e.target.value); setToken(null); }} placeholder={c.family === "sol" ? "Mint address" : "0x…"} /><button type="button" className="btn-ghost btn-sm" disabled={busy || !addr.trim()} onClick={() => void find()}>Find</button></div></Field>
      {token && <>
        <p className="text-[13px] text-mut">{token.symbol} · {token.decimals} decimals{bal !== null ? <> · you hold <span className="num text-fg">{fromRaw(bal, token.decimals)}</span></> : ""}</p>
        <Field label="Amount to burn"><div className="flex gap-2"><input className="input flex-1" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.0" />{bal ? <button type="button" className="btn-ghost btn-sm" onClick={() => setAmount(exactRaw(bal, token.decimals))}>Max</button> : null}</div></Field>
        <p className="rounded-lg border border-warn/30 bg-warn/[0.05] px-3 py-2 text-[12px] text-warn">Burned tokens can never be recovered.</p>
        <button type="button" className="btn-primary w-full" disabled={busy || !ready(c, sol, evm) || !amount} onClick={() => void burn()}>{busy ? "Burning…" : `Burn ${amount || ""} ${token.symbol}`}</button>
      </>}
      {done && <Done c={c} hash={done.hash}>{done.note}</Done>}
      <Problem text={error} />
    </Panel>
  );
}

// ── revoke ──
export function RevokeTool() {
  const evm = useEvm();
  const [key, setKey] = useState("arc");
  const [token, setToken] = useState("");
  const [spender, setSpender] = useState("");
  const [allow, setAllow] = useState<{ raw: bigint; t: SendToken } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const [found, setFound] = useState<null | { t: SendToken; list: Array<{ spender: Address; raw: bigint }> }>(null);
  const [scan, setScan] = useState("");
  const c = bulkChain(key);
  /** inbox chains (Elysium): list every spender you approved for this token that can still spend it */
  const findAll = async () => {
    setBusy(true); setError(""); setFound(null); setDone("");
    try {
      const t = await readToken(c, token);
      const list = await approvalsOf(c, t.address as Address, evm.evm!.address, (d, n) => setScan(`reading ${c.name} history ${Math.round((d * 100) / n)}%`));
      setFound({ t, list });
    } catch (e) { setError(errText(e)); } finally { setBusy(false); setScan(""); }
  };
  const revokeOne = async (t: SendToken, sp: Address) => {
    setBusy(true); setError("");
    try { setDone(await evmRevoke(evm.evm!.info, evm.evm!.address, c, t.address as Address, sp)); setFound((f) => (f ? { ...f, list: f.list.filter((x) => x.spender !== sp) } : f)); }
    catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };
  const check = async () => {
    setBusy(true); setError(""); setAllow(null); setDone("");
    try {
      if (!isAddress(spender.trim())) throw new Error("Paste the spender's address (0x…).");
      const t = await readToken(c, token);
      setAllow({ raw: await allowanceOf(c, t.address as Address, evm.evm!.address, spender.trim() as Address), t });
    } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };
  const revoke = async () => {
    setBusy(true); setError("");
    try { setDone(await evmRevoke(evm.evm!.info, evm.evm!.address, c, allow!.t.address as Address, spender.trim() as Address)); setAllow((a) => (a ? { ...a, raw: 0n } : a)); }
    catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };
  const unlimited = allow && allow.raw > 2n ** 200n;
  return (
    <Panel title="Revoke approvals" sub="Stop a contract from spending your tokens. Check what it may spend, then set it to zero.">
      <ChainPicker label="Chain" value={key} onChange={(k) => { setKey(k); setAllow(null); }} chains={EVM_CHAINS} />
      <EvmConnect state={evm} onError={setError} />
      <Field label="Token address"><input className="input font-mono text-[13px]" value={token} onChange={(e) => { setToken(e.target.value); setAllow(null); }} placeholder="0x…" /></Field>
      <Field label="Spender (the contract you approved)"><input className="input font-mono text-[13px]" value={spender} onChange={(e) => { setSpender(e.target.value); setAllow(null); }} placeholder="0x…" /></Field>
      {c.inbox && <button type="button" className="btn-ghost w-full" disabled={busy || !evm.evm || !token.trim()} onClick={() => void findAll()}>{scan || (busy && !found ? "Finding…" : "Find all my approvals for this token")}</button>}
      {found && (found.list.length ? (
        <div className="space-y-1.5">
          {found.list.map((x) => (
            <div key={x.spender} className="tile flex items-center justify-between gap-2 text-[13px]">
              <span className="min-w-0"><span className="num text-fg">{short(x.spender)}</span><span className="text-mut"> may spend {x.raw > 2n ** 200n ? "unlimited" : fromRaw(x.raw, found.t.decimals)} {found.t.symbol}</span></span>
              <button type="button" className="btn-ghost btn-sm" disabled={busy} onClick={() => void revokeOne(found.t, x.spender)}>Revoke</button>
            </div>
          ))}
        </div>
      ) : <p className="text-[13px] text-mut">No open approvals for {found.t.symbol} from this wallet.</p>)}
      <button type="button" className="btn-ghost w-full" disabled={busy || !evm.evm || !token.trim() || !spender.trim()} onClick={() => void check()}>{busy && !allow ? "Checking…" : "Check approval"}</button>
      {allow && (
        <div className="space-y-2">
          <p className="text-[13px] text-mut">It may spend <span className="num text-fg">{allow.raw === 0n ? "nothing" : unlimited ? `unlimited ${allow.t.symbol}` : `${fromRaw(allow.raw, allow.t.decimals)} ${allow.t.symbol}`}</span> of yours.</p>
          {allow.raw > 0n && <button type="button" className="btn-primary w-full" disabled={busy} onClick={() => void revoke()}>{busy ? "Revoking…" : "Revoke (set to zero)"}</button>}
        </div>
      )}
      {done && <Done c={c} hash={done}>Approval revoked.</Done>}
      <Problem text={error} />
    </Panel>
  );
}

// ── balance checker ──
export function BalanceTool() {
  const [key, setKey] = useState("solana");
  const [list, setList] = useState("");
  const [tokenAddr, setTokenAddr] = useState("");
  const [rows, setRows] = useState<Array<{ a: string; coin: string; usdc: string; token?: string }>>([]);
  const [tok, setTok] = useState<SendToken | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const c = bulkChain(key);
  const run = async () => {
    setBusy(true); setError(""); setRows([]); setTok(null);
    try {
      const addrs = [...new Set(list.split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean))];
      if (!addrs.length) throw new Error("Paste at least one address.");
      if (addrs.length > 500) throw new Error("At most 500 addresses at a time.");
      const bad = addrs.filter((a) => (c.family === "sol" ? (() => { try { solAddress(a); return false; } catch { return true; } })() : !isAddress(a)));
      if (bad.length) throw new Error(`${bad.length} not valid on ${c.name}, first: ${short(bad[0])}`);
      { const blocked = addrs.map((a) => recipientBlockReason(a) ?? solRecipientBlockReason(a)).find(Boolean); if (blocked) throw new Error(blocked); }
      const t = tokenAddr.trim() ? await readToken(c, tokenAddr) : null; setTok(t);
      const tb = t ? await tokenBalances(c, t, addrs) : null;
      const k = (a: string) => (c.family === "evm" ? a.toLowerCase() : a);
      if (c.family === "sol") {
        const b = await solManyBalances(addrs as SolAddress[]);
        setRows(addrs.map((a) => ({ a, coin: b.has(a) ? (Number(b.get(a)!.lamports) / 1e9).toFixed(4) : "-", usdc: b.has(a) ? fromRaw(b.get(a)!.usdc, 6) : "-", token: t ? (tb!.has(k(a)) ? fromRaw(tb!.get(k(a))!, t.decimals) : "-") : undefined })));
      } else {
        const b = await evmBalances(c, addrs as Address[]);
        setRows(addrs.map((a) => { const x = b.get(k(a)); return { a, coin: x ? (Number(x.gas) / 1e18).toFixed(5) : "-", usdc: x && c.usdc ? fromRaw(x.usdc, 6) : "-", token: t ? (tb!.has(k(a)) ? fromRaw(tb!.get(k(a))!, t.decimals) : "-") : undefined }; }));
      }
    } catch (e) { setError(errText(e)); } finally { setBusy(false); }
  };
  const csv = () => {
    const head = ["address", c.gasSymbol, "USDC", ...(tok ? [tok.symbol] : [])].join(",");
    const body = rows.map((r) => [r.a, r.coin, r.usdc, ...(tok ? [r.token ?? ""] : [])].map((x) => x.replace(/,/g, "")).join(",")).join("\n");
    const url = URL.createObjectURL(new Blob([`${head}\n${body}\n`], { type: "text/csv" }));
    const a = Object.assign(document.createElement("a"), { href: url, download: `unipad-balances-${c.key}-${rows.length}.csv` });
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(url), 10_000);
  };
  return (
    <Panel title="Balance checker" sub="Paste up to 500 wallets and see what each holds: the coin, USDC and any token. No wallet needed.">
      <ChainPicker label="Chain" value={key} onChange={(k) => { setKey(k); setRows([]); }} chains={WITHIN_CHAINS} />
      <Field label="Wallets (one per line)"><textarea className="input min-h-28 font-mono text-[12px]" value={list} onChange={(e) => setList(e.target.value)} placeholder={c.family === "sol" ? "Solana addresses" : "0x… addresses"} /></Field>
      {c.family === "evm" && c.chainId ? <RecipientCheck addresses={list.split(/[\s,;]+/)} chainId={c.chainId} /> : null}
      <Field label="Token (optional)"><input className="input font-mono text-[13px]" value={tokenAddr} onChange={(e) => setTokenAddr(e.target.value)} placeholder={c.family === "sol" ? "Mint address" : "0x…"} /></Field>
      <button type="button" className="btn-primary w-full" disabled={busy || !list.trim()} onClick={() => void run()}>{busy ? "Reading…" : "Check balances"}</button>
      {rows.length > 0 && (
        <div className="space-y-2">
          <div className="max-h-80 overflow-auto rounded-xl border border-white/[0.07]">
            <table className="w-full text-[12px]">
              <thead className="sticky top-0 bg-[#121218] text-left text-mut"><tr><th className="px-3 py-2">Wallet</th><th className="px-3 py-2 text-right">{c.gasSymbol}</th><th className="px-3 py-2 text-right">USDC</th>{tok && <th className="px-3 py-2 text-right">{tok.symbol}</th>}</tr></thead>
              <tbody className="divide-y divide-white/[0.05]">{rows.map((r) => <tr key={r.a}><td className="num px-3 py-1.5 text-fg/80" title={r.a}>{short(r.a)}</td><td className="num px-3 py-1.5 text-right">{r.coin}</td><td className="num px-3 py-1.5 text-right">{r.usdc}</td>{tok && <td className="num px-3 py-1.5 text-right">{r.token}</td>}</tr>)}</tbody>
            </table>
          </div>
          <button type="button" className="btn-ghost btn-sm" onClick={csv}>Download CSV</button>
        </div>
      )}
      <Problem text={error} />
    </Panel>
  );
}
