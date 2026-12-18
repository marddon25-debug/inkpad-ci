"use client";
import { useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { useToast } from "@/components/Toast";
import { withBase } from "@/lib/basePath";
import { usePoll } from "@/lib/client/poll";
import { useStarknetWallet } from "@/lib/client/starknetWallet";
import { executeStarknet } from "@/lib/client/communityWallets";
import { decimalToRawExact, fmtUnits, rawToDecimal, waitStarknetTx } from "@/lib/client/starknetTx";
const STRK_ADDR = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
import { walletError } from "@/lib/client/walletError";
import { CORE_TOKENS, EKUBO, voyager, type SnToken } from "@/lib/starknet/constants";
import { hexFelt, i129, sameAddress, snAddress, u256 } from "@/lib/starknet/encode";
import { V2, V5, V6 } from "@/lib/starknet/v2";
import { TakeoverTool } from "./Takeover";
import { shortAddr } from "@/lib/format";
import { StarknetConnect } from "./StarknetConnect";
import { TokenPicker, type PickTok } from "./TokenPicker";
import { parseBulk } from "@/lib/starknet/bulkSend";
import { BulkRun } from "./BulkRun";
import dynamic from "next/dynamic";
import { STARKNET_TOOLS } from "@/lib/starknet/toolsFlag";
// the wallet generator + collect (shared with unipad.club /tools), behind NEXT_PUBLIC_STARKNET_TOOLS; loads on open
const WalletTools = dynamic(() => import("@/components/tools/StarknetTools").then((m) => m.StarknetTools), { ssr: false });

/**
 * STARKPad tools, from the user's own wallet: burn tokens, lock tokens or an Ekubo LP position
 * until a date (StarkPadVault: no owner, nobody can unlock early, LP fees stay collectable),
 * manage those locks, and bulk-send a token to many wallets (lib/starknet/bulkSend.ts).
 */
type Tool = "burn" | "lock" | "lp" | "mine" | "send" | "wallets";
const TABS = [["send", "Send", "Bulk send"], ["burn", "Burn", "Burn"], ["lock", "Lock", "Lock tokens"], ["lp", "Lock LP", "Lock LP"], ["mine", "My locks", "My locks"], ...(STARKNET_TOOLS ? [["wallets", "Wallets", "Wallets"]] : [])] as [Tool, string, string][];
const DEAD = "0x000000000000000000000000000000000000000000000000000000000000dead";
const DAY = 86400;
const PERIODS = [
  { k: "30 days", s: 30 * DAY },
  { k: "90 days", s: 90 * DAY },
  { k: "6 months", s: 182 * DAY },
  { k: "1 year", s: 365 * DAY },
  { k: "Forever", s: 100 * 365 * DAY },
];

interface Holding { address: string; symbol: string; decimals: number; raw: string; amount: number }
interface Lp { id: string; poolKey: { token0: string; token1: string; fee: string; tickSpacing: number; extension: string }; bounds: { lower: number; upper: number }; symbols: [string, string]; feePct: number }
interface Lock { id: number; kind: "token" | "nft"; asset: string; amount: string; unlockAt: number; withdrawn: boolean; token?: { symbol: string; decimals: number }; position?: Lp }

const asPick = (t: SnToken): PickTok => ({ ...t, logo: "" });
const lc = (a: string) => snAddress(a).toLowerCase();
const keyFelts = (k: Lp["poolKey"]) => [hexFelt(BigInt(k.token0)), hexFelt(BigInt(k.token1)), hexFelt(BigInt(k.fee)), hexFelt(k.tickSpacing), hexFelt(BigInt(k.extension))];

export function Tools({ initial = "burn" }: { initial?: Tool } = {}) {
  const { conn, address } = useStarknetWallet();
  const toast = useToast();
  const [tool, setTool] = useState<Tool>(initial === "wallets" && !STARKNET_TOOLS ? "burn" : initial);
  const [busy, setBusy] = useState("");
  const [bump, setBump] = useState(0);
  const listQ = usePoll<{ tokens: PickTok[] }>(withBase("/api/starknet/route?starknet=1"), { every: 1_800_000, persist: true });
  const list = listQ.data?.tokens?.length ? listQ.data.tokens : CORE_TOKENS.map(asPick);
  const [tok, setTok] = useState<PickTok | null>(null);
  const balQ = usePoll<{ holdings: Holding[] }>(address ? withBase(`/api/starknet/balances?owner=${address}${tok ? `&extra=${tok.address}` : ""}&r=${bump}`) : null, { every: 30_000 });
  const raws = useMemo(() => Object.fromEntries((balQ.data?.holdings ?? []).map((h) => [lc(h.address), BigInt(h.raw)])), [balQ.data]);
  const balances = useMemo(() => Object.fromEntries((balQ.data?.holdings ?? []).map((h) => [lc(h.address), h.amount])), [balQ.data]);
  const vaultQ = usePoll<{ locks: Lock[]; positions: Lp[] }>(address ? withBase(`/api/starknet/vault?owner=${address}&r=${bump}`) : null, { every: 60_000 });
  const [amount, setAmount] = useState("");
  const [period, setPeriod] = useState(PERIODS[1].s);
  const [to, setTo] = useState("");
  const [lp, setLp] = useState<string>("");
  const [confirmBurn, setConfirmBurn] = useState(false);
  // An armed burn confirm is for exactly what it showed: any change disarms it.
  useEffect(() => setConfirmBurn(false), [tok, amount, tool]);
  const bal = tok ? raws[lc(tok.address)] : undefined;
  const raw = tok ? decimalToRawExact(amount, tok.decimals) : null;
  const tooMuch = raw !== null && bal !== undefined && raw > bal;
  const searchTok = (q: string) => fetch(withBase(`/api/starknet/route?starknet=1&q=${encodeURIComponent(q)}`)).then((r) => r.json()).then((j) => j.tokens as PickTok[]);
  const now = Math.floor(Date.now() / 1000);

  async function send(label: string, calls: { contract_address: string; entry_point: string; calldata: string[] }[], ok: string) {
    if (!conn || busy) return;
    setBusy(label);
    try {
      const hash = await executeStarknet(conn, calls);
      const r = await waitStarknetTx(hash);
      if (r.state === "succeeded") {
        toast({ kind: "ok", text: ok });
        setAmount("");
        setConfirmBurn(false);
        setBump((b) => b + 1);
      } else if (r.state === "reverted") toast({ kind: "err", text: `Reverted${r.reason ? `: ${r.reason}` : ""} - nothing changed` });
      else toast({ kind: "info", text: `Still pending: ${voyager("tx", hash)}` });
    } catch (e) {
      const m = walletError(e);
      toast({ kind: "err", text: /reject|denied|cancel|abort/i.test(m) ? "Cancelled." : m });
    } finally {
      setBusy("");
    }
  }

  // Bulk send: the pasted list, checked as it is typed; packed into as few transactions as this wallet allows,
  // each dry-run, signed back to back and counted only after its receipt (components/starknet/BulkRun.tsx)
  const [list2, setList2] = useState("");
  const plan = useMemo(() => (tok ? parseBulk(list2, tok.decimals, amount) : null), [list2, tok, amount]);

  const beneficiary = to.trim() ? snAddress(to.trim()) : address ?? "";
  // A typed "Unlocks to" that isn't a Starknet address: the button said nothing about why it was off.
  const badTo = !!to.trim() && !beneficiary;
  const unlockAt = now + period;

  const amountRow = (
    <div className="rounded-2xl border border-white/[0.07] bg-white/[0.035] p-4 transition focus-within:border-[#EC796B]/50">
      <div className="flex items-center gap-2">
        <input className="w-full min-w-0 bg-transparent font-display text-3xl font-semibold outline-none placeholder:text-white/25" inputMode="decimal" placeholder="0" value={amount} onChange={(e) => { const c = e.target.value.replace(/[^\d.]/g, ""); const i = c.indexOf("."); setAmount(i < 0 ? c : c.slice(0, i + 1) + c.slice(i + 1).replace(/\./g, "")); }} aria-label="Amount" />
        <TokenPicker list={list} value={tok} onChange={(t) => { setTok(t); setAmount(""); }} search={searchTok} quick={["STRK", "ETH", "USDC"]} balances={balances} />
      </div>
      {tok && bal !== undefined && (
        <div className="mt-1.5 flex justify-end text-[11px] text-mut">
          <button type="button" className="hover:text-fg" onClick={() => { const strk = BigInt(tok.address) === BigInt(STRK_ADDR); const keep = strk ? 5n * 10n ** 17n : 0n; setAmount(rawToDecimal(bal > keep ? bal - keep : 0n, tok.decimals)); }}>Balance {fmtUnits(bal, tok.decimals, 4)} · <span className="text-[#EC796B]">Max</span></button>
        </div>
      )}
    </div>
  );

  const periodRow = (
    <div>
      <span className="text-[10.5px] uppercase tracking-wide text-mut">Locked for</span>
      <div className="mt-1.5 flex flex-wrap gap-1.5">
        {PERIODS.map((p) => (
          <button key={p.k} type="button" onClick={() => setPeriod(p.s)} className={clsx("rounded-lg border px-2.5 py-1.5 text-xs font-semibold", period === p.s ? "border-[#EC796B]/60 text-[#EC796B]" : "border-white/[0.08] text-mut hover:text-fg")}>{p.k}</button>
        ))}
      </div>
      <p className="mt-1 text-[11px] text-mut">Unlocks {period >= 50 * 365 * DAY ? "never (locked forever)" : new Date(unlockAt * 1000).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}. Nobody can unlock it earlier, STARKPad included; you can only extend.</p>
      <input className={clsx("input mt-2 py-1.5 font-mono text-xs", badTo && "border-danger/60")} placeholder="Unlocks to: your wallet (or another address)" aria-label="Unlocks to (address)" value={to} onChange={(e) => setTo(e.target.value.trim())} />
      {badTo && <p role="alert" className="mt-1 text-[11px] text-danger">That isn&apos;t a Starknet address.</p>}
    </div>
  );

  const go = (cls: string) => clsx("w-full rounded-xl py-3 text-sm font-bold text-[#1a0b08] transition enabled:hover:brightness-110 disabled:opacity-40", cls);

  return (
    <div className="mx-auto max-w-md space-y-4">
      <div className={clsx("grid gap-1 rounded-xl border border-white/[0.07] p-1 text-xs font-semibold", TABS.length > 5 ? "grid-cols-6" : "grid-cols-5")} role="tablist" aria-label="Tools">
        {TABS.map(([k, short, l]) => (
          <button key={k} type="button" role="tab" aria-selected={tool === k} aria-label={l} onClick={() => setTool(k)} className={clsx("whitespace-nowrap rounded-lg px-1 py-2", tool === k ? "bg-[#EC796B]/15 text-[#EC796B]" : "text-mut hover:text-fg")}>
            {/* ("Lock tokens" was cut to "Lock toke..." on a phone) */}
            <span className="sm:hidden">{short}</span><span className="hidden sm:inline">{l}</span>
          </button>
        ))}
      </div>

      {tool === "wallets" && STARKNET_TOOLS ? (
        <WalletTools initial="wallets" />
      ) : !conn ? (
        <div className="space-y-3 text-center">
          <p className="text-sm text-mut">Connect a Starknet wallet to burn or lock tokens and LP.</p>
          <div className="flex justify-center"><StarknetConnect /></div>
        </div>
      ) : tool === "send" ? (
        <div className="space-y-3" data-testid="sn-bulk-send">
          {amountRow}
          <p className="-mt-1 text-[11px] text-mut">The amount above goes to every address that has no amount of its own (leave it empty to give each line its own).</p>
          <textarea className="input min-h-[140px] font-mono text-[11px]" placeholder={"0x0123…abcd 25\n0x0456…ef01, 10\n0x0789…2345"} value={list2} onChange={(e) => setList2(e.target.value)} aria-label="Recipients, one per line" spellCheck={false} />
          {plan && plan.errors.length > 0 && <ul role="alert" className="space-y-0.5 text-[11px] text-danger">{plan.errors.slice(0, 6).map((e) => <li key={e}>{e}</li>)}{plan.errors.length > 6 && <li>…and {plan.errors.length - 6} more</li>}</ul>}
          {!tok ? <p className="text-[11px] text-mut">Pick a token.</p> : <BulkRun tok={tok} rows={plan && !plan.errors.length ? plan.rows : []} duplicates={plan && !plan.errors.length ? plan.duplicates : 0} onFinished={(r) => { if (!r.failure && !r.rejected.length) { toast({ kind: "ok", text: `Sent ${tok.symbol} to ${r.paid.length} wallets.` }); setList2(""); } setBump((b) => b + 1); }} />}
          <p className="text-[10.5px] text-mut">Plain transfers from your own wallet, as few transactions as your wallet allows. No STARKPad fee.</p>
        </div>
      ) : tool === "burn" ? (
        <div className="space-y-3">
          {amountRow}
          <p className="text-[11px] text-mut">Burned tokens go to the dead address {shortAddr(DEAD)}, where nobody can ever move them. This can&apos;t be undone.</p>
          <button type="button" disabled={!tok || !raw || tooMuch || !!busy} className={go("")} style={{ background: confirmBurn ? "#e5484d" : "linear-gradient(90deg,#EC796B,#F4A48B)" }}
            onClick={() => (confirmBurn ? send("burn", [{ contract_address: snAddress(tok!.address), entry_point: "transfer", calldata: [DEAD, ...u256(raw!)] }], `Burned ${amount} ${tok!.symbol}`) : setConfirmBurn(true))}>
            {busy ? "Confirm in your wallet…" : tooMuch ? `Not enough ${tok?.symbol}` : !tok || !raw ? "Pick a token and an amount" : confirmBurn ? `Confirm: burn ${amount} ${tok.symbol} forever` : `Burn ${amount} ${tok.symbol}`}
          </button>
        </div>
      ) : tool === "lock" ? (
        <div className="space-y-3">
          {amountRow}
          {periodRow}
          <button type="button" disabled={!tok || !raw || tooMuch || !!busy || !beneficiary} className={go("")} style={{ background: "linear-gradient(90deg,#EC796B,#F4A48B)" }}
            onClick={() => send("lock", [
              { contract_address: snAddress(tok!.address), entry_point: "approve", calldata: [hexFelt(BigInt(V2.vault)), ...u256(raw!)] },
              { contract_address: hexFelt(BigInt(V2.vault)), entry_point: "lock_tokens", calldata: [snAddress(tok!.address), ...u256(raw!), hexFelt(unlockAt), hexFelt(BigInt(beneficiary))] },
            ], `Locked ${amount} ${tok!.symbol}`)}>
            {busy ? "Confirm in your wallet…" : tooMuch ? `Not enough ${tok?.symbol}` : !tok || !raw ? "Pick a token and an amount" : badTo ? "Check the unlock address" : `Lock ${amount} ${tok.symbol}`}
          </button>
        </div>
      ) : tool === "lp" ? (
        <div className="space-y-3">
          <div className="space-y-1.5">
            {!vaultQ.data ? <p className={clsx("text-center text-xs", vaultQ.error ? "text-danger" : "text-mut")}>{vaultQ.error ? `Couldn't read your LP positions (${vaultQ.error}). Retrying…` : "Reading your LP positions…"}</p> : !vaultQ.data.positions.length ? (
              <p className="rounded-xl border border-white/[0.07] p-4 text-center text-xs text-mut">No Ekubo LP positions in this wallet.</p>
            ) : vaultQ.data.positions.map((p) => (
              <button key={p.id} type="button" onClick={() => setLp(p.id)} className={clsx("flex w-full items-center justify-between rounded-xl border px-3 py-2.5 text-left text-xs", lp === p.id ? "border-[#EC796B]/60 bg-[#EC796B]/[0.07]" : "border-white/[0.07] hover:border-white/20")}>
                <span className="font-semibold">{p.symbols[0]} / {p.symbols[1]} <span className="font-normal text-mut">· {Number(p.feePct.toFixed(2))}% pool</span></span>
                <span className="num text-mut">#{p.id}</span>
              </button>
            ))}
          </div>
          {periodRow}
          <button type="button" disabled={!lp || !!busy || !beneficiary} className={go("")} style={{ background: "linear-gradient(90deg,#EC796B,#F4A48B)" }}
            onClick={() => send("lp", [
              { contract_address: EKUBO.positionsNft, entry_point: "approve", calldata: [hexFelt(BigInt(V2.vault)), ...u256(BigInt(lp))] },
              { contract_address: hexFelt(BigInt(V2.vault)), entry_point: "lock_nft", calldata: [EKUBO.positionsNft, ...u256(BigInt(lp)), hexFelt(unlockAt), hexFelt(BigInt(beneficiary))] },
            ], `LP position #${lp} locked`)}>
            {busy ? "Confirm in your wallet…" : !lp ? "Pick a position" : badTo ? "Check the unlock address" : `Lock position #${lp}`}
          </button>
          <p className="text-[11px] text-mut">The position keeps earning its trading fees, and you can collect them any time from My locks.</p>
        </div>
      ) : (
        <div className="space-y-2">
          {!vaultQ.data ? <p className={clsx("text-center text-xs", vaultQ.error ? "text-danger" : "text-mut")}>{vaultQ.error ? `Couldn't read your locks (${vaultQ.error}). Retrying…` : "Reading your locks…"}</p> : !vaultQ.data.locks.length ? <p className="rounded-xl border border-white/[0.07] p-4 text-center text-xs text-mut">No locks yet.</p> : vaultQ.data.locks.map((l) => {
            const open = now >= l.unlockAt;
            const forever = l.unlockAt - now > 50 * 365 * DAY;
            return (
              <div key={l.id} className="rounded-xl border border-white/[0.07] p-3 text-xs">
                <div className="flex items-baseline justify-between">
                  <span className="font-semibold">{l.kind === "token" ? `${fmtUnits(l.amount, l.token?.decimals ?? 18, 4)} ${l.token?.symbol ?? shortAddr(l.asset)}` : l.position ? `LP ${l.position.symbols[0]} / ${l.position.symbols[1]} #${l.amount}` : `NFT #${l.amount}`}</span>
                  <span className={clsx("num", l.withdrawn ? "text-mut" : open ? "text-acc" : "text-mut")}>{l.withdrawn ? "withdrawn" : forever ? "locked forever" : open ? "unlocked" : `until ${new Date(l.unlockAt * 1000).toLocaleDateString()}`}</span>
                </div>
                {!l.withdrawn && (
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {open && <button type="button" disabled={!!busy} className="btn-ghost btn-sm" onClick={() => send(`w${l.id}`, [{ contract_address: hexFelt(BigInt(V2.vault)), entry_point: "withdraw", calldata: [hexFelt(l.id)] }], "Withdrawn")}>Withdraw</button>}
                    {!forever && <button type="button" disabled={!!busy} className="btn-ghost btn-sm" onClick={() => send(`e${l.id}`, [{ contract_address: hexFelt(BigInt(V2.vault)), entry_point: "extend", calldata: [hexFelt(l.id), hexFelt(Math.max(l.unlockAt, now) + 30 * DAY)] }], "Extended by 30 days")}>Extend 30 days</button>}
                    {l.position && <button type="button" disabled={!!busy} className="btn-ghost btn-sm" onClick={() => send(`c${l.id}`, [{ contract_address: hexFelt(BigInt(V2.vault)), entry_point: "collect_fees", calldata: [hexFelt(l.id), ...keyFelts(l.position!.poolKey), ...i129(l.position!.bounds.lower), ...i129(l.position!.bounds.upper)] }], "Fees collected")}>Collect fees</button>}
                    {!l.position && l.kind === "nft" && sameAddress(l.asset, EKUBO.positionsNft) && <button type="button" disabled className="btn-ghost btn-sm" title="Ekubo's position index isn't answering right now; this fills in on its own">Collect fees (reading pool, retrying…)</button>}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {/* The platform owner (locker v5's / the fee locker's owner): community takeover of any
          launch on either. */}
      {address && ((V5 && BigInt(address) === BigInt(V5.owner)) || (V6 && BigInt(address) === BigInt(V6.owner))) && (
        <div className="rounded-2xl border border-[#EC796B]/30 p-4">
          <p className="mb-2 text-sm font-semibold text-[#EC796B]">Platform owner · Takeover</p>
          <TakeoverTool />
        </div>
      )}
    </div>
  );
}
